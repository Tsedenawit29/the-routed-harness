import { getModelConfig } from "./economics.js";
import type { DecisionTraceRecord, SessionTraceSummary, TraceLogger } from "./traces.js";
import type { PolicyConfig, Tier } from "./types.js";

export interface RouterControlState {
  routingEnabled: boolean;
  pinnedTier: Tier | null;
  engineName: string;
  currentTier: Tier;
}

export interface RouteCommandCallbacks {
  getState(): RouterControlState;
  disableAndPin(tier: Tier): Promise<void>;
  enableRouting(): Promise<void>;
}

function fmtUsd(amount: number, digits: number = 6): string {
  return `$${amount.toFixed(digits)}`;
}

/**
 * Formats the latest routing decisions in plain English for `/route` (`/route status`, `/route why`).
 */
export function formatRouteDecisionReport(
  policy: PolicyConfig,
  state: RouterControlState,
  records: readonly DecisionTraceRecord[],
  maxRecent: number = 5
): string {
  const activeModel = getModelConfig(policy, state.currentTier);
  const modeLine = state.routingEnabled
    ? `Status: ACTIVE (engine="${state.engineName}", current=Tier ${state.currentTier} ${activeModel.provider}/${activeModel.model_id})`
    : `Status: DISABLED / PINNED to Tier ${state.pinnedTier ?? state.currentTier} (${activeModel.provider}/${activeModel.model_id}) — run "/route on" to resume routing`;

  if (records.length === 0) {
    return `[Copperline Router]\n${modeLine}\nNo routing decisions recorded in this session yet.`;
  }

  const recent = records.slice(-maxRecent);
  const lines: string[] = [`[Copperline Router]`, modeLine, `Recent Decisions (${recent.length} of ${records.length}):`];

  for (const rec of recent) {
    const kindLabel = rec.level === "subtask" ? `Sub-task (${rec.subtaskContext?.subtaskId ?? "child"})` : `Turn ${rec.turn}`;
    const cacheTag = rec.economics.cacheWarm ? "warm cache" : rec.economics.compactionReset ? "cold (post-compaction)" : "cold cache";
    const stayVsSwitch = `stay est ${fmtUsd(rec.economics.stayCostUsd)} vs switch est ${fmtUsd(rec.economics.switchCostUsd)} (${cacheTag})`;
    const blockNote = rec.economics.blockedReason ? ` [switch blocked: ${rec.economics.blockedReason}]` : "";
    const stepDownNote =
      rec.stepDownDecision && rec.stepDownDecision.ruleFired
        ? ` [step-down: ${rec.stepDownDecision.ruleFired}]`
        : "";
    const costNote =
      rec.usage !== null
        ? ` | actual $0.00, ref ${fmtUsd(rec.referenceCostUsd)} (${rec.usage.cachedReadTokens}/${rec.usage.totalInputTokens} cached in, ${rec.usage.outputTokens} out)`
        : "";

    lines.push(
      `- ${kindLabel}: chose Tier ${rec.selectedModel.tier} (${rec.selectedModel.provider}/${rec.selectedModel.modelId}, effort=${rec.selectedModel.effort}) | ` +
        `engine="${rec.engineSuggestion.engineName}" suggested Tier ${rec.engineSuggestion.suggestedTier} (${rec.engineSuggestion.reason}) | ` +
        `policy rule="${rec.policyDecision.ruleFired}"${stepDownNote} | ${stayVsSwitch}${blockNote}${costNote}`
    );
  }

  return lines.join("\n");
}

/**
 * Formats the end-of-task receipt with model mix, $0.00 actual spend, reference spend,
 * cache hit rate, switch count, and estimated reference cost if pinned to Config A (explicitly marked as an estimate).
 */
