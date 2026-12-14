/**
 * 업스트림 레이트리밋 헤더 파싱.
 *
 * provider 마다 표기가 달라서, 널리 쓰이는 표준 형태를 한 곳에서 흡수한다.
 *
 *  - 남은 요청/토큰   `x-ratelimit-remaining-requests`, `x-ratelimit-remaining-tokens`
 *                     `anthropic-ratelimit-requests-remaining`, `anthropic-ratelimit-tokens-remaining`
 *                     `ratelimit-remaining` (IETF draft)
 *  - 한도(창 크기)     `x-ratelimit-limit-requests`, `x-ratelimit-limit-tokens`,
 *                     `anthropic-ratelimit-requests-limit`, `anthropic-ratelimit-tokens-limit`
 *  - 리셋 시각         `x-ratelimit-reset-requests` (OpenAI식 `1s`/`6m0s`),
 *                     `anthropic-ratelimit-requests-reset` (ISO-8601), `ratelimit-reset` (초)
 *  - 재시도 대기       `retry-after` (정수 초 또는 HTTP-date)
 *
 * 안전 원칙
 *  1. 파싱 실패·비정상 값(NaN·음수·과대값)은 버린다. 헤더 하나가 깨져도 라우팅을 막지 않는다.
 *  2. 대기 시간은 항상 0 ~ `MAX_RATE_LIMIT_WAIT_MS`(6시간)로 자른다. 악의적·오류 값이
 *     슬롯을 몇 년씩 쿨다운에 가두는 일을 막는다.
 *  3. 리셋 시각이 지난 스냅샷은 "이미 갱신된 창"으로 보고 잔여 0 판정에 쓰지 않는다.
 *  4. 이 모듈은 순수 함수다. 네트워크·시계·저장소를 직접 만지지 않는다.
 */
import type { UpstreamLimits } from "./types";

/** 헤더 값이 가질 수 있는 최대 대기·리셋 오프셋. 넘으면 잘라 쓴다. */
export const MAX_RATE_LIMIT_WAIT_MS = 6 * 60 * 60_000;

/** 이 값 이하로 남으면 "임박"으로 보고 후보 순위에서 뒤로 미룬다(요청 단위). */
export const NEAR_LIMIT_REQUESTS = 1;

/** 한도(창 크기)를 알 때 임박 기준으로 쓰는 비율. */
export const NEAR_LIMIT_RATIO = 0.1;

/** 비율 기준 임박값의 상한 — 한도가 아주 큰 창에서 너무 일찍 경고하지 않게. */
export const NEAR_LIMIT_RATIO_CAP = 500;

/** 토큰은 요청 1건이 수천 개를 쓰므로 2,000 이하를 임박으로 본다. */
export const NEAR_LIMIT_TOKENS = 2_000;

/** 리셋 시각이 없는 스냅샷을 신뢰하는 시간. 분 단위 창을 가정한다. */
export const LIMITS_FRESH_MS = 2 * 60_000;

/** 잔여 0 인데 리셋 시각을 못 읽었을 때의 최소 쿨다운. */
export const EXHAUSTED_FALLBACK_MS = 60_000;

/** 잔여 임박 슬롯의 개인 우선 정렬·풀 가중치 감쇠 계수. */
export const NEAR_LIMIT_PENALTY = 0.2;

const REQUEST_REMAINING_HEADERS = [
  "x-ratelimit-remaining-requests",
  "anthropic-ratelimit-requests-remaining",
  "ratelimit-remaining",
];

const REQUEST_LIMIT_HEADERS = [
  "x-ratelimit-limit-requests",
  "anthropic-ratelimit-requests-limit",
  "ratelimit-limit",
];

const REQUEST_RESET_HEADERS = [
  "x-ratelimit-reset-requests",
  "anthropic-ratelimit-requests-reset",
  "ratelimit-reset",
];

const TOKEN_REMAINING_HEADERS = [
  "x-ratelimit-remaining-tokens",
  "anthropic-ratelimit-tokens-remaining",
];

