/**
 * `/market` 페이지의 **서버 초기 데이터** (백로그 #8).
 *
 * 지금까지 마켓 목록은 브라우저가 마운트된 뒤 `/api/market/listings` 를 불러와야 보였다.
 * Firestore REST 조회가 2초 안팎이라 첫 화면에는 "불러오는 중…" 만 보였고,
 * 검색엔진 크롤러의 HTML 에는 목록이 아예 없었다.
 *
 * 여기서는 서버 컴포넌트가 공개 목록(공개 필드만)을 미리 읽어 첫 HTML 에 실어 보낸다.
 *  - 이미 있는 30초 프로세스 캐시(`listPublicListings`)를 그대로 쓰고, 인스턴스 간 데이터 캐시
 *    로더(`shared`)가 넘어오면 그쪽을 먼저 본다(v0.2.12, 백로그 #20).
 *  - `next.config.ts` 의 `/api` no-store 정책은 건드리지 않는다(API 응답 헤더 캐시 없음, 페이지 SSR 만).
 *  - 저장소 조회가 실패해도 페이지를 500 으로 깨뜨리지 않는다. `degraded: true` 로 알리고
 *    클라이언트가 한 번 더 시도한다.
 */
import type { DocStore } from "./doc-store";
import { listPublicListingsShared, type SharedListingsLoader } from "./market-shared";
import type { PublicListing } from "./market";

/** 클라이언트가 이 나이를 넘긴 초기 데이터는 낡았다고 보고 한 번 다시 읽는다. */
export const MARKET_CLIENT_STALE_MS = 30_000;

export interface MarketInitialData {
  /** 공개 필드만 담긴 목록(ownerId·authMode·키 봉투 없음). */
  listings: PublicListing[];
  /** 서버가 목록을 읽은 지 지난 시간(ms). 캐시에서 왔으면 그 나이다. */
  ageMs: number;
  cached: boolean;
  /** 인스턴스 간 공유 캐시에서 왔는지, 이 인스턴스 캐시로 폴백했는지. */
  source: "shared" | "process";
  /** 저장소 조회 실패로 빈 목록을 보낸 경우. */
  degraded: boolean;
}

/**
 * 서버 컴포넌트용 공개 목록 로더. **던지지 않는다.**
 * 실패하면 빈 목록 + `degraded: true` 를 돌려주어 페이지가 뜨게 한다.
 */
export async function loadPublicListingsForPage(
  options: { store?: DocStore; now?: number; ttlMs?: number; shared?: SharedListingsLoader | null } = {},
): Promise<MarketInitialData> {
  try {
    const result = await listPublicListingsShared(options);
    return {
      listings: result.listings,
      ageMs: Math.max(0, result.ageMs),
      cached: result.cached,
      source: result.source,
      degraded: false,
    };
  } catch {
    return { listings: [], ageMs: 0, cached: false, source: "process", degraded: true };
  }
}
