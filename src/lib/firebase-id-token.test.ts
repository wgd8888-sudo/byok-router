import { createPrivateKey, createSign, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  IdTokenError,
  PUBLIC_FIREBASE_DEFAULTS,
  firebaseWebConfig,
  parseMaxAgeSeconds,
  resetFirebaseCertCacheForTests,
  verifyFirebaseIdToken,
} from "./firebase-id-token";

/** 테스트 전용 자체 서명 인증서(만료 2126년). 실제 Google 키가 아니다. */
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDATCCAemgAwIBAgIUGNgBCDav/kWWUpih9QAPfwQFftUwDQYJKoZIhvcNAQEL
BQAwDzENMAsGA1UEAwwEdGVzdDAgFw0yNjExMzAwMzAwMjhaGA8yMTI2MTEwNjAz
MDAyOFowDzENMAsGA1UEAwwEdGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCC
AQoCggEBANh9y/NrxuWxjlzeiXLl1NXjfysRp/HSlIvO0aH12zHHtgzuv0SS9y/v
3P7mf/wczBEFY9yzIVphZLjjua9ATH/8ryPg1r76QOAcTUQrAcsDxYD/qNwUksSm
AAjVZyn5M7zRijs/DLn7IQxjXtqZexQTwvEvJtR4kVA/zauGzMO1v8nDrBTBJEtd
G3FU10xwN6GF+XCObHFAPpzaljKoi9oxu9ZqAeYb3OwuvrfGSWClSlZZfNYDG9p1
agZuOjz6HXAeMv2FWN379oaDqNbWhGJXNQV2B0TiTfH1BvWdfXCK5sBQ4zjBGQUZ
jXnit9k6sYzJlCa2E6rwTgXFrbHynDcCAwEAAaNTMFEwHQYDVR0OBBYEFMPtXAzp
SSFbO2e5KxY+o/Ca0HtvMB8GA1UdIwQYMBaAFMPtXAzpSSFbO2e5KxY+o/Ca0Htv
MA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBACUacF1wq8nUCrKd
+ihTKxz77l3U5w/QfBXEYa5P+BWQwDULtIGkmuLK6/XLryTr/uGqVRPyLgsUpccX
MlP2OaMnmlotuMvDrf4RR0uHSlVVIeKjD1QJcYp2E7cVrBXJBsb+wzpbm7coCZkB
moYedtePmnf8zHyAXozMN3scraXB2Fu5Zn0FfT6CS/cxHSCKV7C4yBvp39fontp6
RPnBsDhLsIWb2WnYopBUq5/YbELTBPNTNV73BKWo9bXIT9j1nB2fB2+OrxETnY3O
kLZ64fLHPutAfc78cE3LtcGHqMZrWycuPqIwika8W5tLqlIfyx+nP7z5cGTLqjac
4kThed8=
-----END CERTIFICATE-----`;

/** TEST_CERT 의 개인키(테스트 전용, 2126년 만료). */
const TEST_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDYfcvza8blsY5c
3oly5dTV438rEafx0pSLztGh9dsxx7YM7r9Ekvcv79z+5n/8HMwRBWPcsyFaYWS4
47mvQEx//K8j4Na++kDgHE1EKwHLA8WA/6jcFJLEpgAI1Wcp+TO80Yo7Pwy5+yEM
Y17amXsUE8LxLybUeJFQP82rhszDtb/Jw6wUwSRLXRtxVNdMcDehhflwjmxxQD6c
2pYyqIvaMbvWagHmG9zsLr63xklgpUpWWXzWAxvadWoGbjo8+h1wHjL9hVjd+/aG
g6jW1oRiVzUFdgdE4k3x9Qb1nX1wiubAUOM4wRkFGY154rfZOrGMyZQmthOq8E4F
xa2x8pw3AgMBAAECggEACL2/kT29+K1G0G94gPKluYMnhyoogVDy3YLwH51+iGUw
xRc+EtCU+X2yYHpscCtg0/kck0nfpAzAVTTLXQz4FHIz8iYUav6jcEkZl5HdpIBW
UQNBoq0+pdZcCanwMezVeXTDzj5D+chu3ldZekht2fLYUVu0MipcwlmT04QBsDng
iOADYC4tuOnz/5m9AtrtWh2hIPmlY4BHdyGuAYqo+aF7ddrdDWwKjDGBSMU3BTJY
TJyThEblAGsuRxTTNcYfJBvi5ChC2+ITdeLMKsOi7eWxmlKS8GiwwiENRcIWAmCA
wXV7rDSYHahfMHW+h63IXFJU22gH+E6mfJWpN3cjHQKBgQD/FXNHsHja2ARQY4hR
m5dH8VysoYoAxSCkFlRaALv9LYHhvH0y0mpLUpme1KNGZ57kt6hne+Gm/0ebKs23
Ps4NkOTkShAKSdAFls6enhPYOEdYkZiOn1ekstmkHu2lFPmAPE3mAHbHlLNNhb+O
fjeRRYWPyrNMWqZgSacnkoZG1QKBgQDZRNxS5QbhptiNPt+aKMBHYdU9A2CdSaNj
T0Dnqv+2AUb9M+bR2tj+p+EecRN0xJ56fQ2XGX+TyKrILGHHBsAOTUBF4IKLC7iO
od43Ixe9aeah1yfLI3DpPmp3rEtqWPiIVM9U1dgIX4jyfo1CFLrazmoJQRQbj5BM
Ikxukc302wKBgQDhMA6VOzV1/T3Rugyd/r2OxYUK4ZDzHROzyAKvcfaDi6kdn0jn
lNpBpKn5jb6WaOPdBkWlFbgftT2BvkfdfZRqZX+sCbYfXwpF5NyDKwpZ11Uk22PS
hNjajQmV2bfyBJI+ov4iDkbN6nhf97MkGEj19mnyhv/CaER4vIzUYoYoAQKBgQCJ
en4jYdJJ5KYwMfGQ/Wo1gN1KPyHaROdDBroeHWCyzPoba8UJUv5tnNLgzVIvV96j
yQ9ZZgQJAje2dAbmxgmuwwkBbj+MNj1w21Hd97Gk5CbQj3EZo/JlVF5QHVCXGXch
5PBQUQPiwHjKYHOHtdBKdcQ42NodWmlHE4jjihUVcwKBgDd3neGmRzgCru1/Der8
3ix282zIJ74gLRAgZvv+TqmKEF7okF5M00ZY07f0q/o8BPx/yLPMeeRN0rrKNOU1
R/g2SosndSX+6JTLTly0gmGVNI2xCccvgd2oy6xH6Gc7yExIxbXSsCRTqGIWUXm3
5JQ/fwEAOg4sNvWZ2xLQOEa3
-----END PRIVATE KEY-----`;

