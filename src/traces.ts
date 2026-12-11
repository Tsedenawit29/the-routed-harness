import fs from "node:fs";
import path from "node:path";
import type { CostBreakdownUsd, NormalizedUsage, SwitchEvaluation } from "./economics.js";
import type { ErrorSwitchEvent } from "./errors.js";
import type { StepDownDecision } from "./signals.js";
import type {
  EngineInput,
  EngineSuggestion,
  PolicyDecision,
  ReasoningEffort,
  Tier
} from "./types.js";

export type TaskOutcome = "pending" | "ok" | "tool_error" | "provider_error" | "completed";

export interface SubtaskContextAudit {
  subtaskId: string;
  goal: string;
  isolatedFromParentHistory: boolean;
  receivedContextChars: number;
  estimatedSpecTokens: number;
  includedFiles: string[];
}

export interface DecisionTraceRecord {
  timestamp: string;
  sessionId: string;
  level: "call" | "subtask";
  turn: number;
  callLatencyMs: number | null;
  exceededTargetLatency: boolean;
  engineInput: Omit<EngineInput, "taskText"> & { taskTextPreview: string };
  engineSuggestion: EngineSuggestion;
  policyDecision: PolicyDecision;
  stepDownDecision: StepDownDecision | null;
  economics: SwitchEvaluation;
  selectedModel: {
    tier: Tier;
    provider: string;
    modelId: string;
    effort: ReasoningEffort;
    switched: boolean;
    thinkingBlocksDropped: boolean;
  };
  usage: NormalizedUsage | null;
  actualSpendUsd: number;
  referenceCostUsd: number;
  referenceBreakdownUsd: CostBreakdownUsd;
  configABaselineCostUsd: number;
  errorEvent: ErrorSwitchEvent | null;
  subtaskContext: SubtaskContextAudit | null;
  taskOutcome: TaskOutcome;
}

export interface SessionTraceSummary {
  sessionId: string;
  totalDecisions: number;
  callDecisions: number;
  subtaskDecisions: number;
  tierMix: { tier_1: number; tier_2: number };
  switchCount: number;
  thinkingBlocksDroppedCount: number;
  actualSpendUsd: number;
  referenceSpendUsd: number;
  referenceBreakdownUsd: CostBreakdownUsd;
  estimatedPinnedConfigACostUsd: number;
  totalInputTokens: number;
  totalCachedReadTokens: number;
  totalUncachedInputTokens: number;
  totalOutputTokens: number;
  cacheHitRate: number;
  medianCallLatencyMs: number;
  wallClockMs: number;
}

export function sanitizeSessionId(sessionId: string): string {
  const cleaned = sessionId.trim().replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "default-session";
}

export function compactEngineInputForTrace(
  input: EngineInput
): Omit<EngineInput, "taskText"> & { taskTextPreview: string } {
  const { taskText, ...rest } = input;
  const preview = taskText.length > 160 ? `${taskText.slice(0, 157)}...` : taskText;
  return {
    ...rest,
    taskTextPreview: preview
  };
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return (left + right) / 2;
}

/**
 * Appends one JSONL record per routing decision to traces/<session-id>.jsonl
 * and provides session-level aggregation for `/route`, end-of-task receipts, and RESULTS.md.
 */
export class TraceLogger {
  private readonly tracesDir: string;
  private readonly sessionId: string;

  constructor(
    sessionId: string,
    tracesDir: string = path.resolve(process.cwd(), "traces")
  ) {
    this.sessionId = sanitizeSessionId(sessionId);
    this.tracesDir = tracesDir;
  }

  getTraceFilePath(): string {
    return path.join(this.tracesDir, `${this.sessionId}.jsonl`);
  }

  getSessionId(): string {
    return this.sessionId;
  }

  append(record: DecisionTraceRecord): void {
    fs.mkdirSync(this.tracesDir, { recursive: true });
    const line = `${JSON.stringify(record)}\n`;
    fs.appendFileSync(this.getTraceFilePath(), line, "utf8");
  }

