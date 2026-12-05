import { beforeEach, describe, expect, it } from "vitest";
import { resolveMasterKey } from "./crypto";
import { MemoryDocStore, type DocStore } from "./doc-store";
import {
  buildMarketUrl,
  clearMarketCallHistory,
  createListing,
  deleteListing,
  estimateRevenueKrw,
  getListing,
  listMarketCallHistory,
  listListings,
  listListingsByOwner,
  listPublicListings,
  invalidatePublicListings,
  listingSecret,
  listingStats,
  MARKET_CALL_HISTORY,
  publicListing,
  recordMarketCall,
  recordMarketCallHistory,
  setListingStatus,
  type MarketListing,
} from "./market";
import { MARKET_CALL_HISTORY_LIMIT, type MarketCallHistoryEntry } from "./market-history";

const NOW = Date.UTC(2026, 10, 30, 3, 0, 0);
const KEK = resolveMasterKey({ BYOK_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as unknown as NodeJS.ProcessEnv);
let store: MemoryDocStore;

beforeEach(() => {
  store = new MemoryDocStore();
});

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: "u_owner",
    ownerLabel: "호영",
    name: "우리 회사 날씨 API",
    description: "동네 날씨를 돌려줍니다",
    category: "public-data" as const,
    endpointUrl: "https://api.example.com/weather",
    creditsPerCall: 2,
    creditValueKrw: 10,
    freeDailyLimit: 2,
    ...overrides,
  };
}

