import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { IDENTITY_TOOLKIT_SCOPE, resetAccessTokenCacheForTests } from "@/src/lib/firebase-auth";
import {
  IDENTITY_TOOLKIT_HOST,
  accountsUpdateBody,
  googleErrorCode,
  idpNotApplicable,
  idpScopeFromEnv,
  identityToolkitUrl,
  revokeFirebaseIdpSessions,
} from "@/src/lib/firebase-idp-revocation";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const ACCOUNT = {
  client_email: "byok-router@demo-project.iam.gserviceaccount.com",
  private_key: privateKey,
  private_key_id: "key-id-1",
  project_id: "demo-project",
};

const PROJECT = "byok-router";
const UID = "firebaseUid_abc123";
const VALID_SINCE = 1_796_607_717;

function envOf(map: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return { ...map } as NodeJS.ProcessEnv;
}

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return envOf({
    FIREBASE_PROJECT_ID: PROJECT,
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(ACCOUNT),
    ...overrides,
  });
}

interface Call {
  url: string;
  init: RequestInit;
  body?: string;
}

/** 토큰 엔드포인트는 늘 성공시키고, 나머지(Identity Toolkit)는 handler 로 넘긴다. */
function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init.body === "string" ? init.body : undefined;
    calls.push({ url, init, body });
    if (url.includes("oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ access_token: "ya29.test-token", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function decodeScope(calls: Call[]): string | undefined {
  const tokenCall = calls.find((call) => call.url.includes("oauth2.googleapis.com/token"));
  if (!tokenCall?.body) return undefined;
  const params = new URLSearchParams(tokenCall.body);
  const assertion = params.get("assertion") ?? "";
  const claims = assertion.split(".")[1];
  if (!claims) return undefined;
  return (JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as { scope?: string }).scope;
}

beforeEach(() => {
  resetAccessTokenCacheForTests();
});

describe("identity toolkit 요청 형태", () => {
  it("프로젝트 URL 과 본문(localId·validSince 문자열)을 만든다", () => {
    expect(identityToolkitUrl(PROJECT)).toBe(`${IDENTITY_TOOLKIT_HOST}/v1/projects/${PROJECT}/accounts:update`);
    expect(accountsUpdateBody(UID, VALID_SINCE)).toEqual({ localId: UID, validSince: String(VALID_SINCE) });
    // 소수점·문자열이 섞여 들어와도 초 단위 정수로 내려간다.
    expect(accountsUpdateBody(UID, VALID_SINCE + 0.7).validSince).toBe(String(VALID_SINCE));
  });

  it("기본 스코프는 Identity Toolkit 최소 권한이고, env 로만 바꾼다", () => {
    expect(idpScopeFromEnv(envOf({}))).toBe(IDENTITY_TOOLKIT_SCOPE);
    expect(idpScopeFromEnv(envOf({ FIREBASE_IDP_SCOPE: "https://www.googleapis.com/auth/cloud-platform" }))).toBe(
      "https://www.googleapis.com/auth/cloud-platform",
    );
    // 이상한 값은 조용히 기본값으로 되돌린다(스코프 인젝션 방지).
    expect(idpScopeFromEnv(envOf({ FIREBASE_IDP_SCOPE: "https://evil.example/auth/x y" }))).toBe(
      IDENTITY_TOOLKIT_SCOPE,
    );
    expect(idpScopeFromEnv(envOf({ FIREBASE_IDP_SCOPE: "datastore" }))).toBe(IDENTITY_TOOLKIT_SCOPE);
  });

  it("Google 오류 본문에서 코드만 뽑는다", () => {
    expect(googleErrorCode('{"error":{"message":"USER_NOT_FOUND : no user record"}}')).toBe("USER_NOT_FOUND");
    expect(googleErrorCode('{"error":{"status":"PERMISSION_DENIED"}}')).toBe("PERMISSION_DENIED");
    expect(googleErrorCode("plain text")).toBeUndefined();
    expect(googleErrorCode('{"error":"QUOTA_EXCEEDED"}')).toBe("QUOTA_EXCEEDED");
  });
});

describe("revokeFirebaseIdpSessions — 성공", () => {
  it("서비스 계정 토큰(identitytoolkit 스코프)으로 accounts:update 를 한 번 호출한다", async () => {
    const { fetchImpl, calls } = fakeFetch(
      () => new Response(JSON.stringify({ kind: "identitytoolkit#SetAccountInfoResponse", localId: UID }), { status: 200 }),
    );

    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, { env: env(), fetchImpl });

    expect(result).toMatchObject({ revoked: true, reason: "revoked", status: 200, validSince: VALID_SINCE });
    const idpCall = calls.find((call) => call.url.startsWith(IDENTITY_TOOLKIT_HOST));
    expect(idpCall?.url).toBe(`${IDENTITY_TOOLKIT_HOST}/v1/projects/${PROJECT}/accounts:update`);
    expect(idpCall?.init.method).toBe("POST");
    expect((idpCall?.init.headers as Record<string, string>).authorization).toBe("Bearer ya29.test-token");
    expect(JSON.parse(idpCall?.body ?? "{}")).toEqual({ localId: UID, validSince: String(VALID_SINCE) });
    // Firestore(datastore) 스코프가 아니라 Identity Toolkit 스코프로 토큰을 받는다.
    expect(decodeScope(calls)).toBe(IDENTITY_TOOLKIT_SCOPE);
  });

  it("FIREBASE_IDP_SCOPE 로 스코프를 바꿀 수 있다(권한 문제 우회용)", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response("{}", { status: 200 }));
    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, {
      env: env({ FIREBASE_IDP_SCOPE: "https://www.googleapis.com/auth/cloud-platform" }),
      fetchImpl,
    });
    expect(result.revoked).toBe(true);
    expect(decodeScope(calls)).toBe("https://www.googleapis.com/auth/cloud-platform");
  });

  it("고정 액세스 토큰 모드에서도 호출한다(토큰 발급 생략)", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response("{}", { status: 200 }));
    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, {
      env: envOf({
        FIREBASE_PROJECT_ID: PROJECT,
        FIREBASE_ACCESS_TOKEN: "static-token-value",
      }),
      fetchImpl,
    });
    expect(result).toMatchObject({ revoked: true, reason: "revoked" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith(IDENTITY_TOOLKIT_HOST)).toBe(true);
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer static-token-value");
  });
});

