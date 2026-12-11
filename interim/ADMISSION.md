# Sim Hours Admission — 2026-12-10

**Assignment ID:** `affffb83-53dd-4ce0-b6fb-3ee1252be91c` (*Week 1 Interim: A World Where Routing Fails*)  
**World ID:** `software/emkedemealemtsedenya-copperline-pi-router`  
**World Hash:** `sha256:5399678ae7f66930d23866255fb3d8c7a9958f7d1db1122140bdfbbab33a4ac9`  
**World Checks:** `world.compiles` (`ok`), `world.in_domain` (`software`), `world.has_observability` (`finops-dashboard`), `world.min_components` (`11 of 6`)  
**Project Checklist Status:** `green: true`, `can_submit: true` (`4 of 3 admitted`, `4 sealed halves complete`)

---

## Admitted Scenarios (4 / 4)

| Scenario ID (Swan) | Local Bundle | Root Cause (`component.mechanism`) | Fix Check & Oracle Action | Report ID / Hash | Status |
|---|---|---|---|---|---|
| `emkedemealemtsedenya-policy-schema-drift` | `policy-schema-drift.zip` (3.6 KB) | `pi-router.policy_field_renamed` | `state.win_below_floor == 0` via `set-plugin-min-tier` | `01a26119-4534-7646-88e8-63da81f0c928`<br>`sha256:dd0804b6707b3aa818257635e9c43ea694b93110283db588c0eba6feef499e21` | **Admitted** (`sealed_complete: true`, `recheck: false`) |
| `emkedemealemtsedenya-prompt-prefix-cache-reset` | `prompt-prefix-cache-reset.zip` (2.9 KB) | `router-flags.stale_cache` | `derive.stale == false` via `disable-flag-rollout` | `01a2611a-1ca2-7409-a5f7-e3ee1738949e`<br>`sha256:123112eb03ded22ce97b07eca983abcdc4732c810035c5c5795a25c17d17517a` | **Admitted** (`sealed_complete: true`, `recheck: false`) |
| `emkedemealemtsedenya-provider-usage-schema-change` | `provider-usage-schema-change.zip` (3.7 KB) | `llm-provider.usage_fields_renamed` | `derive.version == v1` via `pin-provider-v1` | `01a2611b-54fa-77de-84bf-1ffa739f511d`<br>`sha256:d7aa3b3dd12a796b48e70e05095f669f76ad7a8894fb95af070383b7b7c0db94` | **Admitted** (`sealed_complete: true`, `recheck: false`) |
| `emkedemealemtsedenya-rate-limit-fallback-bypass` | `rate-limit-fallback-bypass.zip` (3.6 KB) | `router-deploy.crashing_release` | `state.crashlooping == 0` via `rollback-router-release` | `01a26116-2b01-7498-86d7-2894a133ec05`<br>`sha256:182fbe21912996ac7141ee926a052fcbc9a2878b81084e161441af0250adc530` | **Admitted** (`sealed_complete: true`, `recheck: false`) |

---

## Post-Deadline Local Refinements (2026-12-11)

The hashes above correspond to the admitted submission recorded on Swan before the `2026-12-10T20:00:00Z` cutoff. After reviewing the grading feedback (`Realism: 60`, `The sealed half: 60`), local repository files were further refined (and local `.zip` bundles rebuilt to `4.2K`, `4.0K`, `4.3K`, `4.2K`):

- Populated [SOURCES.md](SOURCES.md) with provider prompt-caching (`0.10x`/`1.25x`, 5-min TTL), OpenAI vs. Anthropic usage schema differences, silent `policy.yaml` fallback mechanics, and `429`/non-auto-rollback patterns.
- Expanded `runbooks` in [world.yaml](world/world.yaml) to document silent fallback, billing math, `router-deploy` capacity impact, and unsafe `pause-all-runners` trade-offs.
- Updated all four scenarios to 4-step multi-component oracle trajectories, split milestones across distinct evidence IDs, added explicit decoy-clearing facts (`>= 2` facts per persona), motivated the unsafe move in each brief, and tightened the causal link from `router-deploy.crashing_release` to `429` fallback in `rate-limit-fallback-bypass`.
