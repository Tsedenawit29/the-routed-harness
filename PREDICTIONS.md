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
