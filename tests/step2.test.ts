import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyStatusCode,
  loadProviderKeyPools,
  ProviderErrorGuard
} from "../src/errors.js";
import { HeuristicEngine } from "../src/engines/heuristic.js";
import { validatePolicy } from "../src/policy.js";
import { evaluateStepDown, SessionSignalTracker } from "../src/signals.js";
import { SubtaskRouter } from "../src/subtask.js";
import { TraceLogger } from "../src/traces.js";
import type { PolicyConfig } from "../src/types.js";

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

test("SessionSignalTracker tracks failed tests, repeated edits, stalls, compaction, and thinking-block drops", () => {
  const policy = makePolicy();
  const tracker = new SessionSignalTracker();

  tracker.beginTurn(1_000);
  tracker.recordFileTouch("src/app.ts", true);
  tracker.recordCommandResult("npm test", 1);
  tracker.completeTurn(2_000);
  assert.equal(tracker.getSnapshot(2_500).failedTestsCount, 1);
  assert.equal(tracker.getSnapshot(2_500).cleanTurnsStreak, 0);

  // Repeated edits >= 3 on same file
  tracker.beginTurn(3_000);
  tracker.recordFileTouch("src/app.ts", true);
  tracker.recordFileTouch("src/app.ts", true);
  tracker.completeTurn(4_000);
  assert.equal(tracker.getSnapshot(4_500).repeatedEditsCount, 3);

  // Passing test resets failedTestsCount; clearing repeated edits + 2 clean turns builds cleanTurnsStreak
  tracker.resetRepeatedEdits();
  tracker.beginTurn(5_000);
  tracker.recordCommandResult("npm test", 0);
  tracker.completeTurn(6_000);
  assert.equal(tracker.getSnapshot(6_100).failedTestsCount, 0);
  assert.equal(tracker.getSnapshot(6_100).cleanTurnsStreak, 1);

  tracker.beginTurn(7_000);
  tracker.recordFileTouch("src/clean.ts", true);
  tracker.completeTurn(8_000);
  assert.equal(tracker.getSnapshot(8_100).cleanTurnsStreak, 2);

  // Compaction flags immediate cache reset until consumed
  tracker.recordCompaction();
  assert.equal(tracker.getSnapshot(8_200).compactionOccurred, true);

  // Cross-provider switch documents thinking-block drop
  const switchEntry = tracker.recordModelSwitch({
    policy,
    fromTier: 2,
    toTier: 1,
    reason: "step_down_clean_and_cold"
  });
  assert.ok(switchEntry);
  assert.equal(switchEntry.thinkingBlocksDropped, true);
  assert.equal(tracker.getSwitchPointLogs().length, 1);
});

test("evaluateStepDown requires 2 clean turns AND cold cache, and never violates path floors", () => {
  const policy = makePolicy();

  const heldTooFewClean = evaluateStepDown({
    policy,
    currentTier: 2,
    proposedTier: 1,
    requiredFloorTier: 1,
    cleanTurnsStreak: 1,
    cacheWarm: false
  });
  assert.equal(heldTooFewClean.allowed, false);
  assert.equal(heldTooFewClean.effectiveTier, 2);
  assert.equal(heldTooFewClean.ruleFired, "step_down_held_clean_turns");

  const heldWarm = evaluateStepDown({
    policy,
    currentTier: 2,
    proposedTier: 1,
    requiredFloorTier: 1,
    cleanTurnsStreak: 3,
    cacheWarm: true
  });
  assert.equal(heldWarm.allowed, false);
  assert.equal(heldWarm.effectiveTier, 2);
  assert.equal(heldWarm.ruleFired, "step_down_held_warm_cache");

  const floorBlocked = evaluateStepDown({
    policy,
    currentTier: 2,
    proposedTier: 1,
    requiredFloorTier: 2,
    cleanTurnsStreak: 4,
    cacheWarm: false
  });
  assert.equal(floorBlocked.allowed, false);
  assert.equal(floorBlocked.effectiveTier, 2);
  assert.equal(floorBlocked.ruleFired, "step_down_blocked_by_floor");

  const allowedCold = evaluateStepDown({
    policy,
    currentTier: 2,
    proposedTier: 1,
    requiredFloorTier: 1,
    cleanTurnsStreak: 2,
    cacheWarm: false
  });
  assert.equal(allowedCold.allowed, true);
  assert.equal(allowedCold.effectiveTier, 1);
  assert.equal(allowedCold.ruleFired, "step_down_clean_and_cold");
});

