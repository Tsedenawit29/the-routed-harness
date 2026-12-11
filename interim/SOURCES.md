# Copperline Pi Model Router — Mechanism Sources & Local Observations

This document grounds every failure mechanism, telemetry signal, pricing/latency figure, and routing policy rule used in [world.yaml](world/world.yaml), the four Sim Hours incident scenarios, and [policy.yaml](../policy.yaml) in documented provider behavior, Pi extension architecture, and local observations.

---

## 1. Policy Schema Drift & Silent Fail-Open Defaults (`policy-schema-drift`)

- **Component & Mechanism:** `pi-router` (`software/model-router@1.0.0`, hook: `policy_field_renamed`)
- **Pi Architecture Basis ([README.md](../README.md)):**
  - `copperline-router` hooks into `@earendil-works/pi-coding-agent` via the `before_agent_start` extension lifecycle hook (`pi.on("before_agent_start", ...)`), which intercepts each agent turn after prompt/template expansion and before sending the turn to the LLM ([npm package](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)).
  - Policy rules (`floor_paths`, `floor_tier`, `default_tier`, and in local [policy.yaml](../policy.yaml): `sensitive_paths` for `payments/**` and `auth/**` with `min_tier: 2` and `default_tier: 1`) control which model handles sensitive reviews.
  - When a configuration refactor renames a key (e.g., `floor` -> `min_tier`) while runtime code still reads `policy[policy_field]` without strict schema validation, lookup resolves `undefined` and silently fails open to `default_tier: 1` (`claude-haiku-4-5`) instead of rejecting unknown keys or failing closed to `floor_tier`.
- **World Calibration:**
  - `pi-runners` (`35%` protected share via `floor_share_bp: 3500` on `review`/`plan` paths) still tags `payments/` PRs as `review`, while afternoon documentation `summarize` traffic legitimately uses `default_tier: 1`.
  - `ev-below-floor` only counts rule violations; `ev-router-log` + `ev-runner-log` + `read-router-policy` isolate the renamed key lookup.

---

## 2. Prompt Caching TTL, Cost Multipliers & Prefill Latency (`prompt-prefix-cache-reset`)

- **Component & Mechanism:** `router-flags` (`software/feature-flag-service@1.0.0`, hook: `stale_cache`) interacting with `llm-provider` (`software/llm-provider@1.0.0`) prompt caching
- **Cited Provider Documentation:**
  - **Anthropic Prompt Caching Docs:** <https://platform.claude.com/docs/en/build-with-claude/prompt-caching>
    - Default ephemeral cache TTL (`cache_control: {type: "ephemeral"}`) is **5 minutes** (`300s`), refreshed on cache read (`world.yaml`: `cache_ttl_min: 5`; `policy.yaml`: `cache_ttl_sec: 300`).
    - **Pricing multipliers:** 5-minute cache writes cost **1.25x** base input token price (`cache_creation_input_tokens`), whereas cache reads cost **0.10x** base input token price (`cache_read_input_tokens`, a 90% discount; represented in `world.yaml` as `cached_price_bp: 1000`).
    - **Latency impact:** Exact prefix matches (`cache_read_input_tokens > 0`) skip transformer KV-cache prefill over repeated prompt/tool prefixes, sharply reducing Time-To-First-Token compared to cold prefix evaluation.
  - **OpenAI Prompt Caching Guide:** <https://platform.openai.com/docs/guides/prompt-caching>
    - Exact prefix matching (minimum `1,024` tokens, incremental `128`-token blocks) invalidates the prefix whenever system instructions, tool schemas, or initial prefix tokens change across turns.
- **Quantitative Grounding (`75% -> 0%`, `~3x` slowdown):**
  - At baseline (`cached_share_bp: 7500`, `input_tokens: 8000`, `base_latency_ms: 450`), `75%` of input prefixes skip cold prefill and bill at `0.10x` (`0.75 * 0.10 + 0.25 * 1.0 = 0.325x` effective input cost).
  - When a stale rollout flag (`router-flags`: `prompt-prefix-v2` failing to refresh cached flag state) injects inconsistent prefix variants across turns, cache reuse collapses to `0%`, forcing full cold prefill + `1.25x` cache-creation writes on every turn (`>3x` higher effective prefill cost and multi-second TTFT degradation).

---

## 3. Provider Usage Payload Divergence & Phantom Spend (`provider-usage-schema-change`)

