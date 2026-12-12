import fs from "node:fs";
import path from "node:path";
import type { PiExtensionAPI, PiExtensionContext, PiModelDescriptor } from "./router.js";

export interface SetModelCallRecord {
  turn: number;
  phase: string;
  requestedProvider: string | undefined;
  requestedModelId: string;
  setModelReturnValue: boolean;
  timestamp: string;
}

export interface ObservedLlmCallRecord {
  turn: number;
  observedProvider: string | null;
  observedModelId: string | null;
  precedingSetModel: SetModelCallRecord | null;
  tookEffectOnVeryNextCall: boolean | null;
  timestamp: string;
}

export interface SetModelVerificationReport {
  generatedAt: string;
  totalTurnsObserved: number;
  setModelCalls: SetModelCallRecord[];
  observedLlmCalls: ObservedLlmCallRecord[];
  verdict: "TAKES_EFFECT_IMMEDIATELY" | "DELAYED_OR_MISMATCHED" | "INCONCLUSIVE_NO_OBSERVED_MODEL";
  summary: string;
}

function extractObservedModel(
  event: Record<string, unknown>,
  ctx?: PiExtensionContext
): { provider: string | null; modelId: string | null } {
  const msg =
    event.message && typeof event.message === "object"
      ? (event.message as Record<string, unknown>)
      : null;
  const resp =
    event.response && typeof event.response === "object"
      ? (event.response as Record<string, unknown>)
      : null;
  const ctxAny = (ctx ?? {}) as Record<string, unknown>;
  const ctxModel =
    ctxAny.model && typeof ctxAny.model === "object"
      ? (ctxAny.model as Record<string, unknown>)
      : null;

  const rawModel =
    (typeof event.model === "string" ? event.model : null) ??
    (typeof event.modelId === "string" ? event.modelId : null) ??
    (msg && typeof msg.model === "string" ? msg.model : null) ??
    (msg && typeof msg.modelId === "string" ? msg.modelId : null) ??
    (resp && typeof resp.model === "string" ? resp.model : null) ??
    (ctxModel && typeof ctxModel.id === "string" ? ctxModel.id : null);

  const rawProvider =
    (typeof event.provider === "string" ? event.provider : null) ??
    (msg && typeof msg.provider === "string" ? msg.provider : null) ??
    (resp && typeof resp.provider === "string" ? resp.provider : null) ??
    (ctxModel && typeof ctxModel.provider === "string" ? ctxModel.provider : null);

  return {
    provider: rawProvider,
    modelId: rawModel
  };
}

function modelsMatch(requestedId: string, observedId: string): boolean {
  const reqNorm = requestedId.trim().toLowerCase();
  const obsNorm = observedId.trim().toLowerCase();
  return (
    obsNorm === reqNorm ||
    obsNorm.endsWith(`/${reqNorm}`) ||
    reqNorm.endsWith(`/${obsNorm}`) ||
    obsNorm.replace(/:free$/, "") === reqNorm.replace(/:free$/, "")
  );
}

/**
 * Verification probe extension (`pi -e ./extensions/setmodel-probe.ts -e ./extensions/router.ts`).
 * Wraps `pi.setModel()` before `router.ts` registers hooks so we can empirically verify inside Docker
 * whether `pi.setModel()` takes effect on the very next LLM call.
 */
