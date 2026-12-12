import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatEndOfTaskReceipt,
  handleRouteSlashCommand,
  type RouterControlState
} from "../src/commands.js";
import {
  computeCallCosts,
  evaluateSwitchEconomics,
  getModelConfig,
  isPrefixCacheWarm,
  normalizeUsagePayload
} from "../src/economics.js";
import { createDecisionEngine } from "../src/engines/index.js";
import {
  classifyStatusCode,
  loadProviderKeyPools,
  ProviderErrorGuard,
  type ErrorSwitchEvent
} from "../src/errors.js";
import { loadAndValidatePolicyFile } from "../src/policy-loader.js";
import { applyPolicy } from "../src/policy.js";
import { evaluateStepDown, SessionSignalTracker } from "../src/signals.js";
import {
  SubtaskRouter,
  type SubtaskContextFile,
  type SubtaskExecutor,
  type SubtaskExecutorPayload,
  type SubtaskExecutorResponse
} from "../src/subtask.js";
import {
  compactEngineInputForTrace,
  TraceLogger,
  type DecisionTraceRecord,
  type TaskOutcome
} from "../src/traces.js";
import type {
  DecisionEngine,
  EngineInput,
  EngineSuggestion,
  ModelConfig,
  PolicyConfig,
  PolicyDecision,
  ReasoningEffort,
  Tier
} from "../src/types.js";

export interface PiModelDescriptor {
  id: string;
  provider?: string;
  name?: string;
  [key: string]: unknown;
}

export interface PiModelRegistry {
  find?(providerOrPredicate: string | ((model: PiModelDescriptor) => boolean), modelId?: string): PiModelDescriptor | undefined;
  getAll?(): PiModelDescriptor[];
}

export interface PiExtensionUI {
  notify?(message: string, level?: "info" | "warning" | "error"): void;
}

export interface PiExtensionContext {
  sessionId?: string;
  ui?: PiExtensionUI;
  modelRegistry?: PiModelRegistry;
  getContextTokens?(): number;
  compact?(): Promise<void> | void;
}

export interface PiCommandSpec {
  description: string;
  handler: (args: string, ctx?: PiExtensionContext) => Promise<string | void> | string | void;
}

export interface PiToolSpec<TParams = Record<string, unknown>> {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: TParams,
    ctx?: PiExtensionContext
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    details?: Record<string, unknown>;
  }>;
}

export interface PiEventBus {
  on(channel: string, handler: (data: unknown) => void): (() => void) | void;
  emit(channel: string, data: unknown): void;
}

/**
 * Structural interface matching `@earendil-works/pi-coding-agent` ExtensionAPI.
 */
export interface PiExtensionAPI {
  on(
    event: string,
    listener: (event: Record<string, unknown>, ctx?: PiExtensionContext) => Promise<unknown> | unknown
  ): void;
  registerCommand(name: string, spec: PiCommandSpec): void;
  registerTool<TParams = Record<string, unknown>>(tool: PiToolSpec<TParams>): void;
  setModel?(model: PiModelDescriptor): Promise<boolean> | boolean;
  setThinkingLevel?(level: ReasoningEffort | string): void;
  events?: PiEventBus;
}

export interface CopperlineRouterOptions {
  policyPath?: string;
  envFilePath?: string;
  tracesDir?: string;
  sessionId?: string;
  engineKind?: string;
  engine?: DecisionEngine;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  tier2MinIntervalMs?: number;
  subtaskExecutor?: SubtaskExecutor;
}

export interface CopperlineRouterController {
  readonly policy: PolicyConfig;
  readonly engine: DecisionEngine;
  readonly traceLogger: TraceLogger;
  readonly signalTracker: SessionSignalTracker;
  readonly errorGuard: ProviderErrorGuard;
  readonly subtaskRouter: SubtaskRouter;
  getState(): RouterControlState;
  getLastReceipt(): string | null;
}

const PATH_TOKEN_RE = /\b(?:payments|auth|src|extensions|docs|tests|eval|interim)\/[A-Za-z0-9._/-]+/g;

function extractPathsFromText(text: string): string[] {
  const matches = text.match(PATH_TOKEN_RE);
  return matches ? Array.from(new Set(matches)) : [];
}

function getRequiredFloorForPaths(policy: PolicyConfig, touchedPaths: readonly string[]): Tier {
  let floor: Tier = 1;
  for (const fp of touchedPaths) {
    for (const rule of policy.sensitive_paths) {
      const prefix = rule.pattern.replace("/**", "");
      if ((fp === prefix || fp.startsWith(`${prefix}/`)) && rule.min_tier > floor) {
        floor = rule.min_tier;
      }
    }
  }
  return floor;
}

