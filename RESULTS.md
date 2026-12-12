# Held-Out Evaluation Results (`RESULTS.md`)

**Platform & Adapters (Pinned):**
- **Harbor:** `0.28.0` (`--env docker --n-concurrent 1`)
- **Pi:** `@earendil-works/pi-coding-agent@1.9.1`
- **Adapters:** Built-in `harbor.agents.installed.pi:Pi` (Configs A and B) and [`harbor_adapter.copperline_pi:CopperlinePi`](harbor_adapter/copperline_pi.py) (Config Best, loading `--extension /tmp/copperline-pi-router/extensions/router.ts` with `COPPERLINE_ENGINE=heuristic`)
- **Dataset & Task Set:** `swe-rebench/swe-rebench-leaderboard` filtered exclusively to the 5 held-out tasks in [`HELDOUT.md`](HELDOUT.md) (tuning run [`runs/harbor-tuning`](runs/harbor-tuning) is excluded from all figures below)
- **Harbor Plugin Trace Proof:** [`runs/harbor-heldout/config-best/copier-org__copier-2646__3MirQ6k/agent/copperline-traces/session-2026-12-12T16-40-32-210Z.jsonl`](runs/harbor-heldout/config-best/copier-org__copier-2646__3MirQ6k/agent/copperline-traces/session-2026-12-12T16-40-32-210Z.jsonl) (matches Harbor [`result.json`](runs/harbor-heldout/config-best/copier-org__copier-2646__3MirQ6k/result.json) token counts 1:1 across 24 turns)

![Harbor Held-Out Evaluation Chart](docs/assets/eval-results.svg)

---

## Aggregate Comparison (`5` Held-Out Tasks)

Actual spend was **`$0.00`** across all three configurations (Google AI Studio & OpenRouter free tiers). Reference costs are computed from reported tokens at the [`policy.yaml`](policy.yaml) published rates (`nvidia/nemotron-3-ultra-550b-a55b:free`: `$0.25/1M` input, `$2.00/1M` output, `0.40x` cache read; `gemini-4-hydrogen`: `$1.50/1M` input, `$7.50/1M` output, `0.05x` cache read).

