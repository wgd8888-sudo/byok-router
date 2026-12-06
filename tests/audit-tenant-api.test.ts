import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as auditGet } from "@/app/api/v1/audit/route";
import { POST as slotsPost } from "@/app/api/slots/route";
import { POST as proxyPost } from "@/app/api/v1/proxy/route";
import { POST as invitesPost } from "@/app/api/share/invites/route";
import { POST as redeemPost } from "@/app/api/share/redeem/route";
import { POST as sharedProxyPost } from "@/app/api/v1/share/[code]/route";
import { auditActorLabel, resetAudit } from "@/src/lib/audit";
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
