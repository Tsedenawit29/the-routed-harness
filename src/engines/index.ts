import { HeuristicEngine } from "./heuristic.js";
import { ScoredEngine, type ScoredEngineOptions } from "./scored.js";
import type { DecisionEngine } from "../types.js";

export type EngineKind = "heuristic" | "scored";

/**
 * Factory to swap between DecisionEngine implementations via config or ROUTER_ENGINE env var
 * without modifying policy.yaml.
 */
export function createDecisionEngine(
  kind: string = process.env.ROUTER_ENGINE ?? "heuristic",
  scoredOptions?: ScoredEngineOptions
): DecisionEngine {
  const normalized = kind.trim().toLowerCase();
  if (normalized === "scored" || normalized === "classifier") {
    return new ScoredEngine(scoredOptions);
  }
  if (normalized === "heuristic" || normalized === "") {
    return new HeuristicEngine();
  }
  throw new Error(`Unknown decision engine "${kind}". Expected "heuristic" or "scored".`);
}

