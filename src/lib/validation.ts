/**
 * 요청 본문 검증(외부 라이브러리 없이).
 * 모든 API 입력은 여기를 통과한 값만 라우터로 들어간다.
 */
import { getProvider, isProviderId } from "./providers";
import type { ProxyRequestInput, RateCaps, SimulatedFailure, SlotTier } from "./types";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; field?: string };

export interface CreateSlotPayload {
  providerId: ProxyRequestInput["providerId"];
  label: string;
  apiKey: string;
  monthlyQuota: number;
  tier: SlotTier;
  weight: number;
  caps: RateCaps;
}

export interface SlotPatchPayload {
  enabled?: boolean;
  label?: string;
  monthlyQuota?: number;
  weight?: number;
  caps?: Partial<RateCaps>;
}

export const MAX_API_KEY_LENGTH = 256;
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_PROMPT_LENGTH = 8_000;
export const MAX_SLOTS = 20;

function asRecord(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  return input as Record<string, unknown>;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function parseCreateSlot(input: unknown): ValidationResult<CreateSlotPayload> {
  const body = asRecord(input);
  if (!body) return { ok: false, error: "JSON 객체 본문이 필요합니다." };

  const providerId = typeof body.providerId === "string" ? body.providerId : "";
  if (!isProviderId(providerId)) {
    return { ok: false, error: "지원하지 않는 provider 입니다.", field: "providerId" };
  }

  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (label.length < 1 || label.length > 60) {
    return { ok: false, error: "라벨은 1~60자여야 합니다.", field: "label" };
  }

  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  if (apiKey.length < 8 || apiKey.length > MAX_API_KEY_LENGTH) {
    return { ok: false, error: `API 키는 8~${MAX_API_KEY_LENGTH}자여야 합니다.`, field: "apiKey" };
  }
  if (/[\u0000-\u001f\u007f\s]/.test(apiKey)) {
    return { ok: false, error: "API 키에 공백·제어문자가 있습니다.", field: "apiKey" };
  }

  const provider = getProvider(providerId);
  const quota = body.monthlyQuota === undefined ? 1_000 : body.monthlyQuota;
  if (!isIntInRange(quota, 1, 10_000_000)) {
    return { ok: false, error: "월 한도는 1~10,000,000 사이 정수여야 합니다.", field: "monthlyQuota" };
  }

  const tier: SlotTier = body.tier === "pool" ? "pool" : "personal";
  const weight = body.weight === undefined ? 1 : body.weight;
  if (!isIntInRange(weight, 1, 10)) {
    return { ok: false, error: "가중치는 1~10 사이 정수여야 합니다.", field: "weight" };
  }

  const capsInput = asRecord(body.caps) ?? {};
  const perMinute = capsInput.perMinute === undefined ? 30 : capsInput.perMinute;
  const perDay = capsInput.perDay === undefined ? 1_000 : capsInput.perDay;
  if (!isIntInRange(perMinute, 1, 600)) {
    return { ok: false, error: "분당 상한은 1~600 사이 정수여야 합니다.", field: "caps.perMinute" };
  }
  if (!isIntInRange(perDay, 1, 1_000_000)) {
    return { ok: false, error: "일일 상한은 1~1,000,000 사이 정수여야 합니다.", field: "caps.perDay" };
  }

  return {
    ok: true,
    value: {
      providerId,
      label,
      apiKey,
      monthlyQuota: quota,
      tier,
      weight,
      caps: { perMinute, perDay },
    },
  };
}

export function parseSlotPatch(input: unknown): ValidationResult<SlotPatchPayload> {
  const body = asRecord(input);
  if (!body) return { ok: false, error: "JSON 객체 본문이 필요합니다." };
  const patch: SlotPatchPayload = {};

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      return { ok: false, error: "enabled 는 boolean 이어야 합니다.", field: "enabled" };
    }
    patch.enabled = body.enabled;
  }
  if (body.label !== undefined) {
    if (typeof body.label !== "string" || body.label.trim().length < 1 || body.label.trim().length > 60) {
      return { ok: false, error: "라벨은 1~60자여야 합니다.", field: "label" };
    }
    patch.label = body.label.trim();
  }
  if (body.monthlyQuota !== undefined) {
    if (!isIntInRange(body.monthlyQuota, 1, 10_000_000)) {
      return { ok: false, error: "월 한도가 올바르지 않습니다.", field: "monthlyQuota" };
    }
    patch.monthlyQuota = body.monthlyQuota;
  }
  if (body.weight !== undefined) {
    if (!isIntInRange(body.weight, 1, 10)) {
      return { ok: false, error: "가중치가 올바르지 않습니다.", field: "weight" };
    }
    patch.weight = body.weight;
  }
  if (body.caps !== undefined) {
    const caps = asRecord(body.caps);
    if (!caps) return { ok: false, error: "caps 형식이 올바르지 않습니다.", field: "caps" };
    const next: Partial<RateCaps> = {};
    if (caps.perMinute !== undefined) {
      if (!isIntInRange(caps.perMinute, 1, 600)) {
        return { ok: false, error: "분당 상한이 올바르지 않습니다.", field: "caps.perMinute" };
      }
      next.perMinute = caps.perMinute;
    }
    if (caps.perDay !== undefined) {
      if (!isIntInRange(caps.perDay, 1, 1_000_000)) {
        return { ok: false, error: "일일 상한이 올바르지 않습니다.", field: "caps.perDay" };
      }
      next.perDay = caps.perDay;
    }
    patch.caps = next;
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: "변경할 필드가 없습니다." };
  }
  return { ok: true, value: patch };
}