describe("market listings", () => {
  it("합법적인 https 엔드포인트를 등록한다", async () => {
    const result = await createListing(baseInput(), { store, kek: KEK, now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.listing).toMatchObject({
      name: "우리 회사 날씨 API",
      endpointUrl: "https://api.example.com/weather",
      status: "active",
      creditsPerCall: 2,
    });
  });

  it("이름이 너무 짧으면 거부한다", async () => {
    const result = await createListing(baseInput({ name: "a" }), { store, kek: KEK, now: NOW });
    expect(result).toMatchObject({ ok: false, field: "name" });
  });

  it("http 엔드포인트는 거부한다", async () => {
    const result = await createListing(baseInput({ endpointUrl: "http://api.example.com/w" }), {
      store,
      kek: KEK,
      now: NOW,
    });
    expect(result.ok).toBe(false);
  });

  it("사설 호스트는 거부한다", async () => {
    const result = await createListing(baseInput({ endpointUrl: "https://localhost:8443/x" }), {
      store,
      kek: KEK,
      now: NOW,
    });
    expect(result.ok).toBe(false);
  });

  it("목록에는 공개된 것만 나온다", async () => {
    const created = await createListing(baseInput(), { store, kek: KEK, now: NOW });
    if (!created.ok) throw new Error("listing failed");
    await setListingStatus("u_owner", created.listing.id, "paused", store, NOW);
    expect(await listListings({ store })).toHaveLength(0);
    expect(await listListings({ store, includePaused: true })).toHaveLength(1);
  });

  it("남의 목록은 상태를 바꿀 수 없다", async () => {
    const created = await createListing(baseInput(), { store, kek: KEK, now: NOW });
    if (!created.ok) throw new Error("listing failed");
    expect(await setListingStatus("u_other", created.listing.id, "paused", store, NOW)).toBeNull();
    expect(await deleteListing("u_other", created.listing.id, store)).toBe(false);
  });

  it("소유자별 목록과 삭제가 동작한다", async () => {
    const created = await createListing(baseInput(), { store, kek: KEK, now: NOW });
    if (!created.ok) throw new Error("listing failed");
    expect(await listListingsByOwner("u_owner", store)).toHaveLength(1);
    expect(await listListingsByOwner("u_other", store)).toHaveLength(0);
    expect(await deleteListing("u_owner", created.listing.id, store)).toBe(true);
    expect(await getListing(created.listing.id, store)).toBeNull();
  });

  it("키는 봉인해 저장하고 응답에는 싣지 않는다", async () => {
    const created = await createListing(baseInput({ authMode: "bearer", apiKey: "sk-secret-value-123" }), {
      store,
      kek: KEK,
      now: NOW,
    });
    if (!created.ok) throw new Error("listing failed");
    expect(JSON.stringify(created.listing)).not.toContain("sk-secret-value-123");
    expect(await listingSecret(created.listing.id, KEK, store)).toBe("sk-secret-value-123");
  });

  it("키가 필요한데 KEK 가 없으면 거부한다", async () => {
    const result = await createListing(baseInput({ apiKey: "sk-secret-value-123" }), { store, now: NOW });
    expect(result).toMatchObject({ ok: false, field: "apiKey" });
  });
});

describe("market usage and revenue", () => {
  async function listing(): Promise<MarketListing> {
    const created = await createListing(baseInput(), { store, kek: KEK, now: NOW });
    if (!created.ok) throw new Error("listing failed");
    return created.listing;
  }

  it("무료 한도까지는 크레딧이 붙지 않는다", async () => {
    const item = await listing();
    const first = await recordMarketCall(item, "u_caller", store, NOW);
    expect(first).toMatchObject({ callsToday: 1, creditsCharged: 0, freeRemaining: 1 });
    const second = await recordMarketCall(item, "u_caller", store, NOW);
    expect(second.creditsCharged).toBe(0);
  });

  it("무료 한도를 넘으면 호출당 크레딧이 집계된다", async () => {
    const item = await listing();
    await recordMarketCall(item, "u_caller", store, NOW);
    await recordMarketCall(item, "u_caller", store, NOW);
    const third = await recordMarketCall(item, "u_caller", store, NOW);
    expect(third).toMatchObject({ callsToday: 3, creditsCharged: 2, freeRemaining: 0 });
  });

  it("오늘·주간·누적 사용량을 모은다", async () => {
    const item = await listing();
    await recordMarketCall(item, "u_caller", store, NOW);
    await recordMarketCall(item, "u_caller", store, NOW - 3 * 24 * 60 * 60 * 1000);
    const stats = await listingStats(item.id, { store, now: NOW });
    expect(stats.todayCalls).toBe(1);
    expect(stats.weekCalls).toBe(2);
    expect(stats.totalCalls).toBe(2);
  });

  it("동시 호출에도 호출 수·크레딧이 유실되지 않는다", async () => {
    const item = await listing();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => recordMarketCall(item, "u_burst", store, NOW)),
    );
    expect(results.map((result) => result.callsToday).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    const stats = await listingStats(item.id, { store, now: NOW });
    expect(stats.totalCalls).toBe(20);
    // 무료 2회를 넘긴 18건 × 호출당 2크레딧.
    expect(stats.credits).toBe(36);
    // 공개 목록 '인기' 정렬에 쓰는 누적 카운터도 정확히 20 이다.
    expect((await getListing(item.id, store))?.callCount).toBe(20);
  });

  it("예상 수익은 크레딧 × 기준 단가", () => {
    expect(estimateRevenueKrw(5, 10)).toBe(50);
    expect(estimateRevenueKrw(-3, 10)).toBe(0);
  });

  it("호출 URL 을 안전하게 조립한다", async () => {
    const item = await listing();
    const url = buildMarketUrl(item, "/today", "city=seoul");
    expect(url.toString()).toBe("https://api.example.com/weather/today?city=seoul");
    expect(() => buildMarketUrl(item, "/../admin")).toThrow();
  });
});

function countingStore(): { store: DocStore; lists: () => number } {
  const inner = new MemoryDocStore();
  let listCalls = 0;
  return {
    store: {
      kind: "memory",
      get: (collection, id) => inner.get(collection, id),
      put: (collection, id, data) => inner.put(collection, id, data),
      patch: (collection, id, partial) => inner.patch(collection, id, partial),
      delete: (collection, id) => inner.delete(collection, id),
      list: (collection, limit) => {
        listCalls += 1;
        return inner.list(collection, limit);
      },
      atomicIncrement: (collection, id, decide, options) => inner.atomicIncrement(collection, id, decide, options),
    },
    lists: () => listCalls,
  };
}

