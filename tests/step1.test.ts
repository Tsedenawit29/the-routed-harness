import assert from "node:assert/strict";
import test from "node:test";
import {
  computeCallCosts,
  createEconomicsAuditRecord,
  evaluateSwitchEconomics,
  isPrefixCacheWarm,
  normalizeUsagePayload
} from "../src/economics.js";
import { createDecisionEngine } from "../src/engines/index.js";
import { HeuristicEngine } from "../src/engines/heuristic.js";
import { ScoredEngine } from "../src/engines/scored.js";
import { applyPolicy, validatePolicy } from "../src/policy.js";
import type { EngineInput, PolicyConfig } from "../src/types.js";

function makePolicy(): PolicyConfig {
  return validatePolicy({
    version: "1.0.0",
    price_checked_date: "2026-12-11",
    default_tier: 1,
    floor_tier: 2,
    limits: {
      max_reference_cost_usd_per_task: 1.5,
      target_latency_ms: 4000
    },
    models: {
      tier_1: {
        role: "lower_default",
        provider: "openrouter",
        model_id: "nvidia/nemotron-3-ultra-550b-a55b:free",
        actual_spend_usd: 0.0,
        input_per_1m_usd: 0.25,
        output_per_1m_usd: 2.0,
        cache_read_multiplier: 0.4,
        cache_write_multiplier: 1.0,
        cache_ttl_sec: 300
      },
      tier_2: {
        role: "higher_frontier",
        provider: "google",
        model_id: "gemini-4-hydrogen",
        actual_spend_usd: 0.0,
        input_per_1m_usd: 1.5,
        output_per_1m_usd: 7.5,
        cache_read_multiplier: 0.05,
        cache_write_multiplier: 1.0,
        cache_ttl_sec: 300
      }
    },
    sensitive_paths: [
      { pattern: "payments/**", min_tier: 2 },
      { pattern: "auth/**", min_tier: 2 }
    ],
    rules: {
      step_up: {
        on_failed_tests: true,
        on_repeated_file_edits: 3,
        on_stalled_turns: 3
      },
      step_down: {
        after_clean_turns: 2,
        only_when_cache_cold: true
      },
      no_switch: {
        min_savings_ratio: 0.15,
        block_if_warm_switch_cost_exceeds_stay: true
      },
      error_handling: {
        on_413: "shorten_or_switch_provider",
        on_429: "backoff_then_switch_key_or_provider",
        on_503: "retry_backoff_then_switch_key_or_provider"
      }
    }
  });
}

function makeInput(overrides: Partial<EngineInput> = {}): EngineInput {
  return {
    turn: 1,
    taskText: "Summarize README wording",
    touchedPaths: ["docs/README.md"],
    prefixTokens: 2000,
    cacheWarm: false,
    failedTestsCount: 0,
    repeatedEditsCount: 0,
    stalledTurnsCount: 0,
    currentTier: 1,
    ...overrides
  };
}

test("validatePolicy fails loudly on missing or renamed keys (policy-schema-drift)", () => {
  const valid = makePolicy() as unknown as Record<string, unknown>;
  const { floor_tier: _omitted, ...drifted } = valid;
  drifted.min_tier = 2;

  assert.throws(() => validatePolicy(drifted), /missing required key "floor_tier"/);
  assert.throws(() => validatePolicy(null), /must be an object/);
  assert.throws(() => validatePolicy({ version: "1.0.0" }), /missing required key/);
});

test("applyPolicy enforces payments/** and auth/** floor regardless of engine tier", async () => {
  const policy = makePolicy();
  const heuristic = new HeuristicEngine();

  const paymentInput = makeInput({
    taskText: "summarize quick formatting typo only",
    touchedPaths: ["payments/ledger.ts"]
  });
  const forcedLowSuggestion = {
    engineName: "test-low",
    suggestedTier: 1 as const,
    effort: "low" as const,
    confidence: 0.99,
    reason: "simulated tier_1 suggestion"
  };

  const authDecision = applyPolicy(
    policy,
    makeInput({ touchedPaths: ["auth/session.ts"] }),
    forcedLowSuggestion
  );
  assert.equal(authDecision.finalTier, 2);
  assert.equal(authDecision.overrodeEngine, true);
  assert.equal(authDecision.ruleFired, "sensitive_path_floor:auth/**");

  const payDecision = applyPolicy(policy, paymentInput, forcedLowSuggestion);
  assert.equal(payDecision.finalTier, 2);
  assert.equal(payDecision.ruleFired, "sensitive_path_floor:payments/**");

  // Heuristic itself also scores sensitive paths at tier_2.
  const hSuggestion = await heuristic.suggest(paymentInput);
  assert.equal(hSuggestion.suggestedTier, 2);
});

