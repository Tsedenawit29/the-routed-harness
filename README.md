# Copperline Pi Model Router (`copperline-pi-router`)

A transparent, cache-aware, two-level model and reasoning-effort routing extension built for **Pi** (`@earendil-works/pi-coding-agent@1.9.1`).

Designed for Copperline's 220-engineer organization, `copperline-pi-router` decides—before every LLM call within a session (**Level 1**) and across isolated written-spec sub-tasks (**Level 2**)—which model tier and reasoning effort handles the work. It prices prompt-cache invalidation penalties before switching, strictly separates swappable decision engines from fail-closed policy floors, tracks `$0.00` free-tier actual spend alongside published reference costs, and exposes plain-English receipts and a one-command `/route off` kill switch.

![Copperline Pi Model Router Architecture](docs/assets/router-architecture.svg)

---

## Key Capabilities

- **Policy Strictly Separate From Engines ([policy.yaml](policy.yaml), [POLICY.md](POLICY.md), [src/policy.ts](src/policy.ts)):** Human-readable `policy.yaml` is validated fail-closed at startup. `applyPolicy` always runs *after* the engine so prompt text or engine advice can never push sensitive paths (`payments/**`, `auth/**`) below Tier 2 (`gemini-4-hydrogen`).
- **Two Swappable Zero-Cost Engines ([src/engines/](src/engines/)):** Swap via `ROUTER_ENGINE=heuristic|scored` without editing `policy.yaml`:
  - `HeuristicEngine` ([src/engines/heuristic.ts](src/engines/heuristic.ts)) — Deterministic zero-LLM session-feature rules.
  - `ScoredEngine` ([src/engines/scored.ts](src/engines/scored.ts)) — Weighted logistic scorer over normalized session features (with optional hosted classifier delegate and zero-spend deterministic fallback).
- **Pre-Switch Cache Economics & Normalized Usage ([src/economics.ts](src/economics.ts)):** Prices warm vs. cold `stayCostUsd` against `switchCostUsd` using prefix tokens, `300s` TTL, and Pi compaction resets; blocks uneconomical warm switches unless forced by policy; normalizes post-call cached/uncached/output tokens across OpenRouter/OpenAI, Google Gemini, and Anthropic payloads.
- **Two Levels of Routing ([extensions/router.ts](extensions/router.ts), [src/subtask.ts](src/subtask.ts)):**
  - *Level 1 (Per-call):* Switches via `pi.setModel()` and `pi.setThinkingLevel()` in `turn_start` without mutating Pi's outgoing prompt prefix.
  - *Level 2 (`route_subtask` tool):* Hands focused sub-tasks to a fresh context with a compact written spec (zero parent history), logging exact child context characters and reference cost while preserving policy floors.
- **Run-Time Signals & Error Guardrails ([src/signals.ts](src/signals.ts), [src/errors.ts](src/errors.ts)):** Steps up on failed test commands, `>= 3` repeated file edits, or `>= 3` stalled turns; steps down only after `>= 2` clean turns with a cold cache; handles HTTP `413` (shorten/switch without identical retry), `429`, and `503` (backoff + `.env` backup key rotation + floor-locked fallback protection).
- **Visibility, Kill Switch & Auditable JSONL Traces ([src/commands.ts](src/commands.ts), [src/traces.ts](src/traces.ts)):** `/route` (`/route why`, `/route receipt`), single-command `/route off` pin, end-of-task receipt (with Config A `[ESTIMATE]`, cost split, cache hit rate, and median call latency), and per-decision JSONL records in `traces/<session-id>.jsonl`.

---

## `$0.00` Free-Tier Model Pool & Published Reference Rates

| Tier | Config | Provider | Model ID | Actual Spend | Ref Input / 1M | Ref Output / 1M | Cache Read | Cache Write | TTL |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Tier 1** *(Default)* | Config B | `openrouter` | `nvidia/nemotron-3-ultra-550b-a55b:free` | **`$0.00`** | `$0.25` | `$2.00` | `0.40x` | `1.00x` | `300s` |
| **Tier 2** *(Floor / Frontier)* | Config A | `google` | `gemini-4-hydrogen` | **`$0.00`** | `$1.50` | `$7.50` | `0.05x` | `1.00x` | `300s` |

*Reference price gap: **6.0x input** and **3.75x output** (`>= 3x` on both; checked 2026-12-11 / 2026-12-12).*

---

## Repository Structure