function resolvePiModelDescriptor(
  ctx: PiExtensionContext | undefined,
  modelConfig: ModelConfig
): PiModelDescriptor {
  const registry = ctx?.modelRegistry;
  if (registry) {
    if (typeof registry.find === "function" && registry.find.length >= 2) {
      const exact = registry.find(modelConfig.provider, modelConfig.model_id);
      if (exact) {
        return exact;
      }
      if (modelConfig.model_id.includes("/")) {
        const bareId = modelConfig.model_id.slice(modelConfig.model_id.indexOf("/") + 1);
        const byBare = registry.find(modelConfig.provider, bareId);
        if (byBare) {
          return byBare;
        }
      }
    }
    if (typeof registry.getAll === "function") {
      const all = registry.getAll();
      const matched = all.find((m) => {
        const id = String(m.id ?? "");
        const prov = String(m.provider ?? "");
        return (
          id === modelConfig.model_id ||
          `${prov}/${id}` === `${modelConfig.provider}/${modelConfig.model_id}` ||
          `${prov}/${id}` === modelConfig.model_id
        );
      });
      if (matched) {
        return matched;
      }
    }
    if (typeof registry.find === "function" && registry.find.length === 1) {
      const found = registry.find((m) => {
        const id = String(m.id ?? "");
        const prov = String(m.provider ?? "");
        return (
          id === modelConfig.model_id ||
          `${prov}/${id}` === `${modelConfig.provider}/${modelConfig.model_id}` ||
          `${prov}/${id}` === modelConfig.model_id
        );
      });
      if (found) {
        return found;
      }
    }
  }
  return {
    provider: modelConfig.provider,
    id: modelConfig.model_id
  };
}

/**
 * Default isolated HTTP executor for Level 2 sub-tasks using .env free-tier keys
 * and ProviderErrorGuard backoff/key-rotation without carrying parent chat history.
 */
function createLiveSubtaskExecutor(params: {
  policy: PolicyConfig;
  errorGuard: ProviderErrorGuard;
  sleepMs: (ms: number) => Promise<void>;
}): SubtaskExecutor {
  return async (payload: SubtaskExecutorPayload): Promise<SubtaskExecutorResponse> => {
    let activeTier = payload.tier;
    const requiredFloor: Tier = payload.tier;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const modelCfg = getModelConfig(params.policy, activeTier);
      const keySlot = params.errorGuard.getActiveKeySlot(modelCfg.provider);
      if (!keySlot) {
        throw new Error(
          `Missing free-tier API key in .env for provider "${modelCfg.provider}" (required for sub-task ${payload.subtaskId})`
        );
      }

      let res: Response;
      if (modelCfg.provider === "google") {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          modelCfg.model_id
        )}:generateContent?key=${encodeURIComponent(keySlot.apiKey)}`;
        res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: payload.writtenSpec }] }]
          })
        });
      } else {
        res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${keySlot.apiKey}`
          },
          body: JSON.stringify({
            model: modelCfg.model_id,
            messages: [{ role: "user", content: payload.writtenSpec }]
          })
        });
      }

      if (res.ok) {
        const body = (await res.json()) as Record<string, unknown>;
        if (modelCfg.provider === "google") {
          const candidates = Array.isArray(body.candidates) ? body.candidates : [];
          const first = (candidates[0] ?? {}) as Record<string, unknown>;
          const content = (first.content ?? {}) as Record<string, unknown>;
          const parts = Array.isArray(content.parts) ? content.parts : [];
          const text = parts
            .map((p) => (p && typeof p === "object" ? String((p as Record<string, unknown>).text ?? "") : ""))
            .join("");
          return { outputText: text, rawUsage: body };
        }
        const choices = Array.isArray(body.choices) ? body.choices : [];
        const firstChoice = (choices[0] ?? {}) as Record<string, unknown>;
        const msg = (firstChoice.message ?? {}) as Record<string, unknown>;
        return {
          outputText: String(msg.content ?? ""),
          rawUsage: body
        };
      }

      const guardDecision = params.errorGuard.handleError({
        policy: params.policy,
        statusCode: res.status,
        attempt,
        currentTier: activeTier,
        requiredFloorTier: requiredFloor
      });

      if (!guardDecision.handled || !guardDecision.retrySameRequest) {
        const errBody = await res.text().catch(() => "");
        throw new Error(
          `Sub-task provider HTTP ${res.status} (${guardDecision.event?.action ?? "unhandled"}): ${errBody.slice(0, 200)}`
        );
      }

      activeTier = guardDecision.nextTier;
      if (guardDecision.backoffMs > 0) {
        await params.sleepMs(guardDecision.backoffMs);
      }
    }

    throw new Error(`Sub-task ${payload.subtaskId} exhausted retries`);
  };
}

