import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as slotsGet, POST as slotsPost } from "@/app/api/slots/route";
import { DELETE as slotDelete } from "@/app/api/slots/[id]/route";
import { POST as proxyPost } from "@/app/api/v1/proxy/route";
import { POST as firebaseLogin } from "@/app/api/auth/firebase/route";
import { GET as sessionGet } from "@/app/api/auth/session/route";
import { resetAudit } from "@/src/lib/audit";
import { resetDocStoreForTests } from "@/src/lib/doc-store";
import { resetRepositoryForTests } from "@/src/lib/repository";
import { issueUserSession } from "@/src/lib/session-user";
import { issueSession, SESSION_COOKIE } from "@/src/lib/auth";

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

function userCookie(uid: string, email = `${uid}@example.com`): string {
  const session = issueUserSession(uid, email);
  return `byok_user_session=${encodeURIComponent(session.token)}`;
}

function adminCookie(): string {
  const session = issueSession();
  return `${SESSION_COOKIE}=${encodeURIComponent(session.token)}`;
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

const slotBody = {
  providerId: "openai",
  label: "내 키",
  apiKey: "sk-test-1234567890",
  monthlyQuota: 100,
};

describe("tenant isolation", () => {
  it("비로그인 요청은 401", async () => {
    const response = await slotsGet(get("http://localhost/api/slots"));
    expect(response.status).toBe(401);
  });

  it("사용자는 자기 슬롯만 본다", async () => {
    const created = await slotsPost(post("http://localhost/api/slots", slotBody, userCookie("alice")));
    expect(created.status).toBe(201);

    const alice = (await (await slotsGet(get("http://localhost/api/slots", userCookie("alice")))).json()) as {
      slots: unknown[];
      principal: { kind: string };
    };
    expect(alice.slots).toHaveLength(1);
    expect(alice.principal.kind).toBe("user");

    const bob = (await (await slotsGet(get("http://localhost/api/slots", userCookie("bob")))).json()) as {
      slots: unknown[];
    };
    expect(bob.slots).toHaveLength(0);
  });

  it("남의 슬롯 ID 로는 삭제할 수 없다", async () => {
    const created = (await (
      await slotsPost(post("http://localhost/api/slots", slotBody, userCookie("alice")))
    ).json()) as { slot: { id: string } };

    const response = await slotDelete(
      new Request(`http://localhost/api/slots/${created.slot.id}`, {
        method: "DELETE",
        headers: { cookie: userCookie("bob") },
      }),
      { params: Promise.resolve({ id: created.slot.id }) },
    );
    expect(response.status).toBe(404);
  });

  it("관리자 슬롯은 사용자에게 보이지 않는다", async () => {
    const admin = (await (await slotsGet(get("http://localhost/api/slots", adminCookie()))).json()) as {
      slots: unknown[];
      principal: { kind: string };
    };
    expect(admin.principal.kind).toBe("admin");
    expect(admin.slots.length).toBeGreaterThan(0);

    const alice = (await (await slotsGet(get("http://localhost/api/slots", userCookie("alice")))).json()) as {
      slots: unknown[];
    };
    expect(alice.slots).toHaveLength(0);
  });

  it("같은 키를 다른 사용자가 각자 등록할 수 있다", async () => {
    const first = await slotsPost(post("http://localhost/api/slots", slotBody, userCookie("alice")));
    const second = await slotsPost(post("http://localhost/api/slots", slotBody, userCookie("bob")));
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const again = await slotsPost(post("http://localhost/api/slots", slotBody, userCookie("alice")));
    expect(again.status).toBe(409);
  });

  it("슬롯이 없는 사용자의 프록시는 503", async () => {
    const response = await proxyPost(
      post("http://localhost/api/v1/proxy", { providerId: "openai", prompt: "안녕" }, userCookie("nobody")),
    );
    expect(response.status).toBe(503);
    const data = (await response.json()) as { error: { code: string } };
    expect(data.error.code).toBe("no_available_slot");
  });

  it("사용자의 프록시는 자기 슬롯으로만 라우팅한다", async () => {
    await slotsPost(post("http://localhost/api/slots", slotBody, userCookie("alice")));
    const response = await proxyPost(
      post("http://localhost/api/v1/proxy", { providerId: "openai", prompt: "안녕" }, userCookie("alice")),
    );
    const data = (await response.json()) as { ok: boolean; slotId: string; trace: Array<{ slotId: string }> };
    expect(data.ok).toBe(true);
    expect(data.slotId).toMatch(/^slot_/);
  });

  it("세션 응답이 현재 주체를 알려 준다", async () => {
    const response = await sessionGet(get("http://localhost/api/auth/session", userCookie("alice")));
    const data = (await response.json()) as {
      kind: string;
      principal: { ownerId: string; email: string };
      firebase: { projectId: string };
    };
    expect(data.kind).toBe("user");
    expect(data.principal.ownerId).toBe("u_alice");
    expect(data.principal.email).toBe("alice@example.com");
    expect(data.firebase.projectId).toBe("byok-router");
  });
});

describe("firebase auth route", () => {
  it("토큰이 없으면 422", async () => {
    const response = await firebaseLogin(post("http://localhost/api/auth/firebase", {}));
    expect(response.status).toBe(422);
  });

  it("엉터리 토큰은 401", async () => {
    const response = await firebaseLogin(post("http://localhost/api/auth/firebase", { idToken: "a.b.c" }));
    expect(response.status).toBe(401);
    const data = (await response.json()) as { error: { code: string } };
    expect(data.error.code.startsWith("token_")).toBe(true);
  });
});
