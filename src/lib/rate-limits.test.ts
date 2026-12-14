import { describe, expect, it } from "vitest";
import {
  EXHAUSTED_FALLBACK_MS,
  LIMITS_FRESH_MS,
  MAX_RATE_LIMIT_WAIT_MS,
  NEAR_LIMIT_RATIO_CAP,
  NEAR_LIMIT_REQUESTS,
  NEAR_LIMIT_TOKENS,
  describeLimits,
  limitVerdict,
  nearLimitRequestThreshold,
  parseCount,
  parseDurationMs,
  parseRateLimitHeaders,
  parseResetAt,
  parseRetryAfterMs,
  preemptiveCooldownUntil,
  retryWaitMs,
} from "@/src/lib/rate-limits";
import type { UpstreamLimits } from "@/src/lib/types";

const NOW = Date.UTC(2026, 10, 30, 1, 0, 0);

function limits(overrides: Partial<UpstreamLimits> = {}): UpstreamLimits {
  return {
    observedAt: NOW,
    remainingRequests: null,
    limitRequests: null,
    remainingTokens: null,
    limitTokens: null,
    retryAfterMs: null,
    resetAt: null,
    tokenResetAt: null,
    ...overrides,
  };
}

describe("parseDurationMs", () => {
  it("parses OpenAI style durations", () => {
    expect(parseDurationMs("20ms")).toBe(20);
    expect(parseDurationMs("1s")).toBe(1_000);
    expect(parseDurationMs("6m0s")).toBe(360_000);
    expect(parseDurationMs("1h2m3s")).toBe(3_723_000);
    expect(parseDurationMs("1.5s")).toBe(1_500);
    expect(parseDurationMs(" 2S ")).toBe(2_000);
  });

  it("treats a bare number as seconds", () => {
    expect(parseDurationMs("30")).toBe(30_000);
  });

  it("rejects malformed or nonsensical values", () => {
    expect(parseDurationMs("")).toBeNull();
    expect(parseDurationMs(undefined)).toBeNull();
    expect(parseDurationMs("soon")).toBeNull();
    expect(parseDurationMs("1s and more")).toBeNull();
    expect(parseDurationMs("s10")).toBeNull();
    expect(parseDurationMs("-5s")).toBeNull();
  });

  it("caps absurd values instead of trusting them", () => {
    expect(parseDurationMs("10d")).toBe(MAX_RATE_LIMIT_WAIT_MS);
    expect(parseDurationMs("999999999999")).toBe(MAX_RATE_LIMIT_WAIT_MS);
  });
});

describe("parseRetryAfterMs", () => {
  it("reads integer seconds", () => {
    expect(parseRetryAfterMs("30", NOW)).toBe(30_000);
    expect(parseRetryAfterMs("0", NOW)).toBe(0);
    expect(parseRetryAfterMs("1.5", NOW)).toBe(1_500);
  });

  it("reads an HTTP-date relative to now", () => {
    expect(parseRetryAfterMs(new Date(NOW + 45_000).toUTCString(), NOW)).toBe(45_000);
    expect(parseRetryAfterMs(new Date(NOW - 60_000).toUTCString(), NOW)).toBe(0);
  });

  it("ignores unparseable headers", () => {
    expect(parseRetryAfterMs("later", NOW)).toBeNull();
    expect(parseRetryAfterMs("", NOW)).toBeNull();
    expect(parseRetryAfterMs(null, NOW)).toBeNull();
  });

  it("never returns more than the wait ceiling", () => {
    expect(parseRetryAfterMs("999999", NOW)).toBe(MAX_RATE_LIMIT_WAIT_MS);
    expect(parseRetryAfterMs(new Date(NOW + MAX_RATE_LIMIT_WAIT_MS * 4).toUTCString(), NOW)).toBe(
      MAX_RATE_LIMIT_WAIT_MS,
    );
  });
});

describe("parseResetAt", () => {
  it("reads ISO-8601 timestamps (Anthropic style)", () => {
    const iso = new Date(NOW + 90_000).toISOString();
    expect(parseResetAt(iso, NOW)).toBe(NOW + 90_000);
  });

  it("reads delta seconds, epoch seconds and durations", () => {
    expect(parseResetAt("30", NOW)).toBe(NOW + 30_000);
    const epochSeconds = Math.floor((NOW + 120_000) / 1_000);
    expect(parseResetAt(String(epochSeconds), NOW)).toBe(epochSeconds * 1_000);
    expect(parseResetAt("1m30s", NOW)).toBe(NOW + 90_000);
  });

  it("floors past reset times to now and rejects junk", () => {
    expect(parseResetAt(new Date(NOW - 10_000).toISOString(), NOW)).toBe(NOW);
    expect(parseResetAt("whenever", NOW)).toBeNull();
    expect(parseResetAt("", NOW)).toBeNull();
  });

  it("caps far-future reset times", () => {
    const far = new Date(NOW + MAX_RATE_LIMIT_WAIT_MS * 3).toISOString();
    expect(parseResetAt(far, NOW)).toBe(NOW + MAX_RATE_LIMIT_WAIT_MS);
  });
});

