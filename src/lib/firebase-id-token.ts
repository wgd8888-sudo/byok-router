/**
 * Firebase ID 토큰 검증 — 외부 SDK 없이 Node `crypto` 만 사용한다(추가 요금 0원).
 *
 *   1. Google 이 공개하는 x509 인증서(JWKS 대신 PEM) 를 받아 kid 로 고른다(캐시: Cache-Control max-age).
 *   2. RS256 서명을 검증한다.
 *   3. aud === projectId, iss === https://securetoken.google.com/{projectId}, exp/iat 확인.
 *   4. sub(uid) 를 돌려준다.
 *
 * 토큰은 어디에도 저장하지 않고, 검증에 쓴 값만 반환한다.
 */
import { X509Certificate, createVerify } from "node:crypto";

export const FIREBASE_CERT_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

export type IdTokenErrorCode =
  | "malformed"
  | "unsupported_algorithm"
  | "unknown_key"
  | "signature"
  | "issuer"
  | "audience"
  | "expired"
  | "not_yet_valid"
  | "subject"
  | "cert_unavailable";

export class IdTokenError extends Error {
  readonly code: IdTokenErrorCode;

  constructor(code: IdTokenErrorCode, message: string) {
    super(message);
    this.name = "IdTokenError";
    this.code = code;
  }
}

export interface VerifiedIdentity {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  signInProvider: string | null;
  issuedAt: string;
  expiresAt: string;
}

export interface VerifyOptions {
  projectId: string;
  now?: number;
  fetchImpl?: typeof fetch;
  certUrl?: string;
}

interface CertCacheEntry {
  certs: Record<string, string>;
  expiresAt: number;
}

interface GlobalWithCertCache {
  ___byokFirebaseCertCache?: CertCacheEntry;
}

function cacheHolder(): GlobalWithCertCache {
  return globalThis as unknown as GlobalWithCertCache;
}

/** Cache-Control: public, max-age=23428, must-revalidate → 23428초. 실패 시 1시간. */
export function parseMaxAgeSeconds(header: string | null, fallback = 3600): number {
  if (!header) return fallback;
  const match = header.match(/max-age=(\d+)/i);
  if (!match) return fallback;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return fallback;
  return Math.min(seconds, 24 * 3600);
}

export function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  const text = Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new IdTokenError("malformed", "토큰 세그먼트가 JSON 이 아닙니다.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new IdTokenError("malformed", "토큰 세그먼트가 객체가 아닙니다.");
  }
  return parsed as Record<string, unknown>;
}

export async function fetchFirebaseCertificates(options: VerifyOptions): Promise<Record<string, string>> {
  const now = options.now ?? Date.now();
  const holder = cacheHolder();
  const cached = holder.___byokFirebaseCertCache;
  if (cached && cached.expiresAt > now) return cached.certs;

  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.certUrl ?? FIREBASE_CERT_URL;
  const response = await fetchImpl(url, { cache: "no-store" });
  if (!response.ok) {
    throw new IdTokenError("cert_unavailable", `Firebase 공개키를 받지 못했습니다(${response.status}).`);
  }
  const body = (await response.json()) as Record<string, unknown>;
  const certs: Record<string, string> = {};
  for (const [kid, pem] of Object.entries(body)) {
    if (typeof pem === "string" && pem.includes("BEGIN CERTIFICATE")) certs[kid] = pem;
  }
  if (Object.keys(certs).length === 0) {
    throw new IdTokenError("cert_unavailable", "Firebase 공개키 응답이 비었습니다.");
  }
  const maxAge = parseMaxAgeSeconds(response.headers.get("cache-control"));
  holder.___byokFirebaseCertCache = { certs, expiresAt: now + maxAge * 1000 };
  return certs;
}

