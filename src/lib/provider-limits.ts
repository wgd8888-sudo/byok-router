/**
 * provider 무료 티어 한도 정보 (백로그 #24).
 *
 * 왜 필요한가
 *  - Groq Cloud 는 2026-12-14 부터 무료 티어를 **모델별 분당 10회 · 하루 100회**로 낮췄다
 *    (이전 30 RPM · 1,000 RPD). 공식 Rate Limits 페이지는 한동안 이전 값을 보여 주므로
 *    코드가 그 숫자를 "정답"으로 가정하면 안 된다. 대신 응답 헤더(`x-ratelimit-remaining-requests` 등)를
 *    계속 1차 신호로 쓰고, 이 표는 **안내 문구와 일일 한도 소진 쿨다운**에만 쓴다.
 *  - 무료 한도는 조직 단위이고 모델별이다 — 같은 조직의 API 키 여러 개가 한 양을 나눠 쓴다.
 *    라우터의 슬롯 쿨다운은 키별이므로, 하루 한도가 소진되면 다음 UTC 자정까지 기다리는 편이 정직하다
 *    (retry-after 만 따르면 몇 분 뒤 다시 429 를 맞는다).
 *
 * 안전 원칙
 *  - 확인된(공식 발표·문서) 값만 넣는다. 추측한 provider 는 넣지 않는다.
 *  - 이 모듈은 순수·클라이언트 안전이다(네트워크·시계·저장소 접근 없음).
 */
import type { ProviderId } from "./types";

export interface FreeTierLimitProfile {
  providerId: ProviderId;
  label: string;
  /** 분당 요청 수. */
  requestsPerMinute: number;
  /** 하루 요청 수(모델별). */
  requestsPerDay: number;
  /** 분당 토큰(알려진 경우). */
  tokensPerMinute: number | null;
  /** 하루 토큰(알려진 경우). */
  tokensPerDay: number | null;
  /** 한도가 모델별로 따로인지. */
  perModel: boolean;
  /** 조직 단위(같은 조직의 모든 키가 함께 씀)인지. */
  orgScoped: boolean;
  /** 이 값이 적용되는 날짜(UTC, YYYY-MM-DD). */
  effectiveFrom: string;
  docsUrl: string;
  /** 화면·health 에 그대로 보여 줄 한 줄 요약. */
  note: string;
}

export const PROVIDER_FREE_LIMITS: Partial<Record<ProviderId, FreeTierLimitProfile>> = {
  groq: {
    providerId: "groq",
    label: "Groq Cloud 무료",
    requestsPerMinute: 10,
    requestsPerDay: 100,
    tokensPerMinute: 8_000,
    tokensPerDay: 200_000,
    perModel: true,
    orgScoped: true,
    effectiveFrom: "2026-12-14",
    docsUrl: "https://console.groq.com/docs/rate-limits",
    note:
      "2026-12-14부터 무료 티어는 모델별 분당 10회·하루 100회입니다(이전 30회·1,000회). " +
      "토큰 한도는 분당 8,000·하루 200,000으로 알려졌지만 공식 표가 한동안 이전 값을 보여 줄 수 있습니다. " +
      "한도는 조직 단위라 같은 계정의 키를 여러 개 등록해도 한 양을 나눠 씁니다. " +
      "무료 모델은 gpt-oss 계열·qwen3.8 이며 Llama 는 무료에서 빠졌습니다.",
  },
};

/** 429 가 하루 한도 소진으로 보이는 리셋 거리(이보다 멀면 일일 창으로 본다). */
export const DAILY_QUOTA_HINT_MS = 10 * 60_000;

export function providerFreeLimitProfile(
  providerId: string | null | undefined,
): FreeTierLimitProfile | null {
  if (!providerId) return null;
  return (PROVIDER_FREE_LIMITS as Record<string, FreeTierLimitProfile | undefined>)[providerId] ?? null;
}

/** 오늘(UTC) 기준으로 이 프로필이 이미 적용 중인지. */
export function providerLimitActive(profile: FreeTierLimitProfile, now = Date.now()): boolean {
  const today = new Date(now).toISOString().slice(0, 10);
  return today >= profile.effectiveFrom;
}

/** 다음 UTC 자정(ms epoch). 무료 한도의 하루 창이 열리는 시각. */
export function nextUtcMidnight(now = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0, 0);
}

/** 화면·health 용 한 줄: `무료 10 RPM · 100 RPD (모델별, 조직 단위)` */
export function describeFreeLimit(profile: FreeTierLimitProfile): string {
  const parts = [`무료 ${profile.requestsPerMinute} RPM`, `${profile.requestsPerDay} RPD`];
  if (profile.tokensPerMinute !== null) parts.push(`${(profile.tokensPerMinute / 1_000).toLocaleString("ko-KR")}K TPM`);
  if (profile.tokensPerDay !== null) parts.push(`${(profile.tokensPerDay / 1_000).toLocaleString("ko-KR")}K TPD`);
  const scope = [profile.perModel ? "모델별" : null, profile.orgScoped ? "조직 단위" : null].filter(Boolean).join(", ");
  return `${parts.join(" · ")}${scope ? ` (${scope})` : ""}`;
}

export interface DailyQuotaSignal {
  /** 이 응답이 하루 한도 소진으로 보이는지. */
  daily: boolean;
  /** 하루 창이 열리는 시각(UTC 자정). */
  resetAt: number;
}

/**
 * 429 응답이 **하루 한도** 때문인지 판단한다.
 *  - `remaining-requests` 가 0 이고 리셋이 멀면 일일 창 소진으로 본다.
 *  - 남은 요청 수를 못 읽어도, 리셋 시각이 `DAILY_QUOTA_HINT_MS` 보다 멀면 일일 창으로 본다
 *    (Groq 은 `x-ratelimit-reset-requests` 가 하루 창 기준이다).
 */
export function detectDailyQuotaExhaustion(
  input: { status: number; remainingRequests: number | null; resetAt: number | null; now: number },
  profile: FreeTierLimitProfile | null,
): DailyQuotaSignal | null {
  if (!profile) return null;
  if (input.status !== 429) return null;
  const resetFar = input.resetAt !== null && input.resetAt - input.now >= DAILY_QUOTA_HINT_MS;
  const requestsGone = input.remainingRequests !== null && input.remainingRequests <= 0;
  if (!requestsGone && !resetFar) return null;
  return { daily: true, resetAt: nextUtcMidnight(input.now) };
}
