/**
 * Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) を in-process で使う Provider。
 *
 * 設計:
 *  - SDK のステートフルセッション (session_id + resume) と in-process MCP (`sdk-mcp-bridge.ts`) を利用
 *  - 会話履歴の XML / pseudo-tool テキスト平坦化 (flattenMessages) は行わず、SDK 自身のセッション状態に委ねる
 *  - Built-in CLI tools (`tools: []`) や個人設定 (`settingSources: []`) は遮断し、
 *    lllmAgents の ToolRegistry / ToolExecutor だけを `mcp__lllmagents__*` として公開する
 *  - 認証は `claude login` 済みの subscription を継承 (API キー不要)
 */

import {
  query,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  LLMProvider,
  ChatParams,
  ChatWithToolsParams,
  VisionChatParams,
  ChatChunk,
  ContentPart,
  Message,
  ToolCall,
} from "./base-provider.js";
import type { ModelInfo, ModelDetail, SecondLLMProviderType } from "../config/types.js";
import { CLAUDE_MODELS } from "../config/types.js";
import { getOpsLogger } from "../utils/ops-logger.js";
import { claudeCodeEnv } from "./utils/claude-code-env.js";
import { SDK_MCP_SERVER_NAME, SDK_MCP_TOOL_PREFIX, stripSdkMcpPrefix } from "../tools/sdk-mcp-bridge.js";

type ClaudeEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

interface ClaudeAgentSdkProviderConfig {
  model: string;
  /** Claude Code CLI / SDK 推論 effort */
  effort?: ClaudeEffortLevel;
  /** claude バイナリへのパス (SDK のバンドルが動かない環境向け) */
  pathToClaudeCodeExecutable?: string;
}

export interface SdkSessionParams {
  model?: string;
  systemPrompt?: string;
  userContent: string | ContentPart[];
  mcpServer: McpSdkServerConfigWithInstance;
  /** セッション単位の識別子。切り替わった場合は SDK セッションを張り直す */
  sessionKey?: string;
  /** 明示的に新規 SDK セッションとして開始する */
  resetSession?: boolean;
  maxTokens?: number;
  disableThinking?: boolean;
  signal?: AbortSignal;
}

export interface SdkSubTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
}

export type SdkSessionEvent =
  | { type: "thinking"; messageId: string; text: string }
  | { type: "text"; messageId: string; text: string }
  | { type: "tool_call"; messageId: string; toolCall: ToolCall }
  | { type: "assistant_usage"; messageId: string; usage: SdkSubTurnUsage }
  | { type: "turn_boundary" }
  | {
      type: "session_done";
      sessionId?: string;
      finishReason: string;
      numTurns: number;
      costUsd?: number;
      usage: {
        promptTokens: number;
        completionTokens: number;
        cachedTokens?: number;
        cacheCreationTokens?: number;
      };
      error?: string;
    }
  | { type: "error"; error: string };

export class ClaudeAgentSdkProvider implements LLMProvider {
  readonly providerType: SecondLLMProviderType = "claude-agent-sdk";
  private config: ClaudeAgentSdkProviderConfig;
  private activeSessionKey: string | null = null;
  private activeSessionId: string | null = null;

  constructor(config: ClaudeAgentSdkProviderConfig) {
    this.config = config;
  }

  /**
   * 保持中の SDK session_id を破棄し、次回 `runSdkSession` 呼び出しを新規セッションとして開始する。
   */
  resetSession(): void {
    this.activeSessionKey = null;
    this.activeSessionId = null;
  }

  async testConnection(): Promise<boolean> {
    return true;
  }

  async listModels(): Promise<ModelInfo[]> {
    return CLAUDE_MODELS.map((m) => ({
      name: m.id,
      size: 0,
      contextLength: m.contextWindow,
      supportsVision: true,
      supportsFunctionCalling: true,
    }));
  }

  async getModelInfo(modelName: string): Promise<ModelDetail> {
    const found = CLAUDE_MODELS.find((m) => m.id === modelName || m.cliAlias === modelName);
    const ctx = found?.contextWindow ?? 200_000;
    return {
      name: modelName,
      size: 0,
      contextLength: ctx,
      supportsVision: true,
      supportsFunctionCalling: true,
      format: "claude-agent-sdk",
    };
  }

