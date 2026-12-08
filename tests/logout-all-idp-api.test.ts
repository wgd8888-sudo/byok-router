import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as logoutAllPost } from "@/app/api/auth/logout-all/route";
import { GET as auditGet } from "@/app/api/v1/audit/route";
import { GET as sessionGet } from "@/app/api/auth/session/route";
import { SESSION_COOKIE, issueSession } from "@/src/lib/auth";
import { getDocStore, resetDocStoreForTests } from "@/src/lib/doc-store";
import { resetAccessTokenCacheForTests } from "@/src/lib/firebase-auth";
import { IDENTITY_TOOLKIT_HOST } from "@/src/lib/firebase-idp-revocation";
import { resetRepositoryForTests } from "@/src/lib/repository";
import { SESSION_META_COLLECTION, resetSessionRevocationCacheForTests } from "@/src/lib/session-revocation";
import { issueUserSession } from "@/src/lib/session-user";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const SERVICE_ACCOUNT = JSON.stringify({
  client_email: "byok-router@demo-project.iam.gserviceaccount.com",
  private_key: privateKey,
  private_key_id: "key-id-1",
  project_id: "demo-project",
});

const ENV_KEYS = [
  "BYOK_ADMIN_PASSWORD",
  "BYOK_SESSION_SECRET",
  "BYOK_INSECURE_COOKIES",
  "FIREBASE_PROJECT_ID",
  "FIREBASE_SERVICE_ACCOUNT_JSON",
  "FIREBASE_ACCESS_TOKEN",
  "FIREBASE_IDP_SCOPE",
  "FIRESTORE_EMULATOR_HOST",
  "FIREBASE_API_KEY",
] as const;
const savedEnv: Record<string, string | undefined> = {};
const originalFetch = globalThis.fetch;

const BASE = "http://localhost:3000";
const SESSION = `${BASE}/api/auth/session`;
const AUDIT = `${BASE}/api/v1/audit`;
const LOGOUT_ALL = `${BASE}/api/auth/logout-all`;

interface LogoutAllJson {
  ok?: boolean;
  scope?: string;
  sessionsRevoked?: boolean;
  currentDeviceCleared?: boolean;
  revokedBefore?: number | null;
  revokedBeforeIso?: string;
  idpRevoked?: boolean;
  idpReason?: string;
  idpStatus?: number;
  idpCode?: string;
  note?: string;
  error?: { code: string; message: string };
}

interface Call {
  url: string;
  init: RequestInit;
  body?: string;
}

/** 토큰 엔드포인트는 성공시키고, Identity Toolkit 만 handler 로 넘긴다. */
function stubGoogleFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init, body: typeof init.body === "string" ? init.body : undefined });
    if (url.includes("oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ access_token: "ya29.route-token", expires_in: 3600 }), { status: 200 });
    }
    return handler(url, init);
  }) as typeof fetch;
  return calls;
}

function userCookie(uid: string, issuedAtMs = Date.now() - 60_000): string {
  const session = issueUserSession(uid, `${uid}@example.com`, process.env, issuedAtMs);
  return `byok_user_session=${encodeURIComponent(session.token)}`;
}

function adminCookie(): string {
  const session = issueSession();
  return `${SESSION_COOKIE}=${encodeURIComponent(session.token)}`;
}

