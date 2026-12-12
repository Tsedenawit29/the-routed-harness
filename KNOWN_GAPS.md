# Known Gaps, Limitations & Unimplemented Items (`KNOWN_GAPS.md`)

This document inventories every weakness, unimplemented mechanism, and evaluation limitation observed in `copperline-pi-router` and its held-out Harbor `0.28.0` run.

---

## 1. Evaluation Performance & Pass-Rate Regression
1. **Zero held-out passes under adaptive routing (`0/5` Best vs `1/5` Config B):**
   - Config Best (`CopperlinePi`, `heuristic` engine) scored `0 / 5` on [`HELDOUT.md`](HELDOUT.md), a drop relative to pinned Tier 1 Config B (`1 / 5` on `olofk__fusesoc-776_interface`), and performed strictly worse than pinned Tier 2 Config A on total reference cost (`$0.8636` vs `$0.2226`), cache hit rate (`30.94%` vs `60.33%`), median call latency (`5,632 ms` vs `3,992 ms`), median wall-clock time (`278.2 s` vs `146.8 s`), and container setup exceptions (`2` vs `0`).
2. **Small held-out sample (`N = 5`) and tight free-tier caps:**
   - Free-tier limits (`5 RPM` / `20 RPD` on Google AI Studio, `50 RPD` on OpenRouter) stopped multi-turn trajectories across all three configurations (`copier` exhausted Google's `20 RPD` budget alone on Best, starving `olofk` and `pyinfra` at Turns 4–6). No statistical confidence interval is claimed from `N = 5`.
3. **Premature exploration escalation (`on_stalled_turns: 3`):**
   - [`src/signals.ts`](src/signals.ts) increments `stalledTurnsCount` on any turn without file edits or test passes (including initial repo search/read turns). With `on_stalled_turns: 3` in [`policy.yaml`](policy.yaml), all 3 executed tasks in Config Best (`copier`, `olofk`, `pyinfra`) stepped up to `gemini-4-hydrogen` at Turn 4—flushing Nemotron's warm prefix cache before a single patch attempt.

---

## 2. Context Integrity & Cross-Provider Tool Handoff Trade-Off
4. **No held-out Harbor re-run after removing main-session `context` rewriting:**
   - During Harbor evaluation (`7f97201`), [`extensions/router.ts`](extensions/router.ts) used a temporary `pi.on("context", ...)` filter (`sanitizeCrossProviderHistoryForGoogle`) to flatten OpenRouter tool-call blocks lacking Google `thoughtSignature` metadata on Turn-4 switches (`copier-2646` trace JSONL came from that revision).
   - Because rewriting Pi messages outside Level 2 sub-tasks violates strict Pi context integrity, that `context` hook was **removed** and verified in unit tests ([`tests/step4.test.ts`](tests/step4.test.ts)).
   - **Resulting gap:** Post-removal code preserves Pi context untouched, which means switching mid-session from OpenRouter tool-calling turns directly to `google/gemini-4-hydrogen` (without isolating into a fresh Level 2 `route_subtask` spec) can trigger Google `400 INVALID_ARGUMENT: missing thought_signature`. Config Best has not been re-run on Harbor `0.28.0` after removing that hook.
5. **Level 2 `route_subtask` unexercised in live Harbor trajectories:**
   - `SubtaskRouter` (`src/subtask.ts` and `route_subtask` tool registration in `extensions/router.ts`) is verified in [`tests/step2.test.ts`](tests/step2.test.ts) and [`tests/step3.test.ts`](tests/step3.test.ts), but the model (`nemotron-3-ultra`) never chose to invoke `route_subtask` autonomously during the 5 Harbor held-out tasks. Thus, real end-to-end Harbor savings from Level 2 fresh-spec delegation remain unmeasured.

---

## 3. Policy Enforcement, Engines & Error-Recovery Gaps
6. **Sensitive-path floor enforcement requires an identified path (`PATH_TOKEN_RE` or tool arg):**
   - `applyPolicy` only knows a turn touches `payments/**` or `auth/**` when `extractPathsFromText` matches a token in user prompt text via `PATH_TOKEN_RE` (`\b(?:payments|auth|src|extensions|docs|tests|eval|interim)\/[A-Za-z0-9._/-]+`), when a tool executes with `path` / `filePath` / `file` arguments matching those prefixes, or when `touchedPaths` is passed to `route_subtask`.
   - Indirect problem statements (e.g., *"fix checkout fee rounding"*) without a `payments/...` path run on Tier 1 until the agent inspects or names a matching file path.
7. **`ScoredEngine` and live hosted classifier fallback not benchmarked on Harbor:**
   - Only `HeuristicEngine` (`COPPERLINE_ENGINE=heuristic`) ran on the 5 Harbor held-out tasks. `ScoredEngine` ([`src/engines/scored.ts`](src/engines/scored.ts)) uses hand-initialized feature weights verified in unit tests, not weights fit on empirical SWE-rebench traces.
8. **`agent_end` stops on long `429 PerDay` `retryDelay` despite key rotation:**
   - `ProviderErrorGuard` (`src/errors.ts`) rotates `google:primary -> google:backup_1` when a `429` occurs, but when Google returns a `~62,000s` `PerDay` `retryDelay`, Pi's runtime sets `willRetry: false` and fires `agent_end` instead of automatically re-queuing the failed turn onto the rotated backup key inside the same session.
9. **Transient Harbor container setup timeouts (`AgentSetupTimeoutError`):**
   - In Config Best, `nesquena__hermes-webui-330_interface` failed with `NonZeroAgentExitCodeError` (`nvm` download error) and `sigma67__ytmusicapi-909_interface` hit `AgentSetupTimeoutError` while downloading Node/`nvm` inside the container, leaving `2/5` Config Best trials incomplete before any LLM turn executed.

