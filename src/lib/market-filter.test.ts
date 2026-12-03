import { describe, expect, it } from "vitest";
import {
  countByCategory,
  DEFAULT_MARKET_FILTER,
  filterAndSortListings,
  type FilterableListing,
  type MarketFilter,
} from "./market-filter";

function listing(overrides: Partial<FilterableListing> = {}): FilterableListing {
  return {
    id: overrides.id ?? "lst_1",
    name: "기본 API",
    category: "ai",
    freeDailyLimit: 20,
    callCount: 0,
    createdAt: 1_000,
    ...overrides,
  };
}

const FILTER: MarketFilter = { ...DEFAULT_MARKET_FILTER };

describe("market filter", () => {
  it("기본은 전체를 최신순으로 보여 준다", () => {
    const items = [
      listing({ id: "a", name: "오래된", createdAt: 1 }),
      listing({ id: "b", name: "새것", createdAt: 3 }),
      listing({ id: "c", name: "중간", createdAt: 2 }),
    ];
    expect(filterAndSortListings(items, FILTER).map((item) => item.id)).toEqual(["b", "c", "a"]);
  });

  it("범주로 거른다", () => {
    const items = [
      listing({ id: "ai", category: "ai" }),
      listing({ id: "map", category: "maps" }),
      listing({ id: "gov", category: "public-data" }),
    ];
    expect(filterAndSortListings(items, { ...FILTER, category: "maps" }).map((item) => item.id)).toEqual(["map"]);
    expect(filterAndSortListings(items, { ...FILTER, category: "all" })).toHaveLength(3);
  });

  it("무료 호출이 없는 API 는 '무료 호출만'에서 빠진다", () => {
    const items = [
      listing({ id: "free", freeDailyLimit: 5 }),
      listing({ id: "zero", freeDailyLimit: 0 }),
    ];
    expect(filterAndSortListings(items, { ...FILTER, freeOnly: true }).map((item) => item.id)).toEqual(["free"]);
  });

  it("인기순은 호출 수 내림차순, 같으면 최신순", () => {
    const items = [
      listing({ id: "old-many", callCount: 10, createdAt: 1 }),
      listing({ id: "new-many", callCount: 10, createdAt: 9 }),
      listing({ id: "few", callCount: 2, createdAt: 99 }),
    ];
    expect(filterAndSortListings(items, { ...FILTER, sort: "popular" }).map((item) => item.id)).toEqual([
      "new-many",
      "old-many",
      "few",
    ]);
  });

  it("이름순은 한국어 사전순이다", () => {
    const items = [
      listing({ id: "c", name: "다람쥐 API" }),
      listing({ id: "a", name: "가나다 API" }),
      listing({ id: "b", name: "나비 API" }),
    ];
    expect(filterAndSortListings(items, { ...FILTER, sort: "name" }).map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  it("필터 조합(범주 + 무료 + 정렬)을 함께 적용한다", () => {
    const items = [
      listing({ id: "ai-free", category: "ai", freeDailyLimit: 3, callCount: 1 }),
      listing({ id: "ai-paid", category: "ai", freeDailyLimit: 0, callCount: 9 }),
      listing({ id: "map-free", category: "maps", freeDailyLimit: 3, callCount: 5 }),
    ];
    const result = filterAndSortListings(items, { category: "ai", freeOnly: true, sort: "popular" });
    expect(result.map((item) => item.id)).toEqual(["ai-free"]);
  });

  it("입력 배열은 바꾸지 않는다", () => {
    const items = [listing({ id: "a", createdAt: 1 }), listing({ id: "b", createdAt: 2 })];
    const copy = [...items];
    filterAndSortListings(items, { ...FILTER, sort: "name" });
    expect(items).toEqual(copy);
  });

  it("범주별 개수를 센다", () => {
    const counts = countByCategory([
      listing({ category: "ai" }),
      listing({ category: "ai" }),
      listing({ category: "maps" }),
      listing({ category: "custom" }),
    ]);
    expect(counts).toEqual({ all: 4, ai: 2, maps: 1, "public-data": 0, search: 0, custom: 1 });
  });
});
