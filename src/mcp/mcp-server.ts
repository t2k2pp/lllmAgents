/**
 * Stdio MCP サーバー (`localllm mcp serve`)。
 * 外部依存を追加せず、既存 MCPClient と互換の JSON-RPC 2.0 over NDJSON stdio で実装する。
 * 設計: docs/headless-and-mcp-server-design.md §6
 */

import { type HeadlessRunnerDeps, runHeadlessAsk, runHeadlessExec, runHeadlessStatus } from "../headless/runner.js";
import type { ExpectedOutputSpec, HeadlessMode } from "../headless/types.js";
import { APP_VERSION } from "../version.js";
import type { JsonRpcResponse, MCPInitializeResult, MCPTool, MCPToolCallResult } from "./types.js";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

export interface LocalllmMcpServerOptions {
  defaultCwd?: string;
  defaultMode?: HeadlessMode;
  serverName?: string;
  serverVersion?: string;
  runnerDeps?: HeadlessRunnerDeps;
}

function makeErrorResponse(id: number | string | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function makeResultResponse(id: number | string | null, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidRpcId(id: unknown): id is number | string | null {
  return id === null || typeof id === "string" || typeof id === "number";
}

function toToolResult(payload: { ok: boolean }): MCPToolCallResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload as unknown as Record<string, unknown>,
    isError: !payload.ok,
  };
}

export class LocalllmMcpServer {
  private readonly defaultCwd: string;
  private readonly defaultMode: HeadlessMode;
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly runnerDeps: HeadlessRunnerDeps | undefined;

  constructor(options: LocalllmMcpServerOptions = {}) {
    this.defaultCwd = options.defaultCwd ?? process.cwd();
    this.defaultMode = options.defaultMode ?? "read-only";
    this.serverName = options.serverName ?? "localllm-mcp-server";
    this.serverVersion = options.serverVersion ?? APP_VERSION;
    this.runnerDeps = options.runnerDeps;
  }

  getToolDefinitions(): MCPTool[] {
    return [
      {
        name: "localllm_status",
        description:
          "Inspect configured local/registered LLM slots, default model, supported execution modes, and queue status.",
        annotations: {
          title: "LocalLLM Status",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            probe: {
              type: "boolean",
              description: "When true, actively test connectivity to the configured default LLM endpoint.",
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "localllm_ask",
        description:
          "Run a single-turn, tool-free inference request on LocalLLM (serialized via internal FIFO queue). Best for summarization, classification, translation, or standalone code explanation.",
        annotations: {
          title: "LocalLLM Ask",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "User prompt to send to the LLM.",
            },
            system: {
              type: "string",
              description: "Optional system prompt override.",
            },
            model: {
              type: "string",
              description: "Optional model ref (slot name / id:<id> / name:<query>). Defaults to main.",
            },
            max_tokens: {
              type: "integer",
              minimum: 1,
              description: "Maximum completion tokens.",
            },
            disable_thinking: {
              type: "boolean",
              description: "Disable reasoning/thinking output when supported by the provider.",
            },
            timeout_ms: {
              type: "integer",
              minimum: 1,
              description: "Stop after this many milliseconds (default: no limit; local models are slow).",
            },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
      },
      {
        name: "localllm_delegate",
        description:
          "Delegate a multi-turn worker task with scoped tools (read-only / edit / worktree) and optional expected-output validation (serialized via internal FIFO queue).",
        annotations: {
          title: "LocalLLM Delegate",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description: "Complete task instruction for the worker agent.",
            },
            mode: {
              type: "string",
              enum: ["read-only", "edit", "worktree"],
              description: "Tool permission boundary (defaults to server default-mode, usually read-only).",
            },
            allow_bash: {
              type: "boolean",
              description: "Allow bash tool in edit or worktree mode (default: false).",
            },
            model: {
              type: "string",
              description: "Optional model ref (slot name / id:<id> / name:<query>). Defaults to main.",
            },
            max_turns: {
              type: "integer",
              minimum: 1,
              maximum: 30,
              description: "Maximum agent loop turns 1..30 (default: 15).",
            },
            cwd: {
              type: "string",
              description: "Working directory for the task (defaults to server --cwd).",
            },
            system: {
              type: "string",
              description: "Optional extra system instruction.",
            },
            expected_file_path: {
              type: "string",
              description: "Validation: file path expected to exist after execution.",
            },
            expected_file_contains: {
              type: "string",
              description: "Validation: regex pattern that expected_file_path must match.",
            },
            expected_response_contains: {
              type: "string",
              description: "Validation: regex pattern that final worker response must match.",
            },
            expected_min_bytes: {
              type: "integer",
              minimum: 0,
              description: "Validation: minimum byte size for expected_file_path.",
            },
            timeout_ms: {
              type: "integer",
              minimum: 1,
              description:
                "Stop the run after this many milliseconds (default: no limit; local models are slow and a hung server is detected by the transport). Harness verification time is not counted.",
            },
            verify_cmd: {
              type: "string",
              description:
                "Command the harness runs in the working directory when the worker finishes (edit / worktree). On failure the output is given back to the worker, which keeps fixing with the remaining turns. Result is returned in `verification`.",
            },
            verify_timeout_ms: {
              type: "integer",
              minimum: 1,
              description: "Timeout for one verify_cmd run in milliseconds (default: 1800000).",
            },
            context_files: {
              type: "array",
              items: { type: "string" },
              description:
                "Files inside cwd preloaded into the first prompt with line numbers, so the worker does not spend turns reading them: `path`, `path:start-end` (rejected if beyond the file), or `path#heading` (the Markdown section whose heading contains the text; prefer this for design docs instead of guessing line numbers).",
            },
            resume_session_id: {
              type: "string",
              description:
                "sessionId of a previous delegate result (read-only / edit). Continues that conversation; `task` becomes the additional instruction (may be empty). Use after MAX_TURNS_REACHED / VERIFY_FAILED.",
            },
          },
          required: ["task"],
          additionalProperties: false,
        },
      },
    ];
  }