describe("parseCount", () => {
  it("accepts non-negative integers only", () => {
    expect(parseCount("0")).toBe(0);
    expect(parseCount("12")).toBe(12);
    expect(parseCount(" 7 ")).toBe(7);
    expect(parseCount("1.5")).toBeNull();
    expect(parseCount("-1")).toBeNull();
    expect(parseCount("1e3")).toBeNull();
    expect(parseCount("abc")).toBeNull();
    expect(parseCount(undefined)).toBeNull();
  });
});

describe("parseRateLimitHeaders", () => {
  it("reads OpenAI style headers", () => {
    const parsed = parseRateLimitHeaders(
      {
        "x-ratelimit-limit-requests": "60",
        "x-ratelimit-remaining-requests": "12",
        "x-ratelimit-reset-requests": "6m0s",
        "x-ratelimit-limit-tokens": "20000",
        "x-ratelimit-remaining-tokens": "1800",
        "x-ratelimit-reset-tokens": "1s",
      },
      NOW,
    );

    expect(parsed).toEqual({
      observedAt: NOW,
      limitRequests: 60,
      remainingRequests: 12,
      resetAt: NOW + 360_000,
      limitTokens: 20_000,
      remainingTokens: 1_800,
      tokenResetAt: NOW + 1_000,
      retryAfterMs: null,
    });
  });

  it("reads Anthropic style headers with ISO resets", () => {
    const parsed = parseRateLimitHeaders(
      {
        "anthropic-ratelimit-requests-limit": "4000",
        "anthropic-ratelimit-requests-remaining": "2",
        "anthropic-ratelimit-requests-reset": new Date(NOW + 20_000).toISOString(),
        "anthropic-ratelimit-tokens-remaining": "500",
      },
      NOW,
    );

    expect(parsed?.remainingRequests).toBe(2);
    expect(parsed?.limitRequests).toBe(4_000);
    expect(parsed?.resetAt).toBe(NOW + 20_000);
    expect(parsed?.remainingTokens).toBe(500);
  });

  it("is case-insensitive and understands IETF draft names", () => {
    const parsed = parseRateLimitHeaders(
      {
        "RateLimit-Limit": "100",
        "RateLimit-Remaining": "0",
        "RateLimit-Reset": "15",
        "Retry-After": "15",
      },
      NOW,
    );

    expect(parsed?.limitRequests).toBe(100);
    expect(parsed?.remainingRequests).toBe(0);
    expect(parsed?.resetAt).toBe(NOW + 15_000);
    expect(parsed?.retryAfterMs).toBe(15_000);
  });

  it("returns a snapshot for retry-after alone", () => {
    const parsed = parseRateLimitHeaders({ "retry-after": "20" }, NOW);
    expect(parsed).not.toBeNull();
    expect(parsed?.retryAfterMs).toBe(20_000);
    expect(parsed?.remainingRequests).toBeNull();
  });

  it("returns null when there is nothing trustworthy to read", () => {
    expect(parseRateLimitHeaders({}, NOW)).toBeNull();
    expect(parseRateLimitHeaders(undefined, NOW)).toBeNull();
    expect(
      parseRateLimitHeaders(
        {
          "x-ratelimit-remaining-requests": "lots",
          "retry-after": "later",
          "x-ratelimit-reset-requests": "?",
        },
        NOW,
      ),
    ).toBeNull();
  });
});

