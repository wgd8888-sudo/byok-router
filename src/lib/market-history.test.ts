import { describe, expect, it } from "vitest";
import {
  clampCallHistoryView,
  isCallHistoryEntry,
  MARKET_CALL_HISTORY_DEFAULT_VIEW,
  MARKET_CALL_HISTORY_MAX_VIEW,
  MARKET_CALL_HISTORY_PATH_MAX,
  normalizeCallHistoryEntry,
  type MarketCallHistoryEntry,
} from "./market-history";

function baseEntry(overrides: Partial<MarketCallHistoryEntry> = {}): MarketCallHistoryEntry {
  return {
    listingId: "lst_abcdef12",
    listingName: "우리 날씨 API",
    method: "GET",
    path: "/today",
    status: 200,
    usedFree: true,
    creditsCharged: 0,
    calledAt: Date.UTC(2026, 11, 4, 1, 30, 0),
    ...overrides,
  };
}

describe("call history view limit", () => {
  it("기본값·1~50 범위로 다듬는다", () => {
    expect(clampCallHistoryView(undefined)).toBe(MARKET_CALL_HISTORY_DEFAULT_VIEW);
    expect(clampCallHistoryView("")).toBe(MARKET_CALL_HISTORY_DEFAULT_VIEW);
    expect(clampCallHistoryView("abc")).toBe(MARKET_CALL_HISTORY_DEFAULT_VIEW);
    expect(clampCallHistoryView(0)).toBe(1);
    expect(clampCallHistoryView(-5)).toBe(1);
    expect(clampCallHistoryView("7.4")).toBe(7);
    expect(clampCallHistoryView(999)).toBe(MARKET_CALL_HISTORY_MAX_VIEW);
  });
});

describe("normalize call history entry", () => {
  it("경로 길이를 자르고 제어문자를 지운다", () => {
    const entry = normalizeCallHistoryEntry(baseEntry({ path: `/a\n${"b".repeat(MARKET_CALL_HISTORY_PATH_MAX + 20)}` }));
    expect(entry.path).not.toContain("\n");
    expect(entry.path).toHaveLength(MARKET_CALL_HISTORY_PATH_MAX);
  });

  it("상태·크레딧·시각을 안전한 범위로 다듬는다", () => {
    const entry = normalizeCallHistoryEntry(
      baseEntry({ status: 9_999, creditsCharged: -3, calledAt: Number.NaN }),
    );
    expect(entry.status).toBe(599);
    expect(entry.creditsCharged).toBe(0);
    expect(entry.calledAt).toBe(0);
  });

  it("알 수 없는 메서드·무료 여부는 보수적으로 처리한다", () => {
    const entry = normalizeCallHistoryEntry(
      baseEntry({ method: "DELETE" as unknown as "GET", usedFree: "yes" as unknown as boolean }),
    );
    expect(entry.method).toBe("GET");
    expect(entry.usedFree).toBe(false);
  });
});

describe("isCallHistoryEntry", () => {
  it("우리가 쓴 형태만 통과시킨다", () => {
    expect(isCallHistoryEntry(baseEntry())).toBe(true);
    expect(isCallHistoryEntry(null)).toBe(false);
    expect(isCallHistoryEntry({ ...baseEntry(), status: "200" })).toBe(false);
    expect(isCallHistoryEntry({ ...baseEntry(), body: { secret: "x" } })).toBe(true); // 추가 필드는 무시한다.
    expect(isCallHistoryEntry({ listingId: "lst_abcdef12" })).toBe(false);
  });
});
