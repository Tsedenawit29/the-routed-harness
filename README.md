# Copperline Pi Model Router (`copperline-router`)

A transparent, cache-aware model and reasoning-effort routing plugin built for the [Pi coding agent](https://github.com) (`pi-coding-agent`). 

Designed for Copperline's 220-engineer organization, this plugin decides—call by call and sub-task by sub-task—which model and reasoning effort handles the next piece of work while explicitly pricing prompt-cache invalidation penalties and explaining every routing decision to the engineer.

## Core Design Principles
* **Cache-Aware Switching:** Models prompt-cache read/write economics before switching models mid-session so warm prefixes are not broken unnecessarily.
* **Separation of Concerns:** Strictly separates the **Suggester** (task complexity classification) from the **Policy Gatekeeper** (cost, cache TTL, escalation rules, and engineer overrides).
* **Glass-Box Explainability:** Exposes every routing decision, reason code, and cost estimate via live UI receipts and `/route` CLI controls (`/route status`, `/route why`, `/route off`, `/route pin`).
* **Sub-Task Isolation:** Routes fresh sub-tasks to lightweight models with minimal context instead of polluting the main session's warm cache.

## Repository Structure
```text
├── README.md               # Project overview, architecture, and third-party attributions
├── PREDICTIONS.md          # Pre-evaluation failure probabilities (locked Wed 20:00 UTC)
├── FAILURES.md             # Post-evaluation failure analysis & Brier score (due Saturday)
├── interim/                # Week 1 Interim: Sim Hours world, incidents, plays & sources
│   ├── world/              # Sim Hours world definition and admitted incident files
│   ├── ADMISSION.md        # Sim Hours Admission results and timestamps
│   ├── PLAYS.md            # Human and baseline agent play records & debriefs
│   └── SOURCES.md          # Documented provider/Pi mechanisms and local observations
├── plugin/                 # Pi extension source code (index.ts, policy.ts, suggester.ts, policy.yaml)
└── eval/                   # Held-out SWE-rebench evaluation harness and paired results
```

## Third-Party Attributions & Provenance
* **Pi Coding Agent (`pi-coding-agent`):** Host agent harness (MIT License).
* **Reference Inspiration (`pi-jev-router`):** Reviewed for Pi extension hook structure (`before_agent_start`) and session-level routing patterns (MIT License). All multi-turn cache pricing, policy/suggester separation, sub-task routing, `/route` controls, and evaluation scripts in `plugin/` and `eval/` were written original for this project.
* **Decision Engine:** [Specify Jev or your local/hosted decision engine here once wired up].

## Security Notice
Per operational safety rules, Pi executes shell and file edits without interactive permission prompts. All plugin testing and SWE-rebench evaluations in this repository are executed strictly inside isolated containers with zero access to host credentials.