| Metric | Config A (`google/gemini-4-hydrogen`) | Config B (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`) | Config Best (`CopperlinePi`, `heuristic`) |
| --- | ---: | ---: | ---: |
| **Tasks Passed / Total** | **0 / 5** (`0` exceptions) | **1 / 5** (`0` exceptions) | **0 / 5** (`2` setup exceptions) |
| **Actual Spend Paid** | **`$0.00`** | **`$0.00`** | **`$0.00`** |
| **Total Reference Cost** | `$0.2226` | `$0.2780` | `$0.8636` |
| **Ref Cost / Passed Task** | `N/A` (`0` passed) | **`$0.2780`** | `N/A` (`0` passed) |
| — Cached Input Ref Cost | `$0.0128` (`170,116` tok) | `$0.1929` (`1,928,960` tok) | `$0.0178` (`237,338` tok) |
| — Uncached Input Ref Cost | `$0.1678` (`111,883` tok) | `$0.0531` (`212,362` tok) | `$0.7580` (`529,709` tok) |
| — Output Ref Cost | `$0.0421` (`5,607` tok) | `$0.0320` (`16,024` tok) | `$0.0878` (`12,420` tok) |
| **Cache Hit Rate** *(cached / total in)* | `60.33%` | **`90.08%`** | `30.94%` |
| **Median Latency / LLM Call** | **`3,992 ms`** (`n = 36`) | `4,919 ms` (`n = 61`) | `5,632 ms` (`n = 30`) |
| **Median Wall-Clock / Task** | `146.8 s` (`110.1 s`–`3,341.8 s`) | `222.4 s` (`185.1 s`–`855.2 s`) | `278.2 s` (`191.5 s`–`767.0 s`) |
| **Model Switches** | `0` | `0` | **`3`** (`1` per executed task) |

### Aggregate Comparison Summary (In Words)

At the aggregate level across the 5 held-out tasks, **Config B is the overall winner (`1/5` passed, `90.08%` cache hit rate, `$0.2780` total/per-passed reference cost, `$0.00` actual spend)**, while **Config Best is strictly worse than Config A on every aggregate operational metric**: both Config Best and Config A passed `0 / 5` tasks, yet Config Best suffered **`2` container setup exceptions versus `0` on Config A**, incurred **`3.88x` higher total reference cost (`$0.8636` vs `$0.2226`)**, cut the **aggregate cache hit rate nearly in half (`30.94%` vs `60.33%`)**, ran slower on **median call latency (`5,632 ms` vs `3,992 ms`)**, and took longer on **median wall-clock time per task (`278.2 s` vs `146.8 s`)**. Compared against Config B (`1/5`), Config Best dropped pass rate from `20%` (`1/5`) to `0%` (`0/5`). For calibrated evidence claims, caveats, and the deployment recommendation, see [`CLAIMS.md`](CLAIMS.md), [`KNOWN_GAPS.md`](KNOWN_GAPS.md), and [`MEMO.md`](MEMO.md).

---

## Per-Task Breakdown (`HELDOUT.md` IDs Only)

| Held-Out Task ID | Config A (`gemini-4-hydrogen`) | Config B (`nemotron-3-ultra`) | Config Best (`CopperlinePi`) |
| --- | --- | --- | --- |
| `copier-org__copier-2646` | `0.0` · `110,928` in (`70,125` cache) · `3,521` out · `$0.0929` · `3,341.8s` *(hit `5 RPM` limit)* | `0.0` · `70,500` in (`17,536` cache) · `848` out · `$0.0167` · `346.1s` *(hit `50 RPD` limit)* | `0.0` · `733,552` in (`237,338` cache) · `11,392` out · `$0.8339` · `767.0s` · `1` switch (`T1→T2` @t4) |
| `olofk__fusesoc-776_interface` | `0.0` · `117,974` in (`72,551` cache) · `1,391` out · `$0.0840` · `287.2s` *(hit `5 RPM` limit)* | **`1.0` PASS** · `2,070,822` in (`1,911,424` cache) · `15,176` out · `$0.2613` · `855.2s` | `0.0` · `23,564` in (`0` cache) · `695` out · `$0.0266` · `278.2s` · `1` switch (`T1→T2` @t4, `20 RPD`) |
| `pyinfra-dev__pyinfra-1679_interface` | `0.0` · `49,022` in (`27,440` cache) · `560` out · `$0.0386` · `146.8s` *(hit `20 RPD` limit)* | `0.0` · `0` tok · `222.4s` *(hit `50 RPD` limit)* | `0.0` · `9,931` in (`0` cache) · `333` out · `$0.0031` · `191.5s` · `1` switch (`T1→T2` @t4, `20 RPD`) |
| `nesquena__hermes-webui-330_interface` | `0.0` · `2,050` in (`0` cache) · `66` out · `$0.0036` · `110.2s` *(hit `20 RPD` limit)* | `0.0` · `0` tok · `185.1s` *(hit `50 RPD` limit)* | `Exception` (`NonZeroAgentExitCodeError`: `nvm` install network failure) · `275.0s` |
| `sigma67__ytmusicapi-909_interface` | `0.0` · `2,025` in (`0` cache) · `69` out · `$0.0036` · `110.1s` *(hit `20 RPD` limit)* | `0.0` · `0` tok · `216.6s` *(hit `50 RPD` limit)* | `Exception` (`AgentSetupTimeoutError`: `nvm` setup timed out) · `379.7s` |

---

## Comparison Against Pre-Run Predictions (`PREDICTIONS.md`)

1. **Config B beat both Config A and Config Best** (`1/5` vs `0/5` and `0/5`), falsifying our pre-run expectation that `gemini-4-hydrogen` (`3–4/5`) and `CopperlinePi` (`2–3/5`) would outscore `nemotron-3-ultra` (`1–2/5`):
   - `gemini-4-hydrogen` free tier caps at **5 RPM / 20 RPD**, starving Config A before any multi-turn task could finish.
   - `nvidia/nemotron-3-ultra-550b-a55b:free` sustained ~50 cached turns (`90.08%` cache hit rate) to solve `olofk__fusesoc-776_interface` before hitting OpenRouter's `50 RPD` cap.
2. **Routing hurt cache hit rate and reference cost on `copier-2646`:**
   - Our `stalledTurns=3` threshold in [`policy.yaml`](policy.yaml) escalated `copier`, `olofk`, and `pyinfra` from Tier 1 to Tier 2 at Turn 4 after just 3 read/search exploration turns.
   - That early cross-provider switch reset Nemotron's warm prefix (`30.94%` cache hit in Config Best vs `90.08%` in Config B), multiplied reference cost (`$0.8339` on `copier` alone vs `$0.2613` to solve `olofk` in Config B), and burned all 20 daily Gemini calls on `copier` alone — starving `olofk` and `pyinfra` at Turns 4–6.
3. **What the data moved us to see:** With tight free-tier quotas and large cross-provider cache reset penalties, switching **up** purely on `stalledTurns >= 3` during read-only exploration is net-negative; staying pinned on the high-cache economy model (Config B) won both on solved tasks and cost/cache efficiency.