const TEST_KEY = createPrivateKey(TEST_KEY_PEM);
const { privateKey: OTHER_KEY } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const PROJECT_ID = "byok-router";
const KID = "test-kid";
const NOW = Date.UTC(2026, 10, 30, 3, 0, 0);

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

interface TokenOptions {
  kid?: string;
  claims?: Record<string, unknown>;
  signWith?: typeof TEST_KEY;
  alg?: string;
}

function makeToken(options: TokenOptions = {}): string {
  const header = { alg: options.alg ?? "RS256", typ: "JWT", kid: options.kid ?? KID };
  const claims = {
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    auth_time: Math.floor(NOW / 1000) - 60,
    iat: Math.floor(NOW / 1000) - 30,
    exp: Math.floor(NOW / 1000) + 3600,
    sub: "firebase-uid-1234",
    user_id: "firebase-uid-1234",
    email: "user@example.com",
    email_verified: true,
    name: "테스트 사용자",
    firebase: { sign_in_provider: "password", identities: {} },
    ...options.claims,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(options.signWith ?? TEST_KEY);
  return `${signingInput}.${b64url(signature)}`;
}

function certFetcher(certs: Record<string, string> = { [KID]: TEST_CERT }, maxAge = 3600) {
  return vi.fn(async () =>
    new Response(JSON.stringify(certs), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": `public, max-age=${maxAge}` },
    }),
  );
}

beforeEach(() => {
  resetFirebaseCertCacheForTests();
});

