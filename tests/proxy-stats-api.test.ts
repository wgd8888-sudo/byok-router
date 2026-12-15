import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as proxyStatsGet } from "@/app/api/v1/proxy/stats/route";
import { POST as proxyPost } from "@/app/api/v1/proxy/route";
import { POST as sharedProxyPost } from "@/app/api/v1/share/[code]/route";
import { POST as invitesPost } from "@/app/api/share/invites/route";
import { POST as redeemPost } from "@/app/api/share/redeem/route";
import { POST as slotsPost } from "@/app/api/slots/route";
import { auditActorLabel } from "@/src/lib/audit";
import { SESSION_COOKIE, issueSession } from "@/src/lib/auth";
import { getDocStore, resetDocStoreForTests } from "@/src/lib/doc-store";
import {
  PROXY_SHARE_STATS,
  invalidateShareStatsCache,
  resetShareStatsForTests,
  shareStatsDocId,
} from "@/src/lib/proxy-share-stats";
import {
  PROXY_STATS,
  invalidateProxyStatsCache,
  proxyStatsDayKey,
  proxyStatsDocId,
  resetProxyStatsForTests,
} from "@/src/lib/proxy-stats";
import { resetRepositoryForTests } from "@/src/lib/repository";
import { issueUserSession } from "@/src/lib/session-user";

const ENV_KEYS = ["BYOK_ADMIN_PASSWORD", "BYOK_SESSION_SECRET", "BYOK_INSECURE_COOKIES"] as const;
const savedEnv: Record<string, string | undefined> = {};

const ALICE = auditActorLabel("u_alice");
const BOB = auditActorLabel("u_bob");
const TODAY = proxyStatsDayKey(Date.now());

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.BYOK_ADMIN_PASSWORD = "test-admin-password";
  process.env.BYOK_SESSION_SECRET = "test-session-secret-xyz";
  process.env.BYOK_INSECURE_COOKIES = "1";
  resetRepositoryForTests();
  resetDocStoreForTests();
  resetProxyStatsForTests();
  resetShareStatsForTests();
  invalidateShareStatsCache();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function userCookie(uid: string): string {
  return `byok_user_session=${encodeURIComponent(issueUserSession(uid, `${uid}@example.com`).token)}`;
}

