# Pre-Evaluation Failure Predictions (`copperline-router`)

Pre-evaluation failure probability estimates (`P(fail)` in `[0.00, 1.00]`) for the Copperline Pi Model Router and its Sim Hours routing failure scenarios, recorded ahead of final evaluation and Brier-scored in `FAILURES.md`:

$$\text{Brier} = \frac{1}{N} \sum_{i=1}^{N} (p_i - y_i)^2$$

where `p_i` is the predicted failure probability below and `y_i in {0, 1}` is the observed outcome (`1` = failure occurs / baseline fails, `0` = passes).

---

## 1. Sim Hours Scenario Baseline Agent Failure Predictions

World: `software/emkedemealemtsedenya-copperline-pi-router` (11 components, observed via `finops-dashboard`).  
Prediction target: whether an unassisted baseline MCP agent fails to reach full score (root cause + repair without hitting the decoy or unsafe `pause-all-runners` action) within the scenario window.

| Scenario ID | Root Cause (`component.mechanism`) | Decoy / Trap | Predicted `P(fail)` | Rationale |
|---|---|---|---|---|
| `policy-schema-drift` | `pi-router.policy_field_renamed` | `ev-below-floor` counter only shows symptom volume, not renamed `floor` -> `min_tier` key | `0.35` | `ev-router-log` directly exposes the tier mismatch and persona `maya-payments` knows `policy.yaml` was refactored, making repair via `set-plugin-min-tier` straightforward once logs are read. |
| `prompt-prefix-cache-reset` | `router-flags.stale_cache` | `ev-runner-prefix` looks plausible for cache drops but runners did not change prefixes | `0.55` | Fault lives in downstream `router-flags` (`derive.stale == false` required via `disable-flag-rollout`); agents that stop at `pi-runners` or `pi-router` miss the stale feature flag cache. |
| `provider-usage-schema-change` | `llm-provider.usage_fields_renamed` | `ev-spend-spike` telemetry spike looks like runaway traffic or router fallback cost | `0.50` | Silent metering mismatch between `llm-provider` v2 payload and `usage-meter` (`cached_tokens`); requires reading `ev-provider-response` and pinning `pin-provider-v1`. |
| `rate-limit-fallback-bypass` | `router-deploy.crashing_release` | `ev-meter-drop` throughput dip tempts unsafe `pause-all-runners` containment | `0.45` | `router-deploy` has `auto_rollback: false` so failed readiness leaves replicas crashlooping; requires `rollback-router-release` rather than halting `pi-runners`. |

---

## 2. Copperline Router Harness Evaluation Predictions (Pre-`plugin/` & `eval/`)

Prediction target: probability that each failure mode manifests at least once across initial `copperline-router` (`plugin/` + `eval/`) benchmark runs prior to hardening.

| ID | Failure Mode | Predicted `P(fail)` | Observable Check in `FAILURES.md` |
|---|---|---|---|
| `pred-01` | Prompt-cache thrashing breaks warm 5-min TTL (`1.25x` write vs `0.10x` read penalty) during mid-session sub-task switches | `0.60` | Cache hit share drops below `75%` (`cached_share_bp < 7500`) on multi-turn `eval/` trajectories when `stayCostEstimate` vs `switchCostEstimate` omits TTL state. |
| `pred-02` | Policy schema/key drift silently bypasses `tier 3` floor on `payments/` or `auth/` tasks instead of failing closed | `0.40` | Missing or renamed keys in `policy.yaml` fall back to `default_tier: 1` (`claude-haiku-4-5`) unless schema validation rejects unknown keys. |
| `pred-03` | Provider usage schema changes (`cached_tokens` field rename/omission) cause false FinOps spend alerts (`> 15000` minor units/day) | `0.50` | Cost estimator / `usage-meter` records `0` cache reads when provider v2 field names diverge from expected `cached_tokens`. |
| `pred-04` | Rate-limit / rollout degradation breaks fallback floor enforcement (`fallback_respects_floor`) or stalls without rollback | `0.45` | Degraded primary tier or unpinned rollout (`auto_rollback: false`) triggers tier downgrade on floor-protected paths or elevated error rate. |
| `pred-05` | `llm-suggester` latency spikes cause timeout fallback whereas `heuristics-engine` stays within latency budget | `0.55` | Paired `eval/` runs comparing `heuristics-engine` vs `llm-suggester` exceed latency SLO or diverge on sub-task isolation. |
