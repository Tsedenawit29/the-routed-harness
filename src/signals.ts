import type { PolicyConfig, Tier } from "./types.js";

export interface SwitchPointLog {
  timestamp: string;
  turn: number;
  fromTier: Tier;
  toTier: Tier;
  fromProvider: string;
  toProvider: string;
  fromModelId: string;
  toModelId: string;
  thinkingBlocksDropped: boolean;
  reason: string;
}

export interface StepDownDecision {
  allowed: boolean;
  effectiveTier: Tier;
  ruleFired: string | null;
  reason: string;
}

export interface SignalSnapshot {
  turn: number;
  touchedPaths: string[];
  failedTestsCount: number;
  repeatedEditsCount: number;
  stalledTurnsCount: number;
  cleanTurnsStreak: number;
  compactionOccurred: boolean;
  elapsedSinceLastCallSec: number;
}

const TEST_OR_BUILD_CMD_RE = /\b(npm\s+test|npm\s+run\s+(?:test|typecheck|build|lint)|pytest|cargo\s+test|go\s+test|tsc|node\s+--test|jest|vitest)\b/i;

/**
 * Tracks session-level runtime step-up/step-down signals, Pi compaction cache resets,
 * and cross-model thinking-block drop points.
 */
export class SessionSignalTracker {
  private turn = 0;
  private readonly touchedPathsSet = new Set<string>();
  private readonly editCountsByFile = new Map<string, number>();
  private failedTestsCount = 0;
  private stalledTurnsCount = 0;
  private cleanTurnsStreak = 0;
  private compactionPending = false;
  private lastCallTimestampMs: number | null = null;
  private turnHadFailure = false;
  private turnHadProgress = false;
  private readonly switchPoints: SwitchPointLog[] = [];

  beginTurn(nowMs: number = Date.now()): SignalSnapshot {
    this.turn += 1;
    return this.getSnapshot(nowMs);
  }