export function attachSetModelProbe(
  pi: PiExtensionAPI,
  reportPath: string = path.resolve(process.cwd(), "runs", "setmodel-report.json")
): { getReport: () => SetModelVerificationReport } {
  let currentPhase = "init";
  let turnCounter = 0;
  let pendingSetModel: SetModelCallRecord | null = null;
  let lastMessageObserved: { provider: string | null; modelId: string | null } | null = null;
  const setModelCalls: SetModelCallRecord[] = [];
  const observedLlmCalls: ObservedLlmCallRecord[] = [];

  const recordCall = (rec: SetModelCallRecord): void => {
    const duplicate = setModelCalls.some(
      (existing) =>
        existing.turn === rec.turn &&
        existing.requestedModelId === rec.requestedModelId &&
        existing.timestamp === rec.timestamp
    );
    if (!duplicate) {
      setModelCalls.push(rec);
    }
    pendingSetModel = rec;
  };

  pi.events?.on("copperline:setmodel", (data) => {
    if (!data || typeof data !== "object") {
      return;
    }
    const d = data as Record<string, unknown>;
    recordCall({
      turn: typeof d.turn === "number" ? d.turn : turnCounter,
      phase: currentPhase,
      requestedProvider: typeof d.requestedProvider === "string" ? d.requestedProvider : undefined,
      requestedModelId: String(d.requestedModelId ?? ""),
      setModelReturnValue: Boolean(d.setModelReturnValue),
      timestamp: typeof d.timestamp === "string" ? d.timestamp : new Date().toISOString()
    });
  });

  if (typeof pi.setModel === "function") {
    const originalSetModel = pi.setModel.bind(pi);
    pi.setModel = async (descriptor: PiModelDescriptor): Promise<boolean> => {
      const ok = Boolean(await originalSetModel(descriptor));
      recordCall({
        turn: turnCounter,
        phase: currentPhase,
        requestedProvider: descriptor.provider,
        requestedModelId: descriptor.id,
        setModelReturnValue: ok,
        timestamp: new Date().toISOString()
      });
      return ok;
    };
  }

  pi.on("before_agent_start", () => {
    currentPhase = "before_agent_start";
  });

  pi.on("turn_start", () => {
    turnCounter += 1;
    currentPhase = "turn_start";
    lastMessageObserved = null;
  });

  pi.on("message_end", (event, ctx) => {
    currentPhase = "message_end";
    const obs = extractObservedModel(event, ctx);
    if (obs.modelId) {
      lastMessageObserved = obs;
    }
  });

  pi.on("turn_end", (event, ctx) => {
    currentPhase = "turn_end";
    const obs = lastMessageObserved?.modelId ? lastMessageObserved : extractObservedModel(event, ctx);

    const matched =
      pendingSetModel && obs.modelId
        ? modelsMatch(pendingSetModel.requestedModelId, obs.modelId)
        : null;

    observedLlmCalls.push({
      turn: turnCounter,
      observedProvider: obs.provider,
      observedModelId: obs.modelId,
      precedingSetModel: pendingSetModel,
      tookEffectOnVeryNextCall: matched,
      timestamp: new Date().toISOString()
    });
    pendingSetModel = null;
    lastMessageObserved = null;
  });

  function buildReport(): SetModelVerificationReport {
    const withVerdict = observedLlmCalls.filter((c) => c.tookEffectOnVeryNextCall !== null);
    let verdict: SetModelVerificationReport["verdict"];
    if (withVerdict.length === 0) {
      verdict = "INCONCLUSIVE_NO_OBSERVED_MODEL";
    } else if (withVerdict.every((c) => c.tookEffectOnVeryNextCall === true)) {
      verdict = "TAKES_EFFECT_IMMEDIATELY";
    } else {
      verdict = "DELAYED_OR_MISMATCHED";
    }

    const summary = `[SETMODEL VERIFY] verdict=${verdict} | setModelCalls=${setModelCalls.length} | turnsObserved=${observedLlmCalls.length} | immediateMatches=${withVerdict.filter((c) => c.tookEffectOnVeryNextCall).length}/${withVerdict.length}`;

    return {
      generatedAt: new Date().toISOString(),
      totalTurnsObserved: observedLlmCalls.length,
      setModelCalls,
      observedLlmCalls,
      verdict,
      summary
    };
  }

  pi.on("agent_end", (_event, ctx) => {
    const report = buildReport();
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    ctx?.ui?.notify?.(report.summary, "info");
    console.error(report.summary);
  });

  return { getReport: buildReport };
}

export default function setModelProbeExtension(pi: PiExtensionAPI): void {
  attachSetModelProbe(pi);
}