describe("public listings cache", () => {
  it("TTL 동안은 저장소를 다시 읽지 않는다", async () => {
    const { store: counted, lists } = countingStore();
    const created = await createListing(baseInput(), { store: counted, kek: KEK, now: NOW });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.listing.callCount).toBe(0);

    const baseline = lists();
    const first = await listPublicListings({ store: counted, now: NOW, ttlMs: 30_000 });
    expect(first).toMatchObject({ cached: false, ageMs: 0 });
    expect(first.listings.map((listing) => listing.id)).toEqual([created.listing.id]);

    const second = await listPublicListings({ store: counted, now: NOW + 5_000, ttlMs: 30_000 });
    expect(second).toMatchObject({ cached: true, ageMs: 5_000 });
    expect(second.listings.map((listing) => listing.id)).toEqual([created.listing.id]);
    expect(lists()).toBe(baseline + 1);
  });

  it("TTL 이 지나면 다시 읽는다", async () => {
    const { store: counted } = countingStore();
    await createListing(baseInput(), { store: counted, kek: KEK, now: NOW });
    await listPublicListings({ store: counted, now: NOW, ttlMs: 1_000 });
    const later = await listPublicListings({ store: counted, now: NOW + 1_500, ttlMs: 1_000 });
    expect(later.cached).toBe(false);
  });

  it("저장소가 바뀌면 예전 캐시를 쓰지 않는다(테스트·초기화 안전)", async () => {
    const firstStore = countingStore();
    await createListing(baseInput(), { store: firstStore.store, kek: KEK, now: NOW });
    await listPublicListings({ store: firstStore.store, now: NOW, ttlMs: 30_000 });

    const secondStore = countingStore();
    const result = await listPublicListings({ store: secondStore.store, now: NOW, ttlMs: 30_000 });
    expect(result.cached).toBe(false);
    expect(result.listings).toEqual([]);
  });

  it("무효화하면 즉시 다시 읽는다", async () => {
    const { store: counted } = countingStore();
    await createListing(baseInput(), { store: counted, kek: KEK, now: NOW });
    await listPublicListings({ store: counted, now: NOW, ttlMs: 30_000 });
    invalidatePublicListings();
    const refreshed = await listPublicListings({ store: counted, now: NOW + 100, ttlMs: 30_000 });
    expect(refreshed.cached).toBe(false);
  });

  it("중지하면 캐시가 비워지고 공개 목록에서 빠진다", async () => {
    const { store: counted } = countingStore();
    const created = await createListing(baseInput(), { store: counted, kek: KEK, now: NOW });
    if (!created.ok) throw new Error("listing failed");
    await listPublicListings({ store: counted, now: NOW, ttlMs: 30_000 });

    const paused = await setListingStatus("u_owner", created.listing.id, "paused", counted, NOW + 1_000);
    expect(paused?.status).toBe("paused");

    const after = await listPublicListings({ store: counted, now: NOW + 2_000, ttlMs: 30_000 });
    expect(after.cached).toBe(false);
    expect(after.listings).toEqual([]);
  });

  it("새로 등록한 목록은 바로 공개 목록에 보인다", async () => {
    const { store: counted } = countingStore();
    expect((await listPublicListings({ store: counted, now: NOW, ttlMs: 30_000 })).listings).toEqual([]);

    const created = await createListing(baseInput({ name: "새 API" }), { store: counted, kek: KEK, now: NOW });
    expect(created.ok).toBe(true);
    const after = await listPublicListings({ store: counted, now: NOW + 500, ttlMs: 30_000 });
    expect(after.cached).toBe(false);
    expect(after.listings.map((listing) => listing.name)).toEqual(["새 API"]);
  });

  it("호출 수는 공개 목록에 실려 인기 정렬 근거가 된다", async () => {
    const { store: counted } = countingStore();
    const created = await createListing(baseInput(), { store: counted, kek: KEK, now: NOW });
    if (!created.ok) throw new Error("listing failed");
    await recordMarketCall(created.listing, "u_caller", counted, NOW);
    await recordMarketCall(created.listing, "u_caller", counted, NOW);

    const snapshot = await listPublicListings({ store: counted, now: NOW, ttlMs: 30_000 });
    expect(snapshot.listings[0]).toMatchObject({ id: created.listing.id, callCount: 2 });
  });
});