  readAll(): DecisionTraceRecord[] {
    const filePath = this.getTraceFilePath();
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const records: DecisionTraceRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      records.push(JSON.parse(trimmed) as DecisionTraceRecord);
    }
    return records;
  }

  summarize(): SessionTraceSummary {
    return summarizeTraceRecords(this.sessionId, this.readAll());
  }
}

export function summarizeTraceRecords(
  sessionId: string,
  records: readonly DecisionTraceRecord[]
): SessionTraceSummary {
  let callDecisions = 0;
  let subtaskDecisions = 0;
  let tier1 = 0;
  let tier2 = 0;
  let switchCount = 0;
  let thinkingBlocksDroppedCount = 0;
  let actualSpendUsd = 0;
  let referenceSpendUsd = 0;
  let cachedInputCost = 0;
  let uncachedInputCost = 0;
  let outputCost = 0;
  let estimatedPinnedConfigACostUsd = 0;
  let totalInputTokens = 0;
  let totalCachedReadTokens = 0;
  let totalUncachedInputTokens = 0;
  let totalOutputTokens = 0;
  const latencies: number[] = [];
  let minStartMs: number | null = null;
  let maxEndMs: number | null = null;

  for (const rec of records) {
    if (rec.level === "subtask") {
      subtaskDecisions += 1;
    } else {
      callDecisions += 1;
    }
    if (rec.selectedModel.tier === 1) {
      tier1 += 1;
    } else {
      tier2 += 1;
    }
    if (rec.selectedModel.switched) {
      switchCount += 1;
    }
    if (rec.selectedModel.thinkingBlocksDropped) {
      thinkingBlocksDroppedCount += 1;
    }
    actualSpendUsd += rec.actualSpendUsd;
    referenceSpendUsd += rec.referenceCostUsd;
    cachedInputCost += rec.referenceBreakdownUsd?.cachedInput ?? 0;
    uncachedInputCost += rec.referenceBreakdownUsd?.uncachedInput ?? 0;
    outputCost += rec.referenceBreakdownUsd?.output ?? 0;
    estimatedPinnedConfigACostUsd += rec.configABaselineCostUsd;

    if (typeof rec.callLatencyMs === "number" && rec.callLatencyMs >= 0) {
      latencies.push(rec.callLatencyMs);
    }

    const endMs = Date.parse(rec.timestamp);
    if (!Number.isNaN(endMs)) {
      const startMs = endMs - (rec.callLatencyMs ?? 0);
      if (minStartMs === null || startMs < minStartMs) {
        minStartMs = startMs;
      }
      if (maxEndMs === null || endMs > maxEndMs) {
        maxEndMs = endMs;
      }
    }

    if (rec.usage) {
      totalInputTokens += rec.usage.totalInputTokens;
      totalCachedReadTokens += rec.usage.cachedReadTokens;
      totalUncachedInputTokens += rec.usage.uncachedInputTokens;
      totalOutputTokens += rec.usage.outputTokens;
    }
  }

  const cacheHitRate = totalInputTokens > 0 ? totalCachedReadTokens / totalInputTokens : 0;
  const wallClockMs =
    minStartMs !== null && maxEndMs !== null ? Math.max(0, maxEndMs - minStartMs) : 0;

  return {
    sessionId,
    totalDecisions: records.length,
    callDecisions,
    subtaskDecisions,
    tierMix: { tier_1: tier1, tier_2: tier2 },
    switchCount,
    thinkingBlocksDroppedCount,
    actualSpendUsd,
    referenceSpendUsd,
    referenceBreakdownUsd: {
      cachedInput: cachedInputCost,
      uncachedInput: uncachedInputCost,
      output: outputCost
    },
    estimatedPinnedConfigACostUsd,
    totalInputTokens,
    totalCachedReadTokens,
    totalUncachedInputTokens,
    totalOutputTokens,
    cacheHitRate,
    medianCallLatencyMs: computeMedian(latencies),
    wallClockMs
  };
}