  async supportsVision(_modelName: string): Promise<boolean> {
    return true;
  }

  async *chatWithVision(params: VisionChatParams): AsyncGenerator<ChatChunk> {
    yield* this.doStatelessChat(params);
  }

  async *chat(params: ChatParams): AsyncGenerator<ChatChunk> {
    yield* this.doStatelessChat(params);
  }

  async *chatWithTools(params: ChatWithToolsParams): AsyncGenerator<ChatChunk> {
    // ツールループ本体は AgentLoop -> runSdkSession() 経由のステートフル MCP セッションで動く。
    // 単発フォールバック呼び出しが来た場合はステートレスチャンクとして応答する。
    yield* this.doStatelessChat(params);
  }

  /**
   * SDK のネイティブステートフルセッションを実行する。
   * - 初回は `mcpServers` + `systemPrompt` 付きで新規セッション開始
   * - 同一 `sessionKey` の後続 (自己点検等) は `resume: activeSessionId` で新規入力のみ送信
   * - ツール呼び出し・画像 (`CallToolResult` content image)・プロンプトキャッシュはすべて SDK 内部で進行
   */
  async *runSdkSession(params: SdkSessionParams): AsyncGenerator<SdkSessionEvent> {
    if (params.resetSession || (params.sessionKey && params.sessionKey !== this.activeSessionKey)) {
      this.activeSessionId = null;
    }
    if (params.sessionKey !== undefined) {
      this.activeSessionKey = params.sessionKey;
    }

    const modelArg = resolveClaudeModelArg(params.model || this.config.model);
    const options: Options = {
      model: modelArg,
      tools: [],
      mcpServers: {
        [SDK_MCP_SERVER_NAME]: params.mcpServer,
      },
      allowedTools: [`${SDK_MCP_TOOL_PREFIX}*`],
      settingSources: [],
      strictMcpConfig: true,
      env: claudeCodeEnv(params.maxTokens),
    };

    if (this.activeSessionId) {
      options.resume = this.activeSessionId;
    }
    if (params.systemPrompt) {
      options.systemPrompt = params.systemPrompt;
    }
    if (this.config.effort) {
      options.effort = this.config.effort;
    }
    if (params.disableThinking) {
      options.thinking = { type: "disabled" };
    }
    if (this.config.pathToClaudeCodeExecutable) {
      options.pathToClaudeCodeExecutable = this.config.pathToClaudeCodeExecutable;
    }

    const { abortController, detach } = bindAbortSignal(params.signal);
    options.abortController = abortController;

    try {
      const sdkPrompt = toSdkPrompt(params.userContent);
      const q = query({ prompt: sdkPrompt, options });

      for await (const msg of q) {
        if ("session_id" in msg && typeof msg.session_id === "string" && msg.session_id) {
          this.activeSessionId = msg.session_id;
        }

        if (msg.type === "assistant") {
          const messageId = msg.message?.id ?? "";
          const content = msg.message?.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === "thinking") {
                const thinkingText = (block as { thinking?: unknown }).thinking;
                if (typeof thinkingText === "string" && thinkingText.length > 0) {
                  yield { type: "thinking", messageId, text: thinkingText };
                }
              } else if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
                yield { type: "text", messageId, text: block.text };
              } else if (block.type === "tool_use") {
                yield {
                  type: "tool_call",
                  messageId,
                  toolCall: {
                    id: block.id,
                    type: "function",
                    function: {
                      name: stripSdkMcpPrefix(block.name),
                      arguments: JSON.stringify(block.input ?? {}),
                    },
                  },
                };
              }
            }
          }

          const msgUsage = msg.message?.usage;
          if (msgUsage) {
            yield {
              type: "assistant_usage",
              messageId,
              usage: {
                inputTokens: msgUsage.input_tokens ?? undefined,
                outputTokens: msgUsage.output_tokens ?? undefined,
                cacheCreationTokens: msgUsage.cache_creation_input_tokens ?? undefined,
                cacheReadTokens: msgUsage.cache_read_input_tokens ?? undefined,
              },
            };
          }

