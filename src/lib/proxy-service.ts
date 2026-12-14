/**
 * 프록시 오케스트레이션: 라우터 → SSRF 가드 → 복호화 → 호출 → 즉시 폐기.
 *
 * 이 파일의 불변 조건
 *  1. 복호화된 키는 지역 변수로만 존재하고, 응답·감사·트레이스 어디에도 남지 않는다.
 *  2. 실패한 슬롯은 쿨다운으로 빠지고 다음 후보로 자동 폴백한다.
 *  3. 요청 본문은 저장하지 않는다(해시·길이만).
 *  4. 모든 시도/전환/차단은 감사 체인에 남는다.
 */
import { appendAudit } from "./audit";
import { consumeAttempt } from "./caps";
import {
  CryptoError,
  bodyBytesOf,
  bodyHashOf,
  openSecret,
  redactSecrets,
  type MasterKey,
} from "./crypto";
import { getProvider, type ProviderDef } from "./providers";
import { detectDailyQuotaExhaustion, providerFreeLimitProfile } from "./provider-limits";
import { limitVerdict, parseRateLimitHeaders, retryWaitMs, type LimitVerdict } from "./rate-limits";
import type { SlotRepository } from "./repository";
import {
  AUTH_FAILURE_COOLDOWN_MS,
  COOLDOWN_MAX_MS,
  DEFAULT_MAX_ATTEMPTS,
  applyFailure,
  applySuccess,
  classifyFailure,
  planRoute,
} from "./router-engine";
import {
  SsrfError,
  assertGenericPath,
  assertMethodAllowed,
  assertProviderPath,
  assertPublicResolution,
  buildCustomUrl,
  buildProviderUrl,
} from "./ssrf-guard";
import type { Transport, TransportResponse } from "./transport";
import type {
  CustomTarget,
  ProxyRequestInput,
  ProxyResult,
  ProxyTraceStep,
  SimulatedFailure,
  SlotRecord,
  SlotState,
  UpstreamLimits,
} from "./types";
import { MAX_BODY_BYTES } from "./validation";

export interface ProxyDeps {
  repository: SlotRepository;
  kek: MasterKey;
  transport: Transport;
  now?: () => number;
  random?: () => number;
  demo: boolean;
  /** 라이브 모드에서 DNS 재바인딩 검사용. 미지정 시 node:dns 기본 resolver. */
  resolve?: (host: string) => Promise<Array<{ address: string }>>;
  maxAttempts?: number;
  /** 공유 코드로 호출할 때: 소유자 슬롯 중 이 목록만 쓴다. */
  allowedSlotIds?: string[];
  /** 감사 항목에 남길 실행 주체의 테넌트 라벨(`auditActorLabel(ownerId)`). */
  actor?: string;
  /** 슬롯 저장소 테넌트의 라벨. 실행 주체와 다르면(공유 호출) 감사에 함께 남긴다. */
  ownerLabel?: string;
}

const UPSTREAM_TIMEOUT_MS = 20_000;