interface PendingTurnDecision {
  turn: number;
  turnStartMs: number;
  engineInput: EngineInput;
  suggestion: EngineSuggestion;
  policyDecision: PolicyDecision;
  stepDownDecision: ReturnType<typeof evaluateStepDown> | null;
  economics: ReturnType<typeof evaluateSwitchEconomics>;
  chosenTier: Tier;
  effort: ReasoningEffort;
  switched: boolean;
  thinkingBlocksDropped: boolean;
}

function extractRetryAfterSec(errCandidate: unknown): number | undefined {
  if (!errCandidate || typeof errCandidate !== "object") {
    return undefined;
  }
  const msg =
    typeof (errCandidate as Record<string, unknown>).message === "string"
      ? ((errCandidate as Record<string, unknown>).message as string)
      : JSON.stringify(errCandidate);
  const match =
    msg.match(/retryDelay["'\\:\s]+(\d+(?:\.\d+)?)s/i) ??
    msg.match(/retry in\s+(\d+(?:\.\d+)?)s/i) ??
    msg.match(/retry[-_ ]after["'\\:\s]+(\d+(?:\.\d+)?)/i);
  if (!match) {
    return undefined;
  }
  const sec = Number(match[1]);
  if (!Number.isFinite(sec) || sec <= 0 || sec > 65) {
    return undefined;
  }
  return sec;
}

/**
 * Gemini rejects cross-provider assistant toolCall history lacking Google thought_signature.
 * When targeting Google, flatten non-Google toolCall + matching toolResult messages into plain text
 * while leaving same-provider history (and warm-cache OpenRouter calls) byte-identical.
 */
export function sanitizeCrossProviderHistoryForGoogle(
  messages: readonly unknown[],
  targetProvider: string,
  targetModelId: string
): unknown[] | undefined {
  if (targetProvider !== "google") {
    return undefined;
  }

  const convertedToolCallIds = new Set<string>();
  let mutated = false;
  const result: unknown[] = [];

  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== "object") {
      result.push(rawMsg);
      continue;
    }
    const msg = rawMsg as Record<string, unknown>;

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const sameModel = msg.provider === targetProvider && msg.model === targetModelId;
      const hasIncompatibleToolCall = msg.content.some((block) => {
        if (!block || typeof block !== "object") return false;
        const b = block as Record<string, unknown>;
        return b.type === "toolCall" && (!sameModel || typeof b.thoughtSignature !== "string");
      });

      if (!hasIncompatibleToolCall) {
        result.push(rawMsg);
        continue;
      }

      mutated = true;
      const lines: string[] = [];
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          lines.push(b.text.trim());
        } else if (b.type === "toolCall") {
          if (typeof b.id === "string") {
            convertedToolCallIds.add(b.id);
          }
          const argsText = JSON.stringify(b.arguments ?? {});
          lines.push(`[Prior tool call (${String(msg.model ?? msg.provider ?? "prior")}): ${String(b.name)}(${argsText})]`);
        }
        // Drop incompatible non-Google thinking blocks on cross-model handoff.
      }
      result.push({
        ...msg,
        content: [{ type: "text", text: lines.join("\n") || "[Prior assistant turn]" }]
      });
      continue;
    }

    if (
      msg.role === "toolResult" &&
      typeof msg.toolCallId === "string" &&
      convertedToolCallIds.has(msg.toolCallId)
    ) {
      mutated = true;
      const contentArr = Array.isArray(msg.content) ? msg.content : [];
      const textOut = contentArr
        .map((c) => (c && typeof c === "object" && (c as Record<string, unknown>).type === "text" ? String((c as Record<string, unknown>).text ?? "") : ""))
        .filter(Boolean)
        .join("\n")
        .slice(0, 6000);
      result.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `[Tool result (${String(msg.toolName ?? "tool")}${msg.isError ? ", error" : ""}]:\n${textOut || "(no text output)"}`
          }
        ],
        timestamp: typeof msg.timestamp === "number" ? msg.timestamp : Date.now()
      });
      continue;
    }

    result.push(rawMsg);
  }

  return mutated ? result : undefined;
}

/**
 * Creates and wires the Copperline Pi Model Router onto a Pi ExtensionAPI instance.
 */
