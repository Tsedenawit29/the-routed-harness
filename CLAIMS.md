# Calibrated Claims & Evidence (`CLAIMS.md`)

Every claim below is bounded strictly to verified local code/tests and the 5 held-out SWE-rebench tasks listed in [`HELDOUT.md`](HELDOUT.md) evaluated via Harbor `0.28.0` and `@earendil-works/pi-coding-agent@1.9.1`. Unverified behaviors or wider generalizations are explicitly excluded and tracked in [`KNOWN_GAPS.md`](KNOWN_GAPS.md).

---

## Claim Ledger

| ID | Claim | Calibrated Confidence | Evidence Basis | Status |
| --- | --- | ---: | --- | --- |
| **C1** | **Config Best performed worse than Config B on pass rate (`0/5` vs `1/5`) and strictly worse than Config A on aggregate reference cost, cache hit rate, latency, wall-clock time, and setup exceptions** across the 5 `HELDOUT.md` tasks. | `0.98` | [`RESULTS.md`](RESULTS.md), `runs/harbor-heldout/` | **Verified (Negative Result)** |
| **C2** | **Startup policy validation is fail-closed** on missing or drifted keys (including renamed `floor_tier`) and `policy.yaml` matches `POLICY.md` 1:1. | `0.95` | [`src/policy-loader.ts`](src/policy-loader.ts), [`src/policy.ts`](src/policy.ts), [`tests/step1.test.ts`](tests/step1.test.ts), [`tests/step4.test.ts`](tests/step4.test.ts) | **Verified** |
| **C3** | **Sensitive-path floors (`payments/**`, `auth/**` -> Tier 2) cannot be bypassed** by task wording, decision engine output, cost ceilings, or `429` error fallbacks *when a matching path token or tool file argument is identified*. | `0.95` | [`src/policy.ts`](src/policy.ts), [`src/errors.ts`](src/errors.ts), [`extensions/router.ts`](extensions/router.ts) (`PATH_TOKEN_RE`), [`tests/step1.test.ts`](tests/step1.test.ts), [`tests/step2.test.ts`](tests/step2.test.ts) | **Verified (Conditional on Path Detection)** |
| **C4** | **`evaluateSwitchEconomics` prices warm vs. cold prefix cache accurately** (`stayMultiplier` swaps `cache_read_multiplier` vs `cache_write_multiplier`; switch always pays `1.00x` write) and normalizes Google/OpenAI/Anthropic/`pi-ai` usage payloads without phantom spend. | `0.95` | [`src/economics.ts`](src/economics.ts), [`tests/step1.test.ts`](tests/step1.test.ts), [`RESULTS.md`](RESULTS.md) trace parity on `copier-2646` | **Verified** |
| **C5** | **Outside Level 2 `SubtaskRouter`, the plugin preserves Pi's messages and prefix byte-for-byte** (`before_agent_start` returns `undefined`; zero `context` / `before_provider_request` hooks), treats compaction as an immediate cache reset, and logs cross-provider `thinkingBlocksDropped: true`. | `0.95` | [`extensions/router.ts`](extensions/router.ts), [`src/subtask.ts`](src/subtask.ts), [`tests/step3.test.ts`](tests/step3.test.ts), [`tests/step4.test.ts`](tests/step4.test.ts) | **Verified (Post-Fix Code)** |
| **C6** | **`await pi.setModel(...)` inside `turn_start` takes effect on the very next LLM call** in `@earendil-works/pi-coding-agent@1.9.1`, and `CopperlinePi` loads `extensions/router.ts` inside Harbor `0.28.0` producing traceable JSONL logs. | `0.95` | [`extensions/setmodel-probe.ts`](extensions/setmodel-probe.ts), [`runs/setmodel-report.json`](runs/setmodel-report.json), [`harbor_adapter/copperline_pi.py`](harbor_adapter/copperline_pi.py), `copier` trace JSONL | **Verified** |
| **C7** | **Premature `stalledTurns >= 3` escalation during exploration hurt Config Best's cache hit rate (`30.94%` vs `90.08%`) and starved Gemini `20 RPD` quota**, contributing to the pass-rate drop (`0/5` Best vs `1/5` B). | `0.85` | [`FAILURES.md`](FAILURES.md), [`RESULTS.md`](RESULTS.md) per-task logs (`copier`, `olofk`, `pyinfra`) | **Supported Causal Diagnosis** |
| **C8** | **Pre-run scenario failure predictions were well calibrated (`Brier = 0.0825`)**, whereas pre-run task pass-rate bands (`A: 3–4/5`, `Best: 2–3/5`, `B: 1–2/5`) over-estimated multi-turn completion under free-tier `5 RPM`/`20 RPD`/`50 RPD` limits. | `0.95` | [`PREDICTIONS.md`](PREDICTIONS.md), [`FAILURES.md`](FAILURES.md), [`RESULTS.md`](RESULTS.md) | **Verified** |