          if (msg.error) {
            yield {
              type: "error",
              error: `[claude-agent-sdk] assistant error: ${msg.error}`,
            };
          }
        } else if (msg.type === "user") {
          yield { type: "turn_boundary" };
        } else if (msg.type === "result") {
          const stopReason = "stop_reason" in msg && typeof msg.stop_reason === "string" ? msg.stop_reason : undefined;
          const resultError =
            msg.is_error && "errors" in msg && Array.isArray(msg.errors) && msg.errors.length > 0
              ? msg.errors.join("; ")
              : msg.is_error
                ? msg.subtype
                : undefined;

          yield {
            type: "session_done",
            sessionId: msg.session_id,
            finishReason: mapStopReason(msg.subtype === "success" ? (stopReason ?? "end_turn") : msg.subtype),
            numTurns: msg.num_turns ?? 1,
            costUsd: msg.total_cost_usd,
            usage: {
              promptTokens: msg.usage?.input_tokens ?? 0,
              completionTokens: msg.usage?.output_tokens ?? 0,
              cachedTokens:
                (msg.usage?.cache_read_input_tokens ?? 0) > 0 ? msg.usage?.cache_read_input_tokens : undefined,
              cacheCreationTokens: msg.usage?.cache_creation_input_tokens ?? 0,
            },
            error: resultError,
          };
          break;
        }
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      getOpsLogger().error("stream", "claude-agent-sdk session query failed", {
        provider: this.providerType,
        model: modelArg,
        error: err.message,
        stack: err.stack,
      });
      yield {
        type: "error",
        error: `[claude-agent-sdk] ${err.message}`,
      };
    } finally {
      detach();
    }
  }

  /**
   * side_call / vision_analyze / 単発 chat 向けのステートレス 1 ターン呼び出し。
   */
  protected async *doStatelessChat(params: ChatParams): AsyncGenerator<ChatChunk> {
    const { systemPrompt, prompt } = extractStatelessPrompt(params.messages);
    const modelArg = resolveClaudeModelArg(params.model || this.config.model);

    const options: Options = {
      model: modelArg,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      maxTurns: 1,
      env: claudeCodeEnv(params.maxTokens),
    };

    if (this.config.effort) {
      options.effort = this.config.effort;
    }
    if (params.disableThinking) {
      options.thinking = { type: "disabled" };
    }
    if (systemPrompt) {
      options.systemPrompt = systemPrompt;
    }
    if (this.config.pathToClaudeCodeExecutable) {
      options.pathToClaudeCodeExecutable = this.config.pathToClaudeCodeExecutable;
    }

    const { abortController, detach } = bindAbortSignal(params.signal);
    options.abortController = abortController;

    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    let cacheCreationTokens = 0;
    let finishReason: string | undefined;

    try {
      const q = query({ prompt, options });

      for await (const msg of q) {
        for await (const chunk of this.convertAssistantChunk(msg)) {
          yield chunk;
        }

        if (msg.type === "result") {
          if (msg.usage) {
            promptTokens = msg.usage.input_tokens ?? 0;
            completionTokens = msg.usage.output_tokens ?? 0;
            cachedTokens = msg.usage.cache_read_input_tokens ?? 0;
            cacheCreationTokens = msg.usage.cache_creation_input_tokens ?? 0;
          }
          if (msg.subtype === "success" || msg.subtype === "error_max_turns") {
            finishReason = ("stop_reason" in msg ? msg.stop_reason : undefined) ?? undefined;
          } else {
            finishReason = msg.subtype;
          }
          break;
        }
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      getOpsLogger().error("stream", "claude-agent-sdk query failed", {
        provider: this.providerType,
        model: modelArg,
        error: err.message,
        stack: err.stack,
      });
      yield {
        type: "error",
        error: `[claude-agent-sdk] ${err.message}`,
      };
      return;
    } finally {
      detach();
    }

    yield {
      type: "done",
      finishReason: mapStopReason(finishReason),
      usage: {
        promptTokens,
        completionTokens,
        cachedTokens: cachedTokens > 0 ? cachedTokens : undefined,
        cacheCreationTokens,
      },
    };
  }

  private async *convertAssistantChunk(msg: SDKMessage): AsyncGenerator<ChatChunk> {
    if (msg.type !== "assistant") return;
    const content = msg.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === "thinking") {
          const thinkingText = (block as { thinking?: unknown }).thinking;
          if (typeof thinkingText === "string" && thinkingText.length > 0) {
            yield { type: "thinking", text: thinkingText };
          }
        } else if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          yield { type: "text", text: block.text };
        }
      }
    }
    if (msg.error) {
      yield {
        type: "error",
        error: `[claude-agent-sdk] assistant error: ${msg.error}`,
      };
    }
  }
}

