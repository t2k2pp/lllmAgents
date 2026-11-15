/**
 * AgentLoop から ClaudeAgentSdkProvider.runSdkSession() を駆動するためのセッションランナー。
 *
 * - lllmAgents 側の権限チェック / hook / spinner / 出力フィルタを保ったまま、
 *   ツール往復と画像授受を SDK ネイティブセッションとして完結させる
 * - サブターンごとの thinking / text / tool_call / tool_result / usage を収集し、
 *   呼び出し元で MessageHistory と llmLogger へ時系列どおり記録できるように返す
 */

import type { ContentPart, Message, ToolCall } from "../providers/base-provider.js";
import type { ClaudeAgentSdkProvider, SdkSessionEvent, SdkSubTurnUsage } from "../providers/claude-agent-sdk.js";
import { buildLllmAgentsMcpServer } from "../tools/sdk-mcp-bridge.js";
import type { ToolExecutor } from "../tools/tool-executor.js";
import type { ToolHandler, ToolResult } from "../tools/tool-registry.js";
import type { RequestSource } from "../security/permission-manager.js";

export interface ExecutedSdkToolRecord {
  toolCall: ToolCall;
  result: ToolResult;
  outputForModel: string;
  durationMs: number;
}

export interface RecordedSdkSubTurn {
  messageId: string;
  thinking: string;
  text: string;
  toolCalls: ToolCall[];
  toolResults: ExecutedSdkToolRecord[];
  usage?: SdkSubTurnUsage;
  tokensIn?: number;
  tokensOut?: number;
  tokensCached?: number;
}

export interface ManagedSdkSessionOutcome {
  subTurns: RecordedSdkSubTurn[];
  finishReason: string;
  numTurns: number;
  costUsd?: number;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    cacheCreationTokens?: number;
  };
  calledResponseComplete: boolean;
  responseCompleteSummary: string;
  responseCompleteForce: boolean;
  error?: string;
}

export interface ManagedSdkToolOutput {
  result: ToolResult;
  outputForModel: string;
}

export interface RunManagedSdkSessionParams {
  provider: ClaudeAgentSdkProvider;
  model: string;
  messages: readonly Message[];
  handlers: readonly ToolHandler[];
  toolExecutor: ToolExecutor;
  source: RequestSource;
  sessionKey: string;
  resetSession: boolean;
  maxTokens?: number;
  disableThinking?: boolean;
  signal?: AbortSignal;
  isAborted: () => boolean;
  waitUntilRunning: () => Promise<boolean>;
  executeToolCall: (toolCall: ToolCall) => Promise<ManagedSdkToolOutput>;
  onThinking?: (text: string) => void;
  onText?: (text: string) => void;
  onBeforeToolCall?: () => void;
}

/**
 * AgentLoop の現在履歴から、SDK へ渡す systemPrompt と直近未応答 user 入力のみを抽出する。
 * 過去の assistant / tool 往復は SDK の session_id + resume が保持するため送信しない。
 */
export function extractSdkTurnInput(messages: readonly Message[]): {
  systemPrompt: string;
  userContent: string | ContentPart[];
} {
  const systemParts: string[] = [];
  let lastAssistantIdx = -1;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "system") {
      const txt =
        typeof m.content === "string"
          ? m.content
          : (m.content ?? [])
              .filter((p) => p.type === "text")
              .map((p) => p.text ?? "")
              .join("");
      if (txt) systemParts.push(txt);
    } else if (m.role === "assistant") {
      lastAssistantIdx = i;
    }
  }

  const pendingUsers = messages.slice(lastAssistantIdx + 1).filter((m) => m.role === "user");
  if (pendingUsers.length === 0) {
    return { systemPrompt: systemParts.join("\n\n"), userContent: "" };
  }
  if (pendingUsers.length === 1) {
    return {
      systemPrompt: systemParts.join("\n\n"),
      userContent: pendingUsers[0].content ?? "",
    };
  }

  const mergedParts: ContentPart[] = [];
  let hasImage = false;
  for (const m of pendingUsers) {
    if (typeof m.content === "string") {
      if (m.content) mergedParts.push({ type: "text", text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === "image_url") hasImage = true;
        mergedParts.push(part);
      }
    }
  }

  if (!hasImage) {
    const joined = mergedParts
      .filter((p) => p.type === "text" && p.text)
      .map((p) => p.text!)
      .join("\n\n");
    return { systemPrompt: systemParts.join("\n\n"), userContent: joined };
  }
  return { systemPrompt: systemParts.join("\n\n"), userContent: mergedParts };
}

