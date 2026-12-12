import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryDocStore, type DocStore } from "./doc-store";
import {
  createListing,
  deleteListing,
  invalidatePublicListings,
  PUBLIC_LISTINGS_TTL_MS,
  registerPublicListingsInvalidator,
  resetPublicListingsInvalidatorForTests,
  setListingStatus,
  type CreateListingInput,
  type MarketListing,
} from "./market";
import {
  readListingsSnapshot,
  listPublicListingsShared,
  MARKET_LISTINGS_TAG,
  MARKET_SHARED_REVALIDATE_S,
  sanitizePublicListing,
  snapshotAgeMs,
} from "./market-shared";
import { loadPublicListingsForPage } from "./market-page";

class CountingStore extends MemoryDocStore {
  listCalls = 0;
  override async list(collection: string, limit?: number) {
    this.listCalls += 1;
    return super.list(collection, limit);
  }
}

function input(overrides: Partial<CreateListingInput> = {}): CreateListingInput {
  return {
    ownerId: "u_alice",
    ownerLabel: "앨리스",
    name: "날씨 API",
    description: "동네 날씨를 돌려줍니다",
    category: "public-data",
    endpointUrl: "https://api.example.com/weather",
    ...overrides,
  };
}

async function seed(store: DocStore): Promise<MarketListing> {
  const created = await createListing(input(), { store });
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("seed failed");
  return created.listing;
}

afterEach(() => {
  invalidatePublicListings();
  resetPublicListingsInvalidatorForTests();
});

