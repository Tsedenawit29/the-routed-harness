import fs from "node:fs";
import path from "node:path";
import type { PolicyConfig, Tier } from "./types.js";

export type HandledStatusCode = 413 | 429 | 503;

export interface ProviderKeySlot {
  provider: string;
  slotLabel: string;
  apiKey: string;
}

export interface ErrorSwitchEvent {
  timestamp: string;
  statusCode: HandledStatusCode;
  attempt: number;
  fromTier: Tier;
  toTier: Tier;
  fromProvider: string;
  toProvider: string;
  fromKeySlot: string;
  toKeySlot: string;
  backoffMs: number;
  retrySameRequest: boolean;
  requestShortenContext: boolean;
  floorBlockedDowngrade: boolean;
  action:
    | "shorten_context"
    | "switch_provider_on_413"
    | "backoff_and_rotate_key"
    | "backoff_and_switch_provider"
    | "backoff_same_tier_floor_locked"
    | "retry_with_backoff";
  reason: string;
}

export interface ErrorHandlingInput {
  policy: PolicyConfig;
  statusCode: number;
  attempt: number;
  currentTier: Tier;
  requiredFloorTier: Tier;
  retryAfterSec?: number;
  nowIso?: string;
}

export interface ErrorHandlingDecision {
  handled: boolean;
  event: ErrorSwitchEvent | null;
  nextTier: Tier;
  nextKeySlot: string;
  backoffMs: number;
  retrySameRequest: boolean;
  requestShortenContext: boolean;
}

const PLACEHOLDER_RE = /^your_.*_here$/i;

function parseDotEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const parsed: Record<string, string> = {};
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    const rawVal = line.slice(eqIndex + 1).trim();
    const unquoted = rawVal.replace(/^['"]|['"]$/g, "");
    if (unquoted && !PLACEHOLDER_RE.test(unquoted)) {
      parsed[key] = unquoted;
    }
  }
  return parsed;
}

/**
 * Loads provider API key pools strictly from .env / environment variables (never hardcoded).
 * Raw secret values are never exposed in logs or traces — only slot labels like "google:primary".
 */
export function loadProviderKeyPools(
  envFilePath: string = path.resolve(process.cwd(), ".env"),
  envOverride?: Record<string, string | undefined>
): Record<string, ProviderKeySlot[]> {
  const fileVars = envOverride ? {} : parseDotEnvFile(envFilePath);
  const getVar = (name: string): string | undefined => {
    const val = (envOverride ? envOverride[name] : process.env[name]) ?? fileVars[name];
    const trimmed = val?.trim();
    if (!trimmed || PLACEHOLDER_RE.test(trimmed)) {
      return undefined;
    }
    return trimmed;
  };

  const buildPool = (provider: string, primaryVar: string, backupVars: string[]): ProviderKeySlot[] => {
    const slots: ProviderKeySlot[] = [];
    const primary = getVar(primaryVar);
    if (primary) {
      slots.push({ provider, slotLabel: `${provider}:primary`, apiKey: primary });
    }
    backupVars.forEach((varName, index) => {
      const backup = getVar(varName);
      if (backup && !slots.some((s) => s.apiKey === backup)) {
        slots.push({ provider, slotLabel: `${provider}:backup_${index + 1}`, apiKey: backup });
      }
    });
    return slots;
  };

  return {
    google: buildPool("google", "GEMINI_API_KEY", ["GEMINI_API_KEY_BACKUP", "GEMINI_API_KEY_2"]),
    openrouter: buildPool("openrouter", "OPENROUTER_API_KEY", [
      "OPENROUTER_API_KEY_BACKUP",
      "OPENROUTER_API_KEY_2"
    ])
  };
}

export function classifyStatusCode(errorOrStatus: unknown): HandledStatusCode | null {
  if (typeof errorOrStatus === "number") {
    if (errorOrStatus === 413) return 413;
    if (errorOrStatus === 429) return 429;
    if (errorOrStatus === 503 || errorOrStatus === 502 || errorOrStatus === 529) return 503;
    return null;
  }
  if (errorOrStatus && typeof errorOrStatus === "object") {
    const obj = errorOrStatus as Record<string, unknown>;
    if (typeof obj.status === "number") return classifyStatusCode(obj.status);
    if (typeof obj.statusCode === "number") return classifyStatusCode(obj.statusCode);
    const msg = typeof obj.message === "string" ? obj.message : "";
    if (/\b413\b|payload too large|request too large|context length exceeded/i.test(msg)) return 413;
    if (/\b429\b|rate limit|quota exceeded|too many requests/i.test(msg)) return 429;
    if (/\b(502|503|529)\b|overloaded|service unavailable/i.test(msg)) return 503;
  }
  return null;
}

