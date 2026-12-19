import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as healthGet } from "@/app/api/health/route";
import { GET as proxyStatsGet } from "@/app/api/v1/proxy/stats/route";
import { POST as prunePost } from "@/app/api/v1/proxy/stats/prune/route";
import { POST as proxyPost } from "@/app/api/v1/proxy/route";
import { POST as sharedProxyPost } from "@/app/api/v1/share/[code]/route";
import { POST as invitesPost } from "@/app/api/share/invites/route";
import { POST as redeemPost } from "@/app/api/share/redeem/route";
import { POST as slotsPost } from "@/app/api/slots/route";
import { auditActorLabel, listAudit } from "@/src/lib/audit";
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
import {
  STATS_PRUNE_AUTOMATION_ACTOR,
  STATS_PRUNE_TOKEN_ENV,
  STATS_PRUNE_TOKEN_HEADER,
} from "@/src/lib/prune-automation";

const ENV_KEYS = ["BYOK_ADMIN_PASSWORD", "BYOK_SESSION_SECRET", "BYOK_INSECURE_COOKIES", STATS_PRUNE_TOKEN_ENV] as const;
const savedEnv: Record<string, string | undefined> = {};

const ALICE = auditActorLabel("u_alice");
const BOB = auditActorLabel("u_bob");
const TODAY = proxyStatsDayKey(Date.now());

