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
import { loadAndValidatePolicyFile, parseSimpleYaml } from "../src/policy-loader.js";

class FakePiHarness implements PiExtensionAPI {
  readonly listeners = new Map<
    string,
    Array<(event: Record<string, unknown>, ctx?: PiExtensionContext) => Promise<void> | void>
  >();
  readonly commands = new Map<string, PiCommandSpec>();
  readonly tools = new Map<string, PiToolSpec<any>>();
  readonly setModelCalls: PiModelDescriptor[] = [];
  readonly thinkingLevelCalls: string[] = [];
  readonly notifications: string[] = [];

  readonly ctx: PiExtensionContext = {
    ui: {
      notify: (msg: string) => {
        this.notifications.push(msg);
      }
    },
    modelRegistry: {
      find: (providerOrPred: string | ((m: PiModelDescriptor) => boolean), modelId?: string) => {
        const models: PiModelDescriptor[] = [
          { provider: "openrouter", id: "nvidia/nemotron-3-ultra-550b-a55b:free" },
          { provider: "google", id: "gemini-4-hydrogen" }
        ];
        if (typeof providerOrPred === "function") {
          return models.find(providerOrPred);
        }
        return models.find((m) => m.provider === providerOrPred && m.id === modelId);
      }
    }
  };

  on(
    event: string,
    listener: (event: Record<string, unknown>, ctx?: PiExtensionContext) => Promise<void> | void
  ): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  registerCommand(name: string, spec: PiCommandSpec): void {
    this.commands.set(name, spec);
  }

  registerTool<TParams = Record<string, unknown>>(tool: PiToolSpec<TParams>): void {
    this.tools.set(tool.name, tool);
  }

  async setModel(model: PiModelDescriptor): Promise<boolean> {
    this.setModelCalls.push(model);
    return true;
  }

  setThinkingLevel(level: string): void {
    this.thinkingLevelCalls.push(level);
  }

  async emit(event: string, payload: Record<string, unknown> = {}): Promise<unknown[]> {
    const list = this.listeners.get(event) ?? [];
    const results: unknown[] = [];
    for (const fn of list) {
      results.push(await fn(payload, this.ctx));
    }
    return results;
  }
}

