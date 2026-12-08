import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  GOOGLE_TOKEN_URI,
  IDENTITY_TOOLKIT_SCOPE,
  ServiceAccountError,
  firestoreAuthMode,
  getAccessToken,
  isValidGoogleScope,
  parseServiceAccount,
  resetAccessTokenCacheForTests,
  serviceAccountAssertion,
  serviceAccountFromEnv,
  signJwtRs256,
} from "@/src/lib/firebase-auth";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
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

function decodePart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { ...overrides } as NodeJS.ProcessEnv;
}

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

beforeEach(() => {
  resetAccessTokenCacheForTests();
});

describe("service account parsing", () => {
  it("restores escaped newlines so the PEM key stays usable", () => {
    const raw = JSON.stringify({ ...ACCOUNT, private_key: privateKey.replace(/\n/g, "\\n") });
    const account = parseServiceAccount(raw);
    expect(account?.private_key).toContain("BEGIN PRIVATE KEY");
    expect(account?.private_key.split("\n").length).toBeGreaterThan(3);
    expect(account?.client_email).toBe(ACCOUNT.client_email);
  });

  it("accepts base64-wrapped JSON", () => {
    const encoded = Buffer.from(JSON.stringify(ACCOUNT)).toString("base64");
    expect(parseServiceAccount(encoded)?.client_email).toBe(ACCOUNT.client_email);
  });

  it("returns null for empty input and fails loudly for broken input", () => {
    expect(parseServiceAccount(undefined)).toBeNull();
    expect(parseServiceAccount("   ")).toBeNull();
    expect(() => parseServiceAccount("{not json")).toThrowError(ServiceAccountError);
    expect(() => parseServiceAccount(JSON.stringify({ client_email: "a@b.c" }))).toThrowError(/private_key/);
  });

  it("assembles an account from split environment variables", () => {
    const account = serviceAccountFromEnv(
      env({
        FIREBASE_CLIENT_EMAIL: ACCOUNT.client_email,
        FIREBASE_PRIVATE_KEY: privateKey.replace(/\n/g, "\\n"),
        FIREBASE_PROJECT_ID: "demo-project",
      }),
    );
    expect(account?.client_email).toBe(ACCOUNT.client_email);
    expect(account?.private_key).toContain("\n");
  });
});

