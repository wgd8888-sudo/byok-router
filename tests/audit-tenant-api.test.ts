import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as auditGet } from "@/app/api/v1/audit/route";
import { POST as slotsPost } from "@/app/api/slots/route";
import { DELETE as slotDelete } from "@/app/api/slots/[id]/route";
import { POST as proxyPost } from "@/app/api/v1/proxy/route";
import { POST as invitesPost } from "@/app/api/share/invites/route";
import { POST as redeemPost } from "@/app/api/share/redeem/route";
import { POST as sharedProxyPost } from "@/app/api/v1/share/[code]/route";
import { auditActorLabel, resetAudit } from "@/src/lib/audit";
import { invalidatePersistedAuditAllCache, resetAuditTrailGateForTests } from "@/src/lib/audit-trail";
import { SESSION_COOKIE, issueSession } from "@/src/lib/auth";
import { resetDocStoreForTests } from "@/src/lib/doc-store";
import { resetRepositoryForTests } from "@/src/lib/repository";
import { issueUserSession } from "@/src/lib/session-user";

const ENV_KEYS = ["BYOK_ADMIN_PASSWORD", "BYOK_SESSION_SECRET", "BYOK_INSECURE_COOKIES"] as const;
const savedEnv: Record<string, string | undefined> = {};

const ALICE = auditActorLabel("u_alice");
const BOB = auditActorLabel("u_bob");

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.BYOK_ADMIN_PASSWORD = "test-admin-password";
  process.env.BYOK_SESSION_SECRET = "test-session-secret-xyz";
  process.env.BYOK_INSECURE_COOKIES = "1";
  resetRepositoryForTests();
  resetAudit();
  resetAuditTrailGateForTests();
  invalidatePersistedAuditAllCache();
  resetDocStoreForTests();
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

const AUDIT = "http://localhost/api/v1/audit";

interface AuditResponse {
  entries: Array<{ seq: number; event: string; actor?: string; ownerActor?: string; hash: string }>;
  total: number;
  matched: number;
  scope: "all" | "self" | "tenant";
  actor: string | null;
  selfActor: string;
  tenants: Array<{ actor: string; count: number }> | null;
  chain: { valid: boolean; checked: number; scope: string };
  persisted: PersistedTrail | null;
  persistedAll: PersistedTrailAll | null;
  persistedHow: string;
  persistedAllNote?: string;
}

interface PersistedTrailAll {
  available: boolean;
  tenants: Array<{
    tenant: string;
    kept: number;
    total: number;
    selfValid: boolean;
    invalidSeq: number[];
    updatedAt: number;
    latest: { seq: number; event: string; actor?: string; slotId?: string } | null;
  }>;
  scanned: number;
  truncated: boolean;
  readCap: number;
  cached: boolean;
  ageMs: number;
}

interface PersistedTrail {
  available: boolean;
  tenant: string;
  entries: Array<{ seq: number; event: string; actor?: string; slotId?: string; note?: string; hash: string }>;
  kept: number;
  total: number;
  selfValid: boolean;
  invalidSeq: number[];
}

async function readAudit(url: string, cookie?: string): Promise<{ status: number; data: AuditResponse }> {
  const response = await auditGet(get(url, cookie));
  return { status: response.status, data: (await response.json()) as AuditResponse };
}

/** alice 슬롯 + 프록시, bob 슬롯까지 만들어 서로 다른 테넌트 기록을 준비한다. */
async function seedTenants(): Promise<void> {
  const slotBody = { providerId: "openai", label: "키", apiKey: "sk-audit-1234567890" };
  expect((await slotsPost(post("http://localhost/api/slots", slotBody, userCookie("alice")))).status).toBe(201);
  expect(
    (await proxyPost(post("http://localhost/api/v1/proxy", { providerId: "openai", prompt: "감사" }, userCookie("alice")))).status,
  ).toBe(200);
  expect((await slotsPost(post("http://localhost/api/slots", slotBody, userCookie("bob")))).status).toBe(201);
}