  recordFileTouch(filePath: string, isWriteOrEdit: boolean): void {
    const normalized = filePath.replace(/^\.\//, "").trim();
    if (!normalized) {
      return;
    }
    this.touchedPathsSet.add(normalized);
    if (isWriteOrEdit) {
      const nextCount = (this.editCountsByFile.get(normalized) ?? 0) + 1;
      this.editCountsByFile.set(normalized, nextCount);
      this.turnHadProgress = true;
    }
  }

  recordCommandResult(command: string, exitCode: number): void {
    const isVerificationCmd = TEST_OR_BUILD_CMD_RE.test(command);
    if (exitCode !== 0) {
      this.turnHadFailure = true;
      if (isVerificationCmd) {
        this.failedTestsCount += 1;
      }
    } else if (isVerificationCmd) {
      // Passing verification clears accumulated test failure count and counts as progress.
      this.failedTestsCount = 0;
      this.turnHadProgress = true;
    }
  }

  recordStallHint(): void {
    this.turnHadProgress = false;
  }

  /**
   * Finalizes a turn so clean-turn streaks and stall counters update deterministically.
   */
  completeTurn(nowMs: number = Date.now(), hadProgressOverride?: boolean): void {
    const madeProgress = hadProgressOverride ?? this.turnHadProgress;
    const maxRepeated = this.getMaxRepeatedEdits();

    if (this.turnHadFailure) {
      this.cleanTurnsStreak = 0;
      if (!madeProgress) {
        this.stalledTurnsCount += 1;
      }
    } else if (!madeProgress) {
      this.stalledTurnsCount += 1;
      this.cleanTurnsStreak = 0;
    } else {
      this.stalledTurnsCount = 0;
      if (maxRepeated < 3 && this.failedTestsCount === 0) {
        this.cleanTurnsStreak += 1;
      } else {
        this.cleanTurnsStreak = 0;
      }
    }

    this.lastCallTimestampMs = nowMs;
    this.compactionPending = false;
    this.turnHadFailure = false;
    this.turnHadProgress = false;
  }

  /**
   * Pi compaction rewrites conversation history, immediately invalidating the provider's prefix cache.
   */
  recordCompaction(): void {
    this.compactionPending = true;
  }

  /**
   * Logs model switches and documents whether provider-specific thinking blocks must be dropped
   * across incompatible model/provider boundaries.
   */
  recordModelSwitch(params: {
    policy: PolicyConfig;
    fromTier: Tier;
    toTier: Tier;
    reason: string;
    nowIso?: string;
  }): SwitchPointLog | null {
    if (params.fromTier === params.toTier) {
      return null;
    }
    const fromModel = params.fromTier === 1 ? params.policy.models.tier_1 : params.policy.models.tier_2;
    const toModel = params.toTier === 1 ? params.policy.models.tier_1 : params.policy.models.tier_2;
    const thinkingBlocksDropped =
      fromModel.provider !== toModel.provider || fromModel.model_id !== toModel.model_id;

    const entry: SwitchPointLog = {
      timestamp: params.nowIso ?? new Date().toISOString(),
      turn: this.turn,
      fromTier: params.fromTier,
      toTier: params.toTier,
      fromProvider: fromModel.provider,
      toProvider: toModel.provider,
      fromModelId: fromModel.model_id,
      toModelId: toModel.model_id,
      thinkingBlocksDropped,
      reason: params.reason
    };
    this.switchPoints.push(entry);
    return entry;
  }

  getSwitchPointLogs(): readonly SwitchPointLog[] {
    return this.switchPoints;
  }

  getMaxRepeatedEdits(): number {
    let max = 0;
    for (const count of this.editCountsByFile.values()) {
      if (count > max) {
        max = count;
      }
    }
    return max;
  }

  resetRepeatedEdits(): void {
    this.editCountsByFile.clear();
  }

  getSnapshot(nowMs: number = Date.now()): SignalSnapshot {
    const elapsedSinceLastCallSec =
      this.lastCallTimestampMs === null ? -1 : Math.max(0, (nowMs - this.lastCallTimestampMs) / 1000);

    return {
      turn: this.turn,
      touchedPaths: Array.from(this.touchedPathsSet),
      failedTestsCount: this.failedTestsCount,
      repeatedEditsCount: this.getMaxRepeatedEdits(),
      stalledTurnsCount: this.stalledTurnsCount,
      cleanTurnsStreak: this.cleanTurnsStreak,
      compactionOccurred: this.compactionPending,
      elapsedSinceLastCallSec
    };
  }
}

/**
 * Enforces policy.rules.step_down:
 * Step down from tier_2 -> tier_1 ONLY after `after_clean_turns` (2) clean turns
 * AND when the cache is cold (or at an isolated sub-task boundary), and never below a path floor.
 */
export function evaluateStepDown(params: {
  policy: PolicyConfig;
  currentTier: Tier;
  proposedTier: Tier;
  requiredFloorTier: Tier;
  cleanTurnsStreak: number;
  cacheWarm: boolean;
  isSubtaskBoundary?: boolean;
}): StepDownDecision {
  const {
    policy,
    currentTier,
    proposedTier,
    requiredFloorTier,
    cleanTurnsStreak,
    cacheWarm,
    isSubtaskBoundary = false
  } = params;

  if (proposedTier >= currentTier) {
    return {
      allowed: true,
      effectiveTier: proposedTier,
      ruleFired: null,
      reason: "no step-down requested"
    };
  }

  if (proposedTier < requiredFloorTier) {
    return {
      allowed: false,
      effectiveTier: Math.max(currentTier, requiredFloorTier) as Tier,
      ruleFired: "step_down_blocked_by_floor",
      reason: `Cannot step down to tier ${proposedTier}; sensitive path floor requires tier ${requiredFloorTier}`
    };
  }

  if (isSubtaskBoundary) {
    return {
      allowed: true,
      effectiveTier: proposedTier,
      ruleFired: "step_down_subtask_boundary",
      reason: "Step-down permitted at isolated sub-task boundary"
    };
  }

  const neededCleanTurns = policy.rules.step_down.after_clean_turns;
  if (cleanTurnsStreak < neededCleanTurns) {
    return {
      allowed: false,
      effectiveTier: currentTier,
      ruleFired: "step_down_held_clean_turns",
      reason: `Held at tier ${currentTier}: cleanTurnsStreak=${cleanTurnsStreak} < required ${neededCleanTurns}`
    };
  }

  if (policy.rules.step_down.only_when_cache_cold && cacheWarm) {
    return {
      allowed: false,
      effectiveTier: currentTier,
      ruleFired: "step_down_held_warm_cache",
      reason: `Held at tier ${currentTier}: cache is still warm and only_when_cache_cold=true`
    };
  }

  return {
    allowed: true,
    effectiveTier: proposedTier,
    ruleFired: "step_down_clean_and_cold",
    reason: `Stepped down to tier ${proposedTier} after ${cleanTurnsStreak} clean turns with cold cache`
  };
}

