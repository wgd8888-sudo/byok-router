import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as invitesGet, POST as invitesPost } from "@/app/api/share/invites/route";
import { DELETE as inviteDelete } from "@/app/api/share/invites/[id]/route";
import { POST as redeemPost } from "@/app/api/share/redeem/route";
import { POST as sharedProxyPost } from "@/app/api/v1/share/[code]/route";
import { GET as listingsGet, POST as listingsPost } from "@/app/api/market/listings/route";
import { GET as mineGet } from "@/app/api/market/listings/mine/route";
import { DELETE as historyDelete, GET as historyGet } from "@/app/api/market/history/route";
import { PATCH as listingPatch } from "@/app/api/market/listings/[id]/route";
import { POST as marketCallPost } from "@/app/api/v1/market/[id]/call/route";
import { POST as slotsPost } from "@/app/api/slots/route";
import { resetAudit } from "@/src/lib/audit";
import { resetDocStoreForTests } from "@/src/lib/doc-store";
import { recordMarketCallHistory } from "@/src/lib/market";
import type { MarketCallHistoryEntry } from "@/src/lib/market-history";
import { resetRepositoryForTests } from "@/src/lib/repository";
import { issueUserSession } from "@/src/lib/session-user";

const ENV_KEYS = ["BYOK_ADMIN_PASSWORD", "BYOK_SESSION_SECRET", "BYOK_INSECURE_COOKIES"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.BYOK_ADMIN_PASSWORD = "test-admin-password";
  process.env.BYOK_SESSION_SECRET = "test-session-secret-xyz";
  process.env.BYOK_INSECURE_COOKIES = "1";
  resetRepositoryForTests();
  resetAudit();
  resetDocStoreForTests();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function cookieFor(uid: string): string {
  const session = issueUserSession(uid, `${uid}@example.com`);
  return `byok_user_session=${encodeURIComponent(session.token)}`;
}

function post(url: string, body: unknown, cookie?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

function get(url: string, cookie?: string): Request {
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

async function createInvite(owner: string, overrides: Record<string, unknown> = {}): Promise<{ code: string; id: string }> {
  const response = await invitesPost(
    post(
      "http://localhost/api/share/invites",
      { label: "팀 공유", slotIds: "all", categories: [], perDayCalls: 5, ttlDays: 7, ...overrides },
      cookieFor(owner),
    ),
  );
  expect(response.status).toBe(201);
  const data = (await response.json()) as { code: string; invite: { id: string } };
  return { code: data.code, id: data.invite.id };
}

describe("share invites api", () => {
  it("로그인 없이는 만들 수 없다", async () => {
    const response = await invitesPost(post("http://localhost/api/share/invites", { label: "x" }));
    expect(response.status).toBe(401);
  });

  it("초대를 만들고 목록에서 확인한다", async () => {
    const { id } = await createInvite("alice");
    const response = await invitesGet(get("http://localhost/api/share/invites", cookieFor("alice")));
    const data = (await response.json()) as { invites: Array<{ id: string; active: boolean }> };
    expect(data.invites).toHaveLength(1);
    expect(data.invites[0]).toMatchObject({ id, active: true });
  });

  it("남의 슬롯은 공유 대상으로 넣을 수 없다", async () => {
    await slotsPost(
      post(
        "http://localhost/api/slots",
        { providerId: "openai", label: "내 키", apiKey: "sk-test-1234567890" },
        cookieFor("alice"),
      ),
    );
    const response = await invitesPost(
      post("http://localhost/api/share/invites", { label: "팀", slotIds: ["slot_not_mine"], perDayCalls: 5, ttlDays: 7 }, cookieFor("bob")),
    );
    expect(response.status).toBe(403);
  });

  it("고른 키만 묶어서 공유할 수 있다", async () => {
    const slot = (await (
      await slotsPost(
        post(
          "http://localhost/api/slots",
          { providerId: "openai", label: "공유할 키", apiKey: "sk-pick-1234567890" },
          cookieFor("alice"),
        ),
      )
    ).json()) as { slot: { id: string } };

    const created = await invitesPost(
      post(
        "http://localhost/api/share/invites",
        { label: "한 키만", slotIds: [slot.slot.id], perDayCalls: 5, ttlDays: 7 },
        cookieFor("alice"),
      ),
    );
    expect(created.status).toBe(201);

    const list = (await (await invitesGet(get("http://localhost/api/share/invites", cookieFor("alice")))).json()) as {
      invites: Array<{ label: string; slotIds: number | "all" }>;
    };
    expect(list.invites[0]).toMatchObject({ label: "한 키만", slotIds: 1 });
  });

  it("공유 대상을 비우면 422", async () => {
    const response = await invitesPost(
      post("http://localhost/api/share/invites", { label: "빈 공유", slotIds: [], perDayCalls: 5, ttlDays: 7 }, cookieFor("alice")),
    );
    expect(response.status).toBe(422);
  });

  it("폐기한 초대는 목록에서 비활성이 된다", async () => {
    const { id } = await createInvite("alice");
    const response = await inviteDelete(
      new Request(`http://localhost/api/share/invites/${id}`, {
        method: "DELETE",
        headers: { cookie: cookieFor("alice") },
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(response.status).toBe(200);
    const list = (await (await invitesGet(get("http://localhost/api/share/invites", cookieFor("alice")))).json()) as {
      invites: Array<{ active: boolean }>;
    };
    expect(list.invites[0].active).toBe(false);
  });

  it("코드를 등록하면 사용 한도를 알려 준다", async () => {
    const { code } = await createInvite("alice", { perDayCalls: 2 });
    const response = await redeemPost(post("http://localhost/api/share/redeem", { code }, cookieFor("bob")));
    expect(response.status).toBe(200);
    const data = (await response.json()) as { joined: boolean; usage: { limit: number; remaining: number } };
    expect(data.joined).toBe(true);
    expect(data.usage).toMatchObject({ limit: 2, remaining: 2 });
  });

  it("초대 목록에 초대별 오늘 사용량이 함께 온다", async () => {
    await slotsPost(
      post(
        "http://localhost/api/slots",
        { providerId: "openai", label: "공유 키", apiKey: "sk-share-1234567890" },
        cookieFor("alice"),
      ),
    );
    const { code, id } = await createInvite("alice", { perDayCalls: 5 });
    await redeemPost(post("http://localhost/api/share/redeem", { code }, cookieFor("bob")));
    const ctx = { params: Promise.resolve({ code }) };
    for (let i = 0; i < 2; i += 1) {
      const call = await sharedProxyPost(
        post(`http://localhost/api/v1/share/${code}`, { providerId: "openai" }, cookieFor("bob")),
        ctx,
      );
      expect(call.status).toBe(200);
    }

    const list = (await (await invitesGet(get("http://localhost/api/share/invites", cookieFor("alice")))).json()) as {
      invites: Array<{ id: string; todayUsage: { used: number; limit: number; remaining: number; callers: number } }>;
    };
    const row = list.invites.find((invite) => invite.id === id);
    expect(row?.todayUsage).toMatchObject({ used: 2, limit: 5, remaining: 3, callers: 1 });
  });

  it("엉터리 코드는 404", async () => {
    const response = await redeemPost(
      post("http://localhost/api/share/redeem", { code: "aaaaaaaaaaaaaaaaaaaa" }, cookieFor("bob")),
    );
    expect(response.status).toBe(404);
  });
});

describe("shared proxy", () => {
  async function ownerWithSlot(owner: string): Promise<void> {
    const response = await slotsPost(
      post(
        "http://localhost/api/slots",
        { providerId: "openai", label: "공유 키", apiKey: "sk-share-1234567890" },
        cookieFor(owner),
      ),
    );
    expect(response.status).toBe(201);
  }

  it("등록하지 않은 코드로는 호출할 수 없다", async () => {
    await ownerWithSlot("alice");
    const { code } = await createInvite("alice");
    const response = await sharedProxyPost(
      post(`http://localhost/api/v1/share/${code}`, { providerId: "openai", prompt: "hi" }, cookieFor("bob")),
      { params: Promise.resolve({ code }) },
    );
    expect(response.status).toBe(403);
  });

  it("등록하면 소유자 슬롯으로 호출이 성공한다", async () => {
    await ownerWithSlot("alice");
    const { code } = await createInvite("alice");
    await redeemPost(post("http://localhost/api/share/redeem", { code }, cookieFor("bob")));
    const response = await sharedProxyPost(
      post(`http://localhost/api/v1/share/${code}`, { providerId: "openai", prompt: "hi" }, cookieFor("bob")),
      { params: Promise.resolve({ code }) },
    );
    const data = (await response.json()) as { ok: boolean; share: { usage: { used: number } } };
    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.share.usage.used).toBe(1);
  });

  it("허용하지 않은 범주는 403", async () => {
    await ownerWithSlot("alice");
    const { code } = await createInvite("alice", { categories: ["maps"] });
    await redeemPost(post("http://localhost/api/share/redeem", { code }, cookieFor("bob")));
    const response = await sharedProxyPost(
      post(`http://localhost/api/v1/share/${code}`, { providerId: "openai" }, cookieFor("bob")),
      { params: Promise.resolve({ code }) },
    );
    expect(response.status).toBe(403);
  });

  it("일일 한도를 넘으면 429", async () => {
    await ownerWithSlot("alice");
    const { code } = await createInvite("alice", { perDayCalls: 1 });
    await redeemPost(post("http://localhost/api/share/redeem", { code }, cookieFor("bob")));
    const ctx = { params: Promise.resolve({ code }) };
    const first = await sharedProxyPost(post(`http://localhost/api/v1/share/${code}`, { providerId: "openai" }, cookieFor("bob")), ctx);
    expect(first.status).toBe(200);
    const second = await sharedProxyPost(post(`http://localhost/api/v1/share/${code}`, { providerId: "openai" }, cookieFor("bob")), ctx);
    expect(second.status).toBe(429);
  });

  it("폐기된 코드는 410", async () => {
    await ownerWithSlot("alice");
    const { code, id } = await createInvite("alice");
    const revokeResponse = await inviteDelete(
      new Request(`http://localhost/api/share/invites/${id}`, {
        method: "DELETE",
        headers: { cookie: cookieFor("alice") },
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(revokeResponse.status).toBe(200);
    const response = await sharedProxyPost(
      post(`http://localhost/api/v1/share/${code}`, { providerId: "openai" }, cookieFor("bob")),
      { params: Promise.resolve({ code }) },
    );
    expect(response.status).toBe(410);
  });
});

describe("market api", () => {
  const listingBody = {
    name: "우리 날씨 API",
    description: "동네 날씨",
    category: "public-data",
    endpointUrl: "https://api.example.com/weather",
    creditsPerCall: 2,
    freeDailyLimit: 3,
  };

  it("목록은 로그인 없이 볼 수 있다", async () => {
    const response = await listingsGet(get("http://localhost/api/market/listings"));
    expect(response.status).toBe(200);
    const data = (await response.json()) as { listings: unknown[] };
    expect(data.listings).toEqual([]);
  });

  it("등록은 로그인이 필요하다", async () => {
    const response = await listingsPost(post("http://localhost/api/market/listings", listingBody));
    expect(response.status).toBe(401);
  });

  it("등록하면 공개 목록과 내 지표에 나온다", async () => {
    const created = await listingsPost(post("http://localhost/api/market/listings", listingBody, cookieFor("alice")));
    expect(created.status).toBe(201);

    const list = (await (await listingsGet(get("http://localhost/api/market/listings"))).json()) as {
      listings: Array<{ name: string; creditsPerCall: number; callCount: number }>;
    };
    expect(list.listings).toHaveLength(1);
    expect(list.listings[0]).toMatchObject({ name: "우리 날씨 API", creditsPerCall: 2, callCount: 0 });

    const mine = (await (await mineGet(get("http://localhost/api/market/listings/mine", cookieFor("alice")))).json()) as {
      listings: Array<{ stats: { todayCalls: number }; estimatedRevenueKrw: number }>;
      totalEstimatedRevenueKrw: number;
    };
    expect(mine.listings).toHaveLength(1);
    expect(mine.listings[0].stats.todayCalls).toBe(0);
    expect(mine.totalEstimatedRevenueKrw).toBe(0);
  });

  it("사설 주소는 등록되지 않는다", async () => {
    const response = await listingsPost(
      post(
        "http://localhost/api/market/listings",
        { ...listingBody, endpointUrl: "http://localhost:8080/internal" },
        cookieFor("alice"),
      ),
    );
    expect(response.status).toBe(422);
  });

  it("공개 목록은 범주로 거를 수 있고 캐시 적중을 헤더로 알린다", async () => {
    await listingsPost(post("http://localhost/api/market/listings", listingBody, cookieFor("alice")));
    await listingsPost(
      post(
        "http://localhost/api/market/listings",
        { ...listingBody, name: "AI 번역 API", category: "ai" },
        cookieFor("alice"),
      ),
    );

    // 등록(POST)이 캐시를 비우므로 첫 GET 은 저장소를 다시 읽는다.
    const first = await listingsGet(get("http://localhost/api/market/listings"));
    expect(first.status).toBe(200);
    expect(first.headers.get("x-market-listings")).toBe("process; miss");
    const all = (await first.json()) as { listings: Array<{ name: string }>; total: number };
    expect(all.total).toBe(2);

    // 바로 다음 요청은 같은 목록을 메모리에서 돌려준다.
    const second = await listingsGet(get("http://localhost/api/market/listings"));
    expect(second.headers.get("x-market-listings")).toMatch(/^process; hit/);

    const filtered = (await (
      await listingsGet(get("http://localhost/api/market/listings?category=ai"))
    ).json()) as { listings: Array<{ name: string }> };
    expect(filtered.listings.map((item) => item.name)).toEqual(["AI 번역 API"]);

    // ?fresh=1 은 캐시를 건너뛰고 저장소를 다시 읽는다(글 쓴 직후 자기 변경 확인용).
    const fresh = await listingsGet(get("http://localhost/api/market/listings?fresh=1"));
    expect(fresh.headers.get("x-market-listings")).toBe("process; miss");
  });

  it("남의 목록은 중지할 수 없다", async () => {
    const created = (await (
      await listingsPost(post("http://localhost/api/market/listings", listingBody, cookieFor("alice")))
    ).json()) as { listing: { id: string } };
    const response = await listingPatch(
      new Request(`http://localhost/api/market/listings/${created.listing.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: cookieFor("bob") },
        body: JSON.stringify({ status: "paused" }),
      }),
      { params: Promise.resolve({ id: created.listing.id }) },
    );
    expect(response.status).toBe(404);
  });

  it("모르는 목록 호출은 404", async () => {
    const response = await marketCallPost(
      post("http://localhost/api/v1/market/lst_abcdef12/call", {}, cookieFor("alice")),
      { params: Promise.resolve({ id: "lst_abcdef12" }) },
    );
    expect(response.status).toBe(404);
  });

  it("형식이 틀린 목록 ID 는 400", async () => {
    const response = await marketCallPost(
      post("http://localhost/api/v1/market/not-a-listing/call", {}, cookieFor("alice")),
      { params: Promise.resolve({ id: "not-a-listing" }) },
    );
    expect(response.status).toBe(400);
  });
});

describe("market public output", () => {
  const listingBody = {
    name: "우리 날씨 API",
    description: "동네 날씨",
    category: "public-data",
    endpointUrl: "https://api.example.com/weather",
    creditsPerCall: 2,
    freeDailyLimit: 3,
  };

  it("공개 목록은 내부 메타를 싣지 않고, 내 목록에는 남긴다", async () => {
    const created = await listingsPost(
      post(
        "http://localhost/api/market/listings",
        { ...listingBody, authMode: "x-api-key", headerName: "x-custom-key" },
        cookieFor("alice"),
      ),
    );
    expect(created.status).toBe(201);

    const list = (await (await listingsGet(get("http://localhost/api/market/listings"))).json()) as {
      listings: Array<Record<string, unknown>>;
    };
    expect(list.listings).toHaveLength(1);
    // 호출 시험 패널·카드가 쓰는 공개 필드는 그대로 있다.
    expect(list.listings[0]).toMatchObject({
      name: "우리 날씨 API",
      description: "동네 날씨",
      category: "public-data",
      method: "GET",
      freeDailyLimit: 3,
      creditsPerCall: 2,
      callCount: 0,
    });
    for (const key of ["ownerId", "authMode", "headerName", "queryParam", "keyEnvelope"]) {
      expect(key in list.listings[0]).toBe(false);
    }
    expect(JSON.stringify(list)).not.toContain("u_alice");

    const mine = (await (await mineGet(get("http://localhost/api/market/listings/mine", cookieFor("alice")))).json()) as {
      listings: Array<Record<string, unknown>>;
    };
    expect(mine.listings[0]).toMatchObject({ ownerId: "u_alice", authMode: "x-api-key", headerName: "x-custom-key" });
  });
});

describe("market call history api", () => {
  const listingBody = {
    name: "내 날씨 API",
    description: "동네 날씨",
    category: "public-data",
    endpointUrl: "https://api.example.com/weather",
    creditsPerCall: 2,
    freeDailyLimit: 3,
  };

  function historyEntry(overrides: Partial<MarketCallHistoryEntry> = {}): MarketCallHistoryEntry {
    return {
      listingId: "lst_abcdef12",
      listingName: "내 날씨 API",
      method: "GET",
      path: "/today",
      status: 200,
      usedFree: true,
      creditsCharged: 0,
      calledAt: Date.now(),
      ...overrides,
    };
  }

  it("기록은 로그인해야 볼 수 있다", async () => {
    const response = await historyGet(get("http://localhost/api/market/history"));
    expect(response.status).toBe(401);
  });

  it("기록 비우기는 로그인이 필요하다", async () => {
    const response = await historyDelete(new Request("http://localhost/api/market/history", { method: "DELETE" }));
    expect(response.status).toBe(401);
  });

  it("기록 비우기는 내 기록만 지운다", async () => {
    await recordMarketCallHistory("u_alice", historyEntry({ path: "/alice" }));
    await recordMarketCallHistory("u_bob", historyEntry({ path: "/bob" }));

    const cleared = await historyDelete(
      new Request("http://localhost/api/market/history", {
        method: "DELETE",
        headers: { cookie: cookieFor("alice") },
      }),
    );
    expect(cleared.status).toBe(200);
    const payload = (await cleared.json()) as { ok: boolean; cleared: boolean; total: number };
    expect(payload).toMatchObject({ ok: true, cleared: true, total: 0 });

    const alice = (await (
      await historyGet(get("http://localhost/api/market/history", cookieFor("alice")))
    ).json()) as { entries: unknown[]; total: number };
    expect(alice.entries).toEqual([]);
    expect(alice.total).toBe(0);

    const bob = (await (await historyGet(get("http://localhost/api/market/history", cookieFor("bob")))).json()) as {
      entries: Array<{ path: string }>;
    };
    expect(bob.entries.map((entry) => entry.path)).toEqual(["/bob"]);

    // 비운 뒤 시험 호출이 다시 기록된다.
    await recordMarketCallHistory("u_alice", historyEntry({ path: "/again", calledAt: Date.now() + 1000 }));
    const again = (await (
      await historyGet(get("http://localhost/api/market/history", cookieFor("alice")))
    ).json()) as { entries: Array<{ path: string }> };
    expect(again.entries.map((entry) => entry.path)).toEqual(["/again"]);
  });

  it("내 기록만 최신순으로 오고 limit 이 다듬어진다", async () => {
    await recordMarketCallHistory("u_alice", historyEntry({ path: "/first", calledAt: Date.now() - 1_000 }));
    await recordMarketCallHistory("u_alice", historyEntry({ path: "/second", calledAt: Date.now() }));
    await recordMarketCallHistory("u_bob", historyEntry({ path: "/bob" }));

    const alice = (await (
      await historyGet(get("http://localhost/api/market/history?limit=10", cookieFor("alice")))
    ).json()) as { entries: Array<{ path: string }>; limit: number };
    expect(alice.entries.map((entry) => entry.path)).toEqual(["/second", "/first"]);
    expect(alice.limit).toBe(10);

    const limited = (await (
      await historyGet(get("http://localhost/api/market/history?limit=0", cookieFor("alice")))
    ).json()) as { entries: unknown[] };
    expect(limited.entries).toHaveLength(1);

    const bob = (await (await historyGet(get("http://localhost/api/market/history", cookieFor("bob")))).json()) as {
      entries: Array<{ path: string }>;
    };
    expect(bob.entries.map((entry) => entry.path)).toEqual(["/bob"]);
  });

  it("호출 시험 성공이 내 최근 기록에 남는다", async () => {
    const created = (await (
      await listingsPost(
        // 공인 IP 리터럴이라 DNS 조회 없이 SSRF 가드를 통과한다(업스트림 fetch 는 아래에서 대체).
        post(
          "http://localhost/api/market/listings",
          { ...listingBody, endpointUrl: "https://93.184.216.34/api" },
          cookieFor("alice"),
        ),
      )
    ).json()) as { listing: { id: string } };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ hello: "world" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      const response = await marketCallPost(
        post(`http://localhost/api/v1/market/${created.listing.id}/call`, { path: "/today" }, cookieFor("alice")),
        { params: Promise.resolve({ id: created.listing.id }) },
      );
      expect(response.status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const history = (await (
      await historyGet(get("http://localhost/api/market/history", cookieFor("alice")))
    ).json()) as { entries: Array<Record<string, unknown>> };
    expect(history.entries[0]).toMatchObject({
      listingId: created.listing.id,
      listingName: "내 날씨 API",
      method: "GET",
      path: "/today",
      status: 200,
      usedFree: true,
      creditsCharged: 0,
    });
    // 기록에는 응답 본문이 남지 않는다.
    expect(JSON.stringify(history)).not.toContain("hello");
  });

  it("업스트림 실패도 상태 0 으로 기록된다", async () => {
    const created = (await (
      await listingsPost(
        post(
          "http://localhost/api/market/listings",
          { ...listingBody, endpointUrl: "https://93.184.216.34/api" },
          cookieFor("alice"),
        ),
      )
    ).json()) as { listing: { id: string } };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    try {
      const response = await marketCallPost(
        post(`http://localhost/api/v1/market/${created.listing.id}/call`, { path: "/down" }, cookieFor("alice")),
        { params: Promise.resolve({ id: created.listing.id }) },
      );
      expect(response.status).toBe(504);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const history = (await (
      await historyGet(get("http://localhost/api/market/history", cookieFor("alice")))
    ).json()) as { entries: Array<Record<string, unknown>> };
    expect(history.entries[0]).toMatchObject({ path: "/down", status: 0, usedFree: false, creditsCharged: 0 });
  });
});