export async function runProxy(input: ProxyRequestInput, deps: ProxyDeps): Promise<ProxyResult> {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const auditSeq: number[] = [];
  const trace: ProxyTraceStep[] = [];
  const startedAt = now();

  const record = (entry: Parameters<typeof appendAudit>[0]): void => {
    const ownerActor = deps.ownerLabel && deps.ownerLabel !== deps.actor ? deps.ownerLabel : undefined;
    auditSeq.push(appendAudit({ ...entry, actor: deps.actor, ownerActor }).seq);
  };

  const fail = (
    httpStatus: number,
    code: string,
    message: string,
    extra: Partial<ProxyResult> = {},
  ): ProxyResult => ({
    ok: false,
    httpStatus,
    providerId: input.providerId,
    latencyMs: now() - startedAt,
    demo: deps.demo,
    trace,
    error: { code, message },
    auditSeq,
    ...extra,
  });

  const provider = getProvider(input.providerId);
  if (!provider) {
    return fail(400, "unknown_provider", "지원하지 않는 provider 입니다.");
  }

  let path: string;
  try {
    // 커스텀 엔드포인트는 사용자가 경로를 정한다(https·호스트 검사는 URL 생성 때 다시 한다).
    path =
      provider.id === "custom"
        ? assertGenericPath(input.path || "/")
        : assertProviderPath(provider.id, input.path || provider.defaultPath);
  } catch (error) {
    const message = error instanceof SsrfError ? error.message : "허용되지 않은 경로입니다.";
    record({ event: "proxy.ssrf_blocked", providerId: provider.id, note: message });
    return fail(400, "ssrf_blocked", message);
  }

  let method: "GET" | "POST";
  try {
    method = assertMethodAllowed(input.method ?? "POST");
  } catch (error) {
    const message = error instanceof SsrfError ? error.message : "허용되지 않은 메서드입니다.";
    record({ event: "proxy.blocked", providerId: provider.id, note: message });
    return fail(405, "method_not_allowed", message);
  }

  let requestBody: string | undefined;
  if (method === "POST") {
    const payload = input.body ?? buildDefaultBody(provider, input);
    requestBody = typeof payload === "string" ? payload : JSON.stringify(payload);
    const bytes = Buffer.byteLength(requestBody, "utf8");
    if (bytes > MAX_BODY_BYTES) {
      record({ event: "proxy.blocked", providerId: provider.id, bodyBytes: bytes, note: "본문 크기 초과" });
      return fail(413, "body_too_large", `요청 본문은 ${MAX_BODY_BYTES}바이트 이하여야 합니다.`);
    }
  }

  const bodyHash = bodyHashOf(requestBody ?? "");
  const bodyBytes = bodyBytesOf(requestBody ?? "");
  record({ event: "proxy.request", providerId: provider.id, bodyHash, bodyBytes });

  let slots = await deps.repository.list();
  const attempted = new Set<string>();
  let lastFailure: { status: number; message: string } | null = null;
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remaining = slots.filter((slot) => {
      if (attempted.has(slot.id)) return false;
      if (deps.allowedSlotIds && !deps.allowedSlotIds.includes(slot.id)) return false;
      if (input.slotId) return slot.id === input.slotId;
      return slot.providerId === provider.id;
    });
    const plan = planRoute(remaining, { now: now(), random, providerId: provider.id });
    const chosen = plan.chosen;
    if (!chosen) break;

    attempted.add(chosen.slot.id);
    const current = await deps.repository.get(chosen.slot.id);
    if (!current) continue;

    // 4단계 캡: 시도 자체를 카운터에 기록한다.
    const attemptedSlot: SlotState = consumeAttempt(current, now());
    await deps.repository.update(current.id, { usage: attemptedSlot.usage });

    let rawKey = "";
    try {
      rawKey = openSecret(current.envelope, deps.kek);
    } catch (error) {
      const message = error instanceof CryptoError ? error.message : "키를 열 수 없습니다.";
      const blocked: SlotRecord = {
        ...current,
        consecutiveFailures: current.consecutiveFailures + 1,
        cooldownUntil: now() + COOLDOWN_MAX_MS,
        lastStatus: 0,
      };
      await deps.repository.update(current.id, {
        consecutiveFailures: blocked.consecutiveFailures,
        cooldownUntil: blocked.cooldownUntil,
        lastStatus: 0,
      });
      record({ event: "proxy.failed", slotId: current.id, providerId: provider.id, note: message });
      trace.push({
        attempt,
        slotId: current.id,
        label: current.label,
        tier: current.tier,
        note: `${chosen.reason} · 복호화 실패 → 이 슬롯 제외`,
        cooldownUntil: blocked.cooldownUntil,
      });
      lastFailure = { status: 503, message };
      continue;
    }

    let url: URL;
    try {
      // 슬롯이 커스텀 대상이면 그 baseUrl 로, 아니면 provider 프리셋으로 만든다.
      url = current.target
        ? buildCustomUrl(current.target.baseUrl, path)
        : buildProviderUrl(provider.id, path);
      if (deps.demo === false) {
        await assertPublicResolution(url.hostname, deps.resolve);
      }
    } catch (error) {
      rawKey = "";
      const message = error instanceof SsrfError ? error.message : "아웃바운드 URL 검증 실패";
      record({ event: "proxy.ssrf_blocked", slotId: current.id, providerId: provider.id, note: message });
      return fail(400, "ssrf_blocked", message);
    }

    const headers = current.target
      ? buildTargetAuthHeaders(current.target, rawKey)
      : buildAuthHeaders(provider, rawKey);
    if (current.target) {
      if (current.target.authMode === "query") {
        url.searchParams.set(current.target.queryParam || "key", rawKey);
      }
    } else if (provider.auth === "query") {
      url.searchParams.set(provider.queryParam || "key", rawKey);
    }

    const attemptStarted = now();
    let response: TransportResponse;
    try {
      response = await deps.transport({
        url: url.toString(),
        method,
        headers,
        body: requestBody,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
      });
    } catch {
      // 네트워크 실패·타임아웃은 5xx 로 정규화해 같은 백오프 경로를 탄다.
      response = {
        status: 504,
        headers: {},
        text: JSON.stringify({ error: { message: "업스트림 연결 실패" } }),
      };
    }
    const latencyMs = now() - attemptStarted;
    rawKey = ""; // 원문 참조 즉시 폐기

    // 응답 헤더의 잔여 한도 신호. 없으면 null 로 두고 기존 상태를 유지한다.
    const limits = parseRateLimitHeaders(response.headers, now());
    const verdict = limitVerdict(limits, now());
    // 429 는 "지금은 못 쓴다"는 뜻이므로 리셋 시각까지 기다린다. 그 외 오류는 retry-after 만 따른다.
    const upstreamWait =
      response.status === 429 ? retryWaitMs(limits, now()) : (limits?.retryAfterMs ?? 0);

    if (response.status >= 200 && response.status < 300) {
      const succeeded = applySuccess(attemptedSlot, now(), response.status);
      // 성공 응답이 "잔여 0 · N초 후 리셋"을 알려오면 다음 요청은 그 슬롯을 선제적으로 건너뛴다.
      const preemptiveUntil = verdict.exhausted ? verdict.cooldownUntil : null;
      await deps.repository.update(current.id, {
        usedQuota: succeeded.usedQuota,
        consecutiveFailures: 0,
        cooldownUntil: preemptiveUntil,
        lastStatus: succeeded.lastStatus,
        lastUsedAt: succeeded.lastUsedAt,
        limits: limits ?? current.limits,
      });
      record({
        event: "proxy.success",
        slotId: current.id,
        providerId: provider.id,
        status: response.status,
        latencyMs,
        bodyHash,
        bodyBytes,
        note: `시도 ${attempt} · ${chosen.tier === "personal" ? "개인" : "풀"}`,
      });
      if (verdict.exhausted && preemptiveUntil) {
        record({
          event: "proxy.ratelimit",
          slotId: current.id,
          providerId: provider.id,
          status: response.status,
          note: `잔여 0(성공 응답) · 선제 쿨다운 ${Math.max(
            1,
            Math.round((preemptiveUntil - now()) / 1_000),
          )}초`,
        });
      }
      trace.push({
        attempt,
        slotId: current.id,
        label: current.label,
        tier: current.tier,
        status: response.status,
        latencyMs,
        note: `${chosen.reason} · 성공${limitNote(limits, verdict, now())}`,
      });
      return {
        ok: true,
        httpStatus: response.status,
        providerId: provider.id,
        slotId: current.id,
        latencyMs: now() - startedAt,
        demo: deps.demo,
        trace,
        response: parseUpstreamBody(response.text),
        auditSeq,
        skipped: plan.skipped,
      };
    }

    const failureClass = classifyFailure(response.status);
    // retry-after/리셋 시각이 지수 백오프보다 길면 그쪽을 따른다(429 직후 재호출은 또 429).
    const failed = applyFailure(attemptedSlot, response.status, now(), {
      random,
      upstreamWaitMs: upstreamWait,
    });
    // 하루 한도가 소진된 429(Groq 무료처럼 RPD 100)는 몇 분 뒤 다시 부르면 또 429 다.
    // 확인된 무료 한도 프로필이 있는 provider 에 한해 다음 UTC 자정까지 쿨다운을 늘린다.
    const dailyQuota = detectDailyQuotaExhaustion(
      {
        status: response.status,
        remainingRequests: limits?.remainingRequests ?? null,
        resetAt: limits?.resetAt ?? null,
        now: now(),
      },
      providerFreeLimitProfile(provider.id),
    );
    const cooldownUntil = dailyQuota
      ? Math.max(failed.cooldownUntil ?? 0, dailyQuota.resetAt)
      : failed.cooldownUntil;
    await deps.repository.update(current.id, {
      consecutiveFailures: failed.consecutiveFailures,
      cooldownUntil,
      lastStatus: failed.lastStatus,
      limits: limits ?? current.limits,
    });

    if (limits && (verdict.exhausted || (failureClass === "retryable" && upstreamWait > 0) || dailyQuota)) {
      record({
        event: "proxy.ratelimit",
        slotId: current.id,
        providerId: provider.id,
        status: response.status,
        note:
          `${dailyQuota ? "일일 한도 소진" : verdict.exhausted ? "잔여 0" : "재시도 대기"} · ` +
          `${Math.round(upstreamWait / 1_000)}초 · 쿨다운 ${Math.round(
            ((cooldownUntil ?? now()) - now()) / 1_000,
          )}초`,
      });
    }

    const upstreamMessage = redactSecrets(extractErrorMessage(response.text), []);
    record({
      event: "proxy.fallback",
      slotId: current.id,
      providerId: provider.id,
      status: response.status,
      latencyMs,
      note: failureClass === "key" ? "키 오류 → 장기 쿨다운" : `재시도 가능(${failureClass})`,
    });
    trace.push({
      attempt,
      slotId: current.id,
      label: current.label,
      tier: current.tier,
      status: response.status,
      latencyMs,
      cooldownUntil,
      note:
        failureClass === "key"
          ? `${chosen.reason} · ${response.status} 키 오류 → 15분 쿨다운`
          : `${chosen.reason} · ${response.status} → 쿨다운 ${Math.round(
              ((cooldownUntil ?? now()) - now()) / 1000,
            )}초${dailyQuota ? " · 일일 한도 소진(다음 UTC 자정 초기화)" : ""}${upstreamWaitNote(upstreamWait)}`,
    });
    lastFailure = { status: response.status, message: upstreamMessage };

    if (failureClass === "terminal") {
      record({
        event: "proxy.failed",
        slotId: current.id,
        providerId: provider.id,
        status: response.status,
        note: "재시도 무의미한 4xx",
      });
      return fail(response.status, "upstream_rejected", upstreamMessage);
    }

    slots = await deps.repository.list();
  }

  if (lastFailure) {
    record({
      event: "proxy.failed",
      providerId: provider.id,
      status: lastFailure.status,
      bodyHash,
      note: "모든 후보 소진",
    });
    return fail(502, "all_slots_failed", `모든 슬롯이 실패했습니다. 마지막 상태 ${lastFailure.status}`);
  }

  record({ event: "proxy.blocked", providerId: provider.id, note: "사용 가능한 슬롯 없음" });
  return fail(503, "no_available_slot", "지금 사용할 수 있는 슬롯이 없습니다(킬 스위치·쿨다운·캡 확인).");
}

