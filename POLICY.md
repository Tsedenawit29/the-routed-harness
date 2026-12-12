# Copperline Pi Model Router — Routing Policy Specification (`v1.0.0`)

This document specifies every rule enforced by `copperline-pi-router` and matches [policy.yaml](policy.yaml) (`version: "1.0.0"`, `price_checked_date: "2026-12-11"`) and the TypeScript implementation (`src/policy.ts`, `src/policy-loader.ts`, `src/signals.ts`, `src/economics.ts`, `src/errors.ts`, `src/subtask.ts`, `src/commands.ts`, `extensions/router.ts`) **1:1**.

---

## 1. Fail-Closed Startup Validation (`src/policy.ts`, `src/policy-loader.ts`)

1. At extension startup, `loadAndValidatePolicyFile` parses `policy.yaml` and calls `validatePolicy`.
2. All 8 top-level keys are mandatory:
   - `version`
   - `price_checked_date`
   - `default_tier` (`1`)
   - `floor_tier` (`2`)
   - `limits` (`max_reference_cost_usd_per_task: 1.50`, `target_latency_ms: 4000`)
   - `models` (`tier_1`, `tier_2` with non-empty `model_id`)
   - `sensitive_paths` (list of `{ pattern, min_tier }`)
   - `rules` (`step_up`, `step_down`, `no_switch`, `error_handling`)
3. If `policy.yaml` is missing, malformed, or any required key is omitted or renamed (e.g., `floor_tier` renamed to `min_tier`), startup **throws an error immediately** rather than silently defaulting to `tier_1` (prevents `policy-schema-drift`).

---

## 2. Model Pool, `$0.00` Free-Tier Rules & Task Limits (`policy.yaml`, `src/economics.ts`)

| Tier | Config Label | Role | Provider | Model ID | Actual Spend | Ref Input / 1M | Ref Output / 1M | Cache Read Multiplier | Cache Write Multiplier | Cache TTL |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `1` (`default_tier`) | Config B | `lower_default` | `openrouter` | `nvidia/nemotron-3-ultra-550b-a55b:free` | `$0.00` | `$0.25` | `$2.00` | `0.40x` | `1.00x` | `300s` |
| `2` (`floor_tier`) | Config A | `higher_frontier` | `google` | `gemini-4-hydrogen` | `$0.00` | `$1.50` | `$7.50` | `0.05x` | `1.00x` | `300s` |

- **Reference price gap:** `6.0x` input (`$1.50 / $0.25`) and `3.75x` output (`$7.50 / $2.00`), clearing `>= 3x` on both dimensions.
- **Per-task reference cost ceiling (`limits.max_reference_cost_usd_per_task: 1.50`):** Once cumulative task reference spend reaches `$1.50`, `applyPolicy` caps non-sensitive calls to `tier_1` (`ruleFired: "task_cost_ceiling_cap"`), while **still enforcing `tier_2` on `payments/**` and `auth/**` floors**.
- **Per-call latency target (`limits.target_latency_ms: 4000`):** Every call's wall duration (`callLatencyMs`) is measured and flagged (`exceededTargetLatency: true` when `> 4000ms`) in `traces/<session-id>.jsonl`, and median call latency is reported in receipts.
- **API keys:** Loaded strictly from `.env` / environment variables (`OPENROUTER_API_KEY`, `GEMINI_API_KEY`, plus optional `*_BACKUP` keys); never hardcoded and never written to traces.
- **Dual spend & cost-split reporting:** Every trace record and end-of-task receipt tracks `Actual spend: $0.00` alongside `Reference spend` split into **cached input**, **uncached input**, and **output** (`normalizeUsagePayload` handles OpenAI/OpenRouter `cached_tokens`, Anthropic `cache_read_input_tokens` / `cache_creation_input_tokens`, and Google `cachedContentTokenCount`).

---

## 3. Strict Pipeline Order: Policy Always Executes After the Engine (`extensions/router.ts`)

Before every LLM call (Level 1 `turn_start`) and every isolated sub-task (Level 2 `SubtaskRouter.runSubtask`), the router executes in fixed order:

1. **Swappable Decision Engine (`src/engines/heuristic.ts` or `src/engines/scored.ts`):** Selected via `ROUTER_ENGINE` (`"heuristic"` default, `"scored"` alternative) without editing `policy.yaml`; produces `EngineSuggestion` (`suggestedTier`, `effort`, `confidence`, `reason`).
2. **Policy Guard (`applyPolicy` in `src/policy.ts`):** Enforces sensitive path floors first, per-task `$1.50` cost ceiling second, and run-time step-up signals third.
3. **Step-Down Guard (`evaluateStepDown` in `src/signals.ts`):** Holds `tier_2 -> tier_1` transitions unless clean-turn and cold-cache conditions are met.
4. **Cache Switch-Cost Economics (`evaluateSwitchEconomics` in `src/economics.ts`):** Compares stay vs. switch reference cost and blocks uneconomical warm-cache switches unless forced by policy or at an isolated sub-task boundary.

Outgoing system prompts and conversation history prefixes are **never** rewritten outside Level 2 sub-tasks: `before_agent_start` returns `undefined`, and the extension registers no `context`, `context_with_system`, or `before_provider_request` hooks (prevents `prompt-prefix-cache-reset`).

---

## 4. Sensitive Path Floors (`sensitive_paths`)

- `payments/**` → `min_tier: 2` (`ruleFired: "sensitive_path_floor:payments/**"`)
- `auth/**` → `min_tier: 2` (`ruleFired: "sensitive_path_floor:auth/**"`)

Nothing in task wording, engine output, cost ceilings, or `429` error fallbacks can route a turn or sub-task below `min_tier: 2` **once a matching sensitive path is identified**. Path identification happens through three concrete inputs:
- Prompt path tokens extracted read-only in `before_agent_start` via `PATH_TOKEN_RE` (`\b(?:payments|auth|src|extensions|docs|tests|eval|interim)\/[A-Za-z0-9._/-]+`),
- File path arguments (`path`, `filePath`, `file`) inspected on `tool_execution_start`, `tool_execution_end`, and `tool_result`, or
- Explicit `touchedPaths` passed to a Level 2 `route_subtask` invocation.

*(Condition boundary: if a prompt mentions billing or login in prose without naming a `payments/**` or `auth/**` path token, `requiredFloorTier` stays `1` until a tool accesses or a prompt names a matching path.)*

---

## 5. Run-Time Step-Up & Step-Down Rules (`rules.step_up`, `rules.step_down`)

### Step-Up (`src/policy.ts`, `src/signals.ts`)
Escalates to `tier_2` with `effort: "high"` (`ruleFired: "signal_step_up"`, `forcedByPolicy: true`) when below the non-sensitive cost ceiling and any condition holds:
- `on_failed_tests: true` — `failedTestsCount > 0` (non-zero exit on test/typecheck/build verification commands).
- `on_repeated_file_edits: 3` — `repeatedEditsCount >= 3` edits to the same file.
- `on_stalled_turns: 3` — `stalledTurnsCount >= 3` consecutive turns without forward progress.

### Step-Down (`src/signals.ts` `evaluateStepDown`)
Permits `tier_2 -> tier_1` step-down only when **all** conditions hold:
- Target tier does not violate a `sensitive_paths` floor (`step_down_blocked_by_floor` otherwise).
- Either at an isolated Level 2 sub-task boundary (`step_down_subtask_boundary`), **or**:
  - `cleanTurnsStreak >= 2` (`after_clean_turns: 2`; `step_down_held_clean_turns` otherwise), **and**
  - `cacheWarm === false` (`only_when_cache_cold: true`; `step_down_held_warm_cache` otherwise).

---

## 6. Cache Warmth, Context Integrity & Switch-Cost Guard (`rules.no_switch`, `src/economics.ts`)