export function formatEndOfTaskReceipt(
  policy: PolicyConfig,
  summary: SessionTraceSummary
): string {
  const tier1Model = policy.models.tier_1;
  const tier2Model = policy.models.tier_2;
  const total = summary.totalDecisions;
  const t1Pct = total > 0 ? ((summary.tierMix.tier_1 / total) * 100).toFixed(1) : "0.0";
  const t2Pct = total > 0 ? ((summary.tierMix.tier_2 / total) * 100).toFixed(1) : "0.0";
  const cachePct = (summary.cacheHitRate * 100).toFixed(1);
  const estSavings = summary.estimatedPinnedConfigACostUsd - summary.referenceSpendUsd;
  const estSavingsPct =
    summary.estimatedPinnedConfigACostUsd > 0
      ? ((estSavings / summary.estimatedPinnedConfigACostUsd) * 100).toFixed(1)
      : "0.0";

  return [
    "=== Copperline Router — End-of-Task Receipt ===",
    `Session: ${summary.sessionId} (${summary.callDecisions} main call(s), ${summary.subtaskDecisions} sub-task(s))`,
    `Model mix: Tier 1 (${tier1Model.model_id}) = ${summary.tierMix.tier_1} (${t1Pct}%) | Tier 2 (${tier2Model.model_id}) = ${summary.tierMix.tier_2} (${t2Pct}%)`,
    `Actual spend: $${summary.actualSpendUsd.toFixed(2)}`,
    `Reference spend: ${fmtUsd(summary.referenceSpendUsd)} (cached in: ${fmtUsd(summary.referenceBreakdownUsd.cachedInput)}, uncached in: ${fmtUsd(summary.referenceBreakdownUsd.uncachedInput)}, output: ${fmtUsd(summary.referenceBreakdownUsd.output)})`,
    `Tokens: ${summary.totalCachedReadTokens} cached input, ${summary.totalUncachedInputTokens} uncached input, ${summary.totalOutputTokens} output`,
    `Cache hit rate: ${cachePct}%`,
    `Latency: median ${Math.round(summary.medianCallLatencyMs)} ms/call | wall-clock ${Math.round(summary.wallClockMs)} ms`,
    `Model switches: ${summary.switchCount} (cross-model thinking-block drops: ${summary.thinkingBlocksDroppedCount})`,
    `Estimated reference cost if pinned to Config A (${tier2Model.model_id}) [ESTIMATE]: ${fmtUsd(summary.estimatedPinnedConfigACostUsd)} (estimated savings: ${fmtUsd(estSavings)} / ${estSavingsPct}%)`,
    "==============================================="
  ].join("\n");
}

function parseTierArg(token: string | undefined, policy: PolicyConfig): Tier | null {
  if (!token) return null;
  const lower = token.trim().toLowerCase();
  if (lower === "1" || lower === "tier_1" || lower === "tier1" || lower === "b" || lower === "config_b") {
    return 1;
  }
  if (lower === "2" || lower === "tier_2" || lower === "tier2" || lower === "a" || lower === "config_a") {
    return 2;
  }
  if (policy.models.tier_1.model_id.toLowerCase().includes(lower)) {
    return 1;
  }
  if (policy.models.tier_2.model_id.toLowerCase().includes(lower)) {
    return 2;
  }
  return null;
}

/**
 * Handles `/route`, `/route status`, `/route why`, `/route off [tier]`, `/route on`,
 * `/route pin <tier>`, and `/route receipt`.
 */
export async function handleRouteSlashCommand(params: {
  rawArgs: string;
  policy: PolicyConfig;
  traceLogger: TraceLogger;
  callbacks: RouteCommandCallbacks;
}): Promise<string> {
  const parts = params.rawArgs.trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] ?? "status").toLowerCase();

  if (sub === "off") {
    // Default pin on `/route off` is Tier 2 (Config A) so sensitive paths remain floor-safe when routing is disabled.
    const requestedTier = parseTierArg(parts[1], params.policy) ?? 2;
    await params.callbacks.disableAndPin(requestedTier);
    const model = getModelConfig(params.policy, requestedTier);
    return `[Copperline Router] Routing DISABLED. Session is now pinned to Tier ${requestedTier} (${model.provider}/${model.model_id}). Run "/route on" to re-enable dynamic routing.`;
  }

  if (sub === "pin") {
    const requestedTier = parseTierArg(parts[1], params.policy);
    if (!requestedTier) {
      return `[Copperline Router] Usage: /route pin <tier_1|tier_2>. Current tier is Tier ${params.callbacks.getState().currentTier}.`;
    }
    await params.callbacks.disableAndPin(requestedTier);
    const model = getModelConfig(params.policy, requestedTier);
    return `[Copperline Router] Pinned session to Tier ${requestedTier} (${model.provider}/${model.model_id}). Run "/route on" to re-enable dynamic routing.`;
  }

  if (sub === "on") {
    await params.callbacks.enableRouting();
    const state = params.callbacks.getState();
    return `[Copperline Router] Dynamic routing ENABLED (engine="${state.engineName}").`;
  }

  if (sub === "receipt") {
    return formatEndOfTaskReceipt(params.policy, params.traceLogger.summarize());
  }

  if (sub === "status" || sub === "why" || sub === "") {
    const count = sub === "why" ? 1 : 5;
    return formatRouteDecisionReport(
      params.policy,
      params.callbacks.getState(),
      params.traceLogger.readAll(),
      count
    );
  }

  return [
    "[Copperline Router] Commands:",
    "  /route            — Show latest routing decisions in plain English",
    "  /route why        — Explain the most recent routing decision",
    "  /route off [tier] — Disable routing and pin Pi to a single model (defaults to Tier 2 / Config A)",
    "  /route pin <tier> — Pin Pi to tier_1 or tier_2",
    "  /route on         — Re-enable dynamic routing",
    "  /route receipt    — Print end-of-task cost & model-mix receipt"
  ].join("\n");
}