describe("revokeFirebaseIdpSessions — best-effort 실패", () => {
  it("4xx(권한 부족)는 던지지 않고 idp_error 로 알린다", async () => {
    const { fetchImpl } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({ error: { code: 403, message: "PERMISSION_DENIED : caller lacks permission", status: "PERMISSION_DENIED" } }),
          { status: 403 },
        ),
    );
    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, { env: env(), fetchImpl });
    expect(result).toMatchObject({ revoked: false, reason: "idp_error", status: 403, code: "PERMISSION_DENIED" });
  });

  it("5xx 는 코드가 없으면 http_ 상태로 알린다", async () => {
    const { fetchImpl } = fakeFetch(() => new Response("<html>backend error</html>", { status: 503 }));
    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, { env: env(), fetchImpl });
    expect(result).toMatchObject({ revoked: false, reason: "idp_error", status: 503, code: "http_503" });
  });

  it("네트워크 예외는 network_error 로 흡수한다", async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, { env: env(), fetchImpl });
    expect(result).toMatchObject({ revoked: false, reason: "idp_error", code: "network_error" });
  });

  it("응답이 오래 걸리면 시간 초과로 끊고 idp_error(timeout)", async () => {
    const { fetchImpl } = fakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );
    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, { env: env(), fetchImpl, timeoutMs: 30 });
    expect(result).toMatchObject({ revoked: false, reason: "idp_error", code: "timeout" });
  });

  it("OAuth 토큰 발급 실패는 token_error 로 알린다", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(url);
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 401 });
    }) as unknown as typeof fetch;

    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, { env: env(), fetchImpl });
    expect(result).toMatchObject({ revoked: false, reason: "idp_error", code: "token_error" });
    // IDP 엔드포인트까지 가지 않는다.
    expect(calls.some((url) => url.startsWith(IDENTITY_TOOLKIT_HOST))).toBe(false);
    // 오류 detail 에 토큰·키가 남지 않는다.
    expect(result.detail ?? "").not.toContain(privateKey.slice(0, 40));
  });
});

describe("revokeFirebaseIdpSessions — 건너뛰는 경우", () => {
  it("자격증명이 없으면 not_configured 이고 네트워크를 타지 않는다", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response("{}", { status: 200 }));
    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, { env: envOf({}), fetchImpl });
    expect(result).toEqual({ revoked: false, reason: "not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("프로젝트 ID 만 있고 자격증명이 없으면 not_configured", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response("{}", { status: 200 }));
    const result = await revokeFirebaseIdpSessions(UID, VALID_SINCE, {
      env: envOf({ FIREBASE_PROJECT_ID: PROJECT }),
      fetchImpl,
    });
    expect(result.reason).toBe("not_configured");
    expect(calls).toHaveLength(0);
  });

  it("API 키 모드·에뮬레이터 모드는 관리 호출을 할 수 없어 건너뛴다", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response("{}", { status: 200 }));
    const apiKey = await revokeFirebaseIdpSessions(UID, VALID_SINCE, {
      env: envOf({ FIREBASE_PROJECT_ID: PROJECT, FIREBASE_API_KEY: "web-api-key" }),
      fetchImpl,
    });
    const emulator = await revokeFirebaseIdpSessions(UID, VALID_SINCE, {
      env: envOf({
        FIREBASE_PROJECT_ID: PROJECT,
        FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
      }),
      fetchImpl,
    });
    expect(apiKey).toEqual({ revoked: false, reason: "not_configured" });
    expect(emulator).toEqual({ revoked: false, reason: "not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("uid·validSince 가 이상하면 호출 없이 idp_error 로 알린다", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response("{}", { status: 200 }));
    const badUid = await revokeFirebaseIdpSessions("bad uid!", VALID_SINCE, { env: env(), fetchImpl });
    const badSince = await revokeFirebaseIdpSessions(UID, Number.NaN, { env: env(), fetchImpl });
    expect(badUid).toMatchObject({ revoked: false, reason: "idp_error", code: "invalid_uid" });
    expect(badSince).toMatchObject({ revoked: false, reason: "idp_error", code: "invalid_valid_since" });
    expect(calls).toHaveLength(0);
  });

  it("관리자 세션용 결과는 admin_session 이다", () => {
    expect(idpNotApplicable()).toEqual({ revoked: false, reason: "admin_session" });
  });
});