// ── 内部ヘルパー ─────────────────────────────────────────

type SdkContentBlock = Exclude<SDKUserMessage["message"]["content"], string>[number];

function bindAbortSignal(signal?: AbortSignal): { abortController: AbortController; detach: () => void } {
  const abortController = new AbortController();
  if (!signal) return { abortController, detach: () => {} };
  if (signal.aborted) {
    abortController.abort();
    return { abortController, detach: () => {} };
  }
  const relayAbort = (): void => abortController.abort();
  signal.addEventListener("abort", relayAbort, { once: true });
  return {
    abortController,
    detach: () => signal.removeEventListener("abort", relayAbort),
  };
}

async function* singleUserMessageStream(
  content: Exclude<SDKUserMessage["message"]["content"], string>,
): AsyncGenerator<SDKUserMessage> {
  yield {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
  };
}

function contentPartsToSdkBlocks(parts: readonly ContentPart[]): SdkContentBlock[] {
  const blocks: SdkContentBlock[] = [];
  for (const p of parts) {
    if (p.type === "text" && p.text) {
      const last = blocks[blocks.length - 1];
      if (last && last.type === "text") {
        last.text += `\n\n${p.text}`;
      } else {
        blocks.push({ type: "text", text: p.text });
      }
    } else if (p.type === "image_url" && p.image_url?.url) {
      const match = p.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: match[1] as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
            data: match[2],
          },
        });
      }
    }
  }
  return blocks;
}

function toSdkPrompt(userContent: string | ContentPart[]): string | AsyncIterable<SDKUserMessage> {
  if (typeof userContent === "string") return userContent;
  const blocks = contentPartsToSdkBlocks(userContent);
  return blocks.some((b) => b.type === "image")
    ? singleUserMessageStream(blocks)
    : blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n\n");
}

function extractStatelessPrompt(messages: Message[]): {
  systemPrompt: string;
  prompt: string | AsyncIterable<SDKUserMessage>;
} {
  const systemParts: string[] = [];
  const nonSystem = messages.filter((m) => {
    if (m.role !== "system") return true;
    const text =
      typeof m.content === "string"
        ? m.content
        : (m.content ?? [])
            .filter((p) => p.type === "text")
            .map((p) => p.text ?? "")
            .join("");
    if (text) systemParts.push(text);
    return false;
  });

  if (nonSystem.length === 1 && nonSystem[0].role === "user") {
    return {
      systemPrompt: systemParts.join("\n\n"),
      prompt: toSdkPrompt(nonSystem[0].content ?? ""),
    };
  }

  const blocks: SdkContentBlock[] = [];
  let hasImages = false;
  for (const m of nonSystem) {
    const parts = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : (m.content ?? []);
    const converted = contentPartsToSdkBlocks(parts);
    if (converted.some((b) => b.type === "image")) hasImages = true;
    const prefix = m.role === "assistant" ? "Assistant: " : "";
    for (const block of converted) {
      if (block.type === "text") {
        const last = blocks[blocks.length - 1];
        const text = prefix && last === undefined ? `${prefix}${block.text}` : block.text;
        if (last && last.type === "text") last.text += `\n\n${text}`;
        else blocks.push({ type: "text", text });
      } else {
        blocks.push(block);
      }
    }
  }

  return {
    systemPrompt: systemParts.join("\n\n"),
    prompt: hasImages
      ? singleUserMessageStream(blocks)
      : blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n\n"),
  };
}

/**
 * モデル ID (claude-opus-4-7 等) か alias (opus/sonnet/haiku) のどちらでも
 * SDK に渡せる形に正規化する。 alias 解決ロジックは claude-cli プロバイダと同一。
 */
function resolveClaudeModelArg(modelInput: string): string {
  const trimmed = modelInput.trim();
  const entry = CLAUDE_MODELS.find((m) => m.id === trimmed);
  if (entry?.cliAlias) return entry.cliAlias;
  return trimmed;
}

function mapStopReason(reason: string | undefined): string {
  switch (reason) {
    case "end_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "stop_sequence":
      return "stop";
    default:
      return reason ?? "stop";
  }
}
