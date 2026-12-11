import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createCopperlineRouterExtension,
  type PiCommandSpec,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiModelDescriptor,
  type PiToolSpec
} from "../extensions/router.js";
import { attachSetModelProbe } from "../extensions/setmodel-probe.js";
import { applyPolicy } from "../src/policy.js";
import { loadAndValidatePolicyFile } from "../src/policy-loader.js";

class VerificationHarnessPi implements PiExtensionAPI {
  private readonly listeners = new Map<
    string,
    Array<(event: Record<string, unknown>, ctx?: PiExtensionContext) => Promise<void> | void>
  >();
  activeModel: PiModelDescriptor = {
    provider: "openrouter",
    id: "nvidia/nemotron-3-ultra-550b-a55b:free"
  };

  on(
    event: string,
    listener: (event: Record<string, unknown>, ctx?: PiExtensionContext) => Promise<void> | void
  ): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  registerCommand(_name: string, _spec: PiCommandSpec): void {}
  registerTool<TParams = Record<string, unknown>>(_tool: PiToolSpec<TParams>): void {}

  async setModel(model: PiModelDescriptor): Promise<boolean> {
    this.activeModel = model;
    return true;
  }

  setThinkingLevel(_level: string): void {}

  async emit(event: string, payload: Record<string, unknown> = {}): Promise<void> {
    for (const fn of this.listeners.get(event) ?? []) {
      await fn(payload, {});
    }
  }
}

test("POLICY.md matches policy.yaml 1:1 across models, rates, floors, and rules", () => {
  const root = process.cwd();
  const policy = loadAndValidatePolicyFile(path.join(root, "policy.yaml"));
  const doc = fs.readFileSync(path.join(root, "POLICY.md"), "utf8");

  assert.ok(doc.includes(policy.models.tier_1.model_id));
  assert.ok(doc.includes(policy.models.tier_2.model_id));
  assert.ok(doc.includes(`$${policy.models.tier_1.input_per_1m_usd.toFixed(2)}`));
  assert.ok(doc.includes(`$${policy.models.tier_1.output_per_1m_usd.toFixed(2)}`));
  assert.ok(doc.includes(`$${policy.models.tier_2.input_per_1m_usd.toFixed(2)}`));
  assert.ok(doc.includes(`$${policy.models.tier_2.output_per_1m_usd.toFixed(2)}`));
  assert.ok(doc.includes(`${policy.models.tier_1.cache_ttl_sec}s`));

  for (const sp of policy.sensitive_paths) {
    assert.ok(doc.includes(sp.pattern), `POLICY.md missing ${sp.pattern}`);
  }
  assert.ok(doc.includes(`on_repeated_file_edits: ${policy.rules.step_up.on_repeated_file_edits}`));
  assert.ok(doc.includes(`on_stalled_turns: ${policy.rules.step_up.on_stalled_turns}`));
  assert.ok(doc.includes(`after_clean_turns: ${policy.rules.step_down.after_clean_turns}`));
  assert.ok(doc.includes(`min_savings_ratio: ${policy.rules.no_switch.min_savings_ratio}`));
  assert.ok(doc.includes(policy.rules.error_handling.on_413));
  assert.ok(doc.includes(policy.rules.error_handling.on_429));
  assert.ok(doc.includes(policy.rules.error_handling.on_503));
});

test("Dockerfile.pi pins exact Pi version and .dockerignore protects .env secrets", () => {
  const root = process.cwd();
  const dockerfile = fs.readFileSync(path.join(root, "Dockerfile.pi"), "utf8");
  const dockerignore = fs.readFileSync(path.join(root, ".dockerignore"), "utf8");

  assert.match(dockerfile, /ARG PI_CODING_AGENT_VERSION=\d+\.\d+\.\d+/);
  assert.match(dockerfile, /@earendil-works\/pi-coding-agent@\$\{PI_CODING_AGENT_VERSION\}/);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerignore, /^\.env$/m);
  assert.match(dockerignore, /^\.env\.local$/m);
});

