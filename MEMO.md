# Executive Decision Memo: Copperline Pi Model Router (`MEMO.md`)

**Recommendation: Do not enable Copperline adaptive Level-1 routing (`Config Best`) over pinned baselines in production with the current policy and free-tier model pool.** Keep pinned **Config B (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`)** as the working free-tier default when quota continuity matters, or pinned **Config A (`google/gemini-4-hydrogen`)** only with paid-tier quota headroom, until `on_stalled_turns` escalation and cross-provider handoffs are restricted to isolated Level 2 sub-tasks.

---

## 1. What Routing Saved or Cost (`RESULTS.md` Evidence)

Across all 5 held-out `swe-rebench/swe-rebench-leaderboard` tasks in [`HELDOUT.md`](HELDOUT.md) (Harbor `0.28.0`, `@earendil-works/pi-coding-agent@1.9.1`):

| Metric | Config A (`gemini-4-hydrogen` Pinned) | Config B (`nemotron-3-ultra` Pinned) | Config Best (`CopperlinePi`, `heuristic`) |
| --- | ---: | ---: | ---: |
| **Tasks Passed** | `0 / 5` (`0` exceptions) | **`1 / 5`** (`0` exceptions) | `0 / 5` (`2` setup exceptions) |
| **Actual Spend Paid** | `$0.00` | `$0.00` | `$0.00` |
| **Total Reference Cost** | **`$0.2226`** | `$0.2780` (`$0.2780`/pass) | `$0.8636` *(3.88x A)* |
| **Cache Hit Rate** | `60.33%` | **`90.08%`** | `30.94%` |
| **Median Call Latency** | **`3,992 ms`** | `4,919 ms` | `5,632 ms` |
| **Median Wall-Clock / Task** | **`146.8 s`** | `222.4 s` | `278.2 s` |
| **Model Switches** | `0` | `0` | `3` *(1 per executed task)* |

- **Actual dollars saved:** **`$0.00`**. All three configurations ran on `$0.00` free-tier API keys.
- **Reference cost & performance impact:** Adaptive routing **cost more** on every operational dimension. Against Config B (`1/5` passed on `olofk__fusesoc-776_interface`), Config Best dropped pass rate to `0/5`. Against Config A (`0/5`), Config Best matched `0/5` passes with **`2` setup exceptions vs `0`**, **`3.88x` higher total reference spend** (`$0.8636` vs `$0.2226`), **half the cache hit rate** (`30.94%` vs `60.33%`), **`+1,640 ms` slower median call latency** (`5,632 ms` vs `3,992 ms`), and **`+131.4 s` slower median wall-clock time** (`278.2 s` vs `146.8 s`).
- **Root cause:** [`policy.yaml`](policy.yaml) triggers `signal_step_up` when `stalledTurnsCount >= 3`. Three routine Turn-1–3 read/search exploration steps triggered Turn-4 `tier_1 -> tier_2` switches (`openrouter -> google`) on `copier`, `olofk`, and `pyinfra`. Switching mid-session flushed Nemotron's warm prefix cache (spiking uncached reference input to `$0.7580` on `copier-2646` alone) and burned Google's `20 RPD` free-tier allowance before `olofk` or `pyinfra` could complete.

---

## 2. What Remains Useful vs. What Must Change Before Rollout

The underlying safety controls held across all runs and tests:
- **Zero floor bypasses:** Sensitive path rules (`payments/**`, `auth/**` -> `min_tier: 2`) fail closed at startup (`validatePolicy`), override engine choices in `applyPolicy`, and never downgrade on `429` fallbacks once a sensitive path is detected.
- **Strict context & usage hygiene:** Main-session prompts/messages remain untouched (`before_agent_start` returns `undefined`), compactions immediately mark `cacheWarm = false`, and normalized token accounting matches Harbor `result.json` 1:1.

Before enabling routing in production:
1. Exclude read/search-only exploration turns from incrementing `stalledTurnsCount` (`policy.yaml` / `src/signals.ts`), reserving Tier 2 escalation for failing tests (`failedTestsCount > 0`), repeated file edits (`>= 3`), or detected `payments/**`/`auth/**` paths.
2. Perform cross-provider escalations via Level 2 `route_subtask` fresh specs instead of mid-session switches that trigger foreign-`thoughtSignature` failures or flush warm parent prefix caches.

---

## 3. What Engineers See During a Session

Engineers have full live visibility into every routing event inside Pi and in persistent `traces/<session-id>.jsonl` files:
- **`/route` (`/route status`, `/route why`):** Prints plain-English explanations for recent decisions, showing selected model and effort, raw `DecisionEngine` advice, exact policy `ruleFired` (e.g., `sensitive_path_floor:payments/**`, `signal_step_up`, `warm_cache_switch_cost_exceeds_stay`), and pre-call `stayCostUsd` vs. `switchCostUsd` alongside post-call token costs.
- **`/route receipt` (also printed automatically at `agent_end`):** Reports the turn mix by tier/model, **`Actual spend: $0.00`**, **`Reference spend`** broken into cached input / uncached input / output, **cache hit rate**, **median call latency**, **switch count**, and an explicit baseline comparison line:
  `Estimated reference cost if pinned to Config A (gemini-4-hydrogen) [ESTIMATE]`.

---

## 4. How to Disable Routing (One-Command Kill Switch)

Engineers can turn off dynamic routing at any time inside a Pi session with a single command:
- **`/route off`** — Immediately disables dynamic routing, ignores step-up/step-down transitions, and pins Pi to a single model for the remainder of the session (defaults to Tier 2 `google/gemini-4-hydrogen` for sensitive-path floor safety, logging `ruleFired: "manual_route_off_pinned"`). Use `/route off 1` to pin Config B (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`) when on non-sensitive work.
- **`/route on`** — Re-enables adaptive policy routing cleanly.
- **At Harbor / process launch:** Run the stock `--agent pi` adapter (Config B or Config A in [`scripts/harbor-heldout.sh`](scripts/harbor-heldout.sh)) without loading `--extension ./extensions/router.ts`.