- **Component & Mechanism:** `llm-provider` (`software/llm-provider@1.0.0`, hook: `usage_fields_renamed`) + `usage-meter` (`software/usage-meter@1.0.0`)
- **Cited Provider Documentation & Schemas:**
  - **OpenAI API usage object** (<https://platform.openai.com/docs/guides/prompt-caching>): reports cached input tokens at `usage.prompt_tokens_details.cached_tokens` (abstracted as `cached_tokens` in `usage-meter` prop `cached_field: cached_tokens`).
  - **Anthropic Messages API usage object** (<https://platform.claude.com/docs/en/build-with-claude/prompt-caching>): reports cached tokens under `usage.cache_read_input_tokens` and `usage.cache_creation_input_tokens`, omitting `cached_tokens` (`Total Input Tokens = cache_read_input_tokens + cache_creation_input_tokens + input_tokens`).
  - **OpenRouter Prompt Caching** (<https://openrouter.ai/docs/features/prompt-caching>) & **Google Gemini Context Caching** (<https://ai.google.dev/pricing>): similarly normalize or expose per-provider cache multipliers (`0.40x` vs `0.05x`) separately from base input tokens.
- **Billing Math Verification (`world.yaml` props):**
  - Baseline (`75%` cached on `8,000` input tokens at `0.10x`): effective input units = `6000 * 0.10 + 2000 * 1.0 = 2,600` input-equivalent tokens per task.
  - When `llm-provider` `v2` omits `cached_tokens` and emits `cache_read_input_tokens`, `usage-meter` reads `cached_tokens = 0` and computes `8,000` uncached tokens per task (`3.08x` jump in billed input tokens), pushing computed daily spend past `daily_budget_minor: 15000` without any real traffic increase (`pin_api_version: v1` restores `cached_tokens`).

---

## 4. Rate-Limit (`429`) Fallback & Non-Auto-Rollback Deployments (`rate-limit-fallback-bypass`)

- **Component & Mechanism:** `router-deploy` (`software/deploy-controller@1.0.0`, hook: `crashing_release`) cascading into `pi-router` `429` fallback floor violations
- **Cited Rate-Limit & Gateway Practice:**
  - **OpenAI Rate Limits Guide:** <https://platform.openai.com/docs/guides/rate-limits> (RPM/TPM token-bucket enforcement, HTTP `429 Too Many Requests`, and `Retry-After` backoff requirements).
  - **Shared Token/Request Buckets (`world.yaml`):** `pi-router` shares one API key (`budget_scope: shared`, `plan_rpm: 240`, `rpm_per_key: 240`, `tpm_per_key: 800000`) across `8` runner processes (`tasks_per_min: 10`, `8,000` input tokens/task = `80,000+` tokens/min before retries).
  - **Deploy Crashloop Without Auto-Rollback + Retry/Fallback Amplification:** When `router-deploy` (`replicas: 6`, `auto_rollback: false`) rolls out a broken afternoon release that crashloops, healthy serving capacity drops and failed pods/retries bypass `Retry-After` pacing, saturating the `240` RPM quota into HTTP `429` bursts. Misconfigured catch-all fallback handlers triggered on `429` drop sensitive `review` metadata (`floor_tier: 3` on `payments/` and `auth/`) onto `claude-haiku-4-5` until `rollback-router-release` restores the prior healthy release.
  - **Decoy Separation:** `usage-meter` consumes usage events asynchronously via the downstream `provider-to-meter` stream (`ev-meter-drop`), so a `5%` telemetry event drop only lags FinOps dashboards and cannot alter live routing decisions.

---

## 5. Local Plugin Policy & Provider Observations ([policy.yaml](../policy.yaml), checked 2026-12-11)

- **Tier 1 (`lower_default`):** OpenRouter (`nvidia/nemotron-3-ultra-550b-a55b:free`, `<https://openrouter.ai/pricing>`) — reference rate `$0.25` / 1M input, `$2.00` / 1M output (`$0.00` actual spend on free route), `cache_read_multiplier: 0.40`, `cache_write_multiplier: 1.00`, `cache_ttl_sec: 300`.
- **Tier 2 (`higher_frontier`):** Google (`gemini-4-hydrogen`, `<https://ai.google.dev/pricing>`) — reference rate `$1.50` / 1M input, `$7.50` / 1M output, `cache_read_multiplier: 0.05`, `cache_write_multiplier: 1.00`, `cache_ttl_sec: 300`.
- **Runtime Guards Recorded:** `floor_tier: 2` on `payments/**` and `auth/**`, `max_reference_cost_usd_per_task: 1.50`, `target_latency_ms: 4000`, `no_switch.block_if_warm_switch_cost_exceeds_stay: true` (`min_savings_ratio: 0.15`), and explicit `on_413` / `on_429` / `on_503` error handling policies.