test("ProviderErrorGuard handles 413, 429, and 503 without leaking secrets or bypassing floors", () => {
  const policy = makePolicy();
  assert.equal(classifyStatusCode({ status: 413 }), 413);
  assert.equal(classifyStatusCode(new Error("HTTP 429 Too Many Requests")), 429);
  assert.equal(classifyStatusCode({ statusCode: 503 }), 503);

  const pools = loadProviderKeyPools("/nonexistent/.env", {
    GEMINI_API_KEY: "secret-gem-primary-123",
    GEMINI_API_KEY_BACKUP: "secret-gem-backup-456",
    OPENROUTER_API_KEY: "secret-or-primary-789"
  });

  const guard = new ProviderErrorGuard(pools);

  // 413 never retries identical oversized request
  const r413 = guard.handleError({
    policy,
    statusCode: 413,
    attempt: 0,
    currentTier: 2,
    requiredFloorTier: 2
  });
  assert.equal(r413.retrySameRequest, false);
  assert.equal(r413.requestShortenContext, true);

  // 429 rotates to backup key on tier_2 while keeping payments/** floor intact
  const r429Rotate = guard.handleError({
    policy,
    statusCode: 429,
    attempt: 0,
    currentTier: 2,
    requiredFloorTier: 2
  });
  assert.equal(r429Rotate.nextTier, 2);
  assert.equal(r429Rotate.nextKeySlot, "google:backup_1");
  assert.equal(r429Rotate.event?.action, "backoff_and_rotate_key");

  // Single-key pool on floor-locked path refuses to drop tier_2 -> tier_1 on 429 (rate-limit-fallback-bypass)
  const singleKeyGuard = new ProviderErrorGuard(
    loadProviderKeyPools("/nonexistent/.env", {
      GEMINI_API_KEY: "secret-only-gem",
      OPENROUTER_API_KEY: "secret-only-or"
    })
  );
  const r429FloorLocked = singleKeyGuard.handleError({
    policy,
    statusCode: 429,
    attempt: 1,
    currentTier: 2,
    requiredFloorTier: 2
  });
  assert.equal(r429FloorLocked.nextTier, 2);
  assert.equal(r429FloorLocked.event?.floorBlockedDowngrade, true);
  assert.equal(r429FloorLocked.event?.action, "backoff_same_tier_floor_locked");

  // Non-floor path on 429 switches provider cleanly
  const r429Switch = singleKeyGuard.handleError({
    policy,
    statusCode: 429,
    attempt: 0,
    currentTier: 1,
    requiredFloorTier: 1
  });
  assert.equal(r429Switch.nextTier, 2);
  assert.equal(r429Switch.event?.action, "backoff_and_switch_provider");

  // 503 retries once on attempt 0, then switches on attempt 1
  const r503First = singleKeyGuard.handleError({
    policy,
    statusCode: 503,
    attempt: 0,
    currentTier: 1,
    requiredFloorTier: 1
  });
  assert.equal(r503First.nextTier, 1);
  assert.equal(r503First.event?.action, "retry_with_backoff");

  const r503Second = singleKeyGuard.handleError({
    policy,
    statusCode: 503,
    attempt: 1,
    currentTier: 1,
    requiredFloorTier: 1
  });
  assert.equal(r503Second.nextTier, 2);
  assert.equal(r503Second.event?.action, "backoff_and_switch_provider");

  // Raw API keys must NEVER appear in logged events
  const serializedLogs = JSON.stringify([guard.getLoggedEvents(), singleKeyGuard.getLoggedEvents()]);
  assert.equal(serializedLogs.includes("secret-"), false);
});

test("SubtaskRouter isolates fresh child context, enforces sensitive path floors, and logs JSONL traces", async () => {
  const policy = makePolicy();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "copperline-traces-"));

  try {
    const logger = new TraceLogger("session-step2-test", tmpDir);
    const engine = new HeuristicEngine();
    const seenPayloads: Array<{ tier: number; spec: string }> = [];

    const subtaskRouter = new SubtaskRouter({
      policy,
      engine,
      traceLogger: logger,
      executor: async (payload) => {
        seenPayloads.push({ tier: payload.tier, spec: payload.writtenSpec });
        return {
          outputText: "Completed isolated summary.",
          rawUsage: {
            usage: {
              prompt_tokens: 400,
              completion_tokens: 100,
              prompt_tokens_details: { cached_tokens: 0 }
            }
          }
        };
      }
    });

    // 1) Lightweight doc summary sub-task steps down to tier_1 even when parent is on tier_2
    const docResult = await subtaskRouter.runSubtask({
      parentTurn: 4,
      parentCurrentTier: 2,
      goal: "Summarize release notes formatting",
      touchedPaths: ["docs/release.md"],
      constraints: ["Keep under 5 bullets"],
      contextFiles: [{ path: "docs/release.md", content: "# Release 1.0\nFast cache router." }]
    });

    assert.equal(docResult.tier, 1);
    assert.equal(docResult.contextAudit.isolatedFromParentHistory, true);
    assert.ok(docResult.contextAudit.receivedContextChars > 40);
    assert.equal(docResult.costs.actualSpendUsd, 0);
    assert.ok(docResult.costs.referenceCostUsd > 0);

    // 2) Sensitive payments/** sub-task STILL enforces tier_2 floor!
    const payResult = await subtaskRouter.runSubtask({
      parentTurn: 5,
      parentCurrentTier: 1,
      goal: "Summarize typo in payment webhook",
      touchedPaths: ["payments/webhook.ts"],
      contextFiles: [{ path: "payments/webhook.ts", content: "export function verifySig() {}" }]
    });

    assert.equal(payResult.tier, 2);
    assert.equal(payResult.modelId, "gemini-4-hydrogen");

    // 3) JSONL traces recorded and summarized accurately
    const allRecords = logger.readAll();
    assert.equal(allRecords.length, 2);
    const summary = logger.summarize();
    assert.equal(summary.subtaskDecisions, 2);
    assert.equal(summary.tierMix.tier_1, 1);
    assert.equal(summary.tierMix.tier_2, 1);
    assert.equal(summary.actualSpendUsd, 0);
    assert.ok(summary.referenceSpendUsd > 0);
    assert.ok(summary.estimatedPinnedConfigACostUsd >= summary.referenceSpendUsd);
    assert.equal(seenPayloads.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