- **Cache warmth (`isPrefixCacheWarm`):** `true` iff `!compactionOccurred && 0 <= elapsedSinceLastCallSec < cache_ttl_sec` (`300s`).
- **How `cacheWarm` changes `stayCostUsd` vs. `switchCostUsd` (`evaluateSwitchEconomics`):**
  - **Staying on `currentTier`:** Prices `prefixTokens` using `stayMultiplier = cacheWarm ? currentModel.cache_read_multiplier : currentModel.cache_write_multiplier` (`0.05x` warm vs. `1.00x` cold on Tier 2; `0.40x` warm vs. `1.00x` cold on Tier 1), plus uncached `expectedNewInputTokens` and `expectedOutputTokens`.
  - **Switching to `targetTier` mid-session:** Always loses the active provider KV prefix cache and prices `prefixTokens` at `targetModel.cache_write_multiplier` (`1.00x` cold write on both tiers).
  - **Consequence:** When `cacheWarm === true`, staying receives the discounted `cache_read_multiplier` while switching pays `1.00x` cold write; when `cacheWarm === false` (cold after `>= 300s` idle gap or Pi compaction), staying already pays `1.00x` cold write, so switching proceeds immediately (`blockedReason: null`).
- **Four context-integrity rules:**
  1. **Zero main-session rewriting:** `extensions/router.ts` registers no `context`, `context_with_system`, or `before_provider_request` hooks, and `before_agent_start` returns `undefined`, leaving Pi's system prompt, tool list, and message history intact.
  2. **Compaction reset:** Both `session_before_compact` and `session_compact` mark `compactionOccurred = true` (`cacheWarm = false` on the next call).
  3. **Cross-model thinking-block drop logging:** Provider switches (`openrouter` <-> `google`) record `thinkingBlocksDropped: true` in switch logs and JSONL traces because Pi drops foreign thinking blocks across providers.
  4. **Level 2 isolated child spec (`buildSubtaskWrittenSpec`):** `route_subtask` sends only a fresh written specification (`Objective`, plus optional `Target Paths`, `Constraints`, and `Scoped Context Snippets`) with zero parent history.
- **Warm switch blocking (`evaluateSwitchEconomics`):** Unless `forcedByPolicy === true` or `isSubtaskBoundary === true`, when `cacheWarm === true`:
  - `block_if_warm_switch_cost_exceeds_stay: true` — blocks switch if `switchCostUsd > stayCostUsd` (`warm_cache_switch_cost_exceeds_stay`).
  - `min_savings_ratio: 0.15` — blocks warm step-down if `(stayCostUsd - switchCostUsd) / stayCostUsd < 0.15` (`warm_cache_insufficient_savings`).

---

## 7. Provider Error Guardrails (`rules.error_handling`, `src/errors.ts`)

- **HTTP `413` (`on_413: "shorten_or_switch_provider"`):** Never retries the identical oversized payload (`retrySameRequest: false`); triggers compaction (`shorten_context`) and switches `tier_1 -> tier_2` if permitted.
- **HTTP `429` (`on_429: "backoff_then_switch_key_or_provider"`):** Applies exponential backoff (`Retry-After` respected), rotates to a `.env` `*_BACKUP` key on the same tier/provider first (`backoff_and_rotate_key`), otherwise switches provider **only if** `alternateTier >= requiredFloorTier` (`backoff_and_switch_provider`). On sensitive `payments/**` or `auth/**` paths without a backup Tier 2 key, refuses to downgrade to Tier 1 (`backoff_same_tier_floor_locked`, preventing `rate-limit-fallback-bypass`).
- **HTTP `503` (`on_503: "retry_backoff_then_switch_key_or_provider"`):** Retries once with exponential backoff on `attempt === 0` (`retry_with_backoff`), then rotates key or switches provider on `attempt >= 1` while enforcing sensitive path floors.

---

## 8. Engineer Controls, Kill Switch & Traces (`src/commands.ts`, `src/traces.ts`)

- `/route` (`/route status`, `/route why`): Prints latest decisions in plain English (selected model, engine suggestion, policy rule fired, stay vs. switch reference estimate, and post-call costs).
- `/route off [tier]`: Single-command kill switch disabling dynamic routing and pinning Pi to one model (defaults to Tier 2 / Config A `gemini-4-hydrogen` for floor safety; `ruleFired: "manual_route_off_pinned"`). `/route on` re-enables routing.
- `/route receipt` & `agent_end`: Prints model mix, `Actual spend: $0.00`, `Reference spend` (split into cached input, uncached input, and output), `Cache hit rate`, `Median latency / wall-clock`, `Model switches`, and `Estimated reference cost if pinned to Config A (gemini-4-hydrogen) [ESTIMATE]`.
- `traces/<session-id>.jsonl`: Appends one JSONL audit line per Level 1 call and Level 2 `route_subtask` invocation.