export function buildAuthHeaders(provider: ProviderDef, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "byok-router/0.1 (+https://github.com/wgd8888-sudo/byok-router)",
  };
  if (provider.auth === "bearer") headers.authorization = `Bearer ${apiKey}`;
  if (provider.auth === "x-api-key") {
    headers[provider.headerPair?.id ?? "x-api-key"] = apiKey;
    if (provider.id === "anthropic") headers["anthropic-version"] = "2023-06-01";
  }
  if (provider.auth === "kakao") headers.authorization = `KakaoAK ${apiKey}`;
  if (provider.auth === "header-pair" && provider.headerPair) {
    const separator = apiKey.indexOf(":");
    const idPart = separator === -1 ? apiKey : apiKey.slice(0, separator);
    const secretPart = separator === -1 ? "" : apiKey.slice(separator + 1);
    headers[provider.headerPair.id] = idPart;
    headers[provider.headerPair.secret] = secretPart;
  }
  return headers;
}

/** 커스텀 REST 슬롯의 인증 헤더. `헤더1:헤더2` 형식이면 첫 콜론에서 나눈다. */
export function buildTargetAuthHeaders(target: CustomTarget, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "byok-router/0.1 (+https://github.com/wgd8888-sudo/byok-router)",
  };
  const headerName = target.headerName || "x-api-key";
  if (target.authMode === "bearer") headers.authorization = `Bearer ${apiKey}`;
  if (target.authMode === "x-api-key") headers[headerName] = apiKey;
  if (target.authMode === "kakao") headers.authorization = `KakaoAK ${apiKey}`;
  if (target.authMode === "header-pair") {
    const separator = apiKey.indexOf(":");
    headers[headerName] = separator === -1 ? apiKey : apiKey.slice(0, separator);
    headers[target.secretHeaderName || "x-api-secret"] = separator === -1 ? "" : apiKey.slice(separator + 1);
  }
  return headers;
}

