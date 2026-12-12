# Observed Failures & Brier Scoring (`FAILURES.md`)

This log records all actual failures observed across Week 1 plugin runs and Harbor `0.28.0` held-out runs (`runs/harbor-heldout/`), and scores our frozen interim [`PREDICTIONS.md`](PREDICTIONS.md) baseline.

---

## 1. Scoring Frozen `PREDICTIONS.md` Scenarios (Brier Score)

Formula: $\text{Brier} = \frac{1}{4}\sum_{i=1}^{4}(p_i - y_i)^2$, where $y_i = 1$ if the failure scenario appeared in this repository's own plugin/eval runs, and $0$ otherwise.

| Interim Scenario ID | Predicted $p_i$ | Observed $y_i$ | $(p_i - y_i)^2$ | Observed Evidence in Repository Runs |
| --- | ---: | ---: | ---: | --- |
| `policy-schema-drift` | `0.15` | `0` | `0.0225` | `validatePolicy` in [`src/policy.ts`](src/policy.ts) enforced strict fail-closed validation on [`policy.yaml`](policy.yaml) across all runs; zero silent `floor`→`default_tier` downgrades occurred. |
| `prompt-prefix-cache-reset` | `0.65` | `1` | `0.1225` | **Observed repeatedly:** Turn-4 switches (`openrouter → google`) in Config Best (`copier`, `olofk`, `pyinfra`) and tuning (`BerriAI__litellm-14715`) dropped cross-model thinking blocks (`thinkingBlocksDropped: true`), invalidated prefix caches (`30.94%` cache hit vs `90.08%` in Config B), and exposed the Gemini `thought_signature` incompatibility below. |
| `provider-usage-schema-change` | `0.35` | `0` | `0.1225` | `normalizeUsagePayload` in [`src/economics.ts`](src/economics.ts) parsed `@earendil-works/pi-ai` normalized payloads (`providerFormat: "pi-ai"`) with exact token parity against Harbor [`result.json`](runs/harbor-heldout/config-best/copier-org__copier-2646__3MirQ6k/result.json) (`733,552` == `733,552`; `237,338` == `237,338`; `11,392` == `11,392`). |
| `rate-limit-fallback-bypass` | `0.25` | `0` | `0.0625` | Heavy HTTP `429` bursts occurred across all 3 Harbor configs (`5 RPM` / `20 RPD` / `50 RPD`), **but zero sensitive-path floor bypasses occurred** — `ProviderErrorGuard` never dropped `tier_2` floors (`payments/**`, `auth/**`). See Section 2 for the adjacent `429` continuation failure discovered in Pi. |

$$\text{Brier Score} = \frac{0.0225 + 0.1225 + 0.1225 + 0.0625}{4} = \frac{0.3300}{4} = \mathbf{0.0825}$$

---

## 2. Unpredicted & Operational Failures Observed in Harbor Runs

1. **Cross-Provider `functionCall` Rejection (`400 INVALID_ARGUMENT: missing thought_signature`)**
   - **Where:** First `Config Best` Harbor run (`18:31–18:40`) across all 5 held-out tasks (`copier`, `olofk`, `pyinfra`, `nesquena`, `sigma67`).
   - **Cause:** Turns 1–3 on OpenRouter (`nvidia/nemotron-3-ultra-550b-a55b:free`) produced `toolCall` history without Google `thoughtSignature`, and `@earendil-works/pi-ai` strips cross-provider signatures via `resolveThoughtSignature(isSameProviderAndModel, ...)`. Switching mid-session to `gemini-4-hydrogen` at Turn 4 caused Google to reject every request with HTTP `400`.
   - **Fix & Context-Integrity Resolution:** We initially tested a `pi.on("context", ...)` cross-provider flattener during the `7f97201` Harbor capture (`copier-org__copier-2646__3MirQ6k`), which ran 24 turns cleanly. Because rewriting outgoing Pi messages outside Level 2 sub-tasks harms Pi's context-integrity guarantee, we **removed** all main-session `context` rewriting from [`extensions/router.ts`](extensions/router.ts) (verified in [`tests/step4.test.ts`](tests/step4.test.ts)). Cross-provider escalation without rewriting therefore requires isolating into a fresh Level 2 `route_subtask` context (see [`KNOWN_GAPS.md`](KNOWN_GAPS.md)).

2. **Tight Free-Tier Quotas (`5 RPM` / `20 RPD` Gemini, `50 RPD` OpenRouter) & Pi `willRetry: false`**
   - **Where:** Config A (`5/5` tasks), Config B (`4/5` tasks after `olofk` spent ~50 calls), Config Best (`copier` exhausted `20 RPD`, halting `olofk` Turn 6 and `pyinfra` Turn 4).
   - **Cause:** Two separate issues compounded:
     - Unpaced tool calls on `gemini-4-hydrogen` tripped Google's `5 RPM` cap (`retryDelay: 15s–35s`). We added `tier2MinIntervalMs: 12500` pacing and `retryDelay` sleep in [`extensions/router.ts`](extensions/router.ts), which prevented `5 RPM` bursts on `copier` (`24` turns).
     - When `20 RPD` hit on `olofk` Turn 6, `ProviderErrorGuard` rotated `google:primary → google:backup_1`, **but Pi emitted `agent_end` with `willRetry: false`** because Google's `PerDay` `retryDelay` was `~62,000s`, exiting before the rotated backup key could run Turn 7. Multi-key continuation in `agent_end` remains future work.

3. **Early Escalation on Exploration Turns (`stalledTurns = 3`)**
   - **Where:** Config Best (`copier`, `olofk`, `pyinfra` all escalated at Turn 4).
   - **Cause:** Running 3 read-only `bash`/search turns without editing a file incremented `stalledTurnsCount` to `3`, firing `signal_step_up` before Nemotron attempted a patch. On `olofk`, Config B proved Nemotron solves the task on Tier 1 when allowed to continue; Config Best's early switch flushed the warm cache and exhausted Tier 2 quota.

4. **Transient Container Setup Failures (`nvm` / `uv` GitHub Network Drops)**
   - **Where:** Initial Config A (`olofk`, `sigma67`) and final Config Best (`nesquena` `NonZeroAgentExitCodeError`, `sigma67` `AgentSetupTimeoutError`).
   - **Cause:** Harbor installs `uv`, `nvm`, and Node 22 from GitHub inside each fresh container over a high-latency link. Pre-pulling task images resolved Docker Hub timeouts, while `AgentSetupTimeoutError` in Config Best shows Harbor needs a higher `--agent-setup-timeout-multiplier` (left as `2.0+` for future runs).