export function createCopperlineRouterExtension(
  pi: PiExtensionAPI,
  options: CopperlineRouterOptions = {}
): CopperlineRouterController {
  // 1. Fail-closed startup validation of policy.yaml
  const policy = loadAndValidatePolicyFile(options.policyPath);
  const engine = options.engine ?? createDecisionEngine(options.engineKind);
  const nowMs = options.nowMs ?? (() => Date.now());
  const sleepMs =
    options.sleepMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const initialSessionId =
    options.sessionId ?? `session-${new Date(nowMs()).toISOString().replace(/[:.]/g, "-")}`;
  const traceLogger = new TraceLogger(initialSessionId, options.tracesDir);
  const signalTracker = new SessionSignalTracker();
  const errorGuard = new ProviderErrorGuard(loadProviderKeyPools(options.envFilePath));

  const subtaskExecutor =
    options.subtaskExecutor ??
    createLiveSubtaskExecutor({
      policy,
      errorGuard,
      sleepMs
    });

  const subtaskRouter = new SubtaskRouter({
    policy,
    engine,
    traceLogger,
    executor: subtaskExecutor
  });

  let routingEnabled = true;
  let pinnedTier: Tier | null = null;
  let currentTier: Tier = policy.default_tier;
  let latestTaskText = "";
  let estimatedContextTokens = 1500;
  let cumulativeReferenceCostUsd = 0;
  let pendingTurn: PendingTurnDecision | null = null;
  let lastReceipt: string | null = null;
  const tier2MinIntervalMs = Math.max(0, options.tier2MinIntervalMs ?? 0);
  let lastTier2CallMs: number | null = null;
  const consecutiveErrorsByProvider: Record<string, number> = {};

  async function paceTier2IfNeeded(tier: Tier): Promise<void> {
    if (tier !== 2) {
      return;
    }
    if (tier2MinIntervalMs > 0 && lastTier2CallMs !== null) {
      const elapsed = Math.max(0, nowMs() - lastTier2CallMs);
      if (elapsed < tier2MinIntervalMs) {
        await sleepMs(tier2MinIntervalMs - elapsed);
      }
    }
    lastTier2CallMs = nowMs();
  }

  async function applyTierToPi(
    tier: Tier,
    effort: ReasoningEffort,
    ctx?: PiExtensionContext
  ): Promise<void> {
    const modelCfg = getModelConfig(policy, tier);
    if (pi.setModel) {
      const descriptor = resolvePiModelDescriptor(ctx, modelCfg);
      const ok = Boolean(await pi.setModel(descriptor));
      pi.events?.emit("copperline:setmodel", {
        turn: signalTracker.getSnapshot(nowMs()).turn,
        requestedProvider: descriptor.provider ?? modelCfg.provider,
        requestedModelId: descriptor.id ?? modelCfg.model_id,
        setModelReturnValue: ok,
        timestamp: new Date(nowMs()).toISOString()
      });
    }
    if (pi.setThinkingLevel) {
      pi.setThinkingLevel(effort);
    }
  }

  function getState(): RouterControlState {
    return {
      routingEnabled,
      pinnedTier,
      engineName: engine.name,
      currentTier
    };
  }

  // Lifecycle: session_start
  pi.on("session_start", (_event, ctx) => {
    const defaultModel = getModelConfig(policy, currentTier);
    ctx?.ui?.notify?.(
      `[Copperline Router] Active (engine=${engine.name}, default=Tier ${currentTier} ${defaultModel.model_id}, $0.00 free-tier mode)`,
      "info"
    );
  });

  // Lifecycle: before_agent_start
  // Captures user prompt intent & mentioned paths WITHOUT mutating systemPrompt or prompt prefix!
  pi.on("before_agent_start", (event) => {
    const prompt =
      typeof event.prompt === "string"
        ? event.prompt
        : typeof event.input === "string"
          ? event.input
          : typeof event.text === "string"
            ? event.text
            : "";
    if (prompt) {
      latestTaskText = prompt;
      for (const mentionedPath of extractPathsFromText(prompt)) {
        signalTracker.recordFileTouch(mentionedPath, false);
      }
      estimatedContextTokens = Math.max(estimatedContextTokens, Math.ceil(prompt.length / 4));
    }
    // Intentionally return undefined so outgoing system prompt & history prefix stay byte-identical.
  });

  // Lifecycle: context -> sanitize cross-provider toolCalls lacking Gemini thought_signature ONLY when switching to Google
  pi.on("context", (event) => {
    if (!Array.isArray(event.messages)) {
      return undefined;
    }
    const targetModel = getModelConfig(policy, currentTier);
    const sanitized = sanitizeCrossProviderHistoryForGoogle(
      event.messages,
      targetModel.provider,
      targetModel.model_id
    );
    return sanitized ? { messages: sanitized } : undefined;
  });

  // Lifecycle: session_compact / session_before_compact -> immediate cache reset
  const handleCompaction = (): void => {
    signalTracker.recordCompaction();
  };
  pi.on("session_compact", handleCompaction);
  pi.on("session_before_compact", handleCompaction);

  const pendingToolArgs = new Map<string, { toolName: string; args: Record<string, unknown> }>();

  const recordToolEvent = (
    toolNameRaw: unknown,
    argsRaw: unknown,
    exitCodeRaw: unknown,
    isErrorRaw: unknown,
    commandRaw?: unknown
  ): void => {
    const toolName = String(toolNameRaw ?? "").toLowerCase();
    const args =
      argsRaw && typeof argsRaw === "object" ? (argsRaw as Record<string, unknown>) : {};

    const candidatePath =
      typeof args.path === "string"
        ? args.path
        : typeof args.filePath === "string"
          ? args.filePath
          : typeof args.file === "string"
            ? args.file
            : "";

    if (candidatePath) {
      const isEditOrWrite =
        toolName.includes("edit") || toolName.includes("write") || toolName.includes("patch");
      signalTracker.recordFileTouch(candidatePath, isEditOrWrite);
    }

    if (toolName === "bash" || toolName.includes("shell") || toolName.includes("command")) {
      const command = typeof args.command === "string" ? args.command : String(commandRaw ?? "");
      const exitCode =
        typeof exitCodeRaw === "number" ? exitCodeRaw : isErrorRaw === true ? 1 : 0;
      signalTracker.recordCommandResult(command, exitCode);
    }
  };

  pi.on("tool_execution_start", (event) => {
    const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
    const toolName = String(event.toolName ?? "");
    const args =
      event.args && typeof event.args === "object"
        ? (event.args as Record<string, unknown>)
        : {};
    if (callId) {
      pendingToolArgs.set(callId, { toolName, args });
    }
  });

  pi.on("tool_execution_end", (event) => {
    const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
    const saved = callId ? pendingToolArgs.get(callId) : undefined;
    if (callId) {
      pendingToolArgs.delete(callId);
    }
    recordToolEvent(
      event.toolName ?? saved?.toolName,
      event.args ?? saved?.args,
      event.exitCode,
      event.isError,
      event.command
    );
  });

  pi.on("tool_result", (event) => {
    recordToolEvent(
      event.toolName ?? event.name,
      event.args ?? event.input,
      event.exitCode,
      event.isError,
      event.command
    );
  });

  // Lifecycle: turn_start -> Level 1 per-call routing decision BEFORE every LLM call
  pi.on("turn_start", async (event, ctx) => {
    const turnStartMs = nowMs();
    const snapshot = signalTracker.beginTurn(turnStartMs);
    const contextTokensFromEvent =
      typeof event.contextTokens === "number"
        ? event.contextTokens
        : typeof event.prefixTokens === "number"
          ? event.prefixTokens
          : ctx?.getContextTokens?.();
    const prefixTokens =
      typeof contextTokensFromEvent === "number" && contextTokensFromEvent > 0
        ? contextTokensFromEvent
        : estimatedContextTokens;

    const currentModel = getModelConfig(policy, currentTier);
    const cacheWarm = isPrefixCacheWarm(
      currentModel,
      snapshot.elapsedSinceLastCallSec,
      snapshot.compactionOccurred
    );

    const engineInput: EngineInput = {
      turn: snapshot.turn,
      taskText: latestTaskText,
      touchedPaths: snapshot.touchedPaths,
      prefixTokens,
      cacheWarm,
      failedTestsCount: snapshot.failedTestsCount,
      repeatedEditsCount: snapshot.repeatedEditsCount,
      stalledTurnsCount: snapshot.stalledTurnsCount,
      currentTier,
      cumulativeReferenceCostUsd
    };

    if (!routingEnabled && pinnedTier !== null) {
      const suggestion: EngineSuggestion = {
        engineName: engine.name,
        suggestedTier: pinnedTier,
        effort: pinnedTier === 2 ? "high" : "medium",
        confidence: 1,
        reason: "routing disabled (/route off)"
      };
      const policyDecision: PolicyDecision = {
        finalTier: pinnedTier,
        effort: suggestion.effort,
        ruleFired: "manual_route_off_pinned",
        overrodeEngine: false,
        reason: `Pinned to Tier ${pinnedTier} via /route off`
      };
      const economics = evaluateSwitchEconomics({
        policy,
        currentTier,
        targetTier: pinnedTier,
        prefixTokens,
        elapsedSinceLastCallSec: snapshot.elapsedSinceLastCallSec,
        compactionOccurred: snapshot.compactionOccurred,
        forcedByPolicy: true
      });
      const switched = currentTier !== pinnedTier;
      const switchLog = signalTracker.recordModelSwitch({
        policy,
        fromTier: currentTier,
        toTier: pinnedTier,
        reason: "manual_route_off_pinned",
        nowIso: new Date(nowMs()).toISOString()
      });
      currentTier = pinnedTier;
      await applyTierToPi(currentTier, policyDecision.effort, ctx);
      await paceTier2IfNeeded(currentTier);

      pendingTurn = {
        turn: snapshot.turn,
        turnStartMs,
        engineInput,
        suggestion,
        policyDecision,
        stepDownDecision: null,
        economics,
        chosenTier: currentTier,
        effort: policyDecision.effort,
        switched,
        thinkingBlocksDropped: switchLog?.thinkingBlocksDropped ?? false
      };
      return;
    }

    // 1) Decision engine runs FIRST
    const suggestion = await engine.suggest(engineInput);

    // 2) Policy guard runs AFTER engine (enforces sensitive_paths floor & signal_step_up)
    const policyDecision = applyPolicy(policy, engineInput, suggestion);
    const requiredFloorTier = getRequiredFloorForPaths(policy, snapshot.touchedPaths);
    const costCeilingReached =
      cumulativeReferenceCostUsd >= policy.limits.max_reference_cost_usd_per_task &&
      requiredFloorTier === 1;
    const stepUpSignalActive =
      !costCeilingReached &&
      ((policy.rules.step_up.on_failed_tests && snapshot.failedTestsCount > 0) ||
        snapshot.repeatedEditsCount >= policy.rules.step_up.on_repeated_file_edits ||
        snapshot.stalledTurnsCount >= policy.rules.step_up.on_stalled_turns);
    const floorActive = requiredFloorTier > 1 && policyDecision.finalTier <= requiredFloorTier;
    const forcedByPolicy =
      policyDecision.overrodeEngine || floorActive || stepUpSignalActive || costCeilingReached;
    const effectiveEffort: ReasoningEffort =
      stepUpSignalActive && policyDecision.finalTier === 2 ? "high" : policyDecision.effort;

    // 3) Step-down guard checks 2 clean turns + cold cache requirement
    const stepDownDecision = evaluateStepDown({
      policy,
      currentTier,
      proposedTier: policyDecision.finalTier,
      requiredFloorTier,
      cleanTurnsStreak: snapshot.cleanTurnsStreak,
      cacheWarm
    });

    // 4) Switch-cost economics compares stay vs. switch reference cost
    const economics = evaluateSwitchEconomics({
      policy,
      currentTier,
      targetTier: stepDownDecision.effectiveTier,
      prefixTokens,
      elapsedSinceLastCallSec: snapshot.elapsedSinceLastCallSec,
      compactionOccurred: snapshot.compactionOccurred,
      forcedByPolicy
    });

    const chosenTier = economics.effectiveTier;
    const switched = chosenTier !== currentTier;
    const switchLog = signalTracker.recordModelSwitch({
      policy,
      fromTier: currentTier,
      toTier: chosenTier,
      reason: economics.blockedReason ?? stepDownDecision.ruleFired ?? policyDecision.ruleFired,
      nowIso: new Date(nowMs()).toISOString()
    });

    currentTier = chosenTier;
    await applyTierToPi(chosenTier, effectiveEffort, ctx);
    await paceTier2IfNeeded(chosenTier);

    pendingTurn = {
      turn: snapshot.turn,
      turnStartMs,
      engineInput,
      suggestion,
      policyDecision,
      stepDownDecision,
      economics,
      chosenTier,
      effort: effectiveEffort,
      switched,
      thinkingBlocksDropped: switchLog?.thinkingBlocksDropped ?? false
    };
  });

  // Lifecycle: turn_end -> audit actual normalized usage, handle 413/429/503 errors, append JSONL trace
  pi.on("turn_end", async (event, ctx) => {
    const activeTurn = pendingTurn;
    pendingTurn = null;

    const msgObj =
      event.message && typeof event.message === "object"
        ? (event.message as Record<string, unknown>)
        : undefined;
    const respObj =
      event.response && typeof event.response === "object"
        ? (event.response as Record<string, unknown>)
        : undefined;

    const rawUsage =
      event.usage ??
      event.usageMetadata ??
      msgObj?.usage ??
      msgObj?.usageMetadata ??
      respObj?.usage ??
      respObj?.usageMetadata ??
      respObj;

    const hasUsage = Boolean(rawUsage && typeof rawUsage === "object");
    const normalizedUsage = hasUsage ? normalizeUsagePayload(rawUsage) : null;

    if (normalizedUsage && normalizedUsage.totalInputTokens > 0) {
      estimatedContextTokens = normalizedUsage.totalInputTokens + normalizedUsage.outputTokens;
    }

    const endTimeMs = nowMs();
    const tierUsed = activeTurn?.chosenTier ?? currentTier;
    const costs = normalizedUsage
      ? computeCallCosts(policy, tierUsed, normalizedUsage)
      : {
          modelId: getModelConfig(policy, tierUsed).model_id,
          tier: tierUsed,
          actualSpendUsd: 0,
          referenceCostUsd: 0,
          referenceBreakdownUsd: { cachedInput: 0, uncachedInput: 0, output: 0 },
          configABaselineCostUsd: 0
        };
    cumulativeReferenceCostUsd += costs.referenceCostUsd;

    let errorEvent: ErrorSwitchEvent | null = null;
    let outcome: TaskOutcome = "ok";

    const errCandidate =
      event.error ??
      event.statusCode ??
      event.status ??
      (msgObj?.errorMessage ? { message: String(msgObj.errorMessage) } : undefined) ??
      (msgObj?.error && typeof msgObj.error === "object" ? msgObj.error : undefined) ??
      (respObj?.errorMessage ? { message: String(respObj.errorMessage) } : undefined);
    const classifiedStatus = classifyStatusCode(errCandidate);
    const tierModelCfg = getModelConfig(policy, tierUsed);
    if (classifiedStatus !== null) {
      outcome = "provider_error";
      const snapshot = signalTracker.getSnapshot(nowMs());
      const requiredFloorTier = getRequiredFloorForPaths(policy, snapshot.touchedPaths);
      const prevErrCount = consecutiveErrorsByProvider[tierModelCfg.provider] ?? 0;
      const attempt = typeof event.attempt === "number" ? event.attempt : prevErrCount;
      consecutiveErrorsByProvider[tierModelCfg.provider] = prevErrCount + 1;
      const retryAfterSec = extractRetryAfterSec(errCandidate);
      const errDecision = errorGuard.handleError({
        policy,
        statusCode: classifiedStatus,
        attempt,
        currentTier: tierUsed,
        requiredFloorTier,
        retryAfterSec,
        nowIso: new Date(nowMs()).toISOString()
      });
      errorEvent = errDecision.event;

      if (errDecision.event?.toKeySlot && errDecision.event.toKeySlot !== errDecision.event.fromKeySlot) {
        const rotatedProvider = errDecision.event.toProvider;
        const rotatedSlot = errorGuard.getActiveKeySlot(rotatedProvider);
        if (rotatedSlot) {
          if (rotatedProvider === "google") {
            process.env.GEMINI_API_KEY = rotatedSlot.apiKey;
          } else if (rotatedProvider === "openrouter") {
            process.env.OPENROUTER_API_KEY = rotatedSlot.apiKey;
          }
        }
      }
      if (errDecision.backoffMs > 0) {
        await sleepMs(Math.min(errDecision.backoffMs, 65_000));
      }
      if (errDecision.requestShortenContext) {
        signalTracker.recordCompaction();
        await ctx?.compact?.();
      }
      if (errDecision.nextTier !== currentTier) {
        signalTracker.recordModelSwitch({
          policy,
          fromTier: currentTier,
          toTier: errDecision.nextTier,
          reason: errDecision.event?.action ?? `error_${classifiedStatus}`,
          nowIso: new Date(nowMs()).toISOString()
        });
        currentTier = errDecision.nextTier;
        await applyTierToPi(currentTier, "high", ctx);
      }
    } else {
      consecutiveErrorsByProvider[tierModelCfg.provider] = 0;
    }

    const hadProgress =
      typeof event.hadProgress === "boolean"
        ? event.hadProgress
        : outcome === "ok"
          ? undefined
          : false;
    signalTracker.completeTurn(nowMs(), hadProgress);

    if (activeTurn) {
      const callLatencyMs = Math.max(0, endTimeMs - activeTurn.turnStartMs);
      const selectedModelCfg = getModelConfig(policy, activeTurn.chosenTier);
      const record: DecisionTraceRecord = {
        timestamp: new Date(endTimeMs).toISOString(),
        sessionId: traceLogger.getSessionId(),
        level: "call",
        turn: activeTurn.turn,
        callLatencyMs,
        exceededTargetLatency: callLatencyMs > policy.limits.target_latency_ms,
        engineInput: compactEngineInputForTrace(activeTurn.engineInput),
        engineSuggestion: activeTurn.suggestion,
        policyDecision: activeTurn.policyDecision,
        stepDownDecision: activeTurn.stepDownDecision,
        economics: activeTurn.economics,
        selectedModel: {
          tier: activeTurn.chosenTier,
          provider: selectedModelCfg.provider,
          modelId: selectedModelCfg.model_id,
          effort: activeTurn.effort,
          switched: activeTurn.switched,
          thinkingBlocksDropped: activeTurn.thinkingBlocksDropped
        },
        usage: normalizedUsage,
        actualSpendUsd: costs.actualSpendUsd,
        referenceCostUsd: costs.referenceCostUsd,
        referenceBreakdownUsd: costs.referenceBreakdownUsd,
        configABaselineCostUsd: costs.configABaselineCostUsd,
        errorEvent,
        subtaskContext: null,
        taskOutcome: outcome
      };
      traceLogger.append(record);
    }
  });

  // Lifecycle: agent_end -> print end-of-task receipt
  pi.on("agent_end", (_event, ctx) => {
    const summary = traceLogger.summarize();
    if (summary.totalDecisions > 0) {
      lastReceipt = formatEndOfTaskReceipt(policy, summary);
      ctx?.ui?.notify?.(lastReceipt, "info");
    }
  });

  // Slash command: /route (status | why | off | pin | on | receipt)
  pi.registerCommand("route", {
    description:
      "Inspect routing decisions (/route, /route why, /route receipt) or toggle kill switch (/route off, /route on)",
    handler: async (args: string, ctx?: PiExtensionContext) => {
      const output = await handleRouteSlashCommand({
        rawArgs: args ?? "",
        policy,
        traceLogger,
        callbacks: {
          getState,
          disableAndPin: async (tier: Tier) => {
            routingEnabled = false;
            pinnedTier = tier;
            if (currentTier !== tier) {
              signalTracker.recordModelSwitch({
                policy,
                fromTier: currentTier,
                toTier: tier,
                reason: "manual_route_off_pinned",
                nowIso: new Date(nowMs()).toISOString()
              });
            }
            currentTier = tier;
            await applyTierToPi(tier, tier === 2 ? "high" : "medium", ctx);
          },
          enableRouting: async () => {
            routingEnabled = true;
            pinnedTier = null;
          }
        }
      });
      ctx?.ui?.notify?.(output, "info");
      return output;
    }
  });

  // Custom Tool: route_subtask (Level 2 isolated sub-task routing)
  pi.registerTool<{
    goal: string;
    touchedPaths?: string[];
    constraints?: string[];
    contextFiles?: SubtaskContextFile[];
  }>({
    name: "route_subtask",
    label: "Route Isolated Sub-Task",
    description:
      "Executes a focused coding/summarization sub-task in a fresh isolated context using a written spec (no parent history), enforcing sensitive path floors and logging reference cost.",
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "Clear objective for the isolated child sub-task."
        },
        touchedPaths: {
          type: "array",
          items: { type: "string" },
          description: "File paths involved in the sub-task (checked against sensitive path floors)."
        },
        constraints: {
          type: "array",
          items: { type: "string" },
          description: "Optional bullet constraints for the child sub-task."
        },
        contextFiles: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: "string" }
            },
            required: ["path", "content"]
          },
          description: "Scoped file snippets passed to the child instead of full session history."
        }
      },
      required: ["goal"]
    },
    execute: async (_toolCallId, params) => {
      const snapshot = signalTracker.getSnapshot(nowMs());
      const res = await subtaskRouter.runSubtask(
        {
          parentTurn: snapshot.turn,
          parentCurrentTier: currentTier,
          goal: params.goal,
          touchedPaths: params.touchedPaths,
          constraints: params.constraints,
          contextFiles: params.contextFiles
        },
        new Date(nowMs()).toISOString()
      );

      const header = `[Sub-task ${res.subtaskId} -> Tier ${res.tier} ${res.provider}/${res.modelId} | rule=${res.ruleFired} | specChars=${res.contextAudit.receivedContextChars} | actual=$0.00, ref=$${res.costs.referenceCostUsd.toFixed(6)}]`;

      return {
        content: [
          {
            type: "text",
            text: `${header}\n\n${res.outputText}`
          }
        ],
        details: {
          subtaskId: res.subtaskId,
          tier: res.tier,
          modelId: res.modelId,
          ruleFired: res.ruleFired,
          receivedContextChars: res.contextAudit.receivedContextChars,
          referenceCostUsd: res.costs.referenceCostUsd,
          actualSpendUsd: res.costs.actualSpendUsd
        }
      };
    }
  });

  return {
    policy,
    engine,
    traceLogger,
    signalTracker,
    errorGuard,
    subtaskRouter,
    getState,
    getLastReceipt: () => lastReceipt
  };
}

/**
 * Default Pi extension entrypoint (`pi -e ./extensions/router.ts`).
 */
export default function copperlineRouterExtension(pi: PiExtensionAPI): CopperlineRouterController {
  const extensionDir = path.dirname(fileURLToPath(import.meta.url));
  const defaultPolicyPath = path.resolve(extensionDir, "../policy.yaml");
  const defaultEnvPath = path.resolve(extensionDir, "../.env");
  const parsedTier2Interval = Number(process.env.COPPERLINE_TIER2_MIN_INTERVAL_MS ?? "12500");
  return createCopperlineRouterExtension(pi, {
    policyPath: process.env.COPPERLINE_POLICY_PATH || defaultPolicyPath,
    envFilePath: process.env.COPPERLINE_ENV_FILE || defaultEnvPath,
    tracesDir: process.env.COPPERLINE_TRACES_DIR || path.resolve(process.cwd(), "traces"),
    tier2MinIntervalMs: Number.isFinite(parsedTier2Interval) ? parsedTier2Interval : 12500
  });
}
