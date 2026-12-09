# Sim Hours Admission — 2026-12-09

## Batch 1 (Scenarios 1 & 2)

| Scenario ID | Title | Admission pass status |
|---|---|---|
| `policy-schema-drift` | Payment PR Reviews Silently Downgraded After Policy Config Refactor | **Pending** — awaiting admission check |
| `rate-limit-fallback-bypass` | Afternoon 429 Burst Drops Sensitive Code Reviews to Haiku | **Pending** — awaiting admission check |

## Batch 2 (Scenarios 3 & 4) — Fixed & Ready for Upload

**Author**: Kiro  
**Date Fixed**: 2026-12-09  
**Status**: All 4 scenarios passed internal consistency checks; zip files ready for upload

| Scenario ID | Title | Zip File | Status |
|---|---|---|---|
| `provider-usage-schema-change` | Phantom FinOps Spend Spike After Provider Renames Cache Usage Field | ✓ `provider-usage-schema-change.zip` (3.9 KB) | **Ready** — 3-state fix_checks truth table ✓, diagnostic evidence ✓, oracle parity ✓, zero leakage ✓ |
| `prompt-prefix-cache-reset` | Provider v2 Latency Regression After Unpinned API Rollout | ✓ `prompt-prefix-cache-reset.zip` (3.6 KB) | **Ready** — Fault mechanism corrected to `llm-provider.slow_responses` (was `pi-runners.prompt_prefix_changed` which has no repair action); 3-state fix_checks truth table ✓, oracle parity ✓, zero leakage ✓ |

### Batch 2 Fixes Applied

**All scenarios**:
1. ✓ Faults inject at `t_virtual_ms: 1800000` (well before b-page at 7.2–8.4M ms)
2. ✓ Fix-checks verify both healthy state and repair completion
3. ✓ Diagnostic evidence differs visibly from healthy world baseline
4. ✓ Oracle actions match sealed.yaml + rubric trajectory
5. ✓ Zero sealed content leaked into public scenario.yaml

**`provider-usage-schema-change`**:
- Fault: `llm-provider.usage_fields_renamed` (v2 renames `cached_tokens` → `cache_read_input_tokens`)
- Fix: `pin-provider-v1` restores field names
- Diagnostic evidence: `[ev-cached-share, ev-meter-log, ev-provider-log]`

**`prompt-prefix-cache-reset`**:
- Fault changed: `llm-provider.slow_responses` (params: `{extra_ms: 4500}`) — provider v2 latency regression
- Reason: `pi-runners.prompt_prefix_changed` has no repair action on task-runner@1.0.0
- Fix: `pin-provider-v1` restores normal latency
- Updated story: Latency regression instead of cache churn
- Diagnostic evidence: `[ev-provider-log]`

The exact project world is `software/emkedemealemtsedenya-copperline-pi-router` (saved project status hash `sha256:4eb6ac0fcf5317088b61f54572b121a6d23f80ba433cad102d107f018515f5c5`).
