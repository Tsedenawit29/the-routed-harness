# Copperline Pi Model Router — Technical Architecture

![Copperline Pi Model Router Architecture](assets/router-architecture.svg)

---

## 1. Execution Flow Inside `@earendil-works/pi-coding-agent@1.9.1`

`copperline-pi-router` attaches to Pi's `ExtensionAPI` via `extensions/router.ts` (`pi -e ./extensions/router.ts`):

1. **Startup (`loadAndValidatePolicyFile`):** Parses [policy.yaml](../policy.yaml) with a strict zero-dependency YAML parser ([src/policy-loader.ts](../src/policy-loader.ts)) and validates every required top-level and nested section ([src/policy.ts](../src/policy.ts)). Missing or renamed keys fail closed immediately.
2. **`before_agent_start` (Read-Only):** Extracts user prompt text and explicitly referenced paths via `PATH_TOKEN_RE` (e.g. `payments/ledger.ts`), returning `undefined`. The extension does **not** register `context`, `context_with_system`, or `before_provider_request` hooks, so Pi's system prompt, tool list, and history prefix remain byte-identical across turns.
3. **`turn_start` (Per-Call Routing):** Runs the 4-stage decision pipeline before each LLM call:
   - **Stage 1 — Swappable Decision Engine ([src/engines/](../src/engines/)):** `HeuristicEngine` (deterministic session-feature rules, zero LLM) or `ScoredEngine` (weighted logistic regression over session features with optional hosted classifier delegate), chosen via `ROUTER_ENGINE` without modifying `policy.yaml`.
   - **Stage 2 — Policy Guard ([src/policy.ts](../src/policy.ts)):** Enforces `payments/**` and `auth/**` sensitive path floors (`tier_2`) whenever a matching path is identified in prompt text or tool arguments, applies the `$1.50` per-task reference cost ceiling (`task_cost_ceiling_cap`) on non-floor calls, and triggers `signal_step_up` (`effort: "high"`) on failed tests, `>= 3` repeated file edits, or `>= 3` stalled turns.
   - **Stage 3 — Step-Down Guard ([src/signals.ts](../src/signals.ts)):** Requires `>= 2` consecutive clean turns **and** a cold cache (or isolated sub-task boundary) before stepping down from `tier_2` to `tier_1`.
   - **Stage 4 — Cache Switch-Cost Economics ([src/economics.ts](../src/economics.ts)):** Computes `stayCostUsd` vs. `switchCostUsd` from `prefixTokens`, `cacheWarm` (`!compactionOccurred && 0 <= elapsedSinceLastCallSec < cache_ttl_sec`), and read/write multipliers. When `cacheWarm === true`, staying uses `currentModel.cache_read_multiplier` (`0.05x` on Tier 2, `0.40x` on Tier 1) while switching always pays `targetModel.cache_write_multiplier` (`1.00x`); when `cacheWarm === false`, staying already pays `1.00x` so switches are unblocked. Warm switches are blocked if `switchCostUsd > stayCostUsd` or savings `< 15%` unless forced by policy or at a sub-task boundary.
   - Applies the winning tier and effort through `await pi.setModel(...)` and `pi.setThinkingLevel(...)`.
4. **`tool_result` & `session_before_compact` / `session_compact`:** Tracks file edits and verification command exit codes, and treats Pi compaction events as immediate cache resets (`cacheWarm = false`) while logging `thinkingBlocksDropped: true` on cross-provider transitions.
5. **`turn_end` & `agent_end`:** Normalizes reported provider usage payloads (`cached_tokens`, `cache_read_input_tokens`, `cachedContentTokenCount`), records per-call wall latency (`callLatencyMs`), enforces `413` / `429` / `503` guardrails ([src/errors.ts](../src/errors.ts)), appends one JSONL record to `traces/<session-id>.jsonl` ([src/traces.ts](../src/traces.ts)), and prints the End-of-Task Receipt ([src/commands.ts](../src/commands.ts)).

---

## 2. Two Levels of Routing: Context & Cost Accounting

| Routing Level | Hook / Entrypoint | Context Received by Model | Cache & Cost Behavior |
| --- | --- | --- | --- |
| **Level 1: Per-Call Session Routing** | `turn_start` (`extensions/router.ts`) | Full Pi session system prompt, registered tool schemas, and multi-turn conversation history (`prefixTokens`). | Preserves warm provider KV cache when staying on the active model (`0.05x` read on Tier 2, `0.40x` read on Tier 1). Cross-provider switches pay `1.00x` cold write and log `thinkingBlocksDropped: true`. |
| **Level 2: Isolated Sub-Task Routing** | `route_subtask` tool (`src/subtask.ts`) | Fresh written specification (`Objective`, `Target Paths`, `Constraints`, and bounded `Scoped Context Snippets`) with **zero parent conversation history**. | Child pays only for its compact written spec (`receivedContextChars` / `estimatedSpecTokens` logged in `subtaskContext`), leaving the parent session's warm prefix cache completely intact while still enforcing `payments/**` and `auth/**` floors. |

---

## 3. Why Warm Cache Switches Can Lose Money

On a `40,000`-token warm prefix on Tier 2 (`gemini-4-hydrogen`, `$1.50 / 1M` input, `0.05x` warm read = **`$0.075 / 1M`**) with `1,000` new input tokens and `600` output tokens:
- **Stay on warm Tier 2:** `$0.00300` (cached prefix) + `$0.00150` (new input) + `$0.00450` (output) = **`$0.00900`**
- **Switch to cold Tier 1 (`nemotron`, `$0.25 / 1M` cold write):** `$0.01000` (cold prefix) + `$0.00025` (new input) + `$0.00120` (output) = **`$0.01145`**

Even though Tier 1 is `6.0x` cheaper on uncached input, switching while Tier 2's cache is warm makes the immediate call **27% more expensive** (`$0.01145 > $0.00900`). `evaluateSwitchEconomics` blocks that switch (`warm_cache_switch_cost_exceeds_stay`) until an idle gap (`>= 300s`), a Pi compaction reset, or an isolated sub-task boundary makes the switch genuinely profitable.

