import type { DecisionEngine, EngineInput, EngineSuggestion, ReasoningEffort, Tier } from "../types.js";

const COMPLEX_TASK_RE = /\b(architect|architecture|audit|bug|debug|fix|implement|migration|payments|auth|refactor|review|security|test|trace)\b/i;
const SIMPLE_TASK_RE = /\b(format|list|rename|short|status|summarize|summary|typo|wording)\b/i;
const SENSITIVE_HINT_RE = /(?:^|\/)(?:payments|auth)(?:\/|$)/i;

/**
 * Deterministic, zero-LLM decision engine.
 * Scores session features (turn count, touched paths, prompt size, failure/stall signals,
 * and task intent) without modifying prompts or calling any external model.
 */
export class HeuristicEngine implements DecisionEngine {
  readonly name = "heuristic";

  async suggest(input: EngineInput): Promise<EngineSuggestion> {
    let score = 0;
    const reasons: string[] = [];

    const hasSensitivePath = input.touchedPaths.some((p) => SENSITIVE_HINT_RE.test(p));
    if (hasSensitivePath) {
      score += 3.0;
      reasons.push("sensitive path touched");
    }

    if (input.failedTestsCount > 0) {
      score += 2.5;
      reasons.push(`failedTests=${input.failedTestsCount}`);
    }

    if (input.repeatedEditsCount >= 3) {
      score += 2.0;
      reasons.push(`repeatedEdits=${input.repeatedEditsCount}`);
    }

    if (input.stalledTurnsCount >= 3) {
      score += 2.0;
      reasons.push(`stalledTurns=${input.stalledTurnsCount}`);
    }

    if (input.touchedPaths.length >= 4) {
      score += 1.25;
      reasons.push(`multiFileCount=${input.touchedPaths.length}`);
    }

    if (input.prefixTokens >= 12000) {
      score += 1.0;
      reasons.push(`largePrefix=${input.prefixTokens}`);
    }

    if (input.turn >= 6) {
      score += 0.75;
      reasons.push(`deepTurn=${input.turn}`);
    }

    if (COMPLEX_TASK_RE.test(input.taskText)) {
      score += 1.5;
      reasons.push("complex intent keywords");
    }

    if (SIMPLE_TASK_RE.test(input.taskText) && !hasSensitivePath && input.failedTestsCount === 0) {
      score -= 1.75;
      reasons.push("simple task keywords");
    }

    if (input.cacheWarm && input.currentTier === 2) {
      score += 0.75;
      reasons.push("warm tier_2 continuity");
    }

    const suggestedTier: Tier = score >= 2.25 ? 2 : 1;
    const effort: ReasoningEffort =
      suggestedTier === 2 ? (score >= 4.0 ? "high" : "medium") : score >= 1.0 ? "medium" : "low";
    const margin = Math.abs(score - 2.25);
    const confidence = Number(Math.min(0.98, Math.max(0.55, 0.6 + margin * 0.1)).toFixed(2));

    return {
      engineName: this.name,
      suggestedTier,
      effort,
      confidence,
      reason: reasons.length > 0 ? `heuristic(score=${score.toFixed(2)}): ${reasons.join(", ")}` : "heuristic baseline tier_1"
    };
  }
}