describe("public listing redaction", () => {
  it("공개 직렬화에는 내부 메타(ownerId·authMode·headerName·queryParam)가 없다", async () => {
    const created = await createListing(baseInput({ authMode: "x-api-key", headerName: "x-custom-key" }), {
      store,
      kek: KEK,
      now: NOW,
    });
    if (!created.ok) throw new Error("listing failed");

    const pub = publicListing(created.listing);
    expect(pub).toMatchObject({
      id: created.listing.id,
      name: "우리 회사 날씨 API",
      category: "public-data",
      method: "GET",
      freeDailyLimit: 2,
      creditsPerCall: 2,
      callCount: 0,
      supportUrl: null,
    });
    for (const key of ["ownerId", "authMode", "headerName", "queryParam", "keyEnvelope"]) {
      expect(key in pub).toBe(false);
    }
    expect(JSON.stringify(pub)).not.toContain("u_owner");

    // 소유자용 객체에는 그대로 남는다(내 목록·중지 화면이 쓴다).
    expect(created.listing).toMatchObject({ ownerId: "u_owner", authMode: "x-api-key", headerName: "x-custom-key" });
  });

  it("공개 목록 캐시도 공개 필드만 담는다", async () => {
    await createListing(baseInput({ authMode: "query", queryParam: "token" }), { store, kek: KEK, now: NOW });
    const { listings } = await listPublicListings({ store, now: NOW, ttlMs: 30_000 });
    expect(listings).toHaveLength(1);
    expect(listings[0]).toMatchObject({ name: "우리 회사 날씨 API", freeDailyLimit: 2 });
    for (const key of ["ownerId", "authMode", "headerName", "queryParam"]) {
      expect(key in listings[0]).toBe(false);
    }
    expect(JSON.stringify(listings)).not.toContain("u_owner");
    // 중지한 목록은 소유자에게만 보인다.
    const paused = await createListing(baseInput({ name: "중지할 API" }), { store, kek: KEK, now: NOW });
    if (!paused.ok) throw new Error("listing failed");
    await setListingStatus("u_owner", paused.listing.id, "paused", store, NOW);
    expect((await listPublicListings({ store, now: NOW + 1, ttlMs: 30_000 })).listings.map((item) => item.name)).toEqual([
      "우리 회사 날씨 API",
    ]);
    expect(await listListingsByOwner("u_owner", store)).toHaveLength(2);
  });
});