describe("limitVerdict", () => {
  it("treats no snapshot as no restriction", () => {
    const verdict = limitVerdict(null, NOW);
    expect(verdict.exhausted).toBe(false);
    expect(verdict.nearLimit).toBe(false);
    expect(verdict.cooldownUntil).toBeNull();
  });

  it("flags remaining 0 until the reset time", () => {
    const verdict = limitVerdict(limits({ remainingRequests: 0, resetAt: NOW + 30_000 }), NOW);
    expect(verdict.exhausted).toBe(true);
    expect(verdict.cooldownUntil).toBe(NOW + 30_000);
  });

  it("stops flagging once the reset time has passed", () => {
    const verdict = limitVerdict(limits({ remainingRequests: 0, resetAt: NOW - 1 }), NOW);
    expect(verdict.exhausted).toBe(false);
    expect(verdict.remainingRequests).toBeNull();
  });

  it("uses a short fallback cooldown when reset is unknown", () => {
    const verdict = limitVerdict(limits({ remainingRequests: 0 }), NOW);
    expect(verdict.exhausted).toBe(true);
    expect(verdict.cooldownUntil).toBe(NOW + EXHAUSTED_FALLBACK_MS);
  });

  it("forgets a reset-less snapshot after the freshness window", () => {
    const stale = limits({ remainingRequests: 0, observedAt: NOW - LIMITS_FRESH_MS - 1 });
    expect(limitVerdict(stale, NOW).exhausted).toBe(false);
  });

  it("flags near-limit requests and tokens", () => {
    expect(limitVerdict(limits({ remainingRequests: 1 }), NOW).nearLimit).toBe(true);
    expect(limitVerdict(limits({ remainingRequests: 0 }), NOW).nearLimit).toBe(false);
    expect(limitVerdict(limits({ remainingTokens: NEAR_LIMIT_TOKENS }), NOW).nearLimit).toBe(true);
    expect(limitVerdict(limits({ remainingTokens: NEAR_LIMIT_TOKENS + 1 }), NOW).nearLimit).toBe(false);
    expect(limitVerdict(limits({ remainingRequests: 40 }), NOW).nearLimit).toBe(false);
  });

  it("한도 창을 알면 그 10%를 임박 기준으로 쓴다(Groq 무료 100 RPD → 잔여 10회)", () => {
    expect(nearLimitRequestThreshold(100)).toBe(10);
    expect(nearLimitRequestThreshold(1_000)).toBe(100);
    expect(nearLimitRequestThreshold(100_000)).toBe(NEAR_LIMIT_RATIO_CAP);
    expect(nearLimitRequestThreshold(null)).toBe(NEAR_LIMIT_REQUESTS);

    expect(limitVerdict(limits({ remainingRequests: 10, limitRequests: 100 }), NOW).nearLimit).toBe(true);
    expect(limitVerdict(limits({ remainingRequests: 11, limitRequests: 100 }), NOW).nearLimit).toBe(false);
    // 한도를 모르는 응답은 종전대로 1회 이하만 임박이다.
    expect(limitVerdict(limits({ remainingRequests: 10 }), NOW).nearLimit).toBe(false);
  });

  it("treats exhausted tokens as exhausted, but respects the token reset", () => {
    expect(limitVerdict(limits({ remainingTokens: 0, tokenResetAt: NOW + 5_000 }), NOW)).toMatchObject({
      exhausted: true,
      cooldownUntil: NOW + 5_000,
    });
    expect(limitVerdict(limits({ remainingTokens: 0, tokenResetAt: NOW - 1 }), NOW).exhausted).toBe(false);
  });

  it("treats the reset instant as a refreshed window", () => {
    expect(limitVerdict(limits({ remainingRequests: 0, resetAt: NOW }), NOW).exhausted).toBe(false);
  });

  it("keeps a fallback cooldown strictly in the future", () => {
    const verdict = limitVerdict(limits({ remainingRequests: 0 }), NOW);
    expect(verdict.exhausted).toBe(true);
    expect(verdict.cooldownUntil).toBeGreaterThan(NOW);
  });
});

describe("wait helpers", () => {
  it("prefers the longer of retry-after and reset", () => {
    expect(retryWaitMs(limits({ retryAfterMs: 20_000, remainingRequests: 0, resetAt: NOW + 5_000 }), NOW)).toBe(
      20_000,
    );
    expect(retryWaitMs(limits({ retryAfterMs: 20_000, remainingRequests: 0, resetAt: NOW + 60_000 }), NOW)).toBe(
      60_000,
    );
    expect(retryWaitMs(limits({ resetAt: NOW + 12_000 }), NOW)).toBe(12_000);
    expect(retryWaitMs(limits({ resetAt: NOW - 1 }), NOW)).toBe(0);
    expect(retryWaitMs(null, NOW)).toBe(0);
  });

  it("offers a preemptive cooldown only when exhausted", () => {
    expect(preemptiveCooldownUntil(limits({ remainingRequests: 0, resetAt: NOW + 9_000 }), NOW)).toBe(
      NOW + 9_000,
    );
    expect(preemptiveCooldownUntil(limits({ remainingRequests: 5 }), NOW)).toBeNull();
    expect(preemptiveCooldownUntil(null, NOW)).toBeNull();
  });

  it("describes a snapshot for the UI", () => {
    const text = describeLimits(
      limits({ remainingRequests: 12, remainingTokens: 18_000, resetAt: NOW + 30_000 }),
      NOW,
    );
    expect(text).toContain("요청 12");
    expect(text).toContain("30초 후 리셋");
    expect(describeLimits(null, NOW)).toBeNull();
  });
});