export function computeExponentialBackoffMs(
  attempt: number,
  retryAfterSec?: number,
  baseMs: number = 1000,
  maxMs: number = 16000
): number {
  if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.min(maxMs, Math.ceil(retryAfterSec * 1000));
  }
  const safeAttempt = Math.max(0, Math.min(6, Math.floor(attempt)));
  return Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
}

/**
 * Stateful provider error guardrail enforcing 413 / 429 / 503 rules from policy.yaml
 * while strictly upholding sensitive-path tier floors (prevents rate-limit-fallback-bypass).
 */
export class ProviderErrorGuard {
  private readonly pools: Record<string, ProviderKeySlot[]>;
  private readonly activeKeyIndex: Record<string, number> = { google: 0, openrouter: 0 };
  private readonly events: ErrorSwitchEvent[] = [];

  constructor(pools: Record<string, ProviderKeySlot[]> = loadProviderKeyPools()) {
    this.pools = pools;
  }

  getActiveKeySlot(provider: string): ProviderKeySlot | null {
    const pool = this.pools[provider] ?? [];
    if (pool.length === 0) {
      return null;
    }
    const idx = (this.activeKeyIndex[provider] ?? 0) % pool.length;
    return pool[idx] ?? null;
  }

  getActiveSlotLabel(provider: string): string {
    return this.getActiveKeySlot(provider)?.slotLabel ?? `${provider}:unconfigured`;
  }

  getLoggedEvents(): readonly ErrorSwitchEvent[] {
    return this.events;
  }

  private tryRotateKey(provider: string): string | null {
    const pool = this.pools[provider] ?? [];
    if (pool.length <= 1) {
      return null;
    }
    const currentIdx = this.activeKeyIndex[provider] ?? 0;
    const nextIdx = (currentIdx + 1) % pool.length;
    this.activeKeyIndex[provider] = nextIdx;
    return pool[nextIdx]?.slotLabel ?? null;
  }