test("applyPolicy triggers signal_step_up on failed tests, repeated edits, or stalls", () => {
  const policy = makePolicy();
  const lowSuggestion = {
    engineName: "heuristic",
    suggestedTier: 1 as const,
    effort: "low" as const,
    confidence: 0.7,
    reason: "simple"
  };

  const stepped = applyPolicy(
    policy,
    makeInput({ failedTestsCount: 1, currentTier: 1 }),
    lowSuggestion
  );
  assert.equal(stepped.finalTier, 2);
  assert.equal(stepped.effort, "high");
  assert.equal(stepped.ruleFired, "signal_step_up");

  const clean = applyPolicy(policy, makeInput(), lowSuggestion);
  assert.equal(clean.finalTier, 1);
  assert.equal(clean.overrodeEngine, false);
  assert.equal(clean.ruleFired, "engine_accepted");
});

test("swappable DecisionEngine implementations score deterministically and fall back safely", async () => {
  const heuristic = createDecisionEngine("heuristic");
  const scored = createDecisionEngine("scored");
  assert.equal(heuristic.name, "heuristic");
  assert.equal(scored.name, "scored");

  const simpleInput = makeInput({ taskText: "summarize formatting list", turn: 1 });
  const complexInput = makeInput({
    taskText: "debug failing architecture migration and review",
    touchedPaths: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
    failedTestsCount: 2,
    repeatedEditsCount: 3,
    prefixTokens: 20000,
    turn: 7
  });

  assert.equal((await heuristic.suggest(simpleInput)).suggestedTier, 1);
  assert.equal((await heuristic.suggest(complexInput)).suggestedTier, 2);
  assert.equal((await scored.suggest(simpleInput)).suggestedTier, 1);
  assert.equal((await scored.suggest(complexInput)).suggestedTier, 2);

  const fallbackEngine = new ScoredEngine({
    classifier: async () => {
      throw new Error("classifier timeout");
    }
  });
  const fb = await fallbackEngine.suggest(complexInput);
  assert.equal(fb.suggestedTier, 2);
  assert.match(fb.reason, /classifier fallback: classifier timeout/);
});

test("economics blocks warm tier_2 -> tier_1 switch when switch cost exceeds stay cost", () => {
  const policy = makePolicy();

  // Warm tier_2 prefix: 40k * 1.50/1M * 0.05 = $0.003 + $0.0015 + $0.0045 = $0.009 stay
  // Switch to tier_1 cold: 41k * 0.25/1M + 600 * 2.00/1M = $0.01145 switch (> $0.009 stay)
  const warmBlocked = evaluateSwitchEconomics({
    policy,
    currentTier: 2,
    targetTier: 1,
    prefixTokens: 40000,
    expectedNewInputTokens: 1000,
    expectedOutputTokens: 600,
    elapsedSinceLastCallSec: 60,
    compactionOccurred: false
  });

  assert.equal(warmBlocked.cacheWarm, true);
  assert.ok(warmBlocked.switchCostUsd > warmBlocked.stayCostUsd);
  assert.equal(warmBlocked.allowed, false);
  assert.equal(warmBlocked.effectiveTier, 2);
  assert.equal(warmBlocked.blockedReason, "warm_cache_switch_cost_exceeds_stay");

  // Compaction resets cache warmth immediately -> cold step-down becomes cheaper and allowed.
  const postCompaction = evaluateSwitchEconomics({
    policy,
    currentTier: 2,
    targetTier: 1,
    prefixTokens: 40000,
    expectedNewInputTokens: 1000,
    expectedOutputTokens: 600,
    elapsedSinceLastCallSec: 60,
    compactionOccurred: true
  });

  assert.equal(postCompaction.cacheWarm, false);
  assert.equal(postCompaction.compactionReset, true);
  assert.ok(postCompaction.switchCostUsd < postCompaction.stayCostUsd);
  assert.equal(postCompaction.allowed, true);
  assert.equal(postCompaction.effectiveTier, 1);

  // Expired TTL (>= 300s) is cold; forced policy always overrides warm block.
  assert.equal(isPrefixCacheWarm(policy.models.tier_2, 300, false), false);
  const forcedWarm = evaluateSwitchEconomics({
    policy,
    currentTier: 1,
    targetTier: 2,
    prefixTokens: 40000,
    elapsedSinceLastCallSec: 30,
    compactionOccurred: false,
    forcedByPolicy: true
  });
  assert.equal(forcedWarm.allowed, true);
  assert.equal(forcedWarm.effectiveTier, 2);
});

