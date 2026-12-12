/**
 * 공개 마켓 목록의 **인스턴스 간 공유 캐시** (백로그 #20).
 *
 * 왜 필요한가
 *  - v0.2.3 부터 공개 목록은 프로세스(서버리스 인스턴스) 메모리에 30초 캐시된다.
 *    인스턴스가 여러 개 뜨면 같은 시각에도 서로 다른 목록을 줄 수 있고, 새 인스턴스는
 *    매번 Firestore REST(2초 안팎)를 다시 읽는다.
 *  - Vercel 의 Data Cache(`unstable_cache`)는 같은 배포·지역의 인스턴스가 함께 쓴다.
 *    그래서 "목록을 읽는 함수"만 데이터 캐시에 올리면 인스턴스 간에 결과가 공유된다.
 *
 * 이 파일은 Next 에 의존하지 않는 **순수 로직**만 담는다(테스트에서 가짜 로더를 넣어 검증).
 * 실제 Next 데이터 캐시 연결은 `market-data-cache.ts` 가 맡는다.
 *
 * 안전 원칙
 *  - 스냅샷에는 **공개 필드만** 담고, 읽을 때도 허용 목록으로 다시 한 번 걸러 낸다
 *    (데이터 캐시에 남은 내부 메타가 응답으로 새지 않게 — 방어 두 겹).
 *  - 공유 캐시가 없거나(개발·테스트) 실패하면 종전 프로세스 캐시로 조용히 폴백한다.
 *    사용자 화면은 어느 쪽이든 목록을 받는다.
 *  - `/api` 의 `Cache-Control: no-store` 정책과는 무관하다. 여기 캐시는 **서버 내부** 것이고
 *    HTTP 응답 헤더로 내보내지 않는다.
 */
import type { DocStore } from "./doc-store";
import {
  listPublicListings,
  PUBLIC_LISTINGS_TTL_MS,
  type PublicListing,
  type PublicListingsResult,
} from "./market";

/** 데이터 캐시 태그. 등록·중지·삭제 시 이 태그를 무효화한다. */
export const MARKET_LISTINGS_TAG = "market-public-listings";
/** 데이터 캐시 수명(초). 프로세스 캐시 TTL 과 같게 두어 두 계층이 같은 기준을 쓴다. */
export const MARKET_SHARED_REVALIDATE_S = Math.round(PUBLIC_LISTINGS_TTL_MS / 1000);

/** 데이터 캐시에 담기는 스냅샷. `at` 은 **저장소를 실제로 읽은 시각**이라 인스턴스가 달라도 나이를 정직하게 알 수 있다. */
export interface ListingsSnapshot {
  at: number;
  listings: PublicListing[];
}

export type SharedListingsLoader = () => Promise<ListingsSnapshot>;

export interface SharedListingsResult extends PublicListingsResult {
  /** shared = 인스턴스 간 데이터 캐시, process = 이 인스턴스 메모리(폴백). */
  source: "shared" | "process";
}

export interface SharedListingsOptions {
  /** 인스턴스 간 캐시 로더. 없으면(개발·테스트) 프로세스 캐시만 쓴다. */
  shared?: SharedListingsLoader | null;
  store?: DocStore;
  now?: number;
  ttlMs?: number;
  /** 캐시를 건너뛰고 저장소에서 바로 읽는다(`?fresh=1`). */
  fresh?: boolean;
  /** 공유 캐시 실패를 관측하고 싶을 때(테스트·로그). 던지지 않는다. */
  onSharedError?: (error: unknown) => void;
}

/** 공개 응답에 실어도 되는 필드. `publicListing()` 과 같은 목록을 유지한다. */
const PUBLIC_LISTING_KEYS = [
  "id",
  "ownerLabel",
  "name",
  "description",
  "category",
  "endpointUrl",
  "method",
  "creditsPerCall",
  "creditValueKrw",
  "freeDailyLimit",
  "callCount",
  "docsUrl",
  "supportUrl",
  "payoutUrl",
  "status",
  "createdAt",
  "updatedAt",
] as const;

/**
 * 캐시에서 읽은 값을 공개 필드만 남겨 다시 만든다.
 * 필수 필드(id·name·endpointUrl·category)가 없으면 그 항목은 버린다.
 */
export function sanitizePublicListing(value: unknown): PublicListing | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    typeof record.name !== "string" ||
    typeof record.endpointUrl !== "string" ||
    typeof record.category !== "string"
  ) {
    return null;
  }
  const clean: Record<string, unknown> = {};
  for (const key of PUBLIC_LISTING_KEYS) {
    if (key in record) clean[key] = record[key];
  }
  return clean as unknown as PublicListing;
}

/** 스냅샷 형식 검사 — 공개 필드만 남겨 돌려준다. 쓸 수 없으면 null. */
export function readListingsSnapshot(value: unknown): ListingsSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const at = record.at;
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  if (!Array.isArray(record.listings)) return null;
  const listings = record.listings
    .map(sanitizePublicListing)
    .filter((listing): listing is PublicListing => listing !== null);
  return { at, listings };
}

/** 캐시 나이. 시계가 어긋나 미래 값이 오면 0 으로 둔다(음수 나이를 화면에 내보내지 않는다). */
export function snapshotAgeMs(at: number, now: number): number {
  if (!Number.isFinite(at) || !Number.isFinite(now)) return 0;
  return Math.max(0, now - at);
}

/**
 * 공개 목록을 읽는다 — 공유 캐시를 먼저 보고, 없거나 실패하면 프로세스 캐시로 폴백한다.
 * **던지지 않는다**(폴백까지 실패하면 호출자에게 그대로 던진다 — 페이지 로더가 받아 degraded 로 바꾼다).
 */
export async function listPublicListingsShared(
  options: SharedListingsOptions = {},
): Promise<SharedListingsResult> {
  const now = options.now ?? Date.now();
  const shared = options.fresh ? null : options.shared ?? null;

  if (shared) {
    try {
      const snapshot = readListingsSnapshot(await shared());
      if (snapshot) {
        const ageMs = snapshotAgeMs(snapshot.at, now);
        return { listings: snapshot.listings, cached: ageMs > 0, ageMs, source: "shared" };
      }
      options.onSharedError?.(new Error("shared_listings_snapshot_invalid"));
    } catch (error) {
      // 데이터 캐시가 없거나(요청 밖) 저장소가 막혀도 화면은 목록을 받아야 한다 → 프로세스 캐시로.
      options.onSharedError?.(error);
    }
  }

  const fallback = await listPublicListings({
    store: options.store,
    now,
    // `fresh` 는 두 캐시를 모두 건너뛴다(글 쓴 직후 자기 변경 확인용).
    ttlMs: options.fresh ? 0 : options.ttlMs,
  });
  return { ...fallback, source: "process" };
}
