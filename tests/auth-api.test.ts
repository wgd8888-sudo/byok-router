import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST as loginPost } from "@/app/api/auth/login/route";
import { POST as logoutPost } from "@/app/api/auth/logout/route";
import { GET as sessionGet } from "@/app/api/auth/session/route";
import { GET as healthGet } from "@/app/api/health/route";
import { DELETE as cooldownDelete } from "@/app/api/slots/[id]/cooldown/route";
import { DELETE as slotDelete, GET as slotGet, PATCH as slotPatch } from "@/app/api/slots/[id]/route";
import { GET as slotsGet, POST as slotsPost } from "@/app/api/slots/route";
import { GET as auditGet } from "@/app/api/v1/audit/route";
import { POST as proxyPost } from "@/app/api/v1/proxy/route";
import { resetAudit } from "@/src/lib/audit";
import { SESSION_COOKIE, resetLoginThrottleForTests } from "@/src/lib/auth";
import { resetRepositoryForTests } from "@/src/lib/repository";

const PASSWORD = "byok-admin-test-pass";
const SECRET = "byok-session-test-secret";
const BASE = "http://localhost:3000";

const SLOTS = `${BASE}/api/slots`;
const PROXY = `${BASE}/api/v1/proxy`;
const AUDIT = `${BASE}/api/v1/audit`;
const SESSION = `${BASE}/api/auth/session`;

function lock(): void {
  process.env.BYOK_ADMIN_PASSWORD = PASSWORD;
  process.env.BYOK_SESSION_SECRET = SECRET;
}

function unlock(): void {
  delete process.env.BYOK_ADMIN_PASSWORD;
  delete process.env.BYOK_SESSION_SECRET;
}

function request(url: string, init: RequestInit = {}, cookie?: string): Request {
  const headers = new Headers(init.headers);
  if (cookie) headers.set("cookie", cookie);
  return new Request(url, { ...init, headers });
}

function jsonRequest(url: string, method: string, body: unknown, cookie?: string): Request {
  return request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, cookie);
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

async function login(password = PASSWORD): Promise<Response> {
  return loginPost(jsonRequest(`${BASE}/api/auth/login`, "POST", { password }));
}