describe("credential mode resolution", () => {
  it("prefers the emulator, then service account, then token, then API key", () => {
    expect(firestoreAuthMode(env())).toBeNull();
    expect(firestoreAuthMode(env({ FIREBASE_PROJECT_ID: "p", FIREBASE_API_KEY: "k" }))).toBe("api_key");
    expect(
      firestoreAuthMode(env({ FIREBASE_PROJECT_ID: "p", FIREBASE_API_KEY: "k", FIREBASE_ACCESS_TOKEN: "t" })),
    ).toBe("access_token");
    expect(
      firestoreAuthMode(
        env({ FIREBASE_PROJECT_ID: "p", FIREBASE_ACCESS_TOKEN: "t", FIREBASE_SERVICE_ACCOUNT_JSON: "{}" }),
      ),
    ).toBe("service_account");
    expect(
      firestoreAuthMode(env({ FIREBASE_PROJECT_ID: "p", FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" })),
    ).toBe("emulator");
    expect(firestoreAuthMode(env({ FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }))).toBeNull();
  });
});

describe("RS256 JWT signing", () => {
  it("produces a verifiable JWT with the expected header and claims", () => {
    const token = signJwtRs256({ sub: "abc", iat: 100, exp: 200 }, privateKey, "kid-9");
    const [headerPart, claimsPart, signaturePart] = token.split(".");
    const header = decodePart(headerPart);
    const claims = decodePart(claimsPart);

    expect(header).toEqual({ alg: "RS256", typ: "JWT", kid: "kid-9" });
    expect(claims).toEqual({ sub: "abc", iat: 100, exp: 200 });
    expect(signaturePart).not.toMatch(/[+/=]/);

    const valid = verifySignature(
      "RSA-SHA256",
      Buffer.from(`${headerPart}.${claimsPart}`),
      publicKey,
      Buffer.from(signaturePart, "base64url"),
    );
    expect(valid).toBe(true);
  });

  it("signs a Google assertion with the datastore scope and a one-hour lifetime", () => {
    const assertion = serviceAccountAssertion(ACCOUNT, 1_700_000_000);
    const claims = decodePart(assertion.split(".")[1]);
    expect(claims.iss).toBe(ACCOUNT.client_email);
    expect(claims.scope).toBe("https://www.googleapis.com/auth/datastore");
    expect(claims.aud).toBe(GOOGLE_TOKEN_URI);
    expect(claims.iat).toBe(1_700_000_000);
    expect(Number(claims.exp) - Number(claims.iat)).toBe(3600);
  });

  it("signs other Google scopes when asked (identitytoolkit for Firebase Auth admin calls)", () => {
    const assertion = serviceAccountAssertion(ACCOUNT, 1_700_000_000, IDENTITY_TOOLKIT_SCOPE);
    const claims = decodePart(assertion.split(".")[1]);
    expect(claims.scope).toBe("https://www.googleapis.com/auth/identitytoolkit");
    // 서명은 그대로 RS256 으로 검증된다.
    const [headerPart, claimsPart, signaturePart] = assertion.split(".");
    expect(
      verifySignature("RSA-SHA256", Buffer.from(`${headerPart}.${claimsPart}`), publicKey, Buffer.from(signaturePart, "base64url")),
    ).toBe(true);
  });

  it("refuses a malformed scope and falls back to datastore (no scope injection)", () => {
    expect(isValidGoogleScope("https://evil.example/auth/x")).toBe(false);
    expect(isValidGoogleScope("https://www.googleapis.com/auth/datastore extra")).toBe(false);
    const claims = decodePart(serviceAccountAssertion(ACCOUNT, 1_700_000_000, "https://evil.example/auth/x").split(".")[1]);
    expect(claims.scope).toBe("https://www.googleapis.com/auth/datastore");
  });
});

describe("OAuth2 access token cache", () => {
  const tokenResponse = () =>
    new Response(JSON.stringify({ access_token: "ya29.test-token", expires_in: 3600 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  it("fetches once, then serves from cache until shortly before expiry", async () => {
    const { fetchImpl, calls } = fakeFetch(tokenResponse);
    const start = 1_700_000_000_000;

    const first = await getAccessToken(ACCOUNT, { fetchImpl, now: start });
    expect(first.accessToken).toBe("ya29.test-token");
    expect(first.cached).toBe(false);

    const second = await getAccessToken(ACCOUNT, { fetchImpl, now: start + 60_000 });
    expect(second.cached).toBe(true);
    expect(calls).toHaveLength(1);

    const refreshed = await getAccessToken(ACCOUNT, { fetchImpl, now: start + 3_600_000 });
    expect(refreshed.cached).toBe(false);
    expect(calls).toHaveLength(2);

    const body = String(calls[0].init.body);
    expect(body).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer");
    expect(body).toContain("assertion=");
  });

  it("shares a single in-flight request between concurrent callers", async () => {
    const { fetchImpl, calls } = fakeFetch(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return tokenResponse();
    });
    const [a, b] = await Promise.all([
      getAccessToken(ACCOUNT, { fetchImpl, now: 1_700_000_000_000 }),
      getAccessToken(ACCOUNT, { fetchImpl, now: 1_700_000_000_000 }),
    ]);
    expect(a.accessToken).toBe(b.accessToken);
    expect(calls).toHaveLength(1);
  });

  it("does not cache failures and surfaces the provider error", async () => {
    const { fetchImpl } = fakeFetch(
      () => new Response("invalid_grant", { status: 400, headers: { "content-type": "text/plain" } }),
    );
    await expect(getAccessToken(ACCOUNT, { fetchImpl, now: 1 })).rejects.toBeInstanceOf(ServiceAccountError);

    const { fetchImpl: okFetch, calls } = fakeFetch(tokenResponse);
    const recovered = await getAccessToken(ACCOUNT, { fetchImpl: okFetch, now: 2 });
    expect(recovered.accessToken).toBe("ya29.test-token");
    expect(calls).toHaveLength(1);
  });

  it("rejects a response without an access token", async () => {
    const { fetchImpl } = fakeFetch(() => new Response(JSON.stringify({ expires_in: 3600 }), { status: 200 }));
    await expect(getAccessToken(ACCOUNT, { fetchImpl, now: 1 })).rejects.toThrowError(/access_token/);
  });

  it("keeps a separate cache entry per scope (datastore vs identitytoolkit)", async () => {
    const { fetchImpl, calls } = fakeFetch(tokenResponse);
    const now = 1_700_000_000_000;

    await getAccessToken(ACCOUNT, { fetchImpl, now });
    const idp = await getAccessToken(ACCOUNT, { fetchImpl, now, scope: IDENTITY_TOOLKIT_SCOPE });
    expect(idp.cached).toBe(false);
    expect(calls).toHaveLength(2);

    const idpAgain = await getAccessToken(ACCOUNT, { fetchImpl, now: now + 1000, scope: IDENTITY_TOOLKIT_SCOPE });
    expect(idpAgain.cached).toBe(true);
    expect(calls).toHaveLength(2);

    const scopeOf = (index: number) => {
      const assertion = new URLSearchParams(String(calls[index].init.body)).get("assertion") ?? "";
      return decodePart(assertion.split(".")[1]).scope;
    };
    expect(scopeOf(0)).toBe("https://www.googleapis.com/auth/datastore");
    expect(scopeOf(1)).toBe(IDENTITY_TOOLKIT_SCOPE);
  });
});