async function logoutAll(cookie?: string): Promise<{ response: Response; data: LogoutAllJson }> {
  const response = await logoutAllPost(
    new Request(LOGOUT_ALL, { method: "POST", headers: cookie ? { cookie } : {} }),
  );
  const data = (await response.json()) as LogoutAllJson;
  return { response, data };
}

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.BYOK_ADMIN_PASSWORD = "test-admin-password";
  process.env.BYOK_SESSION_SECRET = "test-session-secret-logout-all-idp";
  process.env.BYOK_INSECURE_COOKIES = "1";
  for (const key of ["FIREBASE_PROJECT_ID", "FIREBASE_SERVICE_ACCOUNT_JSON", "FIREBASE_ACCESS_TOKEN", "FIREBASE_IDP_SCOPE", "FIRESTORE_EMULATOR_HOST", "FIREBASE_API_KEY"]) {
    delete process.env[key];
  }
  resetRepositoryForTests();
  resetDocStoreForTests();
  resetSessionRevocationCacheForTests();
  resetAccessTokenCacheForTests();
  // IDP 자격증명을 켜도 저장소는 인메모리로 고정한다(테스트에서 Firestore 로 나가지 않게).
  getDocStore({} as NodeJS.ProcessEnv);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("POST /api/auth/logout-all — Firebase IDP best-effort", () => {
  it("자격증명이 없는 배포에서는 라우터 폐기만 하고 idpRevoked:false / not_configured 로 알린다", async () => {
    const cookie = userCookie("alice");
    const { response, data } = await logoutAll(cookie);

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ ok: true, scope: "user", sessionsRevoked: true, idpRevoked: false, idpReason: "not_configured" });
    expect(data.revokedBefore).toBeGreaterThan(0);
    // 라우터 쪽 폐기는 그대로 남는다.
    expect(await getDocStore().get(SESSION_META_COLLECTION, "alice")).toMatchObject({ revokedBefore: data.revokedBefore, version: 1 });
  });

  it("자격증명이 있으면 accounts:update(validSince=폐기 기준)까지 호출하고 idpRevoked:true 를 돌려준다", async () => {
    process.env.FIREBASE_PROJECT_ID = "byok-router";
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT;
    const calls = stubGoogleFetch(
      () => new Response(JSON.stringify({ kind: "identitytoolkit#SetAccountInfoResponse" }), { status: 200 }),
    );

    const cookie = userCookie("alice");
    const { response, data } = await logoutAll(cookie);

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ scope: "user", sessionsRevoked: true, idpRevoked: true, idpReason: "revoked", idpStatus: 200 });
    expect(data.note).toContain("Firebase 로그인 세션(refresh token)도 끊었습니다");

    const idpCall = calls.find((call) => call.url.startsWith(IDENTITY_TOOLKIT_HOST));
    expect(idpCall?.url).toBe(`${IDENTITY_TOOLKIT_HOST}/v1/projects/byok-router/accounts:update`);
    const body = JSON.parse(idpCall?.body ?? "{}");
    expect(body).toEqual({ localId: "alice", validSince: String(data.revokedBefore) });
    // 이메일·토큰은 요청 본문에도 남지 않는다.
    expect(idpCall?.body ?? "").not.toContain("alice@example.com");

    // session 쿠키는 죽었고, 감사에는 idp 결과가 남되 uid 원문은 없다.
    const session = await sessionGet(new Request(SESSION, { headers: { cookie } }));
    expect(((await session.json()) as { revoked?: boolean }).revoked).toBe(true);

    const audit = await auditGet(new Request(AUDIT, { headers: { cookie: adminCookie() } }));
    const payload = (await audit.json()) as { entries?: { event?: string; note?: string }[] };
    const entry = payload.entries?.find((row) => row.event === "session.revoke_all");
    expect(entry?.note).toContain("idp revoked");
    expect(entry?.note).not.toContain("alice");
  });

  it("IDP 가 403 이어도 200 으로 라우터 폐기 성공을 알리고 idpReason:idp_error 를 남긴다", async () => {
    process.env.FIREBASE_PROJECT_ID = "byok-router";
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT;
    stubGoogleFetch(
      () => new Response(JSON.stringify({ error: { message: "PERMISSION_DENIED", status: "PERMISSION_DENIED" } }), { status: 403 }),
    );

    const cookie = userCookie("bob");
    const { response, data } = await logoutAll(cookie);

    expect(response.status).toBe(200);
    expect(data).toMatchObject({
      ok: true,
      sessionsRevoked: true,
      idpRevoked: false,
      idpReason: "idp_error",
      idpStatus: 403,
      idpCode: "PERMISSION_DENIED",
    });
    expect(await getDocStore().get(SESSION_META_COLLECTION, "bob")).toMatchObject({ version: 1 });
    // 폐기된 세션은 여전히 401.
    const session = await sessionGet(new Request(SESSION, { headers: { cookie } }));
    expect(((await session.json()) as { revoked?: boolean }).revoked).toBe(true);
  });

  it("IDP 네트워크 예외도 흡수해 200 을 유지한다", async () => {
    process.env.FIREBASE_PROJECT_ID = "byok-router";
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT;
    stubGoogleFetch(() => {
      throw new TypeError("fetch failed");
    });

    const { response, data } = await logoutAll(userCookie("carol"));
    expect(response.status).toBe(200);
    expect(data).toMatchObject({ sessionsRevoked: true, idpRevoked: false, idpReason: "idp_error", idpCode: "network_error" });
  });

  it("관리자 세션은 idpReason:admin_session 이고 IDP 를 호출하지 않는다", async () => {
    process.env.FIREBASE_PROJECT_ID = "byok-router";
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT;
    const calls = stubGoogleFetch(() => new Response("{}", { status: 200 }));

    const { response, data } = await logoutAll(adminCookie());
    expect(response.status).toBe(200);
    expect(data).toMatchObject({ scope: "admin", sessionsRevoked: false, idpRevoked: false, idpReason: "admin_session" });
    expect(calls).toHaveLength(0);
  });

  it("비로그인 401 응답에도 idpRevoked:false 가 있어 형태가 같다", async () => {
    const { response, data } = await logoutAll();
    expect(response.status).toBe(401);
    expect(data.idpRevoked).toBe(false);
    expect(data.error?.code).toBe("auth_required");
  });
});