/** 오늘부터 N일 전의 UTC 날짜 키(시험용 문서 날짜). */
function daysAgoKey(days: number): string {
  const base = new Date(`${TODAY}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() - days);
  return base.toISOString().slice(0, 10);
}

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.BYOK_ADMIN_PASSWORD = "test-admin-password";
  process.env.BYOK_SESSION_SECRET = "test-session-secret-xyz";
  process.env.BYOK_INSECURE_COOKIES = "1";
  delete process.env[STATS_PRUNE_TOKEN_ENV];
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

/** 헤더를 더해 정리 요청을 만든다(자동 정리 토큰 시험용). */
function postWithHeaders(url: string, body: unknown, headers: Record<string, string>, cookie?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

const STATS = "http://localhost/api/v1/proxy/stats";

interface StatsResponse {
  scope: "all" | "self" | "tenant";
  tenant: string | null;
  selfActor: string;
  isAdmin?: boolean;
  rates?: { successRate: number | null; fallbackRate: number | null; blockRate: number | null };
  retention?: { days: number; minDays: number; maxDays: number; pruneApi: string };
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
    expect(data.read.scanned).toBe(30);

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
    expect(mine.read.scanned).toBe(30);

    const one = (await (await proxyStatsGet(get(`${STATS}?owner=${BOB}`, adminCookie()))).json()) as StatsResponse;
    expect(one.scope).toBe("tenant");
    expect(one.totals.calls).toBe(5);
  });

  it("days 를 상·하한으로 정규화한다", async () => {
    const wide = (await (await proxyStatsGet(get(`${STATS}?days=99`, adminCookie()))).json()) as StatsResponse;
    expect(wide.days).toBe(30);
    expect(wide.read.readCap).toBe(60);

    // 단일 테넌트 조회는 날짜 수만큼만 읽는다(읽기 N회).
    const member = (await (
      await proxyStatsGet(get(`${STATS}?days=99`, userCookie("alice")))
    ).json()) as StatsResponse;
    expect(member.days).toBe(30);
    expect(member.read.scanned).toBe(30);

    const narrow = (await (
      await proxyStatsGet(get(`${STATS}?days=0`, userCookie("alice")))
    ).json()) as StatsResponse;
    expect(narrow.days).toBe(1);
    expect(narrow.read.scanned).toBe(1);

    // 화면의 기간 전환(오늘·7·14·30일)이 그대로 통한다.
    for (const windowDays of [1, 7, 14, 30]) {
      const view = (await (
        await proxyStatsGet(get(`${STATS}?days=${windowDays}&fresh=1`, userCookie("alice")))
      ).json()) as StatsResponse;
      expect(view.days).toBe(windowDays);
      expect(view.read.scanned).toBe(windowDays);
    }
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

  it("관리자 여부·기간 선택·성공·폴백 비율·보관 정책을 함께 알린다", async () => {
    await seedStats(ALICE, TODAY, 4);
    await seedStats(ALICE, daysAgoKey(1), 2);
    const data = (await (
      await proxyStatsGet(get(`${STATS}?days=7&fresh=1`, userCookie("alice")))
    ).json()) as StatsResponse;
    expect(data.isAdmin).toBe(false);
    // seed 는 성공만 넣으므로 성공률 100%, 폴백은 0% 다.
    expect(data.rates).toEqual({ successRate: 100, fallbackRate: 0, blockRate: 0 });
    expect(data.retention).toMatchObject({ days: 30, minDays: 7, maxDays: 90, pruneApi: "/api/v1/proxy/stats/prune" });

    const admin = (await (await proxyStatsGet(get(STATS, adminCookie()))).json()) as StatsResponse;
    expect(admin.isAdmin).toBe(true);

    // 기록이 없으면 비율을 계산하지 않는다(null).
    const emptyMember = (await (
      await proxyStatsGet(get(`${STATS}?fresh=1`, userCookie("carol")))
    ).json()) as StatsResponse;
    expect(emptyMember.rates).toEqual({ successRate: null, fallbackRate: null, blockRate: null });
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
    expect(data.shared?.read.scanned).toBe(30);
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

  it("관리자 전체 뷰는 소유 테넌트별 날짜 행(tenantRows)을 추가 읽기 없이 함께 준다(v0.2.18)", async () => {
    const yesterday = daysAgoKey(1);
    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, yesterday), {
      tenant: ALICE,
      dayKey: yesterday,
      calls: 4,
      success: 4,
      attempts: 4,
      latencyMsTotal: 400,
      callers: 1,
      callerKeys: [BOB],
      updatedAt: Date.now(),
    });
    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, TODAY), {
      tenant: ALICE,
      dayKey: TODAY,
      calls: 2,
      success: 1,
      attempts: 3,
      fallbacks: 1,
      latencyMsTotal: 600,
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

    const all = (await (await proxyStatsGet(get(`${STATS}?fresh=1`, adminCookie()))).json()) as StatsResponse & {
      shared: { tenantRows?: Array<{ tenant: string; dayKey: string; calls: number; success: number; attempts: number; fallbacks: number; latencyMsAvg: number }> | null };
    };
    const tenantRows = all.shared?.tenantRows ?? [];
    // 테넌트 순 → 최근 날짜 순으로 정렬, 이미 읽은 문서 수(scanned)를 늘리지 않는다.
    expect(tenantRows.map((row) => [row.tenant, row.dayKey, row.calls])).toEqual([
      [ALICE, TODAY, 2],
      [ALICE, yesterday, 4],
      [BOB, TODAY, 1],
    ]);
    expect(tenantRows[0]).toMatchObject({ success: 1, attempts: 3, fallbacks: 1, latencyMsAvg: 300 });
    expect(all.shared?.read.scanned).toBeLessThanOrEqual(61);

    // 테넌트 지정(owner=) 조회는 종전처럼 그 테넌트의 rows[] 만 준다(tenantRows 없음).
    const one = (await (
      await proxyStatsGet(get(`${STATS}?owner=${ALICE}&fresh=1`, adminCookie()))
    ).json()) as StatsResponse & { shared: { tenantRows?: unknown; rows: Array<{ dayKey: string; calls: number }> } };
    expect(one.shared.tenantRows).toBeNull();
    expect(one.shared.rows.map((row) => row.calls)).toEqual([2, 4]);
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

describe("POST /api/v1/proxy/stats/prune — 보관 정리(v0.2.16)", () => {
  const PRUNE = "http://localhost/api/v1/proxy/stats/prune";
  const daysAgo = daysAgoKey;

  interface PruneResponse {
    ok: boolean;
    dryRun: boolean;
    retention: { days: number; defaultDays: number; minDays: number; maxDays: number; cutoffDayKey: string; today: string };
    limits: { scanCap: number; deleteCap: number };
    collections: Array<{
      collection: string;
      scanned: number;
      candidates: number;
      selected: number;
      deleted: number;
      failed: number;
      skipped: number;
      truncated: boolean;
      order: "dayKey" | "id";
      error: string | null;
    }>;
    totals: { candidates: number; selected: number; deleted: number; failed: number; more: boolean; available: boolean };
    message: string;
    note: string;
  }

  it("비로그인 401 · 일반 회원 403 이고 아무 문서도 지우지 않는다", async () => {
    await seedStats(ALICE, daysAgo(60), 3);
    const anonymous = await prunePost(post(PRUNE, {}));
    expect(anonymous.status).toBe(401);
    const member = await prunePost(post(PRUNE, { dryRun: false }, userCookie("alice")));
    expect(member.status).toBe(403);
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(60)))).not.toBeNull();
  });

  it("관리자 미리보기(dryRun)는 후보만 알려주고 지우지 않는다", async () => {
    await seedStats(ALICE, daysAgo(60), 3);
    await seedStats(ALICE, daysAgo(3), 2);

    const response = await prunePost(post(PRUNE, { dryRun: true }, adminCookie()));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const data = (await response.json()) as PruneResponse;
    expect(data.dryRun).toBe(true);
    expect(data.retention.days).toBe(30);
    expect(data.retention.cutoffDayKey).toBe(daysAgo(29));
    expect(data.totals.candidates).toBe(1);
    expect(data.totals.deleted).toBe(0);
    expect(data.collections.every((row) => row.deleted === 0)).toBe(true);
    expect(data.message).toContain("미리보기");

    // 아무것도 지우지 않았다.
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(60)))).not.toBeNull();
  });

  it("관리자 실행은 보관 기간이 지난 문서만 지운다(최근 문서·다른 컬렉션 유지)", async () => {
    await seedStats(ALICE, daysAgo(60), 3);
    await seedStats(ALICE, daysAgo(29), 1); // 보관 경계 — 남는다
    await seedStats(ALICE, daysAgo(3), 2);
    await getDocStore().put(PROXY_SHARE_STATS, shareStatsDocId(BOB, daysAgo(45)), {
      tenant: BOB,
      dayKey: daysAgo(45),
      calls: 4,
      callers: 1,
    });
    await getDocStore().put("otherCollection", "keep_me", { note: "통계가 아니다" });

    const response = await prunePost(post(PRUNE, {}, adminCookie()));
    expect(response.status).toBe(200);
    const data = (await response.json()) as PruneResponse;
    expect(data.dryRun).toBe(false);
    expect(data.totals.deleted).toBe(2);

    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(60)))).toBeNull();
    expect(await getDocStore().get(PROXY_SHARE_STATS, shareStatsDocId(BOB, daysAgo(45)))).toBeNull();
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(29)))).not.toBeNull();
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(3)))).not.toBeNull();
    expect(await getDocStore().get("otherCollection", "keep_me")).not.toBeNull();

    // 응답에 uid·이메일·키 원문이 없다.
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("alice@example.com");
  });

  it("삭제는 한 번에 20건까지만 하고 more 로 남은 후보를 알린다", async () => {
    for (let index = 0; index < 25; index += 1) {
      await seedStats(ALICE, daysAgo(40 + index), 1);
    }
    const first = (await (await prunePost(post(PRUNE, {}, adminCookie()))).json()) as PruneResponse;
    expect(first.totals.candidates).toBe(25);
    expect(first.totals.selected).toBe(20);
    expect(first.totals.deleted).toBe(20);
    expect(first.totals.more).toBe(true);
    expect(first.limits.deleteCap).toBe(20);
    expect(first.limits.scanCap).toBe(40);
    // 오래된 날짜부터 지우므로 가장 오래된 64일 전 문서가 사라지고 40일 전(최근)이 남는다.
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(64)))).toBeNull();
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(40)))).not.toBeNull();

    const second = (await (await prunePost(post(PRUNE, {}, adminCookie()))).json()) as PruneResponse;
    expect(second.totals.deleted).toBe(5);
    expect(second.totals.more).toBe(false);
  });

  it("보관 기간을 7~90일로 클램프한다", async () => {
    const narrow = (await (
      await prunePost(post(PRUNE, { dryRun: true, retentionDays: 1 }, adminCookie()))
    ).json()) as PruneResponse;
    expect(narrow.retention.days).toBe(7);
    expect(narrow.retention.cutoffDayKey).toBe(daysAgo(6));

    const wide = (await (
      await prunePost(post(PRUNE, { dryRun: true, retentionDays: 999 }, adminCookie()))
    ).json()) as PruneResponse;
    expect(wide.retention.days).toBe(90);

    const odd = (await (
      await prunePost(post(PRUNE, { dryRun: true, retentionDays: "abc" }, adminCookie()))
    ).json()) as PruneResponse;
    expect(odd.retention.days).toBe(30);
  });

  it("감사 로그에 stats.prune 이 테넌트 라벨·건수만 남는다", async () => {
    await seedStats(ALICE, daysAgo(60), 3);
    const response = await prunePost(post(PRUNE, {}, adminCookie()));
    expect(response.status).toBe(200);

    const entry = listAudit(50).find((item) => item.event === "stats.prune");
    expect(entry).toBeTruthy();
    expect(entry?.actor).toMatch(/^t_[a-f0-9]{12}$/);
    expect(entry?.note).toContain("삭제 1건");
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain("u_");
    expect(serialized).not.toContain("sk-");
  });

  it("정리 뒤 조회는 캐시를 건너뛰고 지운 문서를 보지 않는다", async () => {
    await seedStats(ALICE, daysAgo(60), 3);
    await seedStats(ALICE, TODAY, 2);
    const before = (await (
      await proxyStatsGet(get(`${STATS}?days=30&fresh=1`, userCookie("alice")))
    ).json()) as StatsResponse;
    expect(before.read.scanned).toBe(30);

    const pruned = await prunePost(post(PRUNE, {}, adminCookie()));
    expect(pruned.status).toBe(200);
    // 정리는 조회 캐시도 비운다 — 다음 조회는 저장소에서 다시 읽는다.
    const after = (await (await proxyStatsGet(get(`${STATS}?days=30`, userCookie("alice")))).json()) as StatsResponse;
    expect(after.read.cached).toBe(false);
    expect(after.rows.every((row) => row.dayKey !== daysAgo(60))).toBe(true);
    expect(after.rows.some((row) => row.dayKey === TODAY)).toBe(true);
  });
});

describe("POST /api/v1/proxy/stats/prune — 자동 정리 토큰(v0.2.19 · 백로그 #30)", () => {
  const PRUNE = "http://localhost/api/v1/proxy/stats/prune";
  const TOKEN = "smoke-prune-token-0123456789abcdef"; // 35자
  const daysAgo = daysAgoKey;

  interface AutomationPruneResponse {
    ok: boolean;
    dryRun: boolean;
    via: "session" | "automation";
    retention: { days: number; cutoffDayKey: string; today: string };
    collections: Array<{ collection: string; scanned: number; candidates: number; deleted: number }>;
    totals: { candidates: number; selected: number; deleted: number; failed: number; more: boolean };
    message: string;
  }

  it("환경변수 미설정이면 토큰 헤더만으로는 401 이고 아무것도 지우지 않는다(비활성 유지)", async () => {
    await seedStats(ALICE, daysAgo(60), 3);
    const response = await prunePost(postWithHeaders(PRUNE, {}, { authorization: `Bearer ${TOKEN}` }));
    expect(response.status).toBe(401);
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(60)))).not.toBeNull();
  });

  it("24자 미만 환경변수는 설정으로 치지 않아 토큰 경로가 비활성화된다", async () => {
    process.env[STATS_PRUNE_TOKEN_ENV] = "too-short-token";
    await seedStats(ALICE, daysAgo(60), 3);
    const response = await prunePost(
      postWithHeaders(PRUNE, {}, { authorization: "Bearer too-short-token" }),
    );
    expect(response.status).toBe(401);
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(60)))).not.toBeNull();
  });

  it("유효한 Bearer 토큰은 관리자 세션 없이 정리를 실행한다(via automation · 감사 라벨 분리 · 토큰 미노출)", async () => {
    process.env[STATS_PRUNE_TOKEN_ENV] = TOKEN;
    await seedStats(ALICE, daysAgo(60), 3);
    await seedStats(ALICE, daysAgo(3), 2);

    const response = await prunePost(
      postWithHeaders(PRUNE, {}, { authorization: `Bearer ${TOKEN}` }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const data = (await response.json()) as AutomationPruneResponse;
    expect(data.ok).toBe(true);
    expect(data.via).toBe("automation");
    expect(data.dryRun).toBe(false);
    expect(data.retention.days).toBe(30);
    expect(data.totals.deleted).toBe(1);
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(60)))).toBeNull();
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(3)))).not.toBeNull();

    // 응답에 토큰·uid·이메일 원문이 없다.
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("alice@example.com");

    // 감사에는 자동 토큰 전용 라벨과 "자동 토큰" 표시가 남고 토큰은 없다.
    const entry = listAudit(50).find((item) => item.event === "stats.prune");
    expect(entry?.actor).toBe(STATS_PRUNE_AUTOMATION_ACTOR);
    expect(entry?.actor).toMatch(/^t_[a-f0-9]{12}$/);
    expect(entry?.note).toContain("자동 토큰");
    expect(entry?.note).toContain("삭제 1건");
    expect(JSON.stringify(entry)).not.toContain(TOKEN);
  });

  it("x-byok-prune-token 대체 헤더 + dryRun 미리보기는 지우지 않고 후보만 알린다", async () => {
    process.env[STATS_PRUNE_TOKEN_ENV] = TOKEN;
    await seedStats(ALICE, daysAgo(60), 3);

    const response = await prunePost(
      postWithHeaders(PRUNE, { dryRun: true }, { [STATS_PRUNE_TOKEN_HEADER]: TOKEN }),
    );
    expect(response.status).toBe(200);
    const data = (await response.json()) as AutomationPruneResponse;
    expect(data.via).toBe("automation");
    expect(data.dryRun).toBe(true);
    expect(data.totals.candidates).toBe(1);
    expect(data.totals.deleted).toBe(0);
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(60)))).not.toBeNull();
  });

  it("틀린 토큰은 401 invalid_prune_token 이고 지우지 않는다", async () => {
    process.env[STATS_PRUNE_TOKEN_ENV] = TOKEN;
    await seedStats(ALICE, daysAgo(60), 3);

    const response = await prunePost(
      postWithHeaders(PRUNE, {}, { authorization: `Bearer ${'w'.repeat(TOKEN.length)}` }),
    );
    expect(response.status).toBe(401);
    const data = (await response.json()) as { error: { code: string; message: string } };
    expect(data.error.code).toBe("invalid_prune_token");
    expect(JSON.stringify(data)).not.toContain(TOKEN);
    expect(await getDocStore().get(PROXY_STATS, proxyStatsDocId(ALICE, daysAgo(60)))).not.toBeNull();
  });

  it("토큰 경로도 보관 기간 클램프와 삭제 상한 20건은 그대로 지킨다", async () => {
    process.env[STATS_PRUNE_TOKEN_ENV] = TOKEN;
    for (let index = 0; index < 25; index += 1) {
      await seedStats(ALICE, daysAgo(40 + index), 1);
    }
    const response = await prunePost(
      postWithHeaders(PRUNE, { retentionDays: 1 }, { authorization: `Bearer ${TOKEN}` }),
    );
    const data = (await response.json()) as AutomationPruneResponse;
    expect(response.status).toBe(200);
    // 1 → 7일로 클램프되어 40일 전 문서들은 여전히 만료, 상한 20건만 지운다.
    expect(data.retention.days).toBe(7);
    expect(data.totals.deleted).toBe(20);
    expect(data.totals.more).toBe(true);
  });

  it("관리자 세션 경로는 그대로 동작하고 via session 으로 구분된다", async () => {
    process.env[STATS_PRUNE_TOKEN_ENV] = TOKEN;
    await seedStats(ALICE, daysAgo(60), 3);
    const response = await prunePost(post(PRUNE, {}, adminCookie()));
    expect(response.status).toBe(200);
    const data = (await response.json()) as AutomationPruneResponse;
    expect(data.via).toBe("session");
    expect(data.totals.deleted).toBe(1);
    const entry = listAudit(50).find((item) => item.event === "stats.prune");
    expect(entry?.actor).not.toBe(STATS_PRUNE_AUTOMATION_ACTOR);
    expect(entry?.note).not.toContain("자동 토큰");
  });

  it("통계·health 가 자동 정리 토큰 설정 여부만 알리고 토큰 값은 싣지 않는다", async () => {
    // 미설정 상태.
    const statsOff = (await (
      await proxyStatsGet(get(`${STATS}?fresh=1`, adminCookie()))
    ).json()) as StatsResponse & { retention?: { automation?: { enabled: boolean; envVar: string } } };
    expect(statsOff.retention?.automation).toMatchObject({ enabled: false, envVar: STATS_PRUNE_TOKEN_ENV });
    const healthOff = (await (await healthGet()).json()) as {
      version: string;
      proxyStats: { pruneAutomation: { configured: boolean; envVar: string; header: string } };
      features: { pruneAutomation: string };
    };
    expect(healthOff.version).toBe("0.2.19");
    expect(healthOff.proxyStats.pruneAutomation.configured).toBe(false);
    expect(healthOff.proxyStats.pruneAutomation.envVar).toBe(STATS_PRUNE_TOKEN_ENV);
    expect(healthOff.features.pruneAutomation).toContain("Authorization: Bearer");

    // 설정 상태 — 어느 응답에도 토큰 원문은 없다.
    process.env[STATS_PRUNE_TOKEN_ENV] = TOKEN;
    const statsOnResponse = await proxyStatsGet(get(`${STATS}?fresh=1`, adminCookie()));
    const statsOn = (await statsOnResponse.json()) as StatsResponse & {
      retention?: { automation?: { enabled: boolean; header: string } };
    };
    expect(statsOn.retention?.automation).toMatchObject({ enabled: true, header: STATS_PRUNE_TOKEN_HEADER });
    const healthOnResponse = await healthGet();
    const healthOn = (await healthOnResponse.json()) as {
      proxyStats: { pruneAutomation: { configured: boolean; actor: string } };
    };
    expect(healthOn.proxyStats.pruneAutomation.configured).toBe(true);
    expect(healthOn.proxyStats.pruneAutomation.actor).toBe(STATS_PRUNE_AUTOMATION_ACTOR);
    expect(JSON.stringify(statsOn)).not.toContain(TOKEN);
    expect(JSON.stringify(healthOn)).not.toContain(TOKEN);
  });
});
