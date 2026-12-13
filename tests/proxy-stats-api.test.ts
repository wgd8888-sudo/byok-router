import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as proxyStatsGet } from "@/app/api/v1/proxy/stats/route";
import { POST as proxyPost } from "@/app/api/v1/proxy/route";
import { POST as slotsPost } from "@/app/api/slots/route";
import { auditActorLabel } from "@/src/lib/audit";
import { SESSION_COOKIE, issueSession } from "@/src/lib/auth";
import { getDocStore, resetDocStoreForTests } from "@/src/lib/doc-store";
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