const TOKEN_LIMIT_HEADERS = [
  "x-ratelimit-limit-tokens",
  "anthropic-ratelimit-tokens-limit",
];

const TOKEN_RESET_HEADERS = [
  "x-ratelimit-reset-tokens",
  "anthropic-ratelimit-tokens-reset",
];

const RETRY_AFTER_HEADERS = ["retry-after"];

const DURATION_UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export type HeaderMap = Record<string, string | undefined>;

/** 헤더 이름은 대소문자를 구분하지 않는다. fetch 구현마다 키 표기가 달라 미리 소문자로 맞춘다. */
export function normalizeHeaders(headers: Record<string, string> | null | undefined): HeaderMap {
  const map: HeaderMap = {};
  if (!headers) return map;
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== "string") continue;
    map[key.toLowerCase()] = value;
  }
  return map;
}

function firstHeader(headers: HeaderMap, names: string[]): string | undefined {
  for (const name of names) {
    const value = headers[name];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/** 0 ~ MAX 로 자른 ms. 유한한 수가 아니면 null. */
function boundedMs(value: number): number | null {
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.round(value));
}

/** 0 ~ MAX 사이 epoch(ms). 과거면 `now` 로 올린다. */
function boundedEpoch(epoch: number, now: number): number | null {
  if (!Number.isFinite(epoch)) return null;
  if (epoch <= now) return now;
  return Math.min(now + MAX_RATE_LIMIT_WAIT_MS, Math.round(epoch));
}

/**
 * OpenAI 식 기간 표기(`20ms`, `1s`, `6m0s`, `1h2m3.5s`)를 ms 로.
 * 순수 숫자는 초 단위로 본다. 형식이 섞이면 null.
 */
export function parseDurationMs(raw: string | undefined | null): number | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;

  if (/^\d+(?:\.\d+)?$/.test(value)) return boundedMs(Number(value) * 1_000);

  const pattern = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  let total = 0;
  let matched = false;
  let cursor = 0;
  let match = pattern.exec(value);
  while (match) {
    // 단위 사이에 알 수 없는 문자가 끼면 해석하지 않는다("1s and more" 같은 값).
    if (match.index !== cursor) return null;
    total += Number(match[1]) * DURATION_UNIT_MS[match[2]];
    cursor = match.index + match[0].length;
    matched = true;
    match = pattern.exec(value);
  }
  if (!matched || cursor !== value.length) return null;
  return boundedMs(total);
}

/** `retry-after`: 정수 초 또는 HTTP-date. 지난 날짜는 0. */
export function parseRetryAfterMs(raw: string | undefined | null, now: number): number | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;

  // 정수·소수 초(RFC 의 delta-seconds). 날짜 파서보다 먼저 봐야 "1.5" 가 날짜로 해석되지 않는다.
  if (/^\d+(?:\.\d+)?$/.test(value)) return boundedMs(Number(value) * 1_000);

  const epoch = Date.parse(value);
  if (Number.isNaN(epoch)) return null;
  return boundedMs(Math.max(0, epoch - now));
}

/**
 * 리셋 시각 헤더를 epoch(ms)로.
 *  - ISO-8601(`2026-11-30T01:00:00Z`) / HTTP-date → 절대 시각
 *  - 큰 정수(10자리 이상) → epoch 초
 *  - 작은 정수·숫자 → "지금부터 N초"
 *  - `1m30s` 같은 기간 표기 → 지금 + 기간
 */
export function parseResetAt(raw: string | undefined | null, now: number): number | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;

  if (/^\d{4}-\d{2}-\d{2}T/.test(value) || /[a-z]{3},\s/i.test(value) || /GMT$/i.test(value)) {
    const epoch = Date.parse(value);
    return Number.isNaN(epoch) ? null : boundedEpoch(epoch, now);
  }

  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const numeric = Number(value);
    // epoch 초는 10자리(2001년 이후)다. 그보다 작으면 delta 초로 본다.
    if (numeric >= 1_000_000_000) return boundedEpoch(numeric * 1_000, now);
    return boundedEpoch(now + numeric * 1_000, now);
  }

  const duration = parseDurationMs(value);
  return duration === null ? null : boundedEpoch(now + duration, now);
}