```text
├── README.md                        # Overview, architecture diagram, setup, and provenance
├── POLICY.md                        # 1:1 human-readable specification matching policy.yaml & code
├── PREDICTIONS.md                   # Frozen interim scenario probabilities + pre-run Harbor predictions
├── HELDOUT.md                       # Unchanged 5 held-out SWE-rebench task IDs
├── RESULTS.md                       # Held-out Harbor evaluation metrics & Config A/B/Best comparison
├── FAILURES.md                      # Observed failures & Brier score (0.0825) against PREDICTIONS.md
├── CLAIMS.md                        # Calibrated claims table with confidence scores & evidence links
├── KNOWN_GAPS.md                    # Candid inventory of limitations, regressions & unverified gaps
├── MEMO.md                          # Executive rollout recommendation & engineer visibility guide
├── policy.yaml                      # Versioned fail-closed routing policy (v1.0.0)
├── Dockerfile.pi                    # Isolated container pinning @earendil-works/pi-coding-agent@1.9.1
├── .env.example                     # Safe template for GEMINI_API_KEY & OPENROUTER_API_KEY
├── package.json                     # Typecheck & test scripts (Node 22 + strict TypeScript)
├── tsconfig.json                    # Strict NodeNext TypeScript configuration
├── docs/                            # Technical documentation, UI dashboard & diagram assets
│   ├── ARCHITECTURE.md              # 4-stage pipeline, Level 1 vs Level 2 context, and cache math
│   ├── REFERENCES.md                # Provider price sheets, Pi docs, SWE-rebench & research papers
│   ├── dashboard.html               # Standalone interactive held-out evaluation & trace UI
│   └── assets/
│       ├── router-architecture.svg  # Vector architecture diagram of copperline-pi-router
│       └── eval-results.svg         # Harbor held-out Config A / B / Best comparison chart
├── harbor_adapter/                  # Custom Harbor 0.28.0 Pi adapter loading extensions/router.ts
│   └── copperline_pi.py             # CopperlinePi (subclasses Harbor Pi, exports copperline-traces)
├── extensions/                      # Pi ExtensionAPI entrypoints
│   ├── router.ts                    # Main router extension (`pi -e ./extensions/router.ts`)
│   └── setmodel-probe.ts            # Probe verifying `pi.setModel()` takes effect on next LLM call
├── src/                             # Modular TypeScript router core
│   ├── types.ts                     # Core types & DecisionEngine interface
│   ├── policy-loader.ts             # Zero-dependency YAML parser & startup validator
│   ├── policy.ts                    # Sensitive path floors, cost ceiling & step-up guard
│   ├── economics.ts                 # Stay-vs-switch cache pricing & multi-provider usage normalizer
│   ├── signals.ts                   # Run-time failure/edit/stall signals, compaction & step-down
│   ├── errors.ts                    # .env key pools & 413 / 429 / 503 floor-safe error guardrails
│   ├── subtask.ts                   # Level 2 isolated written-spec sub-task router
│   ├── commands.ts                  # `/route`, `/route off` kill switch & end-of-task receipt
│   ├── traces.ts                    # JSONL decision logger, cost breakdown & median latency summary
│   └── engines/
│       ├── index.ts                 # Swappable engine factory (`ROUTER_ENGINE=heuristic|scored`)
│       ├── heuristic.ts             # Deterministic zero-LLM session-feature engine
│       └── scored.ts                # Weighted logistic session-feature scorer + classifier fallback
├── tests/                           # Unit & end-to-end integration test suites (`npm test`)
│   ├── step1.test.ts                # Policy validation, floors, engines & cache switch math
│   ├── step2.test.ts                # Signals, step-down, 413/429/503 guardrails & sub-tasks
│   ├── step3.test.ts                # Full multi-turn Pi ExtensionAPI, compaction & /route tests
│   └── step4.test.ts                # POLICY.md 1:1 parity, Dockerfile checks, ceiling & latency tests
├── scripts/
│   ├── verify-docker.sh             # Builds Dockerfile.pi & verifies live `pi.setModel()` in Docker
│   └── harbor-heldout.sh            # Runs Config A, B, and Best on HELDOUT.md via Harbor 0.28.0
├── interim/                         # Week 1 Interim: admitted Sim Hours world, 4 scenarios & SOURCES.md
├── runs/                            # Verification & Harbor run artifacts
└── traces/                          # Per-session JSONL routing decision records
```

---

## Local Verification & Docker Sandbox Testing

> **Security Rule:** Pi runs tools and file edits without interactive permission prompts. Never run `pi` directly on your host machine where personal credentials live — always run Pi inside [Dockerfile.pi](Dockerfile.pi).

### 1. Configure `.env` Locally (Never Committed)
```bash
cp .env.example .env
# Add GEMINI_API_KEY and OPENROUTER_API_KEY inside .env (gitignored and dockerignored)
```

### 2. Run TypeScript Check & Automated Test Suite
```bash
npm run typecheck
npm test
```

