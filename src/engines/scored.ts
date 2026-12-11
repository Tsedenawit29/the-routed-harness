import type { DecisionEngine, EngineInput, EngineSuggestion, ReasoningEffort, Tier } from "../types.js";

export type ExternalClassifierFn = (input: EngineInput) => Promise<Partial<EngineSuggestion>>;

export interface ScoredEngineOptions {
  /** Optional lightweight hosted classifier with automatic deterministic fallback on failure. */
  classifier?: ExternalClassifierFn;
  /** Probability threshold [0, 1] above which tier_2 is suggested. Defaults to 0.55. */
  threshold?: number;
}

const WEIGHTS = {
  bias: -1.15,
  turnNorm: 0.45,
  prefixNorm: 0.65,
  touchedPathsNorm: 0.85,
  failedTests: 1.9,
  repeatedEdits: 1.35,
  stalledTurns: 1.4,
  sensitivePath: 2.2,
  warmTier2: 0.5,
  simpleKeywords: -1.1,
  complexKeywords: 0.95
} as const;

function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-z));
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Second swappable DecisionEngine: weighted logistic feature scorer with optional
 * hosted classifier delegate and deterministic zero-spend fallback.
 */
export class ScoredEngine implements DecisionEngine {
  readonly name = "scored";
  private readonly classifier?: ExternalClassifierFn;
  private readonly threshold: number;

  constructor(options: ScoredEngineOptions = {}) {
    this.classifier = options.classifier;
    this.threshold = options.threshold ?? 0.55;
  }

  async suggest(input: EngineInput): Promise<EngineSuggestion> {
    if (this.classifier) {
      try {
        const remote = await this.classifier(input);
        if (remote.suggestedTier === 1 || remote.suggestedTier === 2) {
          return {
            engineName: this.name,
            suggestedTier: remote.suggestedTier,
            effort: remote.effort ?? (remote.suggestedTier === 2 ? "high" : "low"),
            confidence: typeof remote.confidence === "number" ? clamp01(remote.confidence) : 0.75,
            reason: remote.reason ?? "scored(hosted classifier)"
          };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const fallback = this.scoreDeterministic(input);
        return {
          ...fallback,
          reason: `${fallback.reason} [classifier fallback: ${message}]`
        };
      }
    }

    return this.scoreDeterministic(input);
  }

  private scoreDeterministic(input: EngineInput): EngineSuggestion {
    const turnNorm = clamp01(input.turn / 10);
    const prefixNorm = clamp01(input.prefixTokens / 24000);
    const touchedPathsNorm = clamp01(input.touchedPaths.length / 6);
    const hasSensitive = input.touchedPaths.some((p) => /(?:^|\/)(?:payments|auth)(?:\/|$)/i.test(p)) ? 1 : 0;
    const hasSimple = /\b(format|list|rename|summarize|summary|typo)\b/i.test(input.taskText) ? 1 : 0;
    const hasComplex = /\b(architect|audit|debug|fix|implement|migration|refactor|review|security)\b/i.test(
      input.taskText
    )
      ? 1
      : 0;

    const logit =
      WEIGHTS.bias +
      WEIGHTS.turnNorm * turnNorm +
      WEIGHTS.prefixNorm * prefixNorm +
      WEIGHTS.touchedPathsNorm * touchedPathsNorm +
      WEIGHTS.failedTests * Math.min(2, input.failedTestsCount) +
      WEIGHTS.repeatedEdits * clamp01(input.repeatedEditsCount / 3) +
      WEIGHTS.stalledTurns * clamp01(input.stalledTurnsCount / 3) +
      WEIGHTS.sensitivePath * hasSensitive +
      WEIGHTS.warmTier2 * (input.cacheWarm && input.currentTier === 2 ? 1 : 0) +
      WEIGHTS.simpleKeywords * hasSimple +
      WEIGHTS.complexKeywords * hasComplex;

    const probTier2 = sigmoid(logit);
    const suggestedTier: Tier = probTier2 >= this.threshold ? 2 : 1;
    const effort: ReasoningEffort =
      suggestedTier === 2 ? (probTier2 >= 0.78 ? "high" : "medium") : probTier2 >= 0.35 ? "medium" : "low";
    const confidence = Number((suggestedTier === 2 ? probTier2 : 1 - probTier2).toFixed(2));

    return {
      engineName: this.name,
      suggestedTier,
      effort,
      confidence,
      reason: `scored(p_tier2=${probTier2.toFixed(2)}, threshold=${this.threshold})`
    };
  }
}

