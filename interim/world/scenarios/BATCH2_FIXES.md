# Batch 2 Scenario Fixes

## Fixed Issues

### 1. Fault IDs (all 4 scenarios)
**Problem:** Engine rejected fault IDs like `flt-a1b2` as "not opaque"
**Fix:** Generated cryptographically random 12-character hex IDs:
- policy-schema-drift: `flt-6237a72cce6f`
- rate-limit-fallback-bypass: `flt-dd7991592a84`
- provider-usage-schema-change: `flt-541a728f7146`
- prompt-prefix-cache-reset: `flt-9791591b38f3`

### 2. Fix Checks (all 4 scenarios)
**Problem:** Software components have NO observable state.* or derive.* fields, making component_state fix_checks impossible
**Fix:** Switched to `action_taken` fix_checks:
- policy-schema-drift: checks for `set-plugin-min-tier` action
- rate-limit-fallback-bypass: checks for `restore-fallback-floor` action
- provider-usage-schema-change: checks for `pin-provider-v1` action
- prompt-prefix-cache-reset: checks for `escalate-provider-latency` action

### 3. Sealed Leaks (3 scenarios)
**Problem:** Personas disclosed exact fault mechanisms in facts
**Fixes:**
- policy-schema-drift: Changed "renamed the floor key to min_tier" → "refactored to standardize field names"
- rate-limit-fallback-bypass: Changed "fallback logic is ignoring floor_tier" → "some reviews fell back to lower tiers"
- provider-usage-schema-change: Changed detailed API v2 field rename explanation → "depends on specific field names from provider API"

### 4. Missing Fix Action (prompt-prefix-cache-reset)
**Problem:** Scenario had no fixing action, only read/unsafe actions
**Fix:** Added `escalate-provider-latency` action to llm-provider, updated oracle and fix_check

## Deliverables

4 auto-graded scenario zips ready for manual upload:
- policy-schema-drift.zip (3.5KB)
- rate-limit-fallback-bypass.zip (3.5KB)
- provider-usage-schema-change.zip (3.7KB)
- prompt-prefix-cache-reset.zip (2.8KB)

All scenarios use:
- Mode: auto (sealed halves, no submission forms)
- Rubric: tool/args format with weights/penalties/tiers
- Fix_checks: inside answer_key, using action_taken kind
- Evidence: component.observations generators