export function parseProxyRequest(input: unknown): ValidationResult<ProxyRequestInput> {
  const body = asRecord(input);
  if (!body) return { ok: false, error: "JSON 객체 본문이 필요합니다." };

  const providerId = typeof body.providerId === "string" ? body.providerId : "";
  if (!isProviderId(providerId)) {
    return { ok: false, error: "지원하지 않는 provider 입니다.", field: "providerId" };
  }
  const provider = getProvider(providerId);
  if (!provider) return { ok: false, error: "지원하지 않는 provider 입니다.", field: "providerId" };

  const rawPath = typeof body.path === "string" && body.path.length > 0 ? body.path : provider.defaultPath;
  if (rawPath.length > 512) {
    return { ok: false, error: "path 가 너무 깁니다.", field: "path" };
  }

  const method = body.method === "GET" ? "GET" : "POST";

  if (body.prompt !== undefined && (typeof body.prompt !== "string" || body.prompt.length > MAX_PROMPT_LENGTH)) {
    return { ok: false, error: `프롬프트는 ${MAX_PROMPT_LENGTH}자 이하여야 합니다.`, field: "prompt" };
  }
  if (body.model !== undefined && (typeof body.model !== "string" || body.model.length > 120)) {
    return { ok: false, error: "모델명이 올바르지 않습니다.", field: "model" };
  }
  const maxTokens = body.maxTokens === undefined ? 128 : body.maxTokens;
  if (!isIntInRange(maxTokens, 1, 4_096)) {
    return { ok: false, error: "maxTokens 는 1~4096 사이 정수여야 합니다.", field: "maxTokens" };
  }

  let failures: SimulatedFailure[] | undefined;
  if (body.simulate !== undefined) {
    const simulate = asRecord(body.simulate);
    if (!simulate) return { ok: false, error: "simulate 형식이 올바르지 않습니다.", field: "simulate" };
    if (simulate.failures !== undefined) {
      if (!Array.isArray(simulate.failures) || simulate.failures.length > 4) {
        return { ok: false, error: "simulate.failures 는 최대 4개 배열이어야 합니다.", field: "simulate.failures" };
      }
      const allowed = new Set([401, 429, 500]);
      if (!simulate.failures.every((value) => typeof value === "number" && allowed.has(value))) {
        return { ok: false, error: "simulate.failures 값은 401·429·500 만 허용됩니다.", field: "simulate.failures" };
      }
      failures = simulate.failures as SimulatedFailure[];
    }
  }

  if (method === "GET" && body.body !== undefined) {
    return { ok: false, error: "GET 요청에는 본문을 넣을 수 없습니다.", field: "body" };
  }

  return {
    ok: true,
    value: {
      providerId,
      path: rawPath,
      method,
      body: body.body,
      model: typeof body.model === "string" ? body.model : undefined,
      prompt: typeof body.prompt === "string" ? body.prompt : undefined,
      maxTokens,
      simulate: failures ? { failures } : undefined,
    },
  };
}

export function isSafeSlotId(id: string): boolean {
  return /^[A-Za-z0-9_-]{3,64}$/.test(id);
}
