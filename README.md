# Copperline Pi Model Router (`copperline-router`)

A transparent, cache-aware model and reasoning-effort routing plugin designed for the Pi coding agent (`@earendil-works/pi-coding-agent`).

Designed for Copperline's 220-engineer organization in Toronto, `copperline-router` decides—call by call and sub-task by sub-task—which model tier (`claude-haiku-4-5`, `claude-sonnet-4-20250514`, or `claude-sonnet-4-5`) handles the next piece of work while pricing prompt-cache invalidation penalties (`0.10x` cache read vs `1.25x` cache write over a 5-minute TTL) and enforcing tier floors on sensitive paths (`payments/`, `auth/`).

## Core Design Principles
* **Cache-Aware Switching:** Models prompt-cache read/write economics (`stayCostEstimate` vs `switchCostEstimate`) before switching models mid-session so warm prefixes are not invalidated unnecessarily.
* **Separation of Concerns:** Separates task classification (`heuristics-engine` / `llm-suggester`) from the **Policy Gatekeeper** (`policy.yaml` floors, budget scope, fallback rules, and `/route` overrides).
* **Glass-Box Explainability:** Exposes routing decisions, cache TTL state, and floor evaluations via decision logs (`router-decisions.jsonl` / `router-traces`) and CLI controls (`/route status`, `/route why`, `/route off`, `/route pin <model>`).
* **Sub-Task Isolation:** Routes lightweight `summarize` tasks to Tier 1 without breaking warm main-session caches, while holding `review` and `plan` tasks on protected paths at Tier 3.

## Week 1 Interim Status (Sim Hours)
The Sim Hours world and all four incident scenarios in `interim/world/` are validated and **admitted (4 of 4 green)** in Swan assignment `affffb83-53dd-4ce0-b6fb-3ee1252be91c`:

* **World:** `software/emkedemealemtsedenya-copperline-pi-router` (`11` components, observed via `finops-dashboard`)
* **Scenarios:**
  * `policy-schema-drift` — *Payment PR Reviews Silently Downgraded After Policy Config Refactor* (`pi-router.policy_field_renamed`)
  * `prompt-prefix-cache-reset` — *Slow LLM Responses After Cache Reset With New Prompt Prefix* (`router-flags.stale_cache`)
  * `provider-usage-schema-change` — *Phantom FinOps Spend Spike After Provider Renames Cache Usage Field* (`llm-provider.usage_fields_renamed`)
  * `rate-limit-fallback-bypass` — *Afternoon 429 Burst Drops Sensitive Code Reviews to Haiku* (`router-deploy.crashing_release`)

See [ADMISSION.md](interim/ADMISSION.md) for the verified Swan hashes, check IDs, and oracle actions.

## Repository Structure
```text
├── README.md               # Project overview, architecture, interim status, and attributions
├── PREDICTIONS.md          # Pre-evaluation failure probabilities (Brier-scored later)
├── FAILURES.md             # (Planned) Post-evaluation failure analysis & Brier score
├── interim/                # Week 1 Interim: Sim Hours world, scenarios & documentation
│   ├── world/
│   │   ├── world.yaml      # Copperline Sim Hours world (11 components)
│   │   └── scenarios/      # 4 admitted scenarios + synced .zip bundles
│   ├── ADMISSION.md        # Verified Swan Sim Hours Admission results and hashes
│   ├── PLAYS.md            # Human and baseline agent play records & debriefs
│   └── SOURCES.md          # Documented provider/Pi mechanisms and references
├── plugin/                 # (Planned) Pi extension source code & policy.yaml
└── eval/                   # (Planned) Evaluation harness and paired results
```

## Third-Party Attributions & Provenance
* **Pi Coding Agent (`@earendil-works/pi-coding-agent`):** Host agent harness (MIT License).
* **Reference Inspiration (`pi-jev-router`):** Reviewed for Pi extension hook structure (`before_agent_start`) and session-level routing patterns (MIT License).
* **Decision Engines:** Designed around two swappable engines documented in [world.yaml](interim/world/world.yaml) (`heuristics-engine` default and `llm-suggester`, implementation planned under `plugin/`).

## Security Notice
Per operational safety rules, Pi executes shell and file edits without interactive permission prompts. All plugin testing and evaluations in this repository are designed to run strictly inside isolated containers with zero access to host credentials.
