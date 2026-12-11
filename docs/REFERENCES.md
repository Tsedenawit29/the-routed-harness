# Copperline Pi Model Router — Documents, Price Sheets & Research References

This document catalogs every provider specification, platform manual, benchmark guide, and routing research source used to design and validate `copperline-pi-router` and its Week 1 Sim Hours world ([interim/SOURCES.md](../interim/SOURCES.md)).

---

## 1. Host Agent & Extension References

1. **Pi Coding Agent (`@earendil-works/pi-coding-agent@1.9.1`, MIT License)**
   - Package registry: <https://www.npmjs.com/package/@earendil-works/pi-coding-agent>
   - Used for `ExtensionAPI` lifecycle hooks (`session_start`, `before_agent_start`, `turn_start`, `tool_result`, `session_compact`, `turn_end`, `agent_end`), runtime switching (`pi.setModel`, `pi.setThinkingLevel`), custom commands (`pi.registerCommand`), and custom tools (`pi.registerTool`).
2. **`pi-jev-router` (MIT License — Architectural Inspiration Only)**
   - Reviewed solely to understand Pi extension hook registration patterns and session-level routing ergonomics.
   - **Jev was not used.** Both decision engines (`src/engines/heuristic.ts` and `src/engines/scored.ts`), the fail-closed policy validator (`src/policy-loader.ts`, `src/policy.ts`), cache switch-cost economics (`src/economics.ts`), runtime signals (`src/signals.ts`), `413`/`429`/`503` guardrails (`src/errors.ts`), isolated sub-task router (`src/subtask.ts`), `/route` CLI & receipts (`src/commands.ts`), JSONL trace logger (`src/traces.ts`), and test suites (`tests/`) were written 100% original for this repository.

---

## 2. Provider Pricing, Prompt Caching & Usage Schema Documentation

1. **Google AI Studio / Gemini Developer API (`tier_2` / Config A: `gemini-4-hydrogen`)**
   - Pricing & Free Tier reference (checked 2026-12-11 / 2026-12-12): <https://ai.google.dev/pricing> and `https://aistudio.google.com/docs/models/gemini-4-hydrogen`
   - Free tier: `$0.00` actual spend (`Free of charge`).
   - Paid reference tier: `$1.50 / 1M` input tokens, `$7.50 / 1M` output tokens (including thinking tokens), `$0.075 / 1M` implicit context caching (`0.05x` base input multiplier).
   - Usage payload fields normalized in `src/economics.ts`: `usageMetadata.promptTokenCount`, `usageMetadata.cachedContentTokenCount`, `usageMetadata.candidatesTokenCount`.
2. **OpenRouter API (`tier_1` / Config B: `nvidia/nemotron-3-ultra-550b-a55b:free`)**
   - Model catalog & pricing (checked 2026-12-11 / 2026-12-12): <https://openrouter.ai/nvidia/nemotron-3-ultra-550b-a55b:free> and <https://openrouter.ai/docs/features/prompt-caching>
   - Free endpoint: `$0.00` actual spend (`:free` suffix).
   - Published paid reference baseline: `$0.25 / 1M` input tokens, `$2.00 / 1M` output tokens, `0.40x` cached input read multiplier, `300s` TTL (`6.0x` input gap and `3.75x` output gap vs. `gemini-4-hydrogen`).
   - Usage payload fields normalized in `src/economics.ts`: `usage.prompt_tokens`, `usage.completion_tokens`, `usage.prompt_tokens_details.cached_tokens`.
3. **Anthropic & OpenAI Prompt Caching Mechanics & Rate-Limit Guides**
   - Anthropic Prompt Caching (`5`-min ephemeral TTL, `0.10x` read / `1.25x` write multipliers, `cache_read_input_tokens` vs. `cache_creation_input_tokens`): <https://platform.claude.com/docs/en/build-with-claude/prompt-caching>
   - OpenAI Prompt Caching (`1,024`-token prefix threshold, exact prefix matching, `prompt_tokens_details.cached_tokens`): <https://platform.openai.com/docs/guides/prompt-caching>
   - OpenAI Rate Limits (`HTTP 429`, RPM/TPM buckets, exponential backoff): <https://platform.openai.com/docs/guides/rate-limits>

---

## 3. Evaluation Benchmark & Routing Literature Referenced in Design

1. **SWE-rebench (2025) & Harbor Agent Harness**
   - Fresh monthly GitHub issues evaluated inside clean containers via Harbor's integrated Pi adapter (used strictly in place of *SWE-bench Verified*, which was retired in Feb 2026 due to contamination and flawed tests).
2. **TwinRouterBench (2026) & Scrouting (2026)**
   - Informed `src/engines/scored.ts`: rather than burning an LLM judge call on every step (which failed SWE-bench trajectories in TwinRouterBench while inflating latency and breaking caches), `ScoredEngine` uses a fast logistic scorer over observable session features (turn depth, prefix size, touched paths, failed tests, repeated edits, stalled turns).
3. **Jev Prompt-Injection Report (2026)**
   - Motivated the strict separation between `DecisionEngine` and `applyPolicy` (`src/policy.ts`): even if adversarial text inside an issue or repository moves an engine's suggestion, `applyPolicy` executes *after* the engine and never permits routing below `sensitive_paths` floors (`payments/**`, `auth/**`).
4. **Agentic Delivery & Policy-as-Code Framework**
   - TRP2 Code Confidence (`Intent × Guiderails × Verification × Evidence`, Shaukat 2026; Kapur 2026b), Policy-as-Specification (Böckeler 2025), and Factory Model verification on held-out tasks (Osmani 2026) — reflected in versioned [policy.yaml](../policy.yaml), 1:1 [POLICY.md](../POLICY.md), frozen [PREDICTIONS.md](../PREDICTIONS.md), and auditable `traces/<session-id>.jsonl` records.