function cookieOf(response: Response): string {
  const setCookie = response.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

let originalPassword: string | undefined;
let originalSecret: string | undefined;

beforeEach(() => {
  originalPassword = process.env.BYOK_ADMIN_PASSWORD;
  originalSecret = process.env.BYOK_SESSION_SECRET;
  delete process.env.BYOK_ADMIN_PASSWORD;
  delete process.env.BYOK_SESSION_SECRET;
  resetRepositoryForTests();
  resetAudit();
  resetLoginThrottleForTests();
});

afterEach(() => {
  if (originalPassword === undefined) delete process.env.BYOK_ADMIN_PASSWORD;
  else process.env.BYOK_ADMIN_PASSWORD = originalPassword;
  if (originalSecret === undefined) delete process.env.BYOK_SESSION_SECRET;
  else process.env.BYOK_SESSION_SECRET = originalSecret;
  resetRepositoryForTests();
  resetLoginThrottleForTests();
});

describe("admin lock: unauthenticated access", () => {
  it("returns 401 on every protected endpoint", async () => {
    lock();
    const slotId = "slot_demo0001";

    const responses = await Promise.all([
      slotsGet(request(SLOTS)),
      slotsPost(jsonRequest(SLOTS, "POST", { providerId: "openai", label: "새 키", apiKey: "sk-test-1234567890" })),
      slotGet(request(`${SLOTS}/${slotId}`), ctx(slotId)),
      slotPatch(jsonRequest(`${SLOTS}/${slotId}`, "PATCH", { enabled: false }), ctx(slotId)),
      slotDelete(request(`${SLOTS}/${slotId}`, { method: "DELETE" }), ctx(slotId)),
      cooldownDelete(request(`${SLOTS}/${slotId}/cooldown`, { method: "DELETE" }), ctx(slotId)),
      proxyPost(jsonRequest(PROXY, "POST", { providerId: "openai", prompt: "hi" })),
      auditGet(request(AUDIT)),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(401);
      const data = (await response.json()) as { error: { code: string }; locked: boolean };
      expect(data.error.code).toBe("auth_required");
      expect(data.locked).toBe(true);
    }
  });

  it("keeps /api/health and /api/auth/session public", async () => {
    lock();

    const health = await healthGet();
    expect(health.status).toBe(200);
    const healthData = (await health.json()) as {
      ok: boolean;
      auth: { locked: boolean; mode: string; protectedEndpoints: string[] };
    };
    expect(healthData.ok).toBe(true);
    expect(healthData.auth.locked).toBe(true);
    expect(healthData.auth.mode).toBe("admin-session");
    expect(healthData.auth.protectedEndpoints).toContain("/api/v1/proxy");

    const session = await sessionGet(request(SESSION));
    expect(session.status).toBe(200);
    const sessionData = (await session.json()) as {
      authenticated: boolean;
      locked: boolean;
      demoMode: boolean;
      cookieName: string;
    };
    expect(sessionData).toMatchObject({
      authenticated: false,
      locked: true,
      demoMode: false,
      cookieName: SESSION_COOKIE,
    });
  });

  it("rejects a tampered or foreign-key cookie", async () => {
    lock();
    const issued = await login();
    const valid = cookieOf(issued);

    const tampered = `${SESSION_COOKIE}=${cookieOf(issued).split("=")[1].slice(0, -2)}aa`;
    expect((await slotsGet(request(SLOTS, {}, tampered))).status).toBe(401);

    process.env.BYOK_SESSION_SECRET = "rotated-secret";
    expect((await slotsGet(request(SLOTS, {}, valid))).status).toBe(401);
  });
});

describe("POST /api/auth/login", () => {
  it("rejects a wrong password without issuing a cookie", async () => {
    lock();
    const response = await login("wrong-password");
    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toBeNull();
    const data = (await response.json()) as { error: { code: string } };
    expect(data.error.code).toBe("invalid_password");
  });

  it("validates the request shape", async () => {
    lock();
    const missing = await loginPost(jsonRequest(`${BASE}/api/auth/login`, "POST", {}));
    expect(missing.status).toBe(422);

    const notJson = await loginPost(
      request(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "text/plain" }, body: "pass" }),
    );
    expect(notJson.status).toBe(415);
  });

  it("issues an HttpOnly, SameSite=Lax, Secure session cookie and never returns the token in the body", async () => {
    lock();
    const response = await login();
    expect(response.status).toBe(200);

    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("Path=/");

    const data = (await response.json()) as { authenticated: boolean; locked: boolean; expiresAt: string };
    expect(data.authenticated).toBe(true);
    expect(data.locked).toBe(true);
    expect(new Date(data.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(JSON.stringify(data)).not.toContain("byok1.");
  });

  it("unlocks every protected endpoint with the issued cookie", async () => {
    lock();
    const cookie = cookieOf(await login());

    const session = (await (await sessionGet(request(SESSION, {}, cookie))).json()) as {
      authenticated: boolean;
      expiresAt: string | null;
    };
    expect(session.authenticated).toBe(true);
    expect(session.expiresAt).not.toBeNull();

    const list = await slotsGet(request(SLOTS, {}, cookie));
    expect(list.status).toBe(200);
    const listData = (await list.json()) as { slots: Array<{ id: string }> };
    const [first, second] = listData.slots;
    expect(listData.slots.length).toBeGreaterThan(0);

    expect((await slotGet(request(`${SLOTS}/${first.id}`, {}, cookie), ctx(first.id))).status).toBe(200);

    const patched = await slotPatch(
      jsonRequest(`${SLOTS}/${first.id}`, "PATCH", { enabled: false }, cookie),
      ctx(first.id),
    );
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { slot: { enabled: boolean } }).slot.enabled).toBe(false);

    const cooled = await cooldownDelete(
      request(`${SLOTS}/${second.id}/cooldown`, { method: "DELETE" }, cookie),
      ctx(second.id),
    );
    expect(cooled.status).toBe(200);

    const created = await slotsPost(
      jsonRequest(SLOTS, "POST", { providerId: "groq", label: "인증 후 등록", apiKey: "gsk_test_1234567890" }, cookie),
    );
    expect(created.status).toBe(201);
    const createdId = ((await created.json()) as { slot: { id: string } }).slot.id;

    expect((await slotDelete(request(`${SLOTS}/${createdId}`, { method: "DELETE" }, cookie), ctx(createdId))).status).toBe(
      200,
    );

    const proxied = await proxyPost(
      jsonRequest(PROXY, "POST", { providerId: "openai", prompt: "인증 후 호출" }, cookie),
    );
    expect(proxied.status).toBe(200);

    const audit = await auditGet(request(AUDIT, {}, cookie));
    expect(audit.status).toBe(200);
    const auditData = (await audit.json()) as { entries: unknown[]; chain: { valid: boolean } };
    expect(auditData.entries.length).toBeGreaterThan(0);
    expect(auditData.chain.valid).toBe(true);
  });

  it("throttles brute-force attempts", async () => {
    lock();
    for (let index = 0; index < 8; index += 1) {
      expect((await login("nope")).status).toBe(401);
    }
    const blocked = await login("nope");
    expect(blocked.status).toBe(429);
    const data = (await blocked.json()) as { error: { code: string }; retryAfterSeconds: number };
    expect(data.error.code).toBe("too_many_attempts");
    expect(data.retryAfterSeconds).toBeGreaterThan(0);

    // 잠긴 상태에서는 올바른 비밀번호도 대기 시간이 지나기 전에는 통과하지 않는다.
    expect((await login()).status).toBe(429);
  });
});

describe("POST /api/auth/logout", () => {
  it("expires the session cookie", async () => {
    lock();
    const response = await logoutPost();
    expect(response.status).toBe(200);
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${SESSION_COOKIE}=;`);
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("HttpOnly");

    const data = (await response.json()) as { authenticated: boolean; locked: boolean };
    expect(data).toEqual({ authenticated: false, locked: true });
  });

  it("leaves the API locked once the cookie is gone", async () => {
    lock();
    await logoutPost();
    expect((await slotsGet(request(SLOTS))).status).toBe(401);
  });
});

describe("local demo mode (BYOK_ADMIN_PASSWORD unset)", () => {
  it("reports demo mode and leaves the API open", async () => {
    unlock();

    const session = (await (await sessionGet(request(SESSION))).json()) as {
      authenticated: boolean;
      locked: boolean;
      demoMode: boolean;
    };
    expect(session).toMatchObject({ authenticated: true, locked: false, demoMode: true });

    const list = await slotsGet(request(SLOTS));
    expect(list.status).toBe(200);

    const health = (await (await healthGet()).json()) as { auth: { locked: boolean; mode: string; note: string } };
    expect(health.auth.locked).toBe(false);
    expect(health.auth.mode).toBe("open-demo");
    expect(health.auth.note).toContain("BYOK_ADMIN_PASSWORD");
  });

  it("answers login without a password and sets no cookie", async () => {
    unlock();
    const response = await login("anything");
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    const data = (await response.json()) as { authenticated: boolean; locked: boolean; demoMode: boolean };
    expect(data).toMatchObject({ authenticated: true, locked: false, demoMode: true });
  });
});