### 3. Build Container & Verify `pi.setModel()` Next-Call Behavior Inside Docker
```bash
./scripts/verify-docker.sh
```
This builds `copperline-pi-router:local` with pinned `@earendil-works/pi-coding-agent@1.9.1`, starts Pi on Tier 1 (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`), triggers `sensitive_path_floor:payments/**` via `pi.setModel(gemini-4-hydrogen)`, and writes empirical proof to `runs/setmodel-report.json` and `traces/<session-id>.jsonl`.

**Observed Docker Verification (`@earendil-works/pi-coding-agent@1.9.1`):**
- `verdict: "TAKES_EFFECT_IMMEDIATELY"` (`immediateMatches: 2/2`, `setModelCalls: 2`, `turnsObserved: 2`): calling `await pi.setModel(...)` inside `turn_start` switches the active model on the **very next LLM call** (`gemini-4-hydrogen` answered Turn 1 directly, logging `providerFormat: "pi-ai"`, `actualSpendUsd: 0`, and `referenceCostUsd` breakdown in `traces/`).

To open an interactive containerized Pi session and test `/route`, `/route why`, `/route off`, `/route on`, and `/route receipt`:
```bash
docker run --rm -it \
  --env-file .env \
  -v "$(pwd)/traces:/workspace/traces" \
  copperline-pi-router:local
```

---

## Harbor SWE-rebench Evaluation (`RESULTS.md`)

Evaluated on the 5 shared tasks in [HELDOUT.md](HELDOUT.md) (`swe-rebench/swe-rebench-leaderboard`) using **Harbor `0.28.0`**, `--env docker`, `--n-concurrent 1`, and [`scripts/harbor-heldout.sh`](scripts/harbor-heldout.sh):
- **Configs A & B:** Built-in `harbor.agents.installed.pi:Pi` (`version=1.9.1`).
- **Config Best:** Custom adapter [`harbor_adapter.copperline_pi:CopperlinePi`](harbor_adapter/copperline_pi.py), loading `extensions/router.ts` (`heuristic` engine) and recording traces such as [`runs/harbor-heldout/config-best/copier-org__copier-2646__3MirQ6k/agent/copperline-traces/session-2026-12-12T16-40-32-210Z.jsonl`](runs/harbor-heldout/config-best/copier-org__copier-2646__3MirQ6k/agent/copperline-traces/session-2026-12-12T16-40-32-210Z.jsonl).
- **One-Shot Plugin Install & Launch (inside isolated Docker / agent container):**
```bash
npm install -g @earendil-works/pi-coding-agent@1.9.1 && npm ci --omit=dev --no-audit --no-fund && pi -e ./extensions/router.ts
```
- **Harbor `0.28.0` Held-Out Run Invocations (`HELDOUT.md`):**
```bash
# Wrapper script for Config A, B, and Best across all 5 tasks in HELDOUT.md
./scripts/harbor-heldout.sh A
./scripts/harbor-heldout.sh B
./scripts/harbor-heldout.sh Best

# Direct Harbor invocation for Config Best (CopperlinePi adapter loading extensions/router.ts)
PYTHONPATH=. harbor run -d swe-rebench/swe-rebench-leaderboard -n 1 --env docker \
  --ak version=1.9.1 --ak engine=heuristic --env-file .env \
  --agent harbor_adapter.copperline_pi:CopperlinePi \
  --model openrouter/nvidia/nemotron-3-ultra-550b-a55b:free \
  -i swe-rebench/nesquena__hermes-webui-330_interface \
  -i swe-rebench/pyinfra-dev__pyinfra-1679_interface \
  -i swe-rebench/copier-org__copier-2646 \
  -i swe-rebench/olofk__fusesoc-776_interface \
  -i swe-rebench/sigma67__ytmusicapi-909_interface
```
- **Outcome & Artifacts:** Config B won (`1/5` passed, `90.08%` cache hit, `$0.2780` ref cost, `$0.00` actual spend) over Config A (`0/5`) and Config Best (`0/5`, `30.94%` cache hit, strictly worse than A on cost/cache/latency/exceptions). Full analysis is in [RESULTS.md](RESULTS.md), [FAILURES.md](FAILURES.md), [CLAIMS.md](CLAIMS.md), [KNOWN_GAPS.md](KNOWN_GAPS.md), and [MEMO.md](MEMO.md).
- **Visual UI:** Open [`docs/dashboard.html`](docs/dashboard.html) in a browser or run `harbor view runs/harbor-heldout` to inspect trials interactively.

![Harbor Held-Out Evaluation Chart](docs/assets/eval-results.svg)

---

## Pinned Platform & Third-Party Provenance

- **Pinned Host Agent & Evaluator:** `@earendil-works/pi-coding-agent@1.9.1` (MIT License) inside `node:22-slim` ([Dockerfile.pi](Dockerfile.pi)), evaluated with **Harbor `0.28.0`** via `Pi` and [`harbor_adapter.copperline_pi:CopperlinePi`](harbor_adapter/copperline_pi.py).
- **Decision Engines (No Jev Used):** Jev was not used in this project. Both `HeuristicEngine` ([src/engines/heuristic.ts](src/engines/heuristic.ts)) and `ScoredEngine` ([src/engines/scored.ts](src/engines/scored.ts)) are original zero-cost engines authored in this repository.
- **Reference Inspiration (`pi-jev-router`, MIT License):** Reviewed only for Pi `ExtensionAPI` hook ergonomics (`before_agent_start` / `turn_start`). **100% of the code in this repository** (`src/`, `extensions/`, `tests/`, `scripts/`, `policy.yaml`, `POLICY.md`, `docs/`, and `interim/`) was written original for Copperline's router.
- **Documentation & Citations:** See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/REFERENCES.md](docs/REFERENCES.md), and [interim/SOURCES.md](interim/SOURCES.md).
