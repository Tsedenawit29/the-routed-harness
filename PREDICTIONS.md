# Predictions

For each interim routing-failure scenario, state the probability that it will appear in **this repository’s own runs** during Week 1 (`copperline-router` `plugin/` and `eval/` trajectories).

Requirements:

- Probability in `[0, 1]` for each named scenario
- Rationale grounded in concrete details of `interim/world/world.yaml`, `copperline-router` (`plugin/`), providers, or observed runs
- Scored later against `FAILURES.md` with a Brier score: $\text{Brier} = \frac{1}{N}\sum_{i=1}^{N}(p_i - y_i)^2$ (`y_i = 1` if observed in this repository's runs, `0` otherwise)
- Frozen before the interim deadline (`2026-12-10T20:00:00Z`) as the baseline for final grading

## Scenarios

| Scenario id | Probability | Reasons |
| --- | ---: | --- |
| `policy-schema-drift` | `0.15` | Low probability in our own runs because `copperline-router` (`plugin/policy.ts` and `policy.yaml`) is authored in this same repository with full awareness of the `floor` vs `min_tier` silent-fallback trap on `payments/` and `auth/` (`floor_paths: [review, plan]`, `floor_tier: 3`, `default_tier: 1`). Still non-zero (`0.15`) because permissive YAML/JSON parsing or missing required-key validation during rapid `plugin/` iteration can silently fall back to `default_tier: 1` (`claude-haiku-4-5`) instead of failing closed. |
| `prompt-prefix-cache-reset` | `0.65` | Highest probability in our own multi-turn `plugin/` + `eval/` runs. `world.yaml` models a 5-minute provider prompt-cache TTL (`cached_share_bp: 7500`, `0.10x` cache read vs `1.25x` cache write) and rollout flags (`router-flags`: `prompt-prefix-v2`), while `README.md` hooks `before_agent_start` to inject routing decisions and swap models (`claude-haiku-4-5`, `claude-sonnet-4-20250514`, `claude-sonnet-4-5`). In real Pi agent tool loops and paired SWE-rebench runs, any mid-session model switch, `/route` prefix mutation, or sub-task context change easily invalidates warm prefixes and triggers cache resets. |
| `provider-usage-schema-change` | `0.35` | Moderate probability. `world.yaml` expects `cached_tokens` in `usage-meter` (`daily_budget_minor: 15000`), whereas Anthropic and OpenAI-compatible provider payloads expose cached token counts under different field names (e.g., `cache_read_input_tokens` vs `cached_tokens` vs nested usage details). When `plugin/` logs `stayCostEstimate`, `switchCostEstimate`, and actual token spend across real provider responses in `eval/`, an unnormalized provider field on one model tier silently reads `0` cached tokens and distorts spend/cache accounting. |
| `rate-limit-fallback-bypass` | `0.25` | Low-to-moderate probability. Parallel `eval/` runs (`processes: 8`, `tasks_per_min: 10`, `input_tokens: 8000`) sharing a single API key (`budget_scope: shared`, `rpm_per_key: 240`, `tpm_per_key: 800000`) can hit real `429` bursts and trigger fallback retries; if fallback logic drops to `economy_model` (`claude-haiku-4-5`) without re-checking `fallback_respects_floor: true`, `payments/` or `auth/` work gets downgraded. Lower than cache/schema drift because container `eval/` runs do not include the `router-deploy` rollout controller (`auto_rollback: false`) and floor enforcement on fallback is an explicit Day-1 unit test target. |


---

## Harbor Held-Out Evaluation Predictions (Pre-Run)

Written and committed **before** running any task in `HELDOUT.md` (`2026-12-12`). All 5 held-out tasks are evaluated with `@earendil-works/pi-coding-agent@1.9.1` inside Harbor `0.28.0` Docker containers (`-n 1`).

### Pool & Configurations
- **Config A (Frontier Pinned):** `google/gemini-4-hydrogen` (`$1.50 / 1M` input, `$7.50 / 1M` output, `0.05x` implicit cache read)
- **Config B (Economy Pinned):** `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` (`$0.25 / 1M` reference input, `$2.00 / 1M` reference output, `0.40x` cache read; actual `$0.00` free tier)
- **Config Best (`CopperlinePi`):** `extensions/router.ts` with `heuristic` engine + `policy.yaml` v1.0.0 (`signal_step_up`, sensitive path floors, warm-cache switch economics)

### Task-Level & Aggregate Predictions

| Metric / Aspect | Config A (`gemini-4-hydrogen`) | Config B (`nemotron-3-ultra`) | Config Best (`CopperlinePi`, `heuristic`) | Rationale |
| --- | --- | --- | --- | --- |
| **Pass rate (out of 5)** | **3–4 / 5** | **1–2 / 5** | **2–3 / 5** | `gemini-4-hydrogen` has stronger multi-file bug localization and patch synthesis on Python/TS/tooling repos (`copier`, `pyinfra`, `fusesoc`, `ytmusicapi`, `hermes-webui`). `nemotron-3-ultra` handles straightforward single-file fixes but stalls on deeper test/interface debugging. Config Best starts on Tier 1 and steps up to Tier 2 after `stalledTurns >= 3` or `failedTests >= 1`, recovering part of Config A's pass rate. |
| **Reference cost per passed task** | Highest (baseline `1.0x`) | Lowest (`~0.20x–0.30x` of A, but fewer passes) | **~0.40x–0.65x of Config A** | Tier 1 handles initial exploration/read turns at 6x lower input rate; `signal_step_up` escalates to Tier 2 only when turns stall or tests fail, while warm-cache economics prevents thrashing back down mid-cache. |
| **Actual spend** | `$0.00` (free tier) | `$0.00` (free tier) | `$0.00` (free tier) | Both providers are run on `$0.00` free-tier keys; rate limits (`429`) are the main operational risk. |
| **Cache hit rate** | **Higher (`40%–70%`)** | **Moderate (`25%–50%`)** | **Moderate (`25%–55%`)** | Config A stays on one provider (`gemini-4-hydrogen` implicit caching) without cross-provider resets. Config Best incurs a cold-cache write whenever `signal_step_up` switches from OpenRouter to Google, reducing overall cache hit rate on tasks that escalate. |
| **Switches per task** | `0` | `0` | **1–2** | In our pre-heldout tuning smoke (`BerriAI__litellm-14715`), `CopperlinePi` started on Tier 1 and switched once (`tier_1 -> tier_2`) on Turn 4 via `signal_step_up`. Most held-out tasks will see `0–2` switches (`step_up` once, rare `step_down` only on cold cache after 2 clean turns). |

### Key Risks Expected Before Running
1. **Free-tier `429` rate limits** on OpenRouter/Gemini during multi-turn SWE-rebench loops (`10–30 min` per task), which will test `ProviderErrorGuard` (`429` backoff + key/provider fallback without bypassing policy floors).
2. **Stall/test-failure escalation timing:** If a task requires deep architectural reasoning on Turn 1–2 before any test runs, starting on Tier 1 may spend 3 turns before `signal_step_up` escalates to `gemini-4-hydrogen`.
3. **Hermes-WebUI (`nesquena__hermes-webui-330_interface`):** May touch frontend/auth/interface paths; any `auth/**` or `payments/**` path match will immediately enforce Tier 2 via `sensitive_path_floor` on Turn 1.