/** 잔여 개수·한도처럼 음수가 될 수 없는 정수. 소수·지수 표기는 버린다. */
export function parseCount(raw: string | undefined | null): number | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) return null;
  return numeric;
}

export interface ParseLimitsOptions {
  /** 테스트·결정성용 기준 시각. 기본 Date.now(). */
  now?: number;
}

/**
 * 응답 헤더에서 잔여 한도 스냅샷을 만든다.
 * 읽을 값이 하나도 없으면 null(슬롯 상태를 덮어쓰지 않는다).
 */
export function parseRateLimitHeaders(
  headers: Record<string, string> | null | undefined,
  now = Date.now(),
): UpstreamLimits | null {
  const map = normalizeHeaders(headers);
  if (Object.keys(map).length === 0) return null;

  const remainingRequests = parseCount(firstHeader(map, REQUEST_REMAINING_HEADERS));
  const limitRequests = parseCount(firstHeader(map, REQUEST_LIMIT_HEADERS));
  const remainingTokens = parseCount(firstHeader(map, TOKEN_REMAINING_HEADERS));
  const limitTokens = parseCount(firstHeader(map, TOKEN_LIMIT_HEADERS));
  const retryAfterMs = parseRetryAfterMs(firstHeader(map, RETRY_AFTER_HEADERS), now);
  const resetAt = parseResetAt(firstHeader(map, REQUEST_RESET_HEADERS), now);
  const tokenResetAt = parseResetAt(firstHeader(map, TOKEN_RESET_HEADERS), now);

  if (
    remainingRequests === null &&
    remainingTokens === null &&
    retryAfterMs === null &&
    resetAt === null &&
    tokenResetAt === null
  ) {
    return null;
  }

  return {
    observedAt: now,
    remainingRequests,
    limitRequests,
    remainingTokens,
    limitTokens,
    retryAfterMs,
    resetAt,
    tokenResetAt,
  };
}

/**
 * 요청 임박 기준. 응답 헤더가 창 크기(`x-ratelimit-limit-requests`)를 알려 주면 그 10%(최대 500)로 넓힌다.
 * Groq 무료처럼 하루 100회짜리 창에서는 잔여 10회부터 경고해야 의미가 있다.
 */
export function nearLimitRequestThreshold(limitRequests: number | null | undefined): number {
  if (typeof limitRequests !== "number" || !Number.isFinite(limitRequests) || limitRequests <= 0) {
    return NEAR_LIMIT_REQUESTS;
  }
  const proportional = Math.ceil(limitRequests * NEAR_LIMIT_RATIO);
  return Math.max(NEAR_LIMIT_REQUESTS, Math.min(NEAR_LIMIT_RATIO_CAP, proportional));
}

export interface LimitVerdict {
  /** 이 슬롯은 지금 업스트림 한도가 0이라 선제적으로 피해야 한다. */
  exhausted: boolean;
  /** 잔여가 임박해 순위를 뒤로 미룰 만하다. */
  nearLimit: boolean;
  /** 소진 판정 시 다시 쓸 수 있는 시각(ms epoch). */
  cooldownUntil: number | null;
  remainingRequests: number | null;
  remainingTokens: number | null;
}

const NO_LIMIT_VERDICT: LimitVerdict = {
  exhausted: false,
  nearLimit: false,
  cooldownUntil: null,
  remainingRequests: null,
  remainingTokens: null,
};

/**
 * 스냅샷을 지금 시점의 판정으로 바꾼다.
 *
 * 리셋 시각이 있으면 그 시각이 지나는 순간 판정을 버린다(창이 새로 열렸으므로
 * 잔여 0 스냅샷은 더 이상 유효하지 않다). 리셋 시각이 없으면 `LIMITS_FRESH_MS` 동안만 믿는다.
 */