describe("firebase id token verification", () => {
  it("유효한 토큰에서 uid·이메일을 돌려준다", async () => {
    const fetchImpl = certFetcher();
    const identity = await verifyFirebaseIdToken(makeToken(), { projectId: PROJECT_ID, now: NOW, fetchImpl });
    expect(identity.uid).toBe("firebase-uid-1234");
    expect(identity.email).toBe("user@example.com");
    expect(identity.emailVerified).toBe(true);
    expect(identity.signInProvider).toBe("password");
  });

  it("발급자가 다르면 거부한다", async () => {
    const token = makeToken({ claims: { iss: "https://securetoken.google.com/other" } });
    await expect(
      verifyFirebaseIdToken(token, { projectId: PROJECT_ID, now: NOW, fetchImpl: certFetcher() }),
    ).rejects.toMatchObject({ code: "issuer" });
  });

  it("대상 프로젝트가 다르면 거부한다", async () => {
    const token = makeToken({ claims: { aud: "someone-else" } });
    await expect(
      verifyFirebaseIdToken(token, { projectId: PROJECT_ID, now: NOW, fetchImpl: certFetcher() }),
    ).rejects.toMatchObject({ code: "audience" });
  });

  it("만료된 토큰을 거부한다", async () => {
    const token = makeToken({ claims: { exp: Math.floor(NOW / 1000) - 10 } });
    await expect(
      verifyFirebaseIdToken(token, { projectId: PROJECT_ID, now: NOW, fetchImpl: certFetcher() }),
    ).rejects.toMatchObject({ code: "expired" });
  });

  it("다른 키로 서명한 토큰을 거부한다", async () => {
    const token = makeToken({ signWith: OTHER_KEY });
    await expect(
      verifyFirebaseIdToken(token, { projectId: PROJECT_ID, now: NOW, fetchImpl: certFetcher() }),
    ).rejects.toMatchObject({ code: "signature" });
  });

  it("RS256 이 아닌 알고리즘은 거부한다", async () => {
    const token = makeToken({ alg: "none" });
    await expect(
      verifyFirebaseIdToken(token, { projectId: PROJECT_ID, now: NOW, fetchImpl: certFetcher() }),
    ).rejects.toMatchObject({ code: "unsupported_algorithm" });
  });

  it("형식이 깨진 토큰을 거부한다", async () => {
    await expect(
      verifyFirebaseIdToken("abc.def", { projectId: PROJECT_ID, now: NOW, fetchImpl: certFetcher() }),
    ).rejects.toBeInstanceOf(IdTokenError);
  });

  it("모르는 kid 는 인증서를 한 번 더 받아 보고 실패한다", async () => {
    const fetchImpl = certFetcher({ other: TEST_CERT });
    await expect(
      verifyFirebaseIdToken(makeToken(), { projectId: PROJECT_ID, now: NOW, fetchImpl }),
    ).rejects.toMatchObject({ code: "unknown_key" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("인증서를 받지 못하면 cert_unavailable", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 500 }));
    await expect(
      verifyFirebaseIdToken(makeToken(), { projectId: PROJECT_ID, now: NOW, fetchImpl }),
    ).rejects.toMatchObject({ code: "cert_unavailable" });
  });

  it("sub 이 없으면 거부한다", async () => {
    const token = makeToken({ claims: { sub: undefined, user_id: undefined } });
    await expect(
      verifyFirebaseIdToken(token, { projectId: PROJECT_ID, now: NOW, fetchImpl: certFetcher() }),
    ).rejects.toMatchObject({ code: "subject" });
  });

  it("인증서 캐시를 재사용한다", async () => {
    const fetchImpl = certFetcher();
    await verifyFirebaseIdToken(makeToken(), { projectId: PROJECT_ID, now: NOW, fetchImpl });
    await verifyFirebaseIdToken(makeToken(), { projectId: PROJECT_ID, now: NOW + 1000, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("Cache-Control max-age 를 해석한다", () => {
    expect(parseMaxAgeSeconds("public, max-age=23428, must-revalidate")).toBe(23428);
    expect(parseMaxAgeSeconds(null)).toBe(3600);
    expect(parseMaxAgeSeconds("max-age=0")).toBe(3600);
    expect(parseMaxAgeSeconds("max-age=999999999")).toBe(86_400);
  });
});

describe("firebase web config", () => {
  it("환경변수가 없어도 공개 기본값으로 동작한다", () => {
    const config = firebaseWebConfig({} as unknown as NodeJS.ProcessEnv);
    expect(config?.projectId).toBe("byok-router");
    expect(config?.appId).toBe(PUBLIC_FIREBASE_DEFAULTS.appId);
  });

  it("환경변수가 있으면 그 값을 우선한다", () => {
    const config = firebaseWebConfig({
      NEXT_PUBLIC_FIREBASE_API_KEY: "key-from-env",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "proj-env",
      NEXT_PUBLIC_FIREBASE_APP_ID: "app-env",
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "auth-env",
      NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: "bucket-env",
      NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "123",
    } as unknown as NodeJS.ProcessEnv);
    expect(config).toEqual({
      apiKey: "key-from-env",
      authDomain: "auth-env",
      projectId: "proj-env",
      storageBucket: "bucket-env",
      messagingSenderId: "123",
      appId: "app-env",
    });
  });

  it("authDomain 이 비면 projectId 로 만든다", () => {
    const config = firebaseWebConfig({
      NEXT_PUBLIC_FIREBASE_API_KEY: "k",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "p",
      NEXT_PUBLIC_FIREBASE_APP_ID: "a",
    } as unknown as NodeJS.ProcessEnv);
    expect(config?.authDomain).toBe("p.firebaseapp.com");
  });
});