test("normalizeUsagePayload prevents phantom spend across provider schemas and tracks $0 actual spend", () => {
  const policy = makePolicy();

  const openai = normalizeUsagePayload({
    usage: {
      prompt_tokens: 8000,
      completion_tokens: 600,
      prompt_tokens_details: { cached_tokens: 6000 }
    }
  });
  assert.equal(openai.providerFormat, "openai");
  assert.equal(openai.cachedReadTokens, 6000);
  assert.equal(openai.uncachedInputTokens, 2000);

  const anthropic = normalizeUsagePayload({
    usage: {
      input_tokens: 2000,
      cache_read_input_tokens: 6000,
      cache_creation_input_tokens: 0,
      output_tokens: 600
    }
  });
  assert.equal(anthropic.providerFormat, "anthropic");
  assert.equal(anthropic.totalInputTokens, 8000);
  assert.equal(anthropic.cachedReadTokens, 6000);
  assert.equal(anthropic.uncachedInputTokens, 2000);

  const google = normalizeUsagePayload({
    usageMetadata: {
      promptTokenCount: 8000,
      cachedContentTokenCount: 6000,
      candidatesTokenCount: 600
    }
  });
  assert.equal(google.providerFormat, "google");
  assert.equal(google.cachedReadTokens, 6000);
  assert.equal(google.uncachedInputTokens, 2000);

  const piAi = normalizeUsagePayload({
    input: 2000,
    cacheRead: 6000,
    cacheWrite: 0,
    output: 600
  });
  assert.equal(piAi.providerFormat, "pi-ai");
  assert.equal(piAi.totalInputTokens, 8000);
  assert.equal(piAi.cachedReadTokens, 6000);
  assert.equal(piAi.uncachedInputTokens, 2000);
  assert.equal(piAi.outputTokens, 600);

  const tier1Costs = computeCallCosts(policy, 1, openai);
  assert.equal(tier1Costs.actualSpendUsd, 0);
  // (2000 + 6000*0.4)*0.25/1e6 + 600*2.00/1e6 = 0.0011 + 0.0012 = 0.0023
  assert.ok(Math.abs(tier1Costs.referenceCostUsd - 0.0023) < 1e-9);
  // Config A (tier_2) baseline: (2000 + 6000*0.05)*1.50/1e6 + 600*7.50/1e6 = 0.00345 + 0.0045 = 0.00795
  assert.ok(Math.abs(tier1Costs.configABaselineCostUsd - 0.00795) < 1e-9);

  const evalState = evaluateSwitchEconomics({
    policy,
    currentTier: 1,
    targetTier: 1,
    prefixTokens: 6000,
    elapsedSinceLastCallSec: 120,
    compactionOccurred: false
  });
  const audit = createEconomicsAuditRecord(policy, evalState, {
    usage: { prompt_tokens: 8000, completion_tokens: 600, prompt_tokens_details: { cached_tokens: 6000 } }
  });
  assert.equal(audit.costs.actualSpendUsd, 0);
  assert.equal(audit.usage.cachedReadTokens, 6000);
});

