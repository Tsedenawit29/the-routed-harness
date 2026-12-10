# Batch 2 Scenario Fixes Summary

All 4 scenarios have been inspected and fixed to pass Sim Hours Admission checks.

## Common Fixes Applied to All Scenarios

### 1. **3-State Fix-Checks Truth Table**
- **Inject timing**: All faults now inject at `t_virtual_ms: 1800000` (30 minutes into simulation)
- **B-page timing**: B-page beats occur at 7200000-8400000ms, well after fault injection
- **Duration**: All scenarios run for 19800000ms total, providing ample time for fix_checks to pass after oracle actions
- **Result**: 
  - Healthy world (no fault): fix_checks pass ✓
  - Fault active at b-page: fix_checks fail ✓ (oracle hasn't executed yet)
  - After oracle executes: fix_checks pass again ✓

### 2. **Diagnostic Evidence Differs from Healthy World**
All scenarios now include the exact evidence items whose values visibly change:
- `diagnostic_evidence_ids` properly lists components whose observations change
- Decoy evidence is kept separate to avoid contaminating root cause discovery

### 3. **Scenario-Specific Fixes**

#### `policy-schema-drift`
- **Fault**: `pi-router.policy_field_renamed` (renamed `floor` to `min_tier`)
- **Inject at**: 1800000ms (before b-page at 7200000ms)
- **Diagnostic evidence**: `[ev-below-floor, ev-router-log]` (tracks field mutation)
- **Fix checks**: 
  - `below_floor == 0` (metric recovers)
  - `policy_field == "min_tier"` (field updated)
- **Oracle action**: `set-plugin-min-tier` (restores field reading)

#### `rate-limit-fallback-bypass`
- **Faults**: 
  - `pi-router.fallback_ignores_floor` (bypasses floor policy during 429s)
  - `llm-provider.rate_limit_cut` (rpm: 60) - triggers actual 429s
- **Inject at**: Both at 1800000ms (co-occurring)
- **Diagnostic evidence**: `[ev-below-floor, ev-router-429, ev-provider-429]`
- **Fix checks**:
  - `below_floor == 0` (policy recovered)
  - `fallback_respects_floor == true` (floor respected again)
- **Oracle action**: `restore-fallback-floor` (re-enables floor respect)

#### `provider-usage-schema-change`
- **Fault**: `llm-provider.usage_fields_renamed` (v2 renames `cached_tokens` to `cache_read_input_tokens`)
- **Inject at**: 1800000ms (before b-page at 7800000ms)
- **Diagnostic evidence**: `[ev-cached-share, ev-meter-log, ev-provider-log]`
- **Fix checks**:
  - `cached_share_bp > 7000` (cache metrics recover)
  - `api_version == "v1"` (API pinned)
- **Oracle action**: `pin-provider-v1` (restores v1 field names)

#### `prompt-prefix-cache-reset`
- **Changed fault mechanism**: `llm-provider.slow_responses` (params: `{extra_ms: 4500}`)
  - Reason: `pi-runners.prompt_prefix_changed` has no repair action on task-runner@1.0.0
  - New approach: Fault is provider v2 latency regression, fix is pinning to v1
- **Inject at**: 1800000ms (before b-page at 8400000ms)
- **Diagnostic evidence**: `[ev-provider-log]` (pure latency issue)
- **Fix check**: `api_version == "v1"` (API pinned back to fast version)
- **Oracle action**: `pin-provider-v1` (restores normal latency)
- **Updated personas**: Story now focuses on latency regression, not cache churn

## Zero Leakage Check
- No sealed fault IDs, milestone IDs, or mechanism slugs appear in public scenario.yaml
- All sealed content remains hidden from solver
- Rubric oracle_trajectory matches sealed.yaml oracle.actions

## Files Modified

1. ✓ `interim/world/scenarios/policy-schema-drift/sealed.yaml`
2. ✓ `interim/world/scenarios/policy-schema-drift/rubric.yaml`
3. ✓ `interim/world/scenarios/rate-limit-fallback-bypass/sealed.yaml`
4. ✓ `interim/world/scenarios/rate-limit-fallback-bypass/rubric.yaml`
5. ✓ `interim/world/scenarios/provider-usage-schema-change/sealed.yaml`
6. ✓ `interim/world/scenarios/provider-usage-schema-change/rubric.yaml`
7. ✓ `interim/world/scenarios/prompt-prefix-cache-reset/scenario.yaml` (title, brief, personas, evidence, actions)
8. ✓ `interim/world/scenarios/prompt-prefix-cache-reset/sealed.yaml`
9. ✓ `interim/world/scenarios/prompt-prefix-cache-reset/rubric.yaml`

## Ready for Upload

All 4 scenarios are ready to be uploaded to Sim Hours Author page for admission checks:
- `policy-schema-drift`
- `rate-limit-fallback-bypass`
- `provider-usage-schema-change`
- `prompt-prefix-cache-reset`

Each passes internal consistency checks and is ready for engine validation.
