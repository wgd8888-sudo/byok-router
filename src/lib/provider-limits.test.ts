import { describe, expect, it } from "vitest";
import {
  DAILY_QUOTA_HINT_MS,
  PROVIDER_FREE_LIMITS,
  describeFreeLimit,
  detectDailyQuotaExhaustion,
  nextUtcMidnight,
  providerFreeLimitProfile,
  providerLimitActive,
} from "./provider-limits";

const NOW = Date.UTC(2026, 11, 14, 3, 20, 0); // 2026-12-14 03:20 UTC

describe("providerFreeLimitProfile", () => {
  it("확인된 provider 만 돌려준다", () => {
    expect(providerFreeLimitProfile("groq")?.requestsPerDay).toBe(100);
    expect(providerFreeLimitProfile("openai")).toBeNull();
    expect(providerFreeLimitProfile(null)).toBeNull();
    expect(providerFreeLimitProfile("unknown")).toBeNull();
  });

  it("Groq 무료 한도는 2026-12-14부터 10 RPM · 100 RPD 이다", () => {
    const groq = providerFreeLimitProfile("groq");
    expect(groq).toMatchObject({
      requestsPerMinute: 10,
      requestsPerDay: 100,
      perModel: true,
      orgScoped: true,
      effectiveFrom: "2026-12-14",
    });
    expect(describeFreeLimit(groq!)).toContain("10 RPM");
    expect(describeFreeLimit(groq!)).toContain("100 RPD");
    expect(describeFreeLimit(groq!)).toContain("모델별");
    expect(describeFreeLimit(groq!)).toContain("조직 단위");
  });

  it("적용일 전후를 구분한다", () => {
    const groq = PROVIDER_FREE_LIMITS.groq!;
    expect(providerLimitActive(groq, Date.UTC(2026, 11, 13, 23, 59))).toBe(false);
    expect(providerLimitActive(groq, Date.UTC(2026, 11, 14, 0, 0))).toBe(true);
  });
});

describe("nextUtcMidnight", () => {
  it("다음 UTC 자정을 돌려준다", () => {
    expect(nextUtcMidnight(NOW)).toBe(Date.UTC(2026, 11, 15));
    expect(nextUtcMidnight(Date.UTC(2026, 11, 14, 23, 59, 59))).toBe(Date.UTC(2026, 11, 15));
  });
});

describe("detectDailyQuotaExhaustion", () => {
  const groq = PROVIDER_FREE_LIMITS.groq!;

  it("429 + 잔여 0 이면 다음 UTC 자정을 알린다", () => {
    expect(
      detectDailyQuotaExhaustion(
        { status: 429, remainingRequests: 0, resetAt: NOW + 60_000, now: NOW },
        groq,
      ),
    ).toEqual({ daily: true, resetAt: Date.UTC(2026, 11, 15) });
  });

  it("429 + 먼 리셋(하루 창)도 일일 소진으로 본다", () => {
    expect(
      detectDailyQuotaExhaustion(
        { status: 429, remainingRequests: 87, resetAt: NOW + DAILY_QUOTA_HINT_MS, now: NOW },
        groq,
      )?.daily,
    ).toBe(true);
  });

  it("분당 한도 429(짧은 리셋)는 일일 소진이 아니다", () => {
    expect(
      detectDailyQuotaExhaustion(
        { status: 429, remainingRequests: 87, resetAt: NOW + 20_000, now: NOW },
        groq,
      ),
    ).toBeNull();
  });

  it("429 가 아니거나 프로필이 없으면 null", () => {
    expect(
      detectDailyQuotaExhaustion({ status: 500, remainingRequests: 0, resetAt: null, now: NOW }, groq),
    ).toBeNull();
    expect(
      detectDailyQuotaExhaustion({ status: 429, remainingRequests: 0, resetAt: NOW + 60_000, now: NOW }, null),
    ).toBeNull();
  });
});