export function buildDefaultBody(provider: ProviderDef, input: ProxyRequestInput): unknown {
  const prompt = input.prompt?.trim() || "BYOK 라우터 연결 테스트";
  const model = input.model?.trim() || provider.defaultModel;
  const maxTokens = input.maxTokens ?? 128;

  if (provider.id === "anthropic") {
    return { model, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] };
  }
  if (provider.id === "google") {
    return {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: maxTokens },
    };
  }
  if (provider.id === "kakao") {
    return {
      template_object: {
        object_type: "text",
        text: prompt,
        link: { web_url: "https://github.com/wgd8888-sudo/byok-router" },
      },
    };
  }
  return {
    model,
    max_tokens: maxTokens,
    temperature: 0.7,
    messages: [{ role: "user", content: prompt }],
  };
}

/** 성공 트레이스에 붙이는 잔여 한도 문구. 헤더가 없으면 빈 문자열. */
function limitNote(limits: UpstreamLimits | null, verdict: LimitVerdict, now: number): string {
  if (!limits) return "";
  if (verdict.exhausted && verdict.cooldownUntil) {
    const waitSeconds = Math.max(1, Math.round((verdict.cooldownUntil - now) / 1_000));
    return ` · 업스트림 잔여 0 → 선제 쿨다운 ${waitSeconds}초`;
  }
  if (verdict.nearLimit) {
    return verdict.remainingRequests !== null
      ? ` · 업스트림 잔여 ${verdict.remainingRequests}회 임박`
      : " · 업스트림 잔여 임박";
  }
  return "";
}

/** 실패 트레이스에 retry-after 반영 사실을 남긴다. */
function upstreamWaitNote(waitMs: number): string {
  if (waitMs < 1_000) return "";
  return ` (retry-after ${Math.round(waitMs / 1_000)}초 반영)`;
}

function parseUpstreamBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 2_000) };
  }
}

function extractErrorMessage(text: string): string {
  if (!text) return "업스트림이 빈 응답을 보냈습니다.";
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === "string") return parsed.error.slice(0, 300);
    if (parsed.error?.message) return String(parsed.error.message).slice(0, 300);
    if (parsed.message) return String(parsed.message).slice(0, 300);
  } catch {
    // 텍스트 그대로 잘라 쓴다.
  }
  return text.slice(0, 300);
}

/** UI 시뮬레이터에서 쓰는 실패 주입 큐 생성 헬퍼. */
export function simulateFailures(failures: SimulatedFailure[] | undefined): SimulatedFailure[] {
  return Array.isArray(failures) ? failures.slice(0, 4) : [];
}
