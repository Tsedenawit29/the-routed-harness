import {
  computeCallCosts,
  evaluateSwitchEconomics,
  getModelConfig,
  normalizeUsagePayload,
  type CallCostSummary,
  type NormalizedUsage
} from "./economics.js";
import { applyPolicy } from "./policy.js";
import { evaluateStepDown } from "./signals.js";
import {
  compactEngineInputForTrace,
  type DecisionTraceRecord,
  type SubtaskContextAudit,
  type TraceLogger
} from "./traces.js";
import type {
  DecisionEngine,
  EngineInput,
  PolicyConfig,
  ReasoningEffort,
  Tier
} from "./types.js";

export interface SubtaskContextFile {
  path: string;
  content: string;
}

export interface SubtaskRequest {
  subtaskId?: string;
  parentTurn: number;
  parentCurrentTier: Tier;
  goal: string;
  touchedPaths?: string[];
  constraints?: string[];
  contextFiles?: SubtaskContextFile[];
  expectedOutputTokens?: number;
}

export interface SubtaskExecutorPayload {
  subtaskId: string;
  tier: Tier;
  provider: string;
  modelId: string;
  effort: ReasoningEffort;
  writtenSpec: string;
}

export interface SubtaskExecutorResponse {
  outputText: string;
  rawUsage?: unknown;
}

export type SubtaskExecutor = (
  payload: SubtaskExecutorPayload
) => Promise<SubtaskExecutorResponse>;

export interface SubtaskExecutionResult {
  subtaskId: string;
  tier: Tier;
  provider: string;
  modelId: string;
  effort: ReasoningEffort;
  ruleFired: string;
  outputText: string;
  writtenSpec: string;
  contextAudit: SubtaskContextAudit;
  usage: NormalizedUsage;
  costs: CallCostSummary;
  traceRecord: DecisionTraceRecord;
}

/**
 * Builds an isolated written specification for a focused child sub-task without
 * copying the parent's multi-turn chat history or warm prompt prefix.
 */