describe("market call history", () => {
  function historyEntry(overrides: Partial<MarketCallHistoryEntry> = {}): MarketCallHistoryEntry {
    return {
      listingId: "lst_abcdef12",
      listingName: "우리 날씨 API",
      method: "GET",
      path: "/today",
      status: 200,
      usedFree: true,
      creditsCharged: 0,
      calledAt: NOW,
      ...overrides,
    };
  }

  it("최근 기록을 최신순으로 돌려준다", async () => {
    await recordMarketCallHistory("u_caller", historyEntry({ calledAt: NOW - 1_000, path: "/old" }), store);
    await recordMarketCallHistory("u_caller", historyEntry({ calledAt: NOW, path: "/today" }), store);

    const entries = await listMarketCallHistory("u_caller", { store });
    expect(entries.map((entry) => entry.path)).toEqual(["/today", "/old"]);
  });

  it("호출자마다 자기 기록만 본다", async () => {
    await recordMarketCallHistory("u_alice", historyEntry({ path: "/alice" }), store);
    await recordMarketCallHistory("u_bob", historyEntry({ path: "/bob" }), store);

    expect((await listMarketCallHistory("u_alice", { store })).map((entry) => entry.path)).toEqual(["/alice"]);
    expect((await listMarketCallHistory("u_bob", { store })).map((entry) => entry.path)).toEqual(["/bob"]);
    expect(await listMarketCallHistory("u_carol", { store })).toEqual([]);
  });

  it(`최근 ${MARKET_CALL_HISTORY_LIMIT}건만 남긴다`, async () => {
    for (let index = 0; index < MARKET_CALL_HISTORY_LIMIT + 5; index += 1) {
      await recordMarketCallHistory("u_burst", historyEntry({ calledAt: NOW + index, path: `/p${index}` }), store);
    }

    const entries = await listMarketCallHistory("u_burst", { store });
    expect(entries).toHaveLength(MARKET_CALL_HISTORY_LIMIT);
    expect(entries[0].path).toBe(`/p${MARKET_CALL_HISTORY_LIMIT + 4}`);
    expect(entries.some((entry) => entry.path === "/p4")).toBe(false);
    // 조회 개수는 1~50 으로 다듬는다.
    expect(await listMarketCallHistory("u_burst", { store, limit: 0 })).toHaveLength(1);
    expect(await listMarketCallHistory("u_burst", { store, limit: 999 })).toHaveLength(MARKET_CALL_HISTORY_LIMIT);
  });

  it("저장 문서에는 본문·키가 들어갈 자리가 없다", async () => {
    await recordMarketCallHistory(
      "u_caller",
      historyEntry({ listingName: "비밀 목록", path: "/search?q=secret" }),
      store,
    );
    const docs = await store.list(MARKET_CALL_HISTORY, 10);
    expect(docs).toHaveLength(1);
    expect(Object.keys(docs[0].data).sort()).toEqual(["entries", "updatedAt"]);
    const stored = (docs[0].data.entries as Array<Record<string, unknown>>)[0];
    expect(Object.keys(stored).sort()).toEqual([
      "calledAt",
      "creditsCharged",
      "listingId",
      "listingName",
      "method",
      "path",
      "status",
      "usedFree",
    ]);
    // 문서 ID 도 호출자 uid 를 그대로 드러내지 않는다.
    expect(docs[0].id).toMatch(/^hist_[a-f0-9]{24}$/);
    expect(docs[0].id).not.toContain("u_caller");
  });

  it("저장이 실패해도 호출 결과를 막지 않는다", async () => {
    const failing: DocStore = {
      kind: "memory",
      get: (collection, id) => store.get(collection, id),
      put: (collection, id, data) => store.put(collection, id, data),
      patch: (collection, id, partial) => store.patch(collection, id, partial),
      delete: (collection, id) => store.delete(collection, id),
      list: (collection, limit) => store.list(collection, limit),
      atomicIncrement: async () => {
        throw new Error("저장소 장애");
      },
    };
    await expect(recordMarketCallHistory("u_caller", historyEntry(), failing)).resolves.toBeUndefined();
    expect(await listMarketCallHistory("u_caller", { store: failing })).toEqual([]);
  });

  it("기록을 비우면 내 기록만 비고 남의 기록은 남는다", async () => {
    await recordMarketCallHistory("u_alice", historyEntry({ path: "/alice" }), store);
    await recordMarketCallHistory("u_bob", historyEntry({ path: "/bob" }), store);

    expect(await clearMarketCallHistory("u_alice", store, NOW)).toBe(true);
    expect(await listMarketCallHistory("u_alice", { store })).toEqual([]);
    expect((await listMarketCallHistory("u_bob", { store })).map((entry) => entry.path)).toEqual(["/bob"]);

    // 비운 뒤 새 호출은 같은 문서에 다시 쓰인다.
    await recordMarketCallHistory("u_alice", historyEntry({ path: "/after-clear", calledAt: NOW + 5 }), store);
    expect((await listMarketCallHistory("u_alice", { store })).map((entry) => entry.path)).toEqual(["/after-clear"]);
  });

  it("기록이 없어도 비우기는 성공으로 끝난다", async () => {
    expect(await clearMarketCallHistory("u_never_called", store, NOW)).toBe(true);
    expect(await listMarketCallHistory("u_never_called", { store })).toEqual([]);
    // 문서에는 기록 항목만 비고 비밀값·본문 자리가 생기지 않는다.
    const docs = await store.list(MARKET_CALL_HISTORY, 10);
    expect(docs).toHaveLength(1);
    expect(Object.keys(docs[0].data).sort()).toEqual(["entries", "updatedAt"]);
  });

  it("저장소가 거부하면 비우기는 false 를 돌려준다", async () => {
    const failing: DocStore = {
      kind: "memory",
      get: (collection, id) => store.get(collection, id),
      put: async () => {
        throw new Error("저장소 장애");
      },
      patch: async () => {
        throw new Error("저장소 장애");
      },
      delete: async () => {
        throw new Error("저장소 장애");
      },
      list: (collection, limit) => store.list(collection, limit),
      atomicIncrement: async () => {
        throw new Error("저장소 장애");
      },
    };
    expect(await clearMarketCallHistory("u_caller", failing, NOW)).toBe(false);
  });
});
