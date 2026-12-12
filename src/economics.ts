import type { ModelConfig, PolicyConfig, Tier } from "./types.js";

const ONE_MILLION = 1_000_000;

export interface SwitchEstimateInput {
  policy: PolicyConfig;
  currentTier: Tier;
  targetTier: Tier;
  prefixTokens: number;
  expectedNewInputTokens?: number;
  expectedOutputTokens?: number;
  elapsedSinceLastCallSec: number;
  compactionOccurred: boolean;
  forcedByPolicy?: boolean;
  isSubtaskBoundary?: boolean;
}

export interface SwitchEvaluation {
  cacheWarm: boolean;
  compactionReset: boolean;
  stayCostUsd: number;
  switchCostUsd: number;
  savingsUsd: number;
  savingsRatio: number;
  allowed: boolean;
  effectiveTier: Tier;
  blockedReason: string | null;
}

export interface NormalizedUsage {
  providerFormat: "anthropic" | "openai" | "google" | "pi-ai" | "generic";
  totalInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface CostBreakdownUsd {
  cachedInput: number;
  uncachedInput: number;
  output: number;
}

export interface CallCostSummary {
  modelId: string;
  tier: Tier;
  actualSpendUsd: number;
  referenceCostUsd: number;
  referenceBreakdownUsd: CostBreakdownUsd;
  configABaselineCostUsd: number;
}

export interface EconomicsAuditRecord {
  preCall: SwitchEvaluation;
  usage: NormalizedUsage;
  costs: CallCostSummary;
}

export function getModelConfig(policy: PolicyConfig, tier: Tier): ModelConfig {
  return tier === 1 ? policy.models.tier_1 : policy.models.tier_2;
}

/**
 * Computes cache warmth from elapsed time against the model TTL and Pi compaction state.
 * Compaction always invalidates the prompt prefix immediately.
 */
export function isPrefixCacheWarm(
  model: ModelConfig,
  elapsedSinceLastCallSec: number,
  compactionOccurred: boolean
): boolean {
  if (compactionOccurred) {
    return false;
  }
  if (elapsedSinceLastCallSec < 0) {
    return false;
  }
  return elapsedSinceLastCallSec < model.cache_ttl_sec;
}

function estimateModelCallCostUsd(
  model: ModelConfig,
  prefixTokens: number,
  newInputTokens: number,
  outputTokens: number,
  prefixMultiplier: number
): number {
  const inputRatePerToken = model.input_per_1m_usd / ONE_MILLION;
  const outputRatePerToken = model.output_per_1m_usd / ONE_MILLION;
  const prefixCost = prefixTokens * inputRatePerToken * prefixMultiplier;
  const newInputCost = newInputTokens * inputRatePerToken;
  const outputCost = outputTokens * outputRatePerToken;
  return prefixCost + newInputCost + outputCost;
}

/**
 * Estimates stay vs. switch reference cost and enforces policy.rules.no_switch guards.
 * Blocks warm-cache switches whose switch cost exceeds stay cost (or fail min_savings_ratio)
 * unless a policy floor / step-up rule forces the switch or we are at a cold/sub-task boundary.
 */
export function evaluateSwitchEconomics(input: SwitchEstimateInput): SwitchEvaluation {
  const currentModel = getModelConfig(input.policy, input.currentTier);
  const targetModel = getModelConfig(input.policy, input.targetTier);
  const newInput = input.expectedNewInputTokens ?? 1000;
  const output = input.expectedOutputTokens ?? 600;

  const cacheWarm = isPrefixCacheWarm(
    currentModel,
    input.elapsedSinceLastCallSec,
    input.compactionOccurred
  );

  const stayMultiplier = cacheWarm
    ? currentModel.cache_read_multiplier
    : currentModel.cache_write_multiplier;

  const stayCostUsd = estimateModelCallCostUsd(
    currentModel,
    input.prefixTokens,
    newInput,
    output,
    stayMultiplier
  );

  if (input.targetTier === input.currentTier) {
    return {
      cacheWarm,
      compactionReset: input.compactionOccurred,
      stayCostUsd,
      switchCostUsd: stayCostUsd,
      savingsUsd: 0,
      savingsRatio: 0,
      allowed: true,
      effectiveTier: input.currentTier,
      blockedReason: null
    };
  }

  // Switching providers/models loses the active KV prefix cache, incurring cold write on target.
  const switchCostUsd = estimateModelCallCostUsd(
    targetModel,
    input.prefixTokens,
    newInput,
    output,
    targetModel.cache_write_multiplier
  );

  const savingsUsd = stayCostUsd - switchCostUsd;
  const savingsRatio = stayCostUsd > 0 ? savingsUsd / stayCostUsd : 0;

  if (input.forcedByPolicy || input.isSubtaskBoundary || !cacheWarm) {
    return {
      cacheWarm,
      compactionReset: input.compactionOccurred,
      stayCostUsd,
      switchCostUsd,
      savingsUsd,
      savingsRatio,
      allowed: true,
      effectiveTier: input.targetTier,
      blockedReason: null
    };
  }

  const { block_if_warm_switch_cost_exceeds_stay, min_savings_ratio } = input.policy.rules.no_switch;

  if (block_if_warm_switch_cost_exceeds_stay && switchCostUsd > stayCostUsd) {
    return {
      cacheWarm,
      compactionReset: input.compactionOccurred,
      stayCostUsd,
      switchCostUsd,
      savingsUsd,
      savingsRatio,
      allowed: false,
      effectiveTier: input.currentTier,
      blockedReason: "warm_cache_switch_cost_exceeds_stay"
    };
  }

  if (input.targetTier < input.currentTier && savingsRatio < min_savings_ratio) {
    return {
      cacheWarm,
      compactionReset: input.compactionOccurred,
      stayCostUsd,
      switchCostUsd,
      savingsUsd,
      savingsRatio,
      allowed: false,
      effectiveTier: input.currentTier,
      blockedReason: `warm_cache_savings_below_min_ratio(${savingsRatio.toFixed(3)} < ${min_savings_ratio})`
    };
  }

  return {
    cacheWarm,
    compactionReset: input.compactionOccurred,
    stayCostUsd,
    switchCostUsd,
    savingsUsd,
    savingsRatio,
    allowed: true,
    effectiveTier: input.targetTier,
    blockedReason: null
  };
}

function asNonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Normalizes token usage across Anthropic, OpenAI/OpenRouter, and Google Gemini payloads
 * so renamed cache fields never produce phantom uncached spend.
 */
export function normalizeUsagePayload(raw: unknown): NormalizedUsage {
  if (!raw || typeof raw !== "object") {
    return {
      providerFormat: "generic",
      totalInputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0
    };
  }

  const root = raw as Record<string, unknown>;
  const u =
    root.usage && typeof root.usage === "object"
      ? (root.usage as Record<string, unknown>)
      : root.usageMetadata && typeof root.usageMetadata === "object"
        ? (root.usageMetadata as Record<string, unknown>)
        : root;

  // Pi (@earendil-works/pi-ai) AssistantMessage.usage: { input, output, cacheRead, cacheWrite }
  if ("input" in u || "cacheRead" in u || "cacheWrite" in u) {
    const uncachedInputTokens = asNonNegInt(u.input);
    const cachedReadTokens = asNonNegInt(u.cacheRead);
    const cachedWriteTokens = asNonNegInt(u.cacheWrite);
    const outputTokens = asNonNegInt(u.output);
    const totalInputTokens = uncachedInputTokens + cachedReadTokens + cachedWriteTokens;
    return {
      providerFormat: "pi-ai",
      totalInputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      uncachedInputTokens,
      outputTokens,
      totalTokens: totalInputTokens + outputTokens
    };
  }

  // Anthropic Messages API: input_tokens excludes cache_read_input_tokens & cache_creation_input_tokens.
  if ("cache_read_input_tokens" in u || "cache_creation_input_tokens" in u) {
    const uncachedInputTokens = asNonNegInt(u.input_tokens);
    const cachedReadTokens = asNonNegInt(u.cache_read_input_tokens);
    const cachedWriteTokens = asNonNegInt(u.cache_creation_input_tokens);
    const outputTokens = asNonNegInt(u.output_tokens);
    const totalInputTokens = uncachedInputTokens + cachedReadTokens + cachedWriteTokens;
    return {
      providerFormat: "anthropic",
      totalInputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      uncachedInputTokens,
      outputTokens,
      totalTokens: totalInputTokens + outputTokens
    };
  }

  // Google Gemini usageMetadata: promptTokenCount includes cachedContentTokenCount.
  if ("promptTokenCount" in u || "cachedContentTokenCount" in u || "prompt_token_count" in u) {
    const totalInputTokens = asNonNegInt(u.promptTokenCount ?? u.prompt_token_count);
    const cachedReadTokens = Math.min(
      totalInputTokens,
      asNonNegInt(u.cachedContentTokenCount ?? u.cached_content_token_count)
    );
    const uncachedInputTokens = Math.max(0, totalInputTokens - cachedReadTokens);
    const outputTokens = asNonNegInt(
      u.candidatesTokenCount ?? u.candidates_token_count ?? u.output_tokens
    );
    return {
      providerFormat: "google",
      totalInputTokens,
      cachedReadTokens,
      cachedWriteTokens: 0,
      uncachedInputTokens,
      outputTokens,
      totalTokens: totalInputTokens + outputTokens
    };
  }

  // OpenAI / OpenRouter: prompt_tokens includes prompt_tokens_details.cached_tokens.
  const promptDetails =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : null;
  const inputDetails =
    u.input_tokens_details && typeof u.input_tokens_details === "object"
      ? (u.input_tokens_details as Record<string, unknown>)
      : null;

  const isOpenAiShape = "prompt_tokens" in u || promptDetails !== null || inputDetails !== null;
  const totalInputTokens = asNonNegInt(u.prompt_tokens ?? u.input_tokens);
  const cachedRaw = asNonNegInt(
    promptDetails?.cached_tokens ?? inputDetails?.cached_tokens ?? u.cached_tokens
  );
  const cachedReadTokens = Math.min(totalInputTokens, cachedRaw);
  const uncachedInputTokens = Math.max(0, totalInputTokens - cachedReadTokens);
  const outputTokens = asNonNegInt(u.completion_tokens ?? u.output_tokens);

  return {
    providerFormat: isOpenAiShape ? "openai" : "generic",
    totalInputTokens,
    cachedReadTokens,
    cachedWriteTokens: 0,
    uncachedInputTokens,
    outputTokens,
    totalTokens: totalInputTokens + outputTokens
  };
}

export function computeModelCostBreakdownUsd(
  model: ModelConfig,
  usage: NormalizedUsage
): CostBreakdownUsd {
  const inputRate = model.input_per_1m_usd / ONE_MILLION;
  const outputRate = model.output_per_1m_usd / ONE_MILLION;
  const cachedInput =
    usage.cachedReadTokens * inputRate * model.cache_read_multiplier +
    usage.cachedWriteTokens * inputRate * model.cache_write_multiplier;
  const uncachedInput = usage.uncachedInputTokens * inputRate;
  const output = usage.outputTokens * outputRate;
  return { cachedInput, uncachedInput, output };
}

export function computeModelReferenceCostUsd(model: ModelConfig, usage: NormalizedUsage): number {
  const split = computeModelCostBreakdownUsd(model, usage);
  return split.cachedInput + split.uncachedInput + split.output;
}

/**
 * Computes actual spend ($0.00 on free-tier routes), published reference spend (split into
 * cached input, uncached input, and output), and estimated Config A (tier_2) baseline cost.
 */
export function computeCallCosts(
  policy: PolicyConfig,
  tier: Tier,
  usage: NormalizedUsage
): CallCostSummary {
  const model = getModelConfig(policy, tier);
  const referenceBreakdownUsd = computeModelCostBreakdownUsd(model, usage);
  const referenceCostUsd =
    referenceBreakdownUsd.cachedInput +
    referenceBreakdownUsd.uncachedInput +
    referenceBreakdownUsd.output;
  const configABaselineCostUsd = computeModelReferenceCostUsd(policy.models.tier_2, usage);
  const actualSpendUsd = model.actual_spend_usd === 0 ? 0 : referenceCostUsd;

  return {
    modelId: model.model_id,
    tier,
    actualSpendUsd,
    referenceCostUsd,
    referenceBreakdownUsd,
    configABaselineCostUsd
  };
}

export function createEconomicsAuditRecord(
  policy: PolicyConfig,
  preCall: SwitchEvaluation,
  rawUsagePayload: unknown
): EconomicsAuditRecord {
  const usage = normalizeUsagePayload(rawUsagePayload);
  const costs = computeCallCosts(policy, preCall.effectiveTier, usage);
  return { preCall, usage, costs };
}
