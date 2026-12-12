/**
 * 공개 마켓 목록을 **Next 데이터 캐시**(`unstable_cache`)에 올려 인스턴스 간에 공유한다 (백로그 #20).
 *
 * - 같은 배포·지역의 서버리스 인스턴스가 같은 캐시 키를 보므로, 한 인스턴스가 읽은 목록을
 *   다른 인스턴스도 그대로 쓴다(새 인스턴스가 매번 Firestore REST 2초를 기다리지 않는다).
 * - 수명은 30초(`MARKET_SHARED_REVALIDATE_S`). 프로세스 캐시와 같은 기준이다.
 * - 마켓 등록·중지·삭제는 `market.ts` 의 `invalidatePublicListings()` 가 프로세스 캐시를 비우고,
 *   여기서 등록한 무효화 훅을 통해 `revalidateTag(MARKET_LISTINGS_TAG, "max")` 로 공유 캐시까지 비운다.
 * - `/api` 응답의 `Cache-Control: no-store` 정책은 그대로다(서버 내부 캐시일 뿐 응답 헤더로 나가지 않는다).
 * - 데이터 캐시를 쓸 수 없는 환경(테스트·요청 밖)에서는 `market-shared.ts` 가 프로세스 캐시로 폴백한다.
 */
import { revalidateTag, unstable_cache } from "next/cache";
import { listListings, publicListing, registerPublicListingsInvalidator } from "./market";
import {
  listPublicListingsShared,
  MARKET_LISTINGS_TAG,
  MARKET_SHARED_REVALIDATE_S,
  type ListingsSnapshot,
  type SharedListingsLoader,
  type SharedListingsResult,
} from "./market-shared";

/** 데이터 캐시 키는 버전을 붙여 둔다(스냅샷 형태가 바뀌면 키도 바꾼다). */
const CACHE_KEY = ["market-public-listings", "v1"] as const;

/**
 * 저장소에서 공개 목록을 읽어 스냅샷으로 만든다.
 * `at` 은 이 함수가 실제로 실행된 시각이다 — 캐시에서 꺼낸 값은 `at` 이 그대로 남아
 * 어느 인스턴스가 보더라도 "몇 초 지난 목록인지"가 정확하다.
 */
const readSnapshot = unstable_cache(
  async (): Promise<ListingsSnapshot> => ({
    at: Date.now(),
    listings: (await listListings()).map(publicListing),
  }),
  [...CACHE_KEY],
  { tags: [MARKET_LISTINGS_TAG], revalidate: MARKET_SHARED_REVALIDATE_S },
);

/** 마켓 목록이 바뀌면 공유 캐시 태그를 무효화한다(등록·중지·삭제 시 `market.ts` 가 호출). */
registerPublicListingsInvalidator(() => {
  revalidateTag(MARKET_LISTINGS_TAG, "max");
});

/** 인스턴스 간 캐시 로더. `/market` 페이지·목록 API 가 이 함수를 넘긴다. */
export const sharedListingsLoader: SharedListingsLoader = () => readSnapshot();

export interface MarketListingsOptions {
  /** `?fresh=1` — 공유 캐시를 건너뛰고 저장소에서 바로 읽는다. */
  fresh?: boolean;
  now?: number;
}

/** 공유 캐시 → 프로세스 캐시 → 저장소 순으로 공개 목록을 읽는다(폴백 포함). */
export function listPublicListingsCached(options: MarketListingsOptions = {}): Promise<SharedListingsResult> {
  return listPublicListingsShared({
    shared: sharedListingsLoader,
    fresh: options.fresh,
    now: options.now,
  });
}
