export type Tier = 1 | 2;
export type ReasoningEffort = "low" | "medium" | "high";

export interface ModelConfig {
  role: string;
  provider: string;
  model_id: string;
  actual_spend_usd: number;
  input_per_1m_usd: number;
  output_per_1m_usd: number;
  cache_read_multiplier: number;
  cache_write_multiplier: number;
  cache_ttl_sec: number;
}

export interface PolicyConfig {
  version: string;
  price_checked_date: string;
  default_tier: Tier;
  floor_tier: Tier;
  limits: {
    max_reference_cost_usd_per_task: number;
    target_latency_ms: number;
  };
  models: Record<`tier_${Tier}`, ModelConfig>;
  sensitive_paths: Array<{ pattern: string; min_tier: Tier }>;
  rules: {
    step_up: {
      on_failed_tests: boolean;
      on_repeated_file_edits: number;
      on_stalled_turns: number;
    };
    step_down: {
      after_clean_turns: number;
      only_when_cache_cold: boolean;
    };
    no_switch: {
      min_savings_ratio: number;
      block_if_warm_switch_cost_exceeds_stay: boolean;
    };
    error_handling: {
      on_413: string;
      on_429: string;
      on_503: string;
    };
  };
}

export interface EngineInput {
  turn: number;
  taskText: string;
  touchedPaths: string[];
  prefixTokens: number;
  cacheWarm: boolean;
  failedTestsCount: number;
  repeatedEditsCount: number;
  stalledTurnsCount: number;
  currentTier: Tier;
  cumulativeReferenceCostUsd?: number;
}

export interface EngineSuggestion {
  engineName: string;
  suggestedTier: Tier;
  effort: ReasoningEffort;
  confidence: number;
  reason: string;
}

export interface DecisionEngine {
  readonly name: string;
  suggest(input: EngineInput): Promise<EngineSuggestion>;
}

export interface PolicyDecision {
  finalTier: Tier;
  effort: ReasoningEffort;
  ruleFired: string;
  overrodeEngine: boolean;
  reason: string;
}