export function resetFirebaseCertCacheForTests(): void {
  delete cacheHolder().___byokFirebaseCertCache;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export async function verifyFirebaseIdToken(
  token: string,
  options: VerifyOptions,
): Promise<VerifiedIdentity> {
  if (typeof token !== "string" || token.length === 0 || token.length > 8192) {
    throw new IdTokenError("malformed", "ID 토큰이 비었거나 너무 깁니다.");
  }
  const parts = token.split(".");
  if (parts.length !== 3) throw new IdTokenError("malformed", "JWT 형식이 아닙니다.");
  const [headerPart, payloadPart, signaturePart] = parts;

  const header = decodeBase64UrlJson(headerPart);
  if (header.alg !== "RS256") {
    throw new IdTokenError("unsupported_algorithm", "RS256 서명만 허용합니다.");
  }
  const kid = asString(header.kid);
  const claims = decodeBase64UrlJson(payloadPart);
  const now = options.now ?? Date.now();
  const nowSeconds = Math.floor(now / 1000);

  // 서명보다 발급자·대상 검사를 먼저 해 공격 토큰으로 인증서 조회를 유발하지 않는다.
  const expectedIssuer = `https://securetoken.google.com/${options.projectId}`;
  if (claims.iss !== expectedIssuer) {
    throw new IdTokenError("issuer", "발급자가 이 Firebase 프로젝트가 아닙니다.");
  }
  if (claims.aud !== options.projectId) {
    throw new IdTokenError("audience", "대상 프로젝트가 다릅니다.");
  }
  const exp = Number(claims.exp);
  const iat = Number(claims.iat);
  if (!Number.isFinite(exp) || exp <= nowSeconds) {
    throw new IdTokenError("expired", "ID 토큰이 만료되었습니다.");
  }
  if (Number.isFinite(iat) && iat > nowSeconds + 60) {
    throw new IdTokenError("not_yet_valid", "ID 토큰의 발급 시각이 미래입니다.");
  }

  const certs = await fetchFirebaseCertificates(options);
  const pem = kid ? certs[kid] : undefined;
  if (!pem) {
    // 키가 회전됐을 수 있으니 캐시를 비우고 한 번만 다시 받는다.
    delete cacheHolder().___byokFirebaseCertCache;
    const retried = await fetchFirebaseCertificates(options);
    const retriedPem = kid ? retried[kid] : undefined;
    if (!retriedPem) throw new IdTokenError("unknown_key", "서명 키(kid)를 찾지 못했습니다.");
    return verifyWithCert(token, headerPart, payloadPart, signaturePart, retriedPem, options, claims, nowSeconds);
  }
  return verifyWithCert(token, headerPart, payloadPart, signaturePart, pem, options, claims, nowSeconds);
}

function verifyWithCert(
  _token: string,
  headerPart: string,
  payloadPart: string,
  signaturePart: string,
  pem: string,
  options: VerifyOptions,
  claims: Record<string, unknown>,
  nowSeconds: number,
): VerifiedIdentity {
  let publicKey;
  try {
    publicKey = new X509Certificate(pem).publicKey;
  } catch {
    throw new IdTokenError("cert_unavailable", "공개키를 해석하지 못했습니다.");
  }

  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerPart}.${payloadPart}`);
  verifier.end();
  let valid = false;
  try {
    valid = verifier.verify(publicKey, Buffer.from(signaturePart.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
  } catch {
    valid = false;
  }
  if (!valid) throw new IdTokenError("signature", "서명이 올바르지 않습니다.");

  const uid = asString(claims.sub) ?? asString(claims.user_id);
  if (!uid || uid.length > 128 || uid.includes("/")) {
    throw new IdTokenError("subject", "uid(sub) 가 올바르지 않습니다.");
  }

  const firebaseClaim = claims.firebase as { sign_in_provider?: unknown } | undefined;
  const signInProvider = firebaseClaim && typeof firebaseClaim.sign_in_provider === "string"
    ? firebaseClaim.sign_in_provider
    : null;

  return {
    uid,
    email: asString(claims.email),
    emailVerified: claims.email_verified === true,
    name: asString(claims.name),
    signInProvider,
    issuedAt: new Date(Number(claims.iat) * 1000).toISOString(),
    expiresAt: new Date(Number(claims.exp) * 1000).toISOString(),
  };
}

/** Firebase 웹 앱 공개 설정. 비밀값이 아니며(모든 Firebase 앱 번들에 포함) 프로젝트 식별자다. */
export interface PublicFirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
}

/**
 * 이 프로젝트의 공개 웹 설정("비밀 아님"). 환경변수가 없어도 로그인 화면이 동작하도록
 * 기본값으로 둔다. 값이 바뀌면 Vercel 의 NEXT_PUBLIC_FIREBASE_* 가 우선한다.
 */
export const PUBLIC_FIREBASE_DEFAULTS: PublicFirebaseConfig = {
  apiKey: "AIzaSyBYPn9DEGiTdwsxct4hYd8e1bJbpM-Rzkw",
  authDomain: "byok-router.firebaseapp.com",
  projectId: "byok-router",
  storageBucket: "byok-router.firebasestorage.app",
  messagingSenderId: "769111836845",
  appId: "1:769111836845:web:4fcfe260f88e8907f0de24",
};

export function firebaseWebConfig(env: NodeJS.ProcessEnv = process.env): PublicFirebaseConfig | null {
  const apiKey = env.NEXT_PUBLIC_FIREBASE_API_KEY?.trim() || env.FIREBASE_WEB_API_KEY?.trim() || "";
  const projectId = env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim() || env.FIREBASE_PROJECT_ID?.trim() || "";
  const authDomain = env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN?.trim() || (projectId ? `${projectId}.firebaseapp.com` : "");
  const appId = env.NEXT_PUBLIC_FIREBASE_APP_ID?.trim() || env.FIREBASE_WEB_APP_ID?.trim() || "";
  if (!apiKey || !projectId || !appId) return PUBLIC_FIREBASE_DEFAULTS;
  return {
    apiKey,
    authDomain,
    projectId,
    storageBucket: env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET?.trim() || `${projectId}.firebasestorage.app`,
    messagingSenderId: env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID?.trim() || PUBLIC_FIREBASE_DEFAULTS.messagingSenderId,
    appId,
  };
}
