import type { EngineInput, EngineSuggestion, PolicyConfig, PolicyDecision, Tier } from "./types.js";

/**
 * Validates required policy keys at startup.
 * Fails loudly instead of silently falling back to tier_1 (guards against policy-schema-drift).
 */
export function validatePolicy(raw: unknown): PolicyConfig {
  if (!raw || typeof raw !== "object") {
    throw new Error("Policy validation failed: policy must be an object");
  }
  const p = raw as Record<string, unknown>;
  const required = [
    "version",
    "price_checked_date",
    "default_tier",
    "floor_tier",
    "limits",
    "models",
    "sensitive_paths",
    "rules"
  ];
  for (const key of required) {
    if (!(key in p)) {
      throw new Error(`Policy validation failed: missing required key "${key}"`);
    }
  }
  return raw as PolicyConfig;
}

function matchesPrefix(filePath: string, pattern: string): boolean {
  const prefix = pattern.replace("/**", "");
  return filePath === prefix || filePath.startsWith(`${prefix}/`);
}

/**
 * Policy always runs AFTER the engine.
 * Nothing in the task text or engine suggestion can push a decision below a path floor.
 */
export function applyPolicy(
  policy: PolicyConfig,
  input: EngineInput,
  suggestion: EngineSuggestion
): PolicyDecision {
  let requiredFloor: Tier = 1;
  let matchedPattern: string | null = null;

  for (const filePath of input.touchedPaths) {
    for (const rule of policy.sensitive_paths) {
      if (matchesPrefix(filePath, rule.pattern) && rule.min_tier > requiredFloor) {
        requiredFloor = rule.min_tier;
        matchedPattern = rule.pattern;
      }
    }
  }

  if (suggestion.suggestedTier < requiredFloor) {
    return {
      finalTier: requiredFloor,
      effort: suggestion.effort,
      ruleFired: `sensitive_path_floor:${matchedPattern}`,
      overrodeEngine: true,
      reason: `Engine suggested tier ${suggestion.suggestedTier}, raised to floor tier ${requiredFloor} for ${matchedPattern}`
    };
  }

  if (
    (policy.rules.step_up.on_failed_tests && input.failedTestsCount > 0) ||
    input.repeatedEditsCount >= policy.rules.step_up.on_repeated_file_edits ||
    input.stalledTurnsCount >= policy.rules.step_up.on_stalled_turns
  ) {
    const steppedTier = Math.min(2, Math.max(suggestion.suggestedTier, input.currentTier + 1)) as Tier;
    if (steppedTier > suggestion.suggestedTier) {
      return {
        finalTier: steppedTier,
        effort: "high",
        ruleFired: "signal_step_up",
        overrodeEngine: true,
        reason: `Stepped up to tier ${steppedTier} due to run-time failure/stall signals`
      };
    }
  }

  return {
    finalTier: suggestion.suggestedTier,
    effort: suggestion.effort,
    ruleFired: "engine_accepted",
    overrodeEngine: false,
    reason: suggestion.reason
  };
}