export function buildSubtaskWrittenSpec(request: SubtaskRequest): string {
  const lines: string[] = [
    "# Focused Sub-Task Specification",
    "",
    "## Objective",
    request.goal.trim()
  ];

  if (request.touchedPaths && request.touchedPaths.length > 0) {
    lines.push("", "## Target Paths");
    for (const p of request.touchedPaths) {
      lines.push(`- ${p}`);
    }
  }

  if (request.constraints && request.constraints.length > 0) {
    lines.push("", "## Constraints");
    for (const c of request.constraints) {
      lines.push(`- ${c}`);
    }
  }

  if (request.contextFiles && request.contextFiles.length > 0) {
    lines.push("", "## Scoped Context Snippets");
    for (const file of request.contextFiles) {
      lines.push(`### ${file.path}`, "```", file.content, "```");
    }
  }

  return lines.join("\n");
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

/**
 * Level 2 Sub-Task Router:
 * Routes a focused sub-task into a fresh, isolated context (written spec only, no parent history),
 * enforces policy floors even on sub-tasks, logs exact received context + reference cost to JSONL,
 * and avoids polluting or invalidating the parent session's warm prefix cache.
 */
export class SubtaskRouter {
  private readonly policy: PolicyConfig;
  private readonly engine: DecisionEngine;
  private readonly traceLogger: TraceLogger;
  private readonly executor: SubtaskExecutor;
  private counter = 0;

  constructor(params: {
    policy: PolicyConfig;
    engine: DecisionEngine;
    traceLogger: TraceLogger;
    executor: SubtaskExecutor;
  }) {
    this.policy = params.policy;
    this.engine = params.engine;
    this.traceLogger = params.traceLogger;
    this.executor = params.executor;
  }

  async runSubtask(request: SubtaskRequest, nowIso?: string): Promise<SubtaskExecutionResult> {
    this.counter += 1;
    const subtaskId = request.subtaskId ?? `subtask-${request.parentTurn}-${this.counter}`;
    const touchedPaths = [
      ...(request.touchedPaths ?? []),
      ...(request.contextFiles?.map((f) => f.path) ?? [])
    ];
    const uniquePaths = Array.from(new Set(touchedPaths));

    const writtenSpec = buildSubtaskWrittenSpec({
      ...request,
      touchedPaths: uniquePaths
    });
    const estimatedSpecTokens = Math.max(1, Math.ceil(writtenSpec.length / 4));

    const childInput: EngineInput = {
      turn: 1,
      taskText: request.goal,
      touchedPaths: uniquePaths,
      prefixTokens: estimatedSpecTokens,
      cacheWarm: false,
      failedTestsCount: 0,
      repeatedEditsCount: 0,
      stalledTurnsCount: 0,
      currentTier: this.policy.default_tier
    };

    const suggestion = await this.engine.suggest(childInput);
    const policyDecision = applyPolicy(this.policy, childInput, suggestion);
    const requiredFloorTier = getRequiredFloorForPaths(this.policy, uniquePaths);

    const stepDownDecision = evaluateStepDown({
      policy: this.policy,
      currentTier: request.parentCurrentTier,
      proposedTier: policyDecision.finalTier,
      requiredFloorTier,
      cleanTurnsStreak: 0,
      cacheWarm: false,
      isSubtaskBoundary: true
    });

    const economics = evaluateSwitchEconomics({
      policy: this.policy,
      currentTier: request.parentCurrentTier,
      targetTier: stepDownDecision.effectiveTier,
      prefixTokens: estimatedSpecTokens,
      expectedNewInputTokens: 0,
      expectedOutputTokens: request.expectedOutputTokens ?? 400,
      elapsedSinceLastCallSec: -1,
      compactionOccurred: false,
      forcedByPolicy: policyDecision.overrodeEngine,
      isSubtaskBoundary: true
    });

    const chosenTier = economics.effectiveTier;
    const chosenModel = getModelConfig(this.policy, chosenTier);

    const startMs = Date.now();
    const response = await this.executor({
      subtaskId,
      tier: chosenTier,
      provider: chosenModel.provider,
      modelId: chosenModel.model_id,
      effort: policyDecision.effort,
      writtenSpec
    });
    const callLatencyMs = Math.max(0, Date.now() - startMs);

    const usage: NormalizedUsage = response.rawUsage
      ? normalizeUsagePayload(response.rawUsage)
      : {
          providerFormat: "generic",
          totalInputTokens: estimatedSpecTokens,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          uncachedInputTokens: estimatedSpecTokens,
          outputTokens: Math.max(1, Math.ceil(response.outputText.length / 4)),
          totalTokens: estimatedSpecTokens + Math.max(1, Math.ceil(response.outputText.length / 4))
        };

    const costs = computeCallCosts(this.policy, chosenTier, usage);

    const contextAudit: SubtaskContextAudit = {
      subtaskId,
      goal: request.goal,
      isolatedFromParentHistory: true,
      receivedContextChars: writtenSpec.length,
      estimatedSpecTokens,
      includedFiles: request.contextFiles?.map((f) => f.path) ?? []
    };

    const traceRecord: DecisionTraceRecord = {
      timestamp: nowIso ?? new Date().toISOString(),
      sessionId: this.traceLogger.getSessionId(),
      level: "subtask",
      turn: request.parentTurn,
      callLatencyMs,
      exceededTargetLatency: callLatencyMs > this.policy.limits.target_latency_ms,
      engineInput: compactEngineInputForTrace(childInput),
      engineSuggestion: suggestion,
      policyDecision,
      stepDownDecision,
      economics,
      selectedModel: {
        tier: chosenTier,
        provider: chosenModel.provider,
        modelId: chosenModel.model_id,
        effort: policyDecision.effort,
        switched: chosenTier !== request.parentCurrentTier,
        thinkingBlocksDropped: false
      },
      usage,
      actualSpendUsd: costs.actualSpendUsd,
      referenceCostUsd: costs.referenceCostUsd,
      referenceBreakdownUsd: costs.referenceBreakdownUsd,
      configABaselineCostUsd: costs.configABaselineCostUsd,
      errorEvent: null,
      subtaskContext: contextAudit,
      taskOutcome: "completed"
    };

    this.traceLogger.append(traceRecord);

    return {
      subtaskId,
      tier: chosenTier,
      provider: chosenModel.provider,
      modelId: chosenModel.model_id,
      effort: policyDecision.effort,
      ruleFired: policyDecision.ruleFired,
      outputText: response.outputText,
      writtenSpec,
      contextAudit,
      usage,
      costs,
      traceRecord
    };
  }
}