---

## Detailed Evidence & Scope Notes

### C1 — Observed Drop in Pass Rate & Aggregate Regression vs. Config A and Config B
- **Observed drop vs. Config B (`1/5` -> `0/5`):** On the 5 shared held-out tasks in [`HELDOUT.md`](HELDOUT.md), Config B (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` pinned) solved `1 / 5` tasks (`olofk__fusesoc-776_interface`, `2,070,822` input tokens with `90.08%` cache hit, `$0.2613` reference cost), whereas Config Best (`CopperlinePi` with `heuristic` engine) solved `0 / 5` tasks.
- **Strictly worse than Config A at the aggregate level:** While Config A (`google/gemini-4-hydrogen` pinned) and Config Best both passed `0 / 5` tasks, Config Best was strictly worse than Config A on every aggregate metric reported in [`RESULTS.md`](RESULTS.md):
  - Exceptions: `2` setup exceptions on Best (`nesquena`, `sigma67`) vs `0` on A.
  - Total reference cost: `$0.8636` on Best vs `$0.2226` on A (`3.88x` higher).
  - Cache hit rate: `30.94%` on Best vs `60.33%` on A (`-29.39` percentage points).
  - Median call latency: `5,632 ms` (`n = 30`) on Best vs `3,992 ms` (`n = 36`) on A.
  - Median wall-clock time per task: `278.2 s` on Best vs `146.8 s` on A.
- **Strict scope limit:** With `N = 5` tasks under free-tier daily/minute quotas, these figures establish what occurred on these 5 tasks under `$0.00` free-tier constraints; they do not establish performance under paid-tier quotas, tuned thresholds, or larger task sets.

### C2 & C3 — Policy Separation & Conditional Floor Protection
- `DecisionEngine.suggest()` (`HeuristicEngine` or `ScoredEngine`) runs **before** `applyPolicy()` (`src/policy.ts`).
- `applyPolicy()` overrides any engine suggestion to `tier_2` (`floor_tier: 2`) when any entry in `touchedPaths` matches `payments/**` or `auth/**`.
- **Precision condition:** On Level 1 turns, `touchedPaths` is populated only from path tokens matching `PATH_TOKEN_RE` in the initial prompt (`before_agent_start`) or file arguments (`path`, `filePath`, `file`) in `tool_execution_start` / `tool_execution_end` / `tool_result`; on Level 2, from `touchedPaths` passed to `route_subtask`. If a sensitive module is implied only by non-path prose until a tool accesses it, the floor activates once that path token appears or is read/edited.

### C4 & C5 — Switch Economics & Context Integrity Guarantees
- `evaluateSwitchEconomics()` checks `cacheWarm = !compactionOccurred && 0 <= elapsedSinceLastCallSec < cache_ttl_sec` (`300s`).
  - When `cacheWarm === true`, staying pays `currentModel.cache_read_multiplier` (`0.05x` on Tier 2, `0.40x` on Tier 1) on `prefixTokens`, whereas switching to `targetTier` always pays `targetModel.cache_write_multiplier` (`1.00x`).
  - When `cacheWarm === false`, staying already pays `1.00x`, eliminating the warm-cache penalty and unblocking switches.
- Following post-Harbor review feedback, the temporary `pi.on("context", ...)` cross-provider tool-history normalizer in [`extensions/router.ts`](extensions/router.ts) was removed so main-session messages are **never rewritten outside Level 2 `buildSubtaskWrittenSpec`**. This guarantees context integrity in the current code (verified by [`tests/step4.test.ts`](tests/step4.test.ts)), with the explicit caveat in [`KNOWN_GAPS.md`](KNOWN_GAPS.md) that mid-session OpenRouter-to-Google tool-call handoffs without Level 2 isolation have not been re-run on Harbor post-removal.