describe("GET /api/v1/audit 테넌트 필터", () => {
  it("비로그인은 401", async () => {
    const { status } = await readAudit(AUDIT);
    expect(status).toBe(401);
  });

  it("사용자는 본인 테넌트 기록만 받는다", async () => {
    await seedTenants();
    const { status, data } = await readAudit(`${AUDIT}?limit=50`, userCookie("alice"));

    expect(status).toBe(200);
    expect(data.scope).toBe("self");
    expect(data.actor).toBe(ALICE);
    expect(data.selfActor).toBe(ALICE);
    expect(data.tenants).toBeNull();
    expect(data.entries.length).toBeGreaterThan(0);
    expect(data.entries.every((entry) => entry.actor === ALICE)).toBe(true);
    expect(data.entries.some((entry) => entry.event === "proxy.request")).toBe(true);
    expect(data.total).toBe(data.matched);
    expect(data.chain).toMatchObject({ valid: true, scope: "global" });
    // bob 의 기록은 보이지 않는다.
    expect(data.entries.some((entry) => entry.actor === BOB)).toBe(false);
    // uid 원문은 응답 어디에도 없다.
    expect(JSON.stringify(data)).not.toContain("u_alice");
  });

  it("사용자가 남의 테넌트를 요청하면 403", async () => {
    await seedTenants();
    const response = await auditGet(get(`${AUDIT}?owner=${BOB}`, userCookie("alice")));
    expect(response.status).toBe(403);
    const data = (await response.json()) as { error: { code: string } };
    expect(data.error.code).toBe("forbidden_owner");
  });

  it("사용자의 owner=me 는 허용한다", async () => {
    await seedTenants();
    const { status, data } = await readAudit(`${AUDIT}?owner=me`, userCookie("bob"));
    expect(status).toBe(200);
    expect(data.actor).toBe(BOB);
    expect(data.entries.every((entry) => entry.actor === BOB)).toBe(true);
  });

  it("관리자는 전체를 보고 테넌트 목록으로 좁힐 수 있다", async () => {
    await seedTenants();

    const all = await readAudit(`${AUDIT}?limit=50`, adminCookie());
    expect(all.status).toBe(200);
    expect(all.data.scope).toBe("all");
    expect(all.data.actor).toBeNull();
    expect(all.data.entries.some((entry) => entry.actor === ALICE)).toBe(true);
    expect(all.data.entries.some((entry) => entry.actor === BOB)).toBe(true);
    expect(all.data.tenants?.map((tenant) => tenant.actor)).toEqual(expect.arrayContaining([ALICE, BOB]));
    expect(all.data.chain.valid).toBe(true);

    const aliceOnly = await readAudit(`${AUDIT}?owner=${ALICE}`, adminCookie());
    expect(aliceOnly.status).toBe(200);
    expect(aliceOnly.data.scope).toBe("tenant");
    expect(aliceOnly.data.actor).toBe(ALICE);
    expect(aliceOnly.data.entries.every((entry) => entry.actor === ALICE)).toBe(true);
    expect(aliceOnly.data.matched).toBeLessThanOrEqual(all.data.matched);
    expect(aliceOnly.data.chain.valid).toBe(true);
  });

  it("형식이 틀린 owner 는 422", async () => {
    const response = await auditGet(get(`${AUDIT}?owner=u_alice`, adminCookie()));
    expect(response.status).toBe(422);
    const data = (await response.json()) as { error: { code: string } };
    expect(data.error.code).toBe("invalid_owner");
  });

  it("공유 호출은 실행자와 소유 테넌트 모두의 감사에 남는다", async () => {
    expect(
      (
        await slotsPost(
          post(
            "http://localhost/api/slots",
            { providerId: "openai", label: "공유 키", apiKey: "sk-share-audit-1234567890" },
            userCookie("alice"),
          ),
        )
      ).status,
    ).toBe(201);
    const created = await invitesPost(
      post(
        "http://localhost/api/share/invites",
        { label: "팀", slotIds: "all", categories: [], perDayCalls: 5, ttlDays: 7 },
        userCookie("alice"),
      ),
    );
    expect(created.status).toBe(201);
    const { code } = (await created.json()) as { code: string };
    expect((await redeemPost(post("http://localhost/api/share/redeem", { code }, userCookie("bob")))).status).toBe(200);
    const call = await sharedProxyPost(
      post(`http://localhost/api/v1/share/${code}`, { providerId: "openai" }, userCookie("bob")),
      { params: Promise.resolve({ code }) },
    );
    expect(call.status).toBe(200);

    const ownerView = await readAudit(`${AUDIT}?limit=50`, userCookie("alice"));
    const sharedEntry = ownerView.data.entries.find((entry) => entry.actor === BOB);
    expect(sharedEntry).toBeDefined();
    expect(sharedEntry?.ownerActor).toBe(ALICE);

    const callerView = await readAudit(`${AUDIT}?limit=50`, userCookie("bob"));
    expect(callerView.data.entries.find((entry) => entry.actor === BOB)?.ownerActor).toBe(ALICE);

    // 제3의 테넌트에게는 보이지 않는다.
    const otherView = await readAudit(`${AUDIT}?limit=50`, userCookie("carol"));
    expect(otherView.data.entries).toHaveLength(0);
  });
});

