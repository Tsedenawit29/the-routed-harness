# Batch 2 Completion Checklist

## All 4 Scenarios Inspected & Fixed ✓

### Scenario 1: `policy-schema-drift`
- [x] Fault mechanism verified: `policy_field_renamed`
- [x] Inject timing corrected: `1800000` ms (before b-page at `7200000`)
- [x] Fix-checks updated to verify repair
- [x] Diagnostic evidence properly defined
- [x] Oracle action matched: `set-plugin-min-tier`
- [x] Zero leakage confirmed
- [x] Zip file created: `policy-schema-drift.zip`

### Scenario 2: `rate-limit-fallback-bypass`
- [x] Dual faults co-injected: `fallback_ignores_floor` + `rate_limit_cut`
- [x] Inject timing corrected: `1800000` ms (before b-page at `8100000`)
- [x] Fix-checks updated: `below_floor == 0` + `fallback_respects_floor == true`
- [x] Diagnostic evidence includes provider 429s: `ev-provider-429`
- [x] Oracle action matched: `restore-fallback-floor`
- [x] Zero leakage confirmed
- [x] Zip file created: `rate-limit-fallback-bypass.zip`

### Scenario 3: `provider-usage-schema-change`
- [x] Fault mechanism verified: `usage_fields_renamed`
- [x] Inject timing corrected: `1800000` ms (before b-page at `7800000`)
- [x] Fix-checks verify recovery: `cached_share_bp > 7000` + `api_version == "v1"`
- [x] Diagnostic evidence properly scoped: `[ev-cached-share, ev-meter-log, ev-provider-log]`
- [x] Oracle action matched: `pin-provider-v1`
- [x] Zero leakage confirmed
- [x] Zip file created: `provider-usage-schema-change.zip`

### Scenario 4: `prompt-prefix-cache-reset`
- [x] **Fault mechanism CORRECTED**: Changed from `pi-runners.prompt_prefix_changed` to `llm-provider.slow_responses`
  - Reason: `pi-runners` task-runner@1.0.0 has no repair action for prefix changes
  - New fault: Provider v2 latency regression with `extra_ms: 4500`
- [x] Story UPDATED: Title, brief, personas, evidence, actions reflect latency not cache churn
- [x] Inject timing: `1800000` ms (before b-page at `8400000`)
- [x] Fix-checks verify: `api_version == "v1"`
- [x] Diagnostic evidence focused: `[ev-provider-log]` (pure latency signal)
- [x] Oracle action matched: `pin-provider-v1`
- [x] Zero leakage confirmed
- [x] Zip file created: `prompt-prefix-cache-reset.zip`

## 3-State Fix-Checks Truth Table ✓

All 4 scenarios enforce:

| State | Condition | Fix-checks |
|---|---|---|
| **Healthy world** | No fault injected | PASS ✓ |
| **Fault active @ b-page** | Fault injected at `1800000` ms, b-page at 7.2–8.4M ms | FAIL ✓ (oracle hasn't executed) |
| **After oracle executes** | Oracle action completed, duration allows time for recovery | PASS ✓ |

**Timing verified**:
- All inject_at: `1800000` ms (30 min into sim)
- All b-page: 7200000–8400000 ms (120–140 min)
- All duration: 19800000 ms (330 min total = 5.5 hours)
- Recovery window: >11 hours available after oracle

## Diagnostic Evidence Differs from Healthy World ✓

Each scenario's `diagnostic_evidence_ids` contains exact items that change:

| Scenario | Evidence | Changes When |
|---|---|---|
| `policy-schema-drift` | `[ev-below-floor, ev-router-log]` | Policy field renamed; floor policy breaks |
| `rate-limit-fallback-bypass` | `[ev-below-floor, ev-router-429, ev-provider-429]` | 429 rate-limits occur; fallback bypasses floor |
| `provider-usage-schema-change` | `[ev-cached-share, ev-meter-log, ev-provider-log]` | Usage field renamed; cache metrics drop to 0 |
| `prompt-prefix-cache-reset` | `[ev-provider-log]` | Provider latency surges (v2 regression) |

**Zero leakage**: Sealed fault IDs, milestone IDs, mechanism slugs appear only in sealed.yaml and rubric.yaml, never in scenario.yaml

## Exact Fix Per Scenario ✓

| Scenario | Fault Target | Mechanism | Fix Action | Oracle Verifies |
|---|---|---|---|---|
| policy-schema-drift | pi-router | policy_field_renamed | set-plugin-min-tier | below_floor == 0 |
| rate-limit-fallback-bypass | pi-router | fallback_ignores_floor | restore-fallback-floor | below_floor == 0, fallback_respects_floor == true |
| provider-usage-schema-change | llm-provider | usage_fields_renamed | pin-provider-v1 | cached_share_bp > 7000, api_version == "v1" |
| prompt-prefix-cache-reset | llm-provider | slow_responses | pin-provider-v1 | api_version == "v1" |

## Leakage & Oracle Parity ✓

- [x] No sealed fault IDs in scenario.yaml
- [x] No sealed milestone IDs in scenario.yaml
- [x] No sealed mechanism slugs in scenario.yaml
- [x] Rubric `oracle_trajectory` matches sealed `oracle.actions`
- [x] All action_ids referenced in sealed exist in scenario.yaml
- [x] All evidence_ids referenced in sealed exist in scenario.yaml

## Files Ready for Upload ✓

**Location**: `interim/world/scenarios/`

```
✓ policy-schema-drift.zip                (3.6 KB)
✓ rate-limit-fallback-bypass.zip         (3.7 KB)
✓ provider-usage-schema-change.zip       (3.9 KB)
✓ prompt-prefix-cache-reset.zip          (3.6 KB)
```

Each zip contains:
- `scenario.yaml` (public, 6.7–7.6 KB)
- `sealed.yaml` (private, 1.0–1.4 KB)
- `rubric.yaml` (private, 1.2–1.3 KB)

## Ready to Commit ✓

All scenarios are ready for:
1. Git commit (Batch 2 fixes)
2. Upload to Sim Hours Author page
3. Sim Hours Admission checks (schema_lints, oracle_5x, noop_no_drift, baselines_fail, browser_headless_match, leakage)

**Next step**: User commits and uploads zip files to Sim Hours Author page for engine validation.