describe("market-shared — 인스턴스 간 공개 목록 캐시(백로그 #20)", () => {
  it("태그·수명은 프로세스 캐시와 같은 기준(30초)을 쓴다", () => {
    expect(MARKET_LISTINGS_TAG).toBe("market-public-listings");
    expect(MARKET_SHARED_REVALIDATE_S).toBe(PUBLIC_LISTINGS_TTL_MS / 1000);
    expect(MARKET_SHARED_REVALIDATE_S).toBe(30);
  });

  it("공유 스냅샷을 쓰면 저장소를 다시 읽지 않고 나이·출처를 돌려준다", async () => {
    const store = new CountingStore();
    const listing = await seed(store);

    const shared = async () => ({ at: 10_000, listings: [Object.assign({}, listing)] });
    const result = await listPublicListingsShared({ store, now: 13_500, shared });

    expect(store.listCalls).toBe(0); // 저장소를 건드리지 않았다
    expect(result).toMatchObject({ source: "shared", cached: true, ageMs: 3_500 });
    expect(result.listings).toHaveLength(1);
    expect(result.listings[0].name).toBe("날씨 API");
  });

  it("공유 스냅샷에 남은 내부 메타는 잘라낸다(방어 두 겹)", async () => {
    const store = new MemoryDocStore();
    const listing = await seed(store);
    const leaked = {
      ...listing,
      ownerId: "u_alice",
      authMode: "bearer",
      headerName: "x-api-key",
      queryParam: "key",
      keyEnvelope: { ciphertext: "secret" },
      apiKey: "sk-live-should-not-leak",
    };

    const result = await listPublicListingsShared({
      store,
      now: 1_000,
      shared: async () => ({ at: 1_000, listings: [leaked] }),
    });

    const serialized = JSON.stringify(result.listings);
    for (const forbidden of ["ownerId", "u_alice", "authMode", "headerName", "queryParam", "keyEnvelope", "apiKey", "sk-live"]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(result.listings[0]).toMatchObject({ name: "날씨 API", category: "public-data" });
  });

  it("공유 로더가 던지면 프로세스 캐시로 폴백하고 오류를 알린다", async () => {
    const store = new CountingStore();
    await seed(store);
    const onSharedError = vi.fn();

    const result = await listPublicListingsShared({
      store,
      now: 5_000,
      shared: async () => {
        throw new Error("incrementalCache missing");
      },
      onSharedError,
    });

    expect(result).toMatchObject({ source: "process", cached: false, ageMs: 0 });
    expect(result.listings).toHaveLength(1);
    expect(store.listCalls).toBe(1);
    expect(onSharedError).toHaveBeenCalledTimes(1);
  });

  it("형식이 어긋난 스냅샷(at 없음·목록 아님·at 0)은 버리고 폴백한다", async () => {
    const store = new CountingStore();
    await seed(store);

    for (const broken of [
      { listings: [] },
      { at: 1_000, listings: "not-an-array" },
      { at: 0, listings: [] },
      null,
    ]) {
      invalidatePublicListings(); // 프로세스 캐시가 남아 있으면 폴백 여부를 구분할 수 없다
      const onSharedError = vi.fn();
      const result = await listPublicListingsShared({
        store,
        now: 2_000,
        shared: async () => broken as never,
        onSharedError,
      });
      expect(result.source).toBe("process");
      expect(onSharedError).toHaveBeenCalledTimes(1);
    }
    expect(store.listCalls).toBe(4);
  });

  it("필수 필드가 없는 항목은 스냅샷에서 버린다", async () => {
    const store = new MemoryDocStore();
    const listing = await seed(store);

    const result = await listPublicListingsShared({
      store,
      now: 1_000,
      shared: async () => ({
        at: 1_000,
        listings: [Object.assign({}, listing), { name: "주소 없음" }, { id: "x", endpointUrl: "https://x.dev" }] as never,
      }),
    });

    expect(result.listings).toHaveLength(1);
    expect(result.listings[0].id).toBe(listing.id);
  });

  it("fresh 면 공유 캐시를 건너뛰고 저장소에서 바로 읽는다", async () => {
    const store = new CountingStore();
    await seed(store);
    const shared = vi.fn(async () => ({ at: 1_000, listings: [] }));

    // 프로세스 캐시를 먼저 데운 뒤에도 fresh 는 그 캐시를 건너뛰고 저장소를 읽는다.
    await listPublicListingsShared({ store, now: 1_000 });
    const result = await listPublicListingsShared({ store, now: 2_000, shared, fresh: true });

    expect(shared).not.toHaveBeenCalled();
    expect(result).toMatchObject({ source: "process", cached: false, ageMs: 0 });
    expect(store.listCalls).toBe(2);
  });

  it("공유 캐시가 없으면(개발·테스트) 프로세스 캐시만 쓴다", async () => {
    const store = new CountingStore();
    await seed(store);

    const first = await listPublicListingsShared({ store, now: 1_000 });
    const second = await listPublicListingsShared({ store, now: 11_000 });

    expect(first).toMatchObject({ source: "process", cached: false, ageMs: 0 });
    expect(second).toMatchObject({ source: "process", cached: true, ageMs: 10_000 });
    expect(store.listCalls).toBe(1);
  });

  it("미래 시각(시계 어긋남)은 나이 0으로 본다", async () => {
    expect(snapshotAgeMs(5_000, 1_000)).toBe(0);
    expect(snapshotAgeMs(Number.NaN, 1_000)).toBe(0);
    expect(snapshotAgeMs(1_000, 4_000)).toBe(3_000);

    const store = new MemoryDocStore();
    await seed(store);
    const result = await listPublicListingsShared({
      store,
      now: 1_000,
      shared: async () => ({ at: 9_000, listings: [] }),
    });
    expect(result).toMatchObject({ source: "shared", ageMs: 0, cached: false });
  });

  it("스냅샷 읽기는 공개 필드만 남긴다(소유자 내부 메타 제거)", () => {
    const snapshot = readListingsSnapshot({
      at: 1_000,
      listings: [
        {
          id: "lst_1",
          name: "목록",
          endpointUrl: "https://api.example.com",
          category: "custom",
          ownerId: "u_secret",
          status: "active",
        },
      ],
    });

    expect(snapshot).not.toBeNull();
    expect(Object.keys(snapshot!.listings[0]).sort()).toEqual(
      ["category", "endpointUrl", "id", "name", "status"].sort(),
    );
    expect(sanitizePublicListing({ id: "x" })).toBeNull();
  });

  it("등록·중지·삭제가 등록된 무효화 훅을 부른다(인스턴스 간 캐시까지 비운다)", async () => {
    const store = new MemoryDocStore();
    const invalidator = vi.fn();
    registerPublicListingsInvalidator(invalidator);

    const listing = await seed(store);
    await setListingStatus("u_alice", listing.id, "paused", store);
    await deleteListing("u_alice", listing.id, store);

    expect(invalidator).toHaveBeenCalledTimes(3);
  });

  it("무효화 훅이 던져도 목록 쓰기는 성공한다", async () => {
    const store = new MemoryDocStore();
    registerPublicListingsInvalidator(() => {
      throw new Error("outside request context");
    });

    const created = await createListing(input(), { store });

    expect(created.ok).toBe(true);
  });

  it("무효화 훅의 비동기 거부도 흡수한다", async () => {
    const store = new MemoryDocStore();
    registerPublicListingsInvalidator(() => Promise.reject(new Error("async failure")));

    const created = await createListing(input(), { store });

    expect(created.ok).toBe(true);
  });
});

describe("loadPublicListingsForPage — 공유 캐시 연결(백로그 #20)", () => {
  it("공유 스냅샷을 서버 초기 데이터로 쓰고 source 를 싣는다", async () => {
    const store = new MemoryDocStore();
    const listing = await seed(store);

    const initial = await loadPublicListingsForPage({
      store,
      now: 20_000,
      shared: async () => ({ at: 15_000, listings: [Object.assign({}, listing)] }),
    });

    expect(initial).toMatchObject({ source: "shared", cached: true, ageMs: 5_000, degraded: false });
    expect(initial.listings).toHaveLength(1);
    expect(JSON.stringify(initial.listings)).not.toContain("ownerId");
  });

  it("공유 캐시도 저장소도 실패하면 degraded 로 빈 목록을 준다", async () => {
    const failing: DocStore = {
      kind: "memory",
      get: async () => null,
      put: async () => undefined,
      patch: async () => ({}),
      delete: async () => false,
      list: async () => {
        throw new Error("store down");
      },
      atomicIncrement: async () => {
        throw new Error("store down");
      },
    };

    const initial = await loadPublicListingsForPage({
      store: failing,
      now: 1_000,
      shared: async () => {
        throw new Error("cache down");
      },
    });

    expect(initial).toMatchObject({ source: "process", listings: [], degraded: true, ageMs: 0 });
  });
});