test("loadAndValidatePolicyFile parses real policy.yaml and fails closed on drifted keys", () => {
  const realPolicyPath = path.resolve(process.cwd(), "policy.yaml");
  const loaded = loadAndValidatePolicyFile(realPolicyPath);
  assert.equal(loaded.version, "1.0.0");
  assert.equal(loaded.models.tier_1.model_id, "nvidia/nemotron-3-ultra-550b-a55b:free");
  assert.equal(loaded.models.tier_2.model_id, "gemini-4-hydrogen");
  assert.equal(loaded.sensitive_paths.length, 2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "copperline-policy-"));
  try {
    const brokenPath = path.join(tmpDir, "drifted-policy.yaml");
    const brokenText = fs
      .readFileSync(realPolicyPath, "utf8")
      .replace("floor_tier: 2", "min_tier: 2");
    fs.writeFileSync(brokenPath, brokenText, "utf8");
    assert.throws(() => loadAndValidatePolicyFile(brokenPath), /missing required key "floor_tier"/);

    const parsed = parseSimpleYaml("version: '1.0.0'\n# comment\nflag: true\n");
    assert.equal(parsed.version, "1.0.0");
    assert.equal(parsed.flag, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("extensions/router.ts routes multi-turn calls, handles compaction & kill switch, and prints receipt", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "copperline-step3-"));
  let fakeClockMs = 1_000_000;

  try {
    const pi = new FakePiHarness();
    const controller = createCopperlineRouterExtension(pi, {
      policyPath: path.resolve(process.cwd(), "policy.yaml"),
      envFilePath: path.join(tmpDir, ".env-empty"),
      tracesDir: tmpDir,
      sessionId: "step3-e2e",
      engineKind: "heuristic",
      nowMs: () => fakeClockMs,
      subtaskExecutor: async (payload) => ({
        outputText: `Subtask done on ${payload.modelId}`,
        rawUsage: {
          usage: {
            prompt_tokens: 500,
            completion_tokens: 120,
            prompt_tokens_details: { cached_tokens: 0 }
          }
        }
      })
    });

    await pi.emit("session_start", {});

    // 1) before_agent_start must NEVER mutate outgoing prompt/systemPrompt (returns undefined)
    const beforeResults = await pi.emit("before_agent_start", {
      prompt: "Summarize formatting in docs/guide.md"
    });
    assert.deepEqual(beforeResults, [undefined]);

    // Turn 1: simple docs task -> Tier 1
    await pi.emit("turn_start", { contextTokens: 4000 });
    assert.equal(pi.setModelCalls.at(-1)?.id, "nvidia/nemotron-3-ultra-550b-a55b:free");
    await pi.emit("turn_end", {
      usage: {
        prompt_tokens: 4000,
        completion_tokens: 300,
        prompt_tokens_details: { cached_tokens: 2000 }
      }
    });

    // Failing test triggers step-up to Tier 2 on Turn 2
    fakeClockMs += 20_000;
    await pi.emit("tool_result", {
      toolName: "bash",
      args: { command: "npm test" },
      exitCode: 1
    });
    await pi.emit("turn_start", { contextTokens: 10000 });
    assert.equal(pi.setModelCalls.at(-1)?.id, "gemini-4-hydrogen");
    assert.equal(pi.thinkingLevelCalls.at(-1), "high");
    await pi.emit("turn_end", {
      usageMetadata: {
        promptTokenCount: 10000,
        cachedContentTokenCount: 0,
        candidatesTokenCount: 500
      }
    });

    // Passing test + clean file edit x2 while cache is STILL WARM -> stays on Tier 2
    fakeClockMs += 30_000;
    await pi.emit("tool_result", {
      toolName: "bash",
      args: { command: "npm test" },
      exitCode: 0
    });
    await pi.emit("turn_start", { contextTokens: 40000 });
    assert.equal(pi.setModelCalls.at(-1)?.id, "gemini-4-hydrogen");
    await pi.emit("turn_end", {
      usageMetadata: {
        promptTokenCount: 40000,
        cachedContentTokenCount: 35000,
        candidatesTokenCount: 400
      }
    });

    fakeClockMs += 30_000;
    await pi.emit("tool_result", {
      toolName: "edit",
      args: { path: "docs/guide.md" }
    });
    await pi.emit("turn_start", { contextTokens: 42000 });
    // Held at Tier 2 because cache is warm!
    assert.equal(pi.setModelCalls.at(-1)?.id, "gemini-4-hydrogen");
    await pi.emit("turn_end", {
      usageMetadata: {
        promptTokenCount: 42000,
        cachedContentTokenCount: 38000,
        candidatesTokenCount: 400
      }
    });

    // Compaction occurs -> resets cache warmth immediately -> steps down cleanly to Tier 1!
    fakeClockMs += 10_000;
    await pi.emit("session_compact", {});
    await pi.emit("turn_start", { contextTokens: 6000 });
    assert.equal(pi.setModelCalls.at(-1)?.id, "nvidia/nemotron-3-ultra-550b-a55b:free");
    await pi.emit("turn_end", {
      usage: { prompt_tokens: 6000, completion_tokens: 250, cached_tokens: 0 }
    });

    // Level 2 Sub-task tool registered and enforces payments/** floor
    const subtaskTool = pi.tools.get("route_subtask");
    assert.ok(subtaskTool);
    const subRes = await subtaskTool.execute("tc-1", {
      goal: "Quick check on payment signature",
      touchedPaths: ["payments/verify.ts"],
      contextFiles: [{ path: "payments/verify.ts", content: "export const ok = true;" }]
    });
    assert.match(subRes.content[0]?.text ?? "", /gemini-4-hydrogen/);

    // /route command prints plain-English status
    const routeCmd = pi.commands.get("route");
    assert.ok(routeCmd);
    const statusText = String(await routeCmd.handler("", pi.ctx));
    assert.match(statusText, /Status: ACTIVE/);
    assert.match(statusText, /stay est \$/);

    // /route off disables routing and pins Pi in one command
    const offText = String(await routeCmd.handler("off", pi.ctx));
    assert.match(offText, /Routing DISABLED/);
    assert.equal(controller.getState().routingEnabled, false);
    assert.equal(controller.getState().pinnedTier, 2);

    fakeClockMs += 400_000;
    await pi.emit("turn_start", { contextTokens: 3000 });
    assert.equal(pi.setModelCalls.at(-1)?.id, "gemini-4-hydrogen");
    await pi.emit("turn_end", {
      usageMetadata: { promptTokenCount: 3000, cachedContentTokenCount: 0, candidatesTokenCount: 200 }
    });

    // /route on re-enables routing
    const onText = String(await routeCmd.handler("on", pi.ctx));
    assert.match(onText, /Dynamic routing ENABLED/);
    assert.equal(controller.getState().routingEnabled, true);

    // agent_end emits end-of-task receipt with Actual spend: $0.00 & Config A [ESTIMATE]
    await pi.emit("agent_end", {});
    const receipt = controller.getLastReceipt() ?? "";
    assert.match(receipt, /End-of-Task Receipt/);
    assert.match(receipt, /Actual spend: \$0\.00/);
    assert.match(receipt, /Reference spend: \$/);
    assert.match(receipt, /Cache hit rate:/);
    assert.match(receipt, /\[ESTIMATE\]/);

    assert.equal(controller.traceLogger.readAll().length, 7);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

