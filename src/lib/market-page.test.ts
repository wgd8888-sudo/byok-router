import { afterEach, describe, expect, it } from "vitest";
import { MemoryDocStore, type DocStore } from "./doc-store";
import { createListing, invalidatePublicListings, PUBLIC_LISTINGS_TTL_MS, type CreateListingInput } from "./market";
import { loadPublicListingsForPage, MARKET_CLIENT_STALE_MS } from "./market-page";
import { jsonLdScriptContent, marketListJsonLd } from "./structured-data";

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
    docsUrl: "https://docs.example.com/weather",
    ...overrides,
  };
}

async function seed(store: DocStore, overrides: Partial<CreateListingInput> = {}): Promise<void> {
  const created = await createListing(input(overrides), { store });
  expect(created.ok).toBe(true);
}

afterEach(() => {
  invalidatePublicListings();
});

describe("loadPublicListingsForPage — /market 서버 초기 데이터", () => {
  it("공개 필드만 담아 돌려주고 내부 메타(ownerId·authMode·키 봉투)는 싣지 않는다", async () => {
    const store = new CountingStore();
    await seed(store);

    const initial = await loadPublicListingsForPage({ store, now: 1_000 });

    expect(initial).toMatchObject({ cached: false, degraded: false, ageMs: 0 });
    expect(initial.listings).toHaveLength(1);
    expect(initial.listings[0]).toMatchObject({ name: "날씨 API", category: "public-data", status: "active" });
    const serialized = JSON.stringify(initial.listings);
    for (const forbidden of ["ownerId", "u_alice", "authMode", "headerName", "queryParam", "keyEnvelope", "apiKey"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("30초 캐시에 담긴 목록은 나이와 함께 cached:true 로 온다(저장소를 다시 읽지 않는다)", async () => {
    const store = new CountingStore();
    await seed(store);

    const first = await loadPublicListingsForPage({ store, now: 10_000 });
    const second = await loadPublicListingsForPage({ store, now: 22_000 });

    expect(first.cached).toBe(false);
    expect(second).toMatchObject({ cached: true, ageMs: 12_000, degraded: false });
    expect(store.listCalls).toBe(1);
    expect(second.listings).toHaveLength(1);
  });

  it("캐시 수명이 지나면 저장소를 다시 읽어 새 목록을 준다", async () => {
    const store = new CountingStore();
    await seed(store);

    await loadPublicListingsForPage({ store, now: 0, ttlMs: 5_000 });
    const fresh = await loadPublicListingsForPage({ store, now: 6_000, ttlMs: 5_000 });

    expect(fresh).toMatchObject({ cached: false, ageMs: 0 });
    expect(store.listCalls).toBe(2);
  });

  it("저장소 조회가 실패해도 던지지 않고 degraded 로 빈 목록을 준다", async () => {
    const failing: DocStore = {
      kind: "memory",
      get: async () => null,
      put: async () => undefined,
      patch: async () => ({}),
      delete: async () => false,
      list: async () => {
        throw new Error("firestore down");
      },
      atomicIncrement: async () => ({ committed: false, data: null, attempts: 1 }),
    };

    const initial = await loadPublicListingsForPage({ store: failing, now: 1_000 });

    expect(initial).toMatchObject({ listings: [], degraded: true, cached: false });
  });

  it("클라이언트가 낡았다고 보는 기준이 서버 캐시 TTL 과 같다", () => {
    expect(MARKET_CLIENT_STALE_MS).toBe(PUBLIC_LISTINGS_TTL_MS);
  });
});

describe("marketListJsonLd — /market 구조화 데이터", () => {
  const listings = [
    { id: "lst_1", name: "날씨 API", description: "동네 날씨", docsUrl: "https://docs.example.com/w" },
    { id: "lst_2", name: "번역 API", description: "", docsUrl: null },
    { id: "lst_3", name: "이상한 링크", description: "x".repeat(260), docsUrl: "javascript:alert(1)" },
  ];

  it("항목 수·순서·주소를 실제 목록과 맞춘다", () => {
    const jsonLd = marketListJsonLd(listings);

    expect(jsonLd).toMatchObject({
      "@type": "ItemList",
      url: "https://byok-router.vercel.app/market",
      numberOfItems: 3,
    });
    expect(jsonLd.itemListElement.map((item) => item.position)).toEqual([1, 2, 3]);
    expect(jsonLd.itemListElement[0]).toMatchObject({ name: "날씨 API", description: "동네 날씨", url: "https://docs.example.com/w" });
    // 설명이 없으면 빈 문자열을 넣지 않고, http(s) 가 아닌 링크는 싣지 않는다.
    expect(jsonLd.itemListElement[1]).not.toHaveProperty("description");
    expect(jsonLd.itemListElement[1]).not.toHaveProperty("url");
    expect(jsonLd.itemListElement[2]).not.toHaveProperty("url");
    expect(jsonLd.itemListElement[2].description?.length).toBe(200);
  });

  it("스크립트에 넣을 때 '<' 를 이스케이프한다", () => {
    const content = jsonLdScriptContent(marketListJsonLd([{ id: "lst_x", name: "</script><b>", description: "", docsUrl: null }]));
    expect(content).not.toContain("</script>");
    expect(content).toContain("\\u003c");
  });
});