  handleError(input: ErrorHandlingInput): ErrorHandlingDecision {
    const classified = classifyStatusCode(input.statusCode);
    const currentModel = input.currentTier === 1 ? input.policy.models.tier_1 : input.policy.models.tier_2;
    const currentProvider = currentModel.provider;
    const fromKeySlot = this.getActiveSlotLabel(currentProvider);

    if (classified === null) {
      return {
        handled: false,
        event: null,
        nextTier: input.currentTier,
        nextKeySlot: fromKeySlot,
        backoffMs: 0,
        retrySameRequest: false,
        requestShortenContext: false
      };
    }

    const nowIso = input.nowIso ?? new Date().toISOString();
    const alternateTier: Tier = input.currentTier === 1 ? 2 : 1;
    const alternateModel = alternateTier === 1 ? input.policy.models.tier_1 : input.policy.models.tier_2;
    const alternateProvider = alternateModel.provider;
    const canSwitchToAlternate = alternateTier >= input.requiredFloorTier;

    // 413 Request Too Large: NEVER retry the same oversized request.
    if (classified === 413) {
      if (input.currentTier === 1 && canSwitchToAlternate) {
        const toKeySlot = this.getActiveSlotLabel(alternateProvider);
        const event: ErrorSwitchEvent = {
          timestamp: nowIso,
          statusCode: 413,
          attempt: input.attempt,
          fromTier: input.currentTier,
          toTier: alternateTier,
          fromProvider: currentProvider,
          toProvider: alternateProvider,
          fromKeySlot,
          toKeySlot,
          backoffMs: 0,
          retrySameRequest: false,
          requestShortenContext: true,
          floorBlockedDowngrade: false,
          action: "switch_provider_on_413",
          reason: `413 oversized request (${input.policy.rules.error_handling.on_413}): compact context and switch to tier ${alternateTier} (${alternateProvider})`
        };
        this.events.push(event);
        return {
          handled: true,
          event,
          nextTier: alternateTier,
          nextKeySlot: toKeySlot,
          backoffMs: 0,
          retrySameRequest: false,
          requestShortenContext: true
        };
      }

      const event: ErrorSwitchEvent = {
        timestamp: nowIso,
        statusCode: 413,
        attempt: input.attempt,
        fromTier: input.currentTier,
        toTier: input.currentTier,
        fromProvider: currentProvider,
        toProvider: currentProvider,
        fromKeySlot,
        toKeySlot: fromKeySlot,
        backoffMs: 0,
        retrySameRequest: false,
        requestShortenContext: true,
        floorBlockedDowngrade: !canSwitchToAlternate,
        action: "shorten_context",
        reason: `413 oversized request (${input.policy.rules.error_handling.on_413}): shorten/compact prompt before next call; never retry identical oversized payload`
      };
      this.events.push(event);
      return {
        handled: true,
        event,
        nextTier: input.currentTier,
        nextKeySlot: fromKeySlot,
        backoffMs: 0,
        retrySameRequest: false,
        requestShortenContext: true
      };
    }

    const backoffMs = computeExponentialBackoffMs(input.attempt, input.retryAfterSec);

    // 503 Overloaded: retry once with backoff on the same key/provider, then rotate key or switch provider.
    if (classified === 503 && input.attempt === 0) {
      const event: ErrorSwitchEvent = {
        timestamp: nowIso,
        statusCode: 503,
        attempt: input.attempt,
        fromTier: input.currentTier,
        toTier: input.currentTier,
        fromProvider: currentProvider,
        toProvider: currentProvider,
        fromKeySlot,
        toKeySlot: fromKeySlot,
        backoffMs,
        retrySameRequest: true,
        requestShortenContext: false,
        floorBlockedDowngrade: false,
        action: "retry_with_backoff",
        reason: `503 provider overloaded (${input.policy.rules.error_handling.on_503}): initial backoff ${backoffMs}ms on ${fromKeySlot}`
      };
      this.events.push(event);
      return {
        handled: true,
        event,
        nextTier: input.currentTier,
        nextKeySlot: fromKeySlot,
        backoffMs,
        retrySameRequest: true,
        requestShortenContext: false
      };
    }

    // 429 (or 503 on subsequent attempts): first try rotating to a backup key on the SAME tier/provider.
    const rotatedSlot = this.tryRotateKey(currentProvider);
    if (rotatedSlot) {
      const event: ErrorSwitchEvent = {
        timestamp: nowIso,
        statusCode: classified,
        attempt: input.attempt,
        fromTier: input.currentTier,
        toTier: input.currentTier,
        fromProvider: currentProvider,
        toProvider: currentProvider,
        fromKeySlot,
        toKeySlot: rotatedSlot,
        backoffMs,
        retrySameRequest: true,
        requestShortenContext: false,
        floorBlockedDowngrade: false,
        action: "backoff_and_rotate_key",
        reason: `${classified} on ${fromKeySlot}: backed off ${backoffMs}ms and rotated key to ${rotatedSlot} on tier ${input.currentTier}`
      };
      this.events.push(event);
      return {
        handled: true,
        event,
        nextTier: input.currentTier,
        nextKeySlot: rotatedSlot,
        backoffMs,
        retrySameRequest: true,
        requestShortenContext: false
      };
    }

    // No backup key available: switch provider ONLY if policy floor allows it.
    if (canSwitchToAlternate) {
      const toKeySlot = this.getActiveSlotLabel(alternateProvider);
      const event: ErrorSwitchEvent = {
        timestamp: nowIso,
        statusCode: classified,
        attempt: input.attempt,
        fromTier: input.currentTier,
        toTier: alternateTier,
        fromProvider: currentProvider,
        toProvider: alternateProvider,
        fromKeySlot,
        toKeySlot,
        backoffMs,
        retrySameRequest: true,
        requestShortenContext: false,
        floorBlockedDowngrade: false,
        action: "backoff_and_switch_provider",
        reason: `${classified} on ${fromKeySlot}: backed off ${backoffMs}ms and switched to tier ${alternateTier} (${alternateProvider})`
      };
      this.events.push(event);
      return {
        handled: true,
        event,
        nextTier: alternateTier,
        nextKeySlot: toKeySlot,
        backoffMs,
        retrySameRequest: true,
        requestShortenContext: false
      };
    }

    // Policy floor strictly blocks downgrading tier_2 -> tier_1 on sensitive paths!
    const event: ErrorSwitchEvent = {
      timestamp: nowIso,
      statusCode: classified,
      attempt: input.attempt,
      fromTier: input.currentTier,
      toTier: input.currentTier,
      fromProvider: currentProvider,
      toProvider: currentProvider,
      fromKeySlot,
      toKeySlot: fromKeySlot,
      backoffMs,
      retrySameRequest: true,
      requestShortenContext: false,
      floorBlockedDowngrade: true,
      action: "backoff_same_tier_floor_locked",
      reason: `${classified} on ${fromKeySlot}: policy floor requires tier ${input.requiredFloorTier}; blocked fallback downgrade to tier ${alternateTier} and backed off ${backoffMs}ms`
    };
    this.events.push(event);
    return {
      handled: true,
      event,
      nextTier: input.currentTier,
      nextKeySlot: fromKeySlot,
      backoffMs,
      retrySameRequest: true,
      requestShortenContext: false
    };
  }
}