test("setmodel-probe verifies whether pi.setModel() takes effect on the very next LLM call", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "copperline-verify-"));
  try {
    const reportPath = path.join(tmpDir, "setmodel-report.json");
    const pi = new VerificationHarnessPi();

    // Load probe BEFORE router so it wraps pi.setModel
    const probe = attachSetModelProbe(pi, reportPath);
    createCopperlineRouterExtension(pi, {
      policyPath: path.resolve(process.cwd(), "policy.yaml"),
      envFilePath: path.join(tmpDir, ".env-none"),
      tracesDir: tmpDir,
      sessionId: "verify-test"
    });

    await pi.emit("before_agent_start", {
      prompt: "Check sensitive floor on payments/ledger.ts"
    });
    await pi.emit("turn_start", { contextTokens: 2500 });
    await pi.emit("message_end", {
      message: {
        provider: pi.activeModel.provider,
        model: pi.activeModel.id
      }
    });
    await pi.emit("turn_end", {
      usageMetadata: { promptTokenCount: 2500, cachedContentTokenCount: 0, candidatesTokenCount: 80 }
    });
    await pi.emit("agent_end", {});

    const report = probe.getReport();
    assert.equal(report.verdict, "TAKES_EFFECT_IMMEDIATELY");
    assert.equal(report.observedLlmCalls[0]?.observedModelId, "gemini-4-hydrogen");
    assert.equal(report.observedLlmCalls[0]?.tookEffectOnVeryNextCall, true);
    assert.equal(fs.existsSync(reportPath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cost ceiling ($1.50) caps non-floor calls to Tier 1 while preserving sensitive path floors and latency/cost-split summaries", async () => {
  const policy = loadAndValidatePolicyFile(path.resolve(process.cwd(), "policy.yaml"));

  const capped = applyPolicy(
    policy,
    {
      turn: 8,
      taskText: "Refactor non-sensitive helper",
      touchedPaths: ["src/helper.ts"],
      prefixTokens: 20000,
      cacheWarm: false,
      failedTestsCount: 1,
      repeatedEditsCount: 0,
      stalledTurnsCount: 0,
      currentTier: 2,
      cumulativeReferenceCostUsd: 1.55
    },
    {
      engineName: "heuristic",
      suggestedTier: 2,
      effort: "high",
      confidence: 0.9,
      reason: "complex"
    }
  );
  assert.equal(capped.finalTier, 1);
  assert.equal(capped.ruleFired, "task_cost_ceiling_cap");

  const floorWins = applyPolicy(
    policy,
    {
      turn: 9,
      taskText: "Update payment settlement",
      touchedPaths: ["payments/settle.ts"],
      prefixTokens: 20000,
      cacheWarm: false,
      failedTestsCount: 0,
      repeatedEditsCount: 0,
      stalledTurnsCount: 0,
      currentTier: 1,
      cumulativeReferenceCostUsd: 2.1
    },
    {
      engineName: "heuristic",
      suggestedTier: 1,
      effort: "low",
      confidence: 0.9,
      reason: "simple"
    }
  );
  assert.equal(floorWins.finalTier, 2);
  assert.equal(floorWins.ruleFired, "sensitive_path_floor:payments/**");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "copperline-lat-"));
  let clock = 10_000;
  try {
    const pi = new VerificationHarnessPi();
    const ctrl = createCopperlineRouterExtension(pi, {
      policyPath: path.resolve(process.cwd(), "policy.yaml"),
      envFilePath: path.join(tmpDir, ".env-none"),
      tracesDir: tmpDir,
      sessionId: "latency-split-test",
      nowMs: () => clock
    });

    await pi.emit("before_agent_start", { prompt: "Summarize docs/readme.md" });
    await pi.emit("turn_start", { contextTokens: 4000 });
    clock += 1250;
    await pi.emit("turn_end", {
      usage: {
        prompt_tokens: 4000,
        completion_tokens: 500,
        prompt_tokens_details: { cached_tokens: 3000 }
      }
    });

    const summary = ctrl.traceLogger.summarize();
    assert.equal(summary.medianCallLatencyMs, 1250);
    assert.ok(summary.referenceBreakdownUsd.cachedInput > 0);
    assert.ok(summary.referenceBreakdownUsd.uncachedInput > 0);
    assert.ok(summary.referenceBreakdownUsd.output > 0);
    assert.ok(
      Math.abs(
        summary.referenceSpendUsd -
          (summary.referenceBreakdownUsd.cachedInput +
            summary.referenceBreakdownUsd.uncachedInput +
            summary.referenceBreakdownUsd.output)
      ) < 1e-12
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