/**
 * SDKResultMessage の合計トークン使用量を各サブターンへ按分する。
 * 出力を持つ全サブターンへ 1 以上を割り当て、合計が totalUsage.completionTokens と厳密一致するようにする。
 */
export function distributeSdkTokenUsage(
  subTurns: RecordedSdkSubTurn[],
  totalUsage: ManagedSdkSessionOutcome["usage"],
): void {
  if (subTurns.length === 0) return;

  const totalOut = Math.max(0, totalUsage.completionTokens ?? 0);
  const weights = subTurns.map((s) => {
    const hasOut = s.text.length > 0 || s.thinking.length > 0 || s.toolCalls.length > 0;
    if (!hasOut) return 0;
    if (s.usage?.outputTokens && s.usage.outputTokens > 1) return s.usage.outputTokens;
    return Math.max(1, Math.ceil((s.text.length + s.thinking.length + JSON.stringify(s.toolCalls).length) / 3));
  });

  const weightSum = weights.reduce((a, b) => a + b, 0);
  if (weightSum === 0 || totalOut === 0) {
    for (const s of subTurns) s.tokensOut = 0;
  } else {
    const exact = weights.map((w) => (w / weightSum) * totalOut);
    const floors = exact.map((v) => Math.floor(v));
    // 出力のあるサブターンが 0 トークンにならないよう下支え (agent_runner 側の重複推定防止)
    if (totalOut >= weights.filter((w) => w > 0).length) {
      for (let i = 0; i < floors.length; i++) {
        if (weights[i] > 0 && floors[i] === 0) floors[i] = 1;
      }
    }
    let diff = totalOut - floors.reduce((a, b) => a + b, 0);
    if (diff > 0) {
      const order = exact
        .map((v, idx) => ({ idx, rem: v - floors[idx] }))
        .filter((x) => weights[x.idx] > 0)
        .sort((a, b) => b.rem - a.rem);
      for (let i = 0; i < diff && order.length > 0; i++) {
        floors[order[i % order.length].idx] += 1;
      }
    } else if (diff < 0) {
      const order = floors
        .map((v, idx) => ({ idx, v }))
        .filter((x) => x.v > 1)
        .sort((a, b) => b.v - a.v);
      for (let i = 0; i < -diff && order.length > 0; i++) {
        const target = order[i % order.length];
        if (floors[target.idx] > 1) floors[target.idx] -= 1;
      }
    }
    for (let i = 0; i < subTurns.length; i++) {
      subTurns[i].tokensOut = floors[i];
    }
  }

  const totalIn = (totalUsage.promptTokens ?? 0) + (totalUsage.cacheCreationTokens ?? 0);
  const totalCached = totalUsage.cachedTokens ?? 0;

  let sumIn = 0;
  let sumCached = 0;
  for (const s of subTurns) {
    const inVal = (s.usage?.inputTokens ?? 0) + (s.usage?.cacheCreationTokens ?? 0);
    const cachedVal = s.usage?.cacheReadTokens ?? 0;
    s.tokensIn = inVal;
    s.tokensCached = cachedVal > 0 ? cachedVal : undefined;
    sumIn += inVal;
    sumCached += cachedVal;
  }

  const last = subTurns[subTurns.length - 1];
  const remIn = totalIn - sumIn;
  if (remIn > 0) {
    last.tokensIn = (last.tokensIn ?? 0) + remIn;
  }
  const remCached = totalCached - sumCached;
  if (remCached > 0) {
    last.tokensCached = (last.tokensCached ?? 0) + remCached;
  }
}