function adminCookie(): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(issueSession().token)}`;
}

function get(url: string, cookie?: string): Request {
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

function post(url: string, body: unknown, cookie?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

const STATS = "http://localhost/api/v1/proxy/stats";

interface StatsResponse {
  scope: "all" | "self" | "tenant";
  tenant: string | null;
  selfActor: string;
  days: number;
  rows: Array<{ tenant: string; dayKey: string; calls: number; success: number; latencyMsAvg: number }>;
  tenants: Array<{ tenant: string; calls: number; days: number }> | null;
  totals: { calls: number; success: number; failed: number; blocked: number };
  read: {
    available: boolean;
    scanned: number;
    truncated: boolean;
    readCap: number;
    cached: boolean;
    ageMs: number;
  };
  flush: { eventsPerFlush: number; intervalSeconds: number; maxWritesPerHour: number; enabled: boolean };
  shared: null | {
    scope: "all" | "tenant";
    available: boolean;
    tenant: string | null;
    collection: string;
    days: number;
    rows: Array<{ dayKey: string; calls: number; success: number; callers: number }>;
    tenants: Array<{
      tenant: string;
      calls: number;
      success: number;
      failed: number;
      blocked: number;
      days: number;
      callers: number;
      callersCapped: boolean;
      latencyMsMax: number;
    }> | null;
    totals: { calls: number; success: number; failed: number; callers: number; callersCapped: boolean };
    read: { scanned: number; truncated: boolean; readCap: number; cached: boolean; ageMs: number };
    note: string;
  };
  sharedNote: string | null;
  note: string;
}

async function seedStats(tenant: string, dayKey: string, calls: number): Promise<void> {
  const store = getDocStore();
  await store.put(PROXY_STATS, proxyStatsDocId(tenant, dayKey), {
    tenant,
    dayKey,
    calls,
    success: calls,
    failed: 0,
    blocked: 0,
    attempts: calls,
    fallbacks: 0,
    latencyMsTotal: calls * 100,
    maxLatencyMs: 250,
    lastLatencyMs: 100,
    lastCode: null,
    lastProvider: "openai",
    updatedAt: Date.now(),
  });
}

describe("GET /api/v1/proxy/stats", () => {
  it("비로그인은 401 이고 아무것도 읽지 않는다", async () => {
    const response = await proxyStatsGet(get(STATS));
    expect(response.status).toBe(401);
    const data = (await response.json()) as { error: { code: string } };
    expect(data.error.code).toBe("auth_required");
  });

  it("회원은 본인 테넌트만 본다(uid·이메일 원문 없음)", async () => {
    await seedStats(ALICE, TODAY, 12);
    await seedStats(BOB, TODAY, 5);

    const response = await proxyStatsGet(get(STATS, userCookie("alice")));
    expect(response.status).toBe(200);
    const data = (await response.json()) as StatsResponse;
    expect(data.scope).toBe("self");
    expect(data.tenant).toBe(ALICE);
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({ tenant: ALICE, calls: 12, latencyMsAvg: 100 });
    expect(data.totals.calls).toBe(12);
    expect(data.tenants).toBeNull();
    expect(data.read.available).toBe(true);
    expect(data.read.scanned).toBe(7);

    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("alice@example.com");
  });

  it("회원은 남의 테넌트를 지정할 수 없고(403), 형식 오류는 422 다", async () => {
    const forbidden = await proxyStatsGet(get(`${STATS}?owner=${BOB}`, userCookie("alice")));
    expect(forbidden.status).toBe(403);
    const invalid = await proxyStatsGet(get(`${STATS}?owner=u_alice`, userCookie("alice")));
    expect(invalid.status).toBe(422);
  });

  it("회원이 owner=all 을 보내도 본인 범위로 좁힌다", async () => {
    await seedStats(ALICE, TODAY, 3);
    await seedStats(BOB, TODAY, 9);
    const response = await proxyStatsGet(get(`${STATS}?owner=all`, userCookie("alice")));
    const data = (await response.json()) as StatsResponse;
    expect(data.scope).toBe("self");
    expect(data.totals.calls).toBe(3);
    expect(data.tenants).toBeNull();
  });

  it("관리자는 전 테넌트 요약을 받는다", async () => {
    await seedStats(ALICE, TODAY, 12);
    await seedStats(BOB, TODAY, 5);
    const response = await proxyStatsGet(get(STATS, adminCookie()));
    expect(response.status).toBe(200);
    const data = (await response.json()) as StatsResponse;
    expect(data.scope).toBe("all");
    expect(data.tenant).toBeNull();
    expect(data.tenants?.map((tenant) => [tenant.tenant, tenant.calls])).toEqual([
      [ALICE, 12],
      [BOB, 5],
    ]);
    expect(data.rows).toHaveLength(2);
    expect(data.read.truncated).toBe(false);

    const mine = (await (await proxyStatsGet(get(`${STATS}?owner=me`, adminCookie()))).json()) as StatsResponse;
    expect(mine.scope).toBe("self");
    expect(mine.read.scanned).toBe(7);

    const one = (await (await proxyStatsGet(get(`${STATS}?owner=${BOB}`, adminCookie()))).json()) as StatsResponse;
    expect(one.scope).toBe("tenant");
    expect(one.totals.calls).toBe(5);
  });

  it("days 를 상·하한으로 정규화한다", async () => {
    const wide = (await (await proxyStatsGet(get(`${STATS}?days=99`, adminCookie()))).json()) as StatsResponse;
    expect(wide.days).toBe(7);
    expect(wide.read.readCap).toBe(60);

    // 단일 테넌트 조회는 날짜 수만큼만 읽는다(읽기 N회).
    const member = (await (
      await proxyStatsGet(get(`${STATS}?days=99`, userCookie("alice")))
    ).json()) as StatsResponse;
    expect(member.days).toBe(7);
    expect(member.read.scanned).toBe(7);

    const narrow = (await (
      await proxyStatsGet(get(`${STATS}?days=0`, userCookie("alice")))
    ).json()) as StatsResponse;
    expect(narrow.days).toBe(1);
    expect(narrow.read.scanned).toBe(1);
  });

  it("30초 캐시를 쓰고 fresh=1 로 건너뛴다", async () => {
    await seedStats(ALICE, TODAY, 1);
    const first = (await (await proxyStatsGet(get(STATS, userCookie("alice")))).json()) as StatsResponse;
    expect(first.read.cached).toBe(false);

    await seedStats(ALICE, TODAY, 7);
    const cached = (await (await proxyStatsGet(get(STATS, userCookie("alice")))).json()) as StatsResponse;
    expect(cached.read.cached).toBe(true);
    expect(cached.totals.calls).toBe(1);

    const fresh = (await (
      await proxyStatsGet(get(`${STATS}?fresh=1`, userCookie("alice")))
    ).json()) as StatsResponse;
    expect(fresh.read.cached).toBe(false);
    expect(fresh.totals.calls).toBe(7);
  });

  it("flush 규칙을 응답에 알린다", async () => {
    const data = (await (await proxyStatsGet(get(STATS, userCookie("alice")))).json()) as StatsResponse;
    expect(data.flush).toMatchObject({ eventsPerFlush: 8, intervalSeconds: 60, maxWritesPerHour: 240, enabled: true });
    expect(data.note).toContain("uid");
  });
});

describe("프록시 호출 → 요약 기록(런타임 연결)", () => {
  it("프록시 호출 1회가 테넌트 날짜 문서에 남고 조회에 보인다", async () => {
    const cookie = userCookie("alice");
    const created = await slotsPost(
      post(
        "http://localhost/api/slots",
        {
          providerId: "openai",
          label: "1순위",
          apiKey: "sk-test-alice-1234567890abcdef",
          monthlyQuota: 100,
          tier: "personal",
        },
        cookie,
      ),
    );
    expect(created.status).toBe(201);

    const proxied = await proxyPost(post("http://localhost/api/v1/proxy", { providerId: "openai" }, cookie));
    expect(proxied.status).toBe(200);

    const doc = await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, TODAY));
    expect(doc).toMatchObject({ tenant: ALICE, dayKey: TODAY, calls: 1, success: 1 });
    expect(JSON.stringify(doc)).not.toContain("sk-test-alice");

    invalidateProxyStatsCache();
    const data = (await (await proxyStatsGet(get(STATS, cookie))).json()) as StatsResponse;
    expect(data.totals.calls).toBe(1);
    expect(data.rows[0]).toMatchObject({ dayKey: TODAY, calls: 1, success: 1 });
    expect(data.flush.eventsPerFlush).toBe(8);
  });

  it("가드에서 막힌 호출은 차단으로 센다", async () => {
    const cookie = userCookie("alice");
    const blocked = await proxyPost(
      post("http://localhost/api/v1/proxy", { providerId: "openai", path: "/../secret" }, cookie),
    );
    expect(blocked.status).toBe(400);

    const doc = await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, TODAY));
    expect(doc).toMatchObject({ tenant: ALICE, calls: 1, success: 0, failed: 0, blocked: 1 });
  });
});

describe("공유 호출 소유자 통계(shared)", () => {
  async function prepareShare(): Promise<{ code: string }> {
    const owner = userCookie("alice");
    await slotsPost(
      post(
        "http://localhost/api/slots",
        { providerId: "openai", label: "공유 키", apiKey: "sk-share-1234567890abcdef" },
        owner,
      ),
    );
    const created = await invitesPost(
      post(
        "http://localhost/api/share/invites",
        { label: "팀 공유", slotIds: "all", perDayCalls: 5, ttlDays: 7 },
        owner,
      ),
    );
    expect(created.status).toBe(201);
    const { code } = (await created.json()) as { code: string };
    const redeemed = await redeemPost(post("http://localhost/api/share/redeem", { code }, userCookie("bob")));
    expect(redeemed.status).toBe(200);
    return { code };
  }

  it("공유 호출이 소유자 문서에 남고 소유자 조회에 보인다", async () => {
    const { code } = await prepareShare();
    const called = await sharedProxyPost(
      post(`http://localhost/api/v1/share/${code}`, { providerId: "openai", prompt: "hi" }, userCookie("bob")),
      { params: Promise.resolve({ code }) },
    );
    expect(called.status).toBe(200);

    const doc = await getDocStore().get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, TODAY));
    expect(doc).toMatchObject({ tenant: ALICE, dayKey: TODAY, calls: 1, success: 1, callers: 1 });
    expect(doc?.callerKeys).toEqual([BOB]);
    expect(JSON.stringify(doc)).not.toContain("u_alice");
    expect(JSON.stringify(doc)).not.toContain("sk-share-1234567890abcdef");

    // 실행자 쪽 요약도 그대로 남는다(컬렉션이 다르다).
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(BOB, TODAY))).toMatchObject({ calls: 1 });
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, TODAY))).toBeNull();

    const ownerView = (await (await proxyStatsGet(get(`${STATS}?fresh=1`, userCookie("alice")))).json()) as StatsResponse;
    expect(ownerView.shared?.available).toBe(true);
    expect(ownerView.shared?.collection).toBe(PROXY_SHARE_STATS);
    expect(ownerView.shared?.totals).toMatchObject({ calls: 1, success: 1, callers: 1, callersCapped: false });
    expect(ownerView.shared?.rows[0]).toMatchObject({ dayKey: TODAY, calls: 1, callers: 1 });
    expect(ownerView.shared?.note).toContain("호출자 라벨");

    // 호출자(bob)의 소유자 통계에는 남지 않는다.
    const callerView = (await (await proxyStatsGet(get(`${STATS}?fresh=1`, userCookie("bob")))).json()) as StatsResponse;
    expect(callerView.shared?.totals.calls).toBe(0);
    expect(callerView.shared?.rows).toEqual([]);
  });

  it("공유 호출이 없으면 빈 요약을 준다", async () => {
    const data = (await (await proxyStatsGet(get(STATS, userCookie("alice")))).json()) as StatsResponse;
    expect(data.shared).not.toBeNull();
    expect(data.shared?.available).toBe(true);
    expect(data.shared?.rows).toEqual([]);
    expect(data.shared?.read.scanned).toBe(7);
    expect(data.sharedNote).toBeNull();
  });

  it("관리자 전체 뷰는 소유 테넌트별 표를 주고, 테넌트 지정 시 그 테넌트 것을 준다", async () => {
    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, TODAY), {
      tenant: ALICE,
      dayKey: TODAY,
      calls: 2,
      success: 2,
      callers: 1,
      callerKeys: [BOB],
      updatedAt: Date.now(),
    });
    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(BOB, TODAY), {
      tenant: BOB,
      dayKey: TODAY,
      calls: 1,
      success: 0,
      blocked: 1,
      callers: 1,
      callerKeys: [ALICE],
      updatedAt: Date.now(),
    });

    const all = (await (await proxyStatsGet(get(`${STATS}?fresh=1`, adminCookie()))).json()) as StatsResponse;
    expect(all.scope).toBe("all");
    expect(all.shared?.scope).toBe("all");
    expect(all.shared?.tenant).toBeNull();
    expect(all.shared?.tenants?.map((tenant) => [tenant.tenant, tenant.calls])).toEqual([
      [ALICE, 2],
      [BOB, 1],
    ]);
    expect(all.shared?.totals).toMatchObject({ calls: 3, success: 2, blocked: 1, callers: 2 });
    expect(all.shared?.read.truncated).toBe(false);
    expect(all.shared?.read.readCap).toBe(60);
    expect(all.sharedNote).toContain("전체 뷰");

    const one = (await (
      await proxyStatsGet(get(`${STATS}?owner=${ALICE}&fresh=1`, adminCookie()))
    ).json()) as StatsResponse;
    expect(one.shared?.scope).toBe("tenant");
    expect(one.shared?.totals.calls).toBe(2);
    expect(one.shared?.tenant).toBe(ALICE);
    expect(one.shared?.tenants).toBeNull();

    // 전체 뷰 응답에도 uid·이메일 원문은 없다.
    const serialized = JSON.stringify(all);
    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("alice@example.com");
  });

  it("회원은 owner=all 을 보내도 본인 소유자 통계만 본다", async () => {
    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, TODAY), {
      tenant: ALICE,
      dayKey: TODAY,
      calls: 2,
      success: 2,
      callers: 1,
      callerKeys: [BOB],
    });
    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(BOB, TODAY), {
      tenant: BOB,
      dayKey: TODAY,
      calls: 7,
      callers: 1,
      callerKeys: [ALICE],
    });

    const mine = (await (
      await proxyStatsGet(get(`${STATS}?owner=all&fresh=1`, userCookie("alice")))
    ).json()) as StatsResponse;
    expect(mine.scope).toBe("self");
    expect(mine.shared?.scope).toBe("tenant");
    expect(mine.shared?.tenant).toBe(ALICE);
    expect(mine.shared?.totals.calls).toBe(2);
    expect(mine.shared?.tenants).toBeNull();
  });

  it("관리자 전체 뷰 공유 통계도 30초 캐시를 쓴다", async () => {
    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, TODAY), {
      tenant: ALICE,
      dayKey: TODAY,
      calls: 1,
      callers: 1,
      callerKeys: [BOB],
    });
    const first = (await (await proxyStatsGet(get(`${STATS}?fresh=1`, adminCookie()))).json()) as StatsResponse;
    expect(first.shared?.totals.calls).toBe(1);

    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(BOB, TODAY), {
      tenant: BOB,
      dayKey: TODAY,
      calls: 5,
      callers: 1,
      callerKeys: [ALICE],
    });
    const cached = (await (await proxyStatsGet(get(STATS, adminCookie()))).json()) as StatsResponse;
    expect(cached.shared?.read.cached).toBe(true);
    expect(cached.shared?.totals.calls).toBe(1);

    const fresh = (await (
      await proxyStatsGet(get(`${STATS}?fresh=1`, adminCookie()))
    ).json()) as StatsResponse;
    expect(fresh.shared?.totals.calls).toBe(6);
  });

  it("공유 통계도 30초 캐시를 쓴다", async () => {
    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, TODAY), {
      tenant: ALICE,
      dayKey: TODAY,
      calls: 1,
      callers: 1,
      callerKeys: [BOB],
    });
    const first = (await (await proxyStatsGet(get(`${STATS}?fresh=1`, userCookie("alice")))).json()) as StatsResponse;
    expect(first.shared?.totals.calls).toBe(1);

    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, TODAY), {
      tenant: ALICE,
      dayKey: TODAY,
      calls: 9,
      callers: 1,
      callerKeys: [BOB],
    });
    const cached = (await (await proxyStatsGet(get(STATS, userCookie("alice")))).json()) as StatsResponse;
    expect(cached.shared?.totals.calls).toBe(1);

    const fresh = (await (await proxyStatsGet(get(`${STATS}?fresh=1`, userCookie("alice")))).json()) as StatsResponse;
    expect(fresh.shared?.totals.calls).toBe(9);
  });
});
