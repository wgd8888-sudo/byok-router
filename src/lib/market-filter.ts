/**
 * 마켓 공개 목록의 화면 필터·정렬.
 *
 * 서버 요청 없이 이미 받은 목록을 즉시 거르기 위한 순수 함수라, UI 와 테스트가 같은 규칙을 쓴다.
 *  - 범주: 전체 또는 5개 범주 중 하나
 *  - 무료 호출: 하루 무료 호출 수가 1회 이상인 항목만
 *  - 정렬: 최신(`createdAt`), 인기(`callCount`), 이름(한국어 사전순)
 */
import type { ApiCategory } from "./types";

export type MarketSort = "newest" | "popular" | "name";

export interface MarketFilter {
  category: ApiCategory | "all";
  freeOnly: boolean;
  sort: MarketSort;
}

export const DEFAULT_MARKET_FILTER: MarketFilter = {
  category: "all",
  freeOnly: false,
  sort: "newest",
};

export interface FilterableListing {
  id: string;
  name: string;
  category: ApiCategory;
  freeDailyLimit: number;
  callCount: number;
  createdAt: number;
}

/** 필터·정렬된 새 배열을 돌려준다(입력은 바꾸지 않는다). */
export function filterAndSortListings<T extends FilterableListing>(
  listings: readonly T[],
  filter: MarketFilter,
): T[] {
  const visible = listings.filter((listing) => {
    if (filter.category !== "all" && listing.category !== filter.category) return false;
    if (filter.freeOnly && !(listing.freeDailyLimit > 0)) return false;
    return true;
  });

  return [...visible].sort((a, b) => {
    switch (filter.sort) {
      case "name":
        return a.name.localeCompare(b.name, "ko") || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
      case "popular":
        return b.callCount - a.callCount || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
      default:
        return b.createdAt - a.createdAt || a.name.localeCompare(b.name, "ko") || a.id.localeCompare(b.id);
    }
  });
}

/** 범주 칩에 표시할 항목 수(무료 여부 필터는 적용하지 않은 전체 기준과, 적용한 기준 둘 다). */
export function countByCategory<T extends Pick<FilterableListing, "category">>(
  listings: readonly T[],
): Record<ApiCategory | "all", number> {
  const counts: Record<ApiCategory | "all", number> = {
    all: listings.length,
    ai: 0,
    maps: 0,
    "public-data": 0,
    search: 0,
    custom: 0,
  };
  for (const listing of listings) counts[listing.category] += 1;
  return counts;
}