export async function runManagedSdkSession(params: RunManagedSdkSessionParams): Promise<ManagedSdkSessionOutcome> {
  const { systemPrompt, userContent } = extractSdkTurnInput(params.messages);
  const subTurns: RecordedSdkSubTurn[] = [];
  const pendingToolUses: ToolCall[] = [];
  let forceNewTurn = false;

  let calledResponseComplete = false;
  let responseCompleteSummary = "";
  let responseCompleteForce = false;

  const ensureSubTurn = (messageId: string): RecordedSdkSubTurn => {
    const last = subTurns[subTurns.length - 1];
    if (!forceNewTurn && last && (!messageId || !last.messageId || last.messageId === messageId)) {
      if (messageId && !last.messageId) last.messageId = messageId;
      return last;
    }
    forceNewTurn = false;
    const created: RecordedSdkSubTurn = {
      messageId,
      thinking: "",
      text: "",
      toolCalls: [],
      toolResults: [],
    };
    subTurns.push(created);
    return created;
  };

  const mcpServer = buildLllmAgentsMcpServer(params.handlers, params.toolExecutor, params.source, {
    executeTool: async (syntheticCall: ToolCall): Promise<ToolResult> => {
      if (!(await params.waitUntilRunning()) || params.isAborted()) {
        return { success: false, output: "", error: "Aborted" };
      }

      const matchedIdx = pendingToolUses.findIndex((tc) => tc.function.name === syntheticCall.function.name);
      const realCall: ToolCall = matchedIdx >= 0 ? pendingToolUses.splice(matchedIdx, 1)[0] : syntheticCall;

      const t0 = Date.now();
      const { result, outputForModel } = await params.executeToolCall(realCall);
      const durationMs = Date.now() - t0;

      const currentTurn = ensureSubTurn("");
      currentTurn.toolResults.push({
        toolCall: realCall,
        result,
        outputForModel,
        durationMs,
      });

      if (realCall.function.name === "response_complete" && result.success) {
        calledResponseComplete = true;
        try {
          const parsed = JSON.parse(realCall.function.arguments ?? "{}") as {
            summary?: unknown;
            force?: unknown;
          };
          if (typeof parsed.summary === "string") responseCompleteSummary = parsed.summary;
          if (typeof parsed.force === "boolean") responseCompleteForce = parsed.force;
        } catch {
          /* ignore malformed args */
        }
      }

      return result.success ? { ...result, output: outputForModel } : { ...result, error: outputForModel };
    },
  });

  let finishReason = "stop";
  let numTurns = 1;
  let costUsd: number | undefined;
  let finalUsage: ManagedSdkSessionOutcome["usage"] = {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
  };
  let errorMessage: string | undefined;

  const events: AsyncGenerator<SdkSessionEvent> = params.provider.runSdkSession({
    model: params.model,
    systemPrompt: systemPrompt || undefined,
    userContent,
    mcpServer,
    sessionKey: params.sessionKey,
    resetSession: params.resetSession,
    maxTokens: params.maxTokens,
    disableThinking: params.disableThinking,
    signal: params.signal,
  });

  for await (const event of events) {
    if (params.isAborted()) break;

    switch (event.type) {
      case "thinking": {
        const turn = ensureSubTurn(event.messageId);
        turn.thinking += event.text;
        params.onThinking?.(event.text);
        break;
      }
      case "text": {
        const turn = ensureSubTurn(event.messageId);
        turn.text += event.text;
        params.onText?.(event.text);
        break;
      }
      case "tool_call": {
        params.onBeforeToolCall?.();
        const turn = ensureSubTurn(event.messageId);
        turn.toolCalls.push(event.toolCall);
        pendingToolUses.push(event.toolCall);
        break;
      }
      case "assistant_usage": {
        const turn = ensureSubTurn(event.messageId);
        turn.usage = event.usage;
        break;
      }
      case "turn_boundary": {
        forceNewTurn = true;
        break;
      }
      case "error": {
        errorMessage = event.error;
        break;
      }
      case "session_done": {
        finishReason = event.finishReason;
        numTurns = event.numTurns;
        costUsd = event.costUsd;
        finalUsage = event.usage;
        if (event.error && !errorMessage) errorMessage = event.error;
        break;
      }
    }
  }

  distributeSdkTokenUsage(subTurns, finalUsage);

  return {
    subTurns,
    finishReason,
    numTurns,
    costUsd,
    usage: finalUsage,
    calledResponseComplete,
    responseCompleteSummary,
    responseCompleteForce,
    error: errorMessage,
  };
}