describe("GET /api/v1/audit?persisted=1 — 보안 이벤트 영속 기록(v0.2.11)", () => {
  async function createSlot(uid: string, label = "키"): Promise<string> {
    const response = await slotsPost(
      post(
        "http://localhost/api/slots",
        { providerId: "openai", label, apiKey: `sk-trail-${uid}-1234567890` },
        userCookie(uid),
      ),
    );
    expect(response.status).toBe(201);
    return ((await response.json()) as { slot: { id: string } }).slot.id;
  }

  it("persisted 를 요청하지 않으면 영속 문서를 읽지 않고 방법만 안내한다", async () => {
    await createSlot("alice");

    const { status, data } = await readAudit(AUDIT, userCookie("alice"));
    expect(status).toBe(200);
    expect(data.persisted).toBeNull();
    expect(data.persistedHow).toContain("persisted=1");
  });

  it("사용자는 본인 테넌트의 보안 이벤트만 받고 프록시 이벤트는 저장하지 않는다", async () => {
    await createSlot("alice");
    await createSlot("bob");
    expect(
      (await proxyPost(post("http://localhost/api/v1/proxy", { providerId: "openai", prompt: "영속" }, userCookie("alice")))).status,
    ).toBe(200);

    const { data } = await readAudit(`${AUDIT}?persisted=1`, userCookie("alice"));

    expect(data.persisted).toMatchObject({ available: true, tenant: ALICE, selfValid: true, total: 1 });
    expect(data.persisted?.entries.map((entry) => entry.event)).toEqual(["slot.created"]);
    expect(data.persisted?.entries[0].actor).toBe(ALICE);
    // 프록시 요청은 메모리 체인에는 있어도 영속 기록에는 없다.
    expect(data.entries.some((entry) => entry.event === "proxy.request")).toBe(true);
    const serialized = JSON.stringify(data.persisted);
    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("sk-trail");
  });

  it("관리자는 테넌트를 지정해야 영속 기록을 받는다", async () => {
    await createSlot("alice");

    // v0.2.12: 관리자가 owner 를 생략하면 전 테넌트 요약(persistedAll)을 받고, 한 테넌트의 상세는 owner 로 지정한다.
    const all = await readAudit(`${AUDIT}?persisted=1`, adminCookie());
    expect(all.status).toBe(200);
    expect(all.data.persisted).toBeNull();
    expect(all.data.persistedAll).not.toBeNull();
    expect(all.data.persistedHow).toContain("테넌트를 고르면");

    const aliceOnly = await readAudit(`${AUDIT}?owner=${ALICE}&persisted=1`, adminCookie());
    expect(aliceOnly.data.persisted?.tenant).toBe(ALICE);
    expect(aliceOnly.data.persisted?.entries.map((entry) => entry.event)).toEqual(["slot.created"]);
  });

  it("관리자의 owner=all 은 전 테넌트 요약(persistedAll)을 준다(v0.2.12)", async () => {
    await createSlot("alice");
    await createSlot("bob");

    const { status, data } = await readAudit(`${AUDIT}?persisted=1&owner=all`, adminCookie());

    expect(status).toBe(200);
    expect(data.persisted).toBeNull();
    expect(data.persistedAll).toMatchObject({ available: true, truncated: false, readCap: 20 });
    expect(data.persistedAll?.tenants.map((tenant) => tenant.tenant).sort()).toEqual([ALICE, BOB].sort());
    expect(data.persistedAll?.tenants.every((tenant) => tenant.selfValid)).toBe(true);
    expect(data.persistedAll?.tenants.every((tenant) => tenant.latest?.event === "slot.created")).toBe(true);
    expect(data.persistedAllNote).toContain("최대 20건");
    // uid·이메일·키 원문은 없다.
    const serialized = JSON.stringify(data.persistedAll);
    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("alice@example.com");
  });

  it("사용자는 persistedAll 을 받지 못한다(본인 테넌트만)", async () => {
    await createSlot("alice");
    await createSlot("bob");

    const { data } = await readAudit(`${AUDIT}?persisted=1&owner=all`, userCookie("alice"));

    expect(data.persistedAll).toBeNull();
    expect(data.persisted?.tenant).toBe(ALICE);
    expect(JSON.stringify(data)).not.toContain(BOB);
  });

  it("전 테넌트 뷰는 30초 캐시를 써서 repeat 호출에서 다시 읽지 않는다", async () => {
    await createSlot("alice");

    const first = await readAudit(`${AUDIT}?persisted=1&owner=all`, adminCookie());
    const second = await readAudit(`${AUDIT}?persisted=1&owner=all`, adminCookie());
    const fresh = await readAudit(`${AUDIT}?persisted=1&owner=all&fresh=1`, adminCookie());

    expect(first.data.persistedAll?.cached).toBe(false);
    expect(second.data.persistedAll?.cached).toBe(true);
    expect(fresh.data.persistedAll?.cached).toBe(false);
  });

  it("사용자는 남의 테넌트 영속 기록에 닿지 못한다(403)", async () => {
    await createSlot("alice");
    const response = await auditGet(get(`${AUDIT}?owner=${BOB}&persisted=1`, userCookie("alice")));
    expect(response.status).toBe(403);
  });

  it("메모리 체인이 날아가도(재시작·인스턴스 교체) 영속 기록은 남는다", async () => {
    const slotId = await createSlot("alice");
    const removed = await slotDelete(
      new Request(`http://localhost/api/slots/${slotId}`, { method: "DELETE", headers: { cookie: userCookie("alice") } }),
      { params: Promise.resolve({ id: slotId }) },
    );
    expect(removed.status).toBe(200);

    resetAudit(); // 재시작 흉내 — 프로세스 메모리 체인만 비운다.

    const { data } = await readAudit(`${AUDIT}?persisted=1`, userCookie("alice"));
    expect(data.entries).toHaveLength(0);
    expect(data.persisted?.entries.map((entry) => entry.event)).toEqual(["slot.deleted", "slot.created"]);
    expect(data.persisted?.total).toBe(2);
    expect(data.persisted?.selfValid).toBe(true);
  });
});