  /** NDJSON 1 行を処理して JSON-RPC 応答を返す。通知や空行は null を返す。 */
  async handleRawLine(line: string): Promise<JsonRpcResponse | null> {
    const trimmed = line.trim();
    if (!trimmed) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return makeErrorResponse(null, -32700, "Parse error");
    }

    if (!isPlainObject(parsed)) {
      return makeErrorResponse(null, -32600, "Invalid Request");
    }

    const rawId = parsed.id;
    const isNotification = rawId === undefined;
    const rpcId: number | string | null = isNotification ? null : isValidRpcId(rawId) ? rawId : null;

    if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string" || !parsed.method.trim()) {
      return isNotification ? null : makeErrorResponse(rpcId, -32600, "Invalid Request");
    }

    if (!isNotification && !isValidRpcId(rawId)) {
      return makeErrorResponse(null, -32600, "Invalid Request: id must be string, number, or null");
    }

    if (isNotification) {
      // notifications/initialized 等は応答を返さない
      return null;
    }

    const method = parsed.method;
    const params = parsed.params;

    switch (method) {
      case "initialize": {
        const requestedVersion =
          isPlainObject(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION;
        const initResult: MCPInitializeResult = {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: this.serverName,
            version: this.serverVersion,
          },
        };
        return makeResultResponse(rpcId, initResult);
      }

      case "ping":
        return makeResultResponse(rpcId, {});

      case "tools/list":
        return makeResultResponse(rpcId, { tools: this.getToolDefinitions() });

      case "tools/call":
        return this.handleToolCall(rpcId, params);

      default:
        return makeErrorResponse(rpcId, -32601, `Method not found: ${method}`);
    }
  }

  private async handleToolCall(rpcId: number | string | null, params: unknown): Promise<JsonRpcResponse> {
    if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
      return makeErrorResponse(rpcId, -32602, "Invalid params: tools/call requires string 'name'");
    }

    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return makeErrorResponse(rpcId, -32602, "Invalid params: 'arguments' must be an object");
    }

    const toolName = params.name;
    const args = isPlainObject(params.arguments) ? params.arguments : {};

    switch (toolName) {
      case "localllm_status": {
        if (args.probe !== undefined && typeof args.probe !== "boolean") {
          return makeErrorResponse(rpcId, -32602, "Invalid params: 'probe' must be boolean");
        }
        const statusResult = await runHeadlessStatus({ probe: args.probe }, this.runnerDeps);
        return makeResultResponse(rpcId, toToolResult(statusResult));
      }

      case "localllm_ask": {
        if (typeof args.prompt !== "string") {
          return makeErrorResponse(rpcId, -32602, "Invalid params: localllm_ask requires string 'prompt'");
        }
        if (args.max_tokens !== undefined && typeof args.max_tokens !== "number") {
          return makeErrorResponse(rpcId, -32602, "Invalid params: 'max_tokens' must be number");
        }
        if (args.timeout_ms !== undefined && typeof args.timeout_ms !== "number") {
          return makeErrorResponse(rpcId, -32602, "Invalid params: 'timeout_ms' must be number");
        }
        const askResult = await runHeadlessAsk(
          {
            prompt: args.prompt,
            ...(typeof args.system === "string" ? { system: args.system } : {}),
            ...(typeof args.model === "string" ? { model: args.model } : {}),
            ...(typeof args.max_tokens === "number" ? { maxTokens: args.max_tokens } : {}),
            ...(typeof args.disable_thinking === "boolean" ? { disableThinking: args.disable_thinking } : {}),
            ...(typeof args.timeout_ms === "number" ? { timeoutMs: args.timeout_ms } : {}),
            surface: "mcp",
          },
          this.runnerDeps,
        );
        return makeResultResponse(rpcId, toToolResult(askResult));
      }

      case "localllm_delegate": {
        if (typeof args.task !== "string") {
          return makeErrorResponse(rpcId, -32602, "Invalid params: localllm_delegate requires string 'task'");
        }
        if (args.max_turns !== undefined && typeof args.max_turns !== "number") {
          return makeErrorResponse(rpcId, -32602, "Invalid params: 'max_turns' must be number");
        }
        if (args.expected_min_bytes !== undefined && typeof args.expected_min_bytes !== "number") {
          return makeErrorResponse(rpcId, -32602, "Invalid params: 'expected_min_bytes' must be number");
        }
        if (args.timeout_ms !== undefined && typeof args.timeout_ms !== "number") {
          return makeErrorResponse(rpcId, -32602, "Invalid params: 'timeout_ms' must be number");
        }
        if (args.verify_timeout_ms !== undefined && typeof args.verify_timeout_ms !== "number") {
          return makeErrorResponse(rpcId, -32602, "Invalid params: 'verify_timeout_ms' must be number");
        }
        if (
          args.context_files !== undefined &&
          (!Array.isArray(args.context_files) || !args.context_files.every((f) => typeof f === "string"))
        ) {
          return makeErrorResponse(rpcId, -32602, "Invalid params: 'context_files' must be string[]");
        }

        const expected: ExpectedOutputSpec = {};
        let hasExpected = false;
        if (typeof args.expected_file_path === "string") {
          expected.expectedFilePath = args.expected_file_path;
          hasExpected = true;
        }
        if (typeof args.expected_file_contains === "string") {
          expected.expectedFileContains = args.expected_file_contains;
          hasExpected = true;
        }
        if (typeof args.expected_response_contains === "string") {
          expected.expectedResponseContains = args.expected_response_contains;
          hasExpected = true;
        }
        if (typeof args.expected_min_bytes === "number") {
          expected.expectedMinBytes = args.expected_min_bytes;
          hasExpected = true;
        }

        // 続き実行では mode / cwd を省けば前回の値を使う (サーバーの既定値で上書きしない)
        const isResume = typeof args.resume_session_id === "string" && args.resume_session_id.trim() !== "";
        const mode =
          typeof args.mode === "string" ? (args.mode as HeadlessMode) : isResume ? undefined : this.defaultMode;
        const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : isResume ? undefined : this.defaultCwd;

        const execResult = await runHeadlessExec(
          {
            task: args.task,
            mode,
            ...(typeof args.allow_bash === "boolean" ? { allowBash: args.allow_bash } : {}),
            ...(typeof args.model === "string" ? { model: args.model } : {}),
            ...(typeof args.max_turns === "number" ? { maxTurns: args.max_turns } : {}),
            cwd,
            ...(typeof args.system === "string" ? { system: args.system } : {}),
            ...(hasExpected ? { expected } : {}),
            ...(typeof args.timeout_ms === "number" ? { timeoutMs: args.timeout_ms } : {}),
            ...(typeof args.verify_cmd === "string" && args.verify_cmd.trim()
              ? { verifyCommand: args.verify_cmd }
              : {}),
            ...(typeof args.verify_timeout_ms === "number" ? { verifyTimeoutMs: args.verify_timeout_ms } : {}),
            ...(Array.isArray(args.context_files) ? { contextFiles: args.context_files as string[] } : {}),
            ...(typeof args.resume_session_id === "string" && args.resume_session_id.trim()
              ? { resumeSessionId: args.resume_session_id.trim() }
              : {}),
            surface: "mcp",
          },
          this.runnerDeps,
        );
        return makeResultResponse(rpcId, toToolResult(execResult));
      }

      default:
        return makeErrorResponse(rpcId, -32602, `Unknown tool: ${toolName}`);
    }
  }

  /** NDJSON ストリームを EOF まで読み取り、JSON-RPC 応答を書き出す。 */
  serveStream(input: NodeJS.ReadableStream, writeLine: (line: string) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      let buffer = "";
      let streamEnded = false;
      const inFlight = new Set<Promise<void>>();

      const checkDone = (): void => {
        if (streamEnded && inFlight.size === 0) {
          resolve();
        }
      };

      const dispatchLine = (rawLine: string): void => {
        const line = rawLine.replace(/\r$/, "");
        if (!line.trim()) return;
        const task = (async () => {
          const response = await this.handleRawLine(line);
          if (response !== null) {
            writeLine(`${JSON.stringify(response)}\n`);
          }
        })();
        inFlight.add(task);
        void task.finally(() => {
          inFlight.delete(task);
          checkDone();
        });
      };

      const onData = (chunk: Buffer | string): void => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          dispatchLine(line);
        }
      };

      const onEnd = (): void => {
        if (buffer.trim()) {
          dispatchLine(buffer);
          buffer = "";
        }
        streamEnded = true;
        checkDone();
      };

      const onError = (err: Error): void => {
        reject(err);
      };

      if ("setEncoding" in input && typeof input.setEncoding === "function") {
        input.setEncoding("utf-8");
      }
      input.on("data", onData);
      input.once("end", onEnd);
      input.once("close", onEnd);
      input.once("error", onError);
    });
  }
}