export function limitVerdict(
  limits: UpstreamLimits | null | undefined,
  now = Date.now(),
): LimitVerdict {
  if (!limits) return NO_LIMIT_VERDICT;

  const observeAge = now - limits.observedAt;
  const requestWindowOpen =
    limits.resetAt !== null ? now < limits.resetAt : observeAge <= LIMITS_FRESH_MS;
  const tokenWindowOpen =
    limits.tokenResetAt !== null ? now < limits.tokenResetAt : observeAge <= LIMITS_FRESH_MS;

  const remainingRequests = requestWindowOpen ? limits.remainingRequests : null;
  const remainingTokens = tokenWindowOpen ? limits.remainingTokens : null;

  const requestsExhausted = remainingRequests !== null && remainingRequests <= 0;
  const tokensExhausted = remainingTokens !== null && remainingTokens <= 0;
  const exhausted = requestsExhausted || tokensExhausted;

  let cooldownUntil: number | null = null;
  if (exhausted) {
    const resets = [
      requestsExhausted ? limits.resetAt : null,
      tokensExhausted ? limits.tokenResetAt : null,
    ].filter((entry): entry is number => entry !== null);
    cooldownUntil =
      resets.length > 0
        ? Math.max(now + 1, Math.max(...resets))
        : Math.min(
            now + MAX_RATE_LIMIT_WAIT_MS,
            Math.max(now + 1, limits.observedAt + EXHAUSTED_FALLBACK_MS),
          );
  }

  const nearLimit =
    !exhausted &&
    ((remainingRequests !== null && remainingRequests <= nearLimitRequestThreshold(limits.limitRequests)) ||
      (remainingTokens !== null && remainingTokens <= NEAR_LIMIT_TOKENS));

  return {
    exhausted,
    nearLimit,
    cooldownUntil,
    remainingRequests,
    remainingTokens,
  };
}

/** 소진 스냅샷이면 그 리셋 시각까지, 아니면 null. 슬롯 쿨다운에 반영할 값. */
export function preemptiveCooldownUntil(
  limits: UpstreamLimits | null | undefined,
  now = Date.now(),
): number | null {
  const verdict = limitVerdict(limits, now);
  return verdict.exhausted ? verdict.cooldownUntil : null;
}

/** 429 응답에서 실제로 지켜야 할 대기 시간. retry-after 와 리셋 시각 중 긴 쪽. */
export function retryWaitMs(limits: UpstreamLimits | null | undefined, now = Date.now()): number {
  if (!limits) return 0;
  // 429 에는 remaining 헤더가 없고 reset 만 있는 경우도 있다. 그때도 리셋까지 기다린다.
  const resetWait = Math.max(
    limits.resetAt !== null ? Math.max(0, limits.resetAt - now) : 0,
    limits.tokenResetAt !== null ? Math.max(0, limits.tokenResetAt - now) : 0,
  );
  return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(limits.retryAfterMs ?? 0, resetWait));
}

/** UI 표시용 짧은 요약. 예: `요청 12 · 토큰 18,000 · 30초 후 리셋` */
export function describeLimits(limits: UpstreamLimits | null | undefined, now = Date.now()): string | null {
  if (!limits) return null;
  const verdict = limitVerdict(limits, now);
  const parts: string[] = [];
  if (verdict.remainingRequests !== null) {
    parts.push(`요청 ${verdict.remainingRequests.toLocaleString("ko-KR")}`);
  }
  if (verdict.remainingTokens !== null) {
    parts.push(`토큰 ${verdict.remainingTokens.toLocaleString("ko-KR")}`);
  }
  if (limits.retryAfterMs !== null) {
    parts.push(`재시도 ${Math.ceil(limits.retryAfterMs / 1_000)}초`);
  }
  const resetAt = verdict.cooldownUntil ?? limits.resetAt ?? limits.tokenResetAt;
  if (resetAt !== null && resetAt > now) {
    parts.push(`${Math.ceil((resetAt - now) / 1_000)}초 후 리셋`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}
