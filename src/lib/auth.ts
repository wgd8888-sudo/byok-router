/**
 * 관리자 세션 인증.
 *
 * - `BYOK_ADMIN_PASSWORD` 가 설정되면 프로덕션 잠금이 켜진다. 설정이 없으면
 *   로컬 데모 모드로 열려 있고, UI 는 그 사실을 경고로 표시한다.
 * - 세션은 HMAC-SHA256 으로 서명한 무상태 토큰이며 `HttpOnly` · `SameSite=Lax` ·
 *   `Secure` 쿠키로만 내려간다(서버는 세션 저장소가 필요 없다).
 * - 서명 키 우선순위: `BYOK_SESSION_SECRET` → `BYOK_MASTER_KEY` → 관리자 비밀번호 유도.
 *   마지막 경로는 변수 하나로도 동작하게 하려는 편의이며, 권장은 전용 세션 시크릿이다.
 * - 비밀번호·서명 비교는 길이와 무관하게 `timingSafeEqual` 로만 한다.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";
import { CryptoError, decodeMasterKey } from "./crypto";
import { jsonError } from "./http";

export const SESSION_COOKIE = "byok_admin_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 12; // 12시간
export const MAX_PASSWORD_LENGTH = 256;

const TOKEN_VERSION = "byok1";
const CLOCK_SKEW_SECONDS = 30;
const SESSION_KEY_LABEL = "byok-router::session-signing::v1";

export type SessionSecretSource = "session_secret" | "master_key" | "admin_password" | "demo";

export interface AuthConfig {
  /** `BYOK_ADMIN_PASSWORD` 가 있으면 true. 이때만 API 가 401 로 잠긴다. */
  locked: boolean;
  ttlSeconds: number;
  sessionSecretSource: SessionSecretSource;
  /** 세션이 공개된 개발용 키로 서명되는 상태(잠금이 꺼져 있을 때만 발생). */
  devSecret: boolean;
}

export interface SessionVerdict {
  valid: boolean;
  reason?: "missing" | "malformed" | "version" | "signature" | "expired" | "not_yet_valid";
  issuedAt?: number;
  expiresAt?: number;
}

export function adminPasswordOf(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.BYOK_ADMIN_PASSWORD;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function hashInto(label: string, material: string | Buffer): Buffer {
  return createHmac("sha256", label).update(material).digest();
}

function sessionSigningKey(env: NodeJS.ProcessEnv): { key: Buffer; source: SessionSecretSource } {
  const sessionSecret = env.BYOK_SESSION_SECRET?.trim();
  if (sessionSecret) {
    return { key: hashInto(SESSION_KEY_LABEL, sessionSecret), source: "session_secret" };
  }

  const master = env.BYOK_MASTER_KEY?.trim();
  if (master) {
    try {
      return { key: hashInto(SESSION_KEY_LABEL, decodeMasterKey(master)), source: "master_key" };
    } catch (error) {
      if (!(error instanceof CryptoError)) throw error;
      // 잘못된 마스터 키는 다음 우선순위로 넘긴다(암호화 쪽에서 별도로 실패한다).
    }
  }

  const password = adminPasswordOf(env);
  if (password) {
    return { key: hashInto(SESSION_KEY_LABEL, password), source: "admin_password" };
  }

  // 잠금이 꺼진 데모 전용. 이 키로는 의미 있는 세션이 필요하지 않다.
  return { key: hashInto(SESSION_KEY_LABEL, "byok-local-demo-session"), source: "demo" };
}

/** 세션 서명 키(관리자·사용자 세션이 같은 키를 쓰되 라벨을 달리해 토큰을 구분한다). */
export function sessionKeyFor(env: NodeJS.ProcessEnv = process.env): { key: Buffer; source: SessionSecretSource } {
  return sessionSigningKey(env);
}

export function authConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const { source } = sessionSigningKey(env);
  return {
    locked: adminPasswordOf(env) !== null,
    ttlSeconds: SESSION_TTL_SECONDS,
    sessionSecretSource: source,
    devSecret: source === "demo",
  };
}

/** 입력 비밀번호를 해시끼리 상수 시간으로 비교한다(길이 차이로 시간이 새지 않는다). */
export function verifyAdminPassword(input: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const expected = adminPasswordOf(env);
  if (!expected) return false;
  if (typeof input !== "string") return false;
  const candidate = input.trim();
  if (candidate.length === 0 || candidate.length > MAX_PASSWORD_LENGTH) return false;

  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function signPayload(payload: string, key: Buffer): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export interface IssuedSession {
  token: string;
  issuedAt: number;
  expiresAt: number;
  ttlSeconds: number;
  secretSource: SessionSecretSource;
}

export function issueSession(env: NodeJS.ProcessEnv = process.env, now = Date.now()): IssuedSession {
  const { key, source } = sessionSigningKey(env);
  const issuedAt = Math.floor(now / 1000);
  const expiresAt = issuedAt + SESSION_TTL_SECONDS;
  const nonce = randomBytes(12).toString("base64url");
  const payload = `${TOKEN_VERSION}.${issuedAt}.${expiresAt}.${nonce}`;
  return {
    token: `${payload}.${signPayload(payload, key)}`,
    issuedAt: issuedAt * 1000,
    expiresAt: expiresAt * 1000,
    ttlSeconds: SESSION_TTL_SECONDS,
    secretSource: source,
  };
}

export function verifySession(
  token: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): SessionVerdict {
  if (!token) return { valid: false, reason: "missing" };

  const parts = token.split(".");
  if (parts.length !== 5) return { valid: false, reason: "malformed" };
  const [version, issuedRaw, expiresRaw, nonce, signature] = parts;
  if (version !== TOKEN_VERSION) return { valid: false, reason: "version" };
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) return { valid: false, reason: "malformed" };
  if (!/^\d{1,12}$/.test(issuedRaw) || !/^\d{1,12}$/.test(expiresRaw)) {
    return { valid: false, reason: "malformed" };
  }

  const issuedAt = Number(issuedRaw);
  const expiresAt = Number(expiresRaw);
  if (expiresAt <= issuedAt) return { valid: false, reason: "malformed" };

  const { key } = sessionSigningKey(env);
  const payload = parts.slice(0, 4).join(".");
  const expected = signPayload(payload, key);
  if (!constantTimeEquals(signature, expected)) return { valid: false, reason: "signature" };

  const nowSeconds = Math.floor(now / 1000);
  if (nowSeconds > expiresAt) return { valid: false, reason: "expired", issuedAt, expiresAt };
  if (issuedAt > nowSeconds + CLOCK_SKEW_SECONDS) {
    return { valid: false, reason: "not_yet_valid", issuedAt, expiresAt };
  }

  return { valid: true, issuedAt: issuedAt * 1000, expiresAt: expiresAt * 1000 };
}

/** `Cookie` 헤더에서 특정 쿠키만 꺼낸다(라이브러리 의존 없이). */
export function readCookie(header: string | null | undefined, name: string): string | null {
  if (!header) return null;
  for (const chunk of header.split(";")) {
    const index = chunk.indexOf("=");
    if (index < 0) continue;
    if (chunk.slice(0, index).trim() !== name) continue;
    const value = chunk.slice(index + 1).trim();
    if (value.length === 0) return null;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

export function sessionCookie(token: string, maxAgeSeconds = SESSION_TTL_SECONDS, env: NodeJS.ProcessEnv = process.env): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  // Secure 는 https 배포(Vercel)의 기본값이다. http 로컬 확인이 필요하면 BYOK_INSECURE_COOKIES=1.
  if (env.BYOK_INSECURE_COOKIES !== "1") parts.push("Secure");
  return parts.join("; ");
}

export function clearedSessionCookie(env: NodeJS.ProcessEnv = process.env): string {
  const parts = [
    `${SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  ];
  if (env.BYOK_INSECURE_COOKIES !== "1") parts.push("Secure");
  return parts.join("; ");
}

/**
 * 보호된 API 라우트의 가드. 잠금이 꺼져 있으면 null(통과), 잠겨 있고 세션이
 * 유효하지 않으면 401 응답을 돌려준다.
 */
export function requireAdminSession(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): NextResponse | null {
  const config = authConfig(env);
  if (!config.locked) return null;

  const token = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  const verdict = verifySession(token, env);
  if (verdict.valid) return null;

  return jsonError(401, "auth_required", "관리자 로그인이 필요합니다. POST /api/auth/login 으로 세션을 발급받으세요.", {
    authenticated: false,
    locked: true,
    reason: verdict.reason ?? "missing",
  });
}

/* ── 로그인 시도 제한(서버리스 인스턴스 단위의 가벼운 방어) ─────────────── */

export const LOGIN_MAX_FAILURES = 8;
export const LOGIN_WINDOW_MS = 5 * 60_000;

interface AttemptState {
  failures: number;
  windowStart: number;
  blockedUntil: number;
}

interface GlobalWithLoginGuard {
  ___byokLoginAttempts?: Map<string, AttemptState>;
}

function attempts(): Map<string, AttemptState> {
  const holder = globalThis as unknown as GlobalWithLoginGuard;
  if (!holder.___byokLoginAttempts) holder.___byokLoginAttempts = new Map();
  return holder.___byokLoginAttempts;
}

/** `x-forwarded-for` 첫 홉을 쓰고, 없으면 단일 버킷으로 묶는다. */
export function loginThrottleKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  if (first) return first;
  return request.headers.get("x-real-ip")?.trim() || "local";
}

export function checkLoginThrottle(key: string, now = Date.now()): { blocked: boolean; retryAfterSeconds: number } {
  const state = attempts().get(key);
  if (!state) return { blocked: false, retryAfterSeconds: 0 };
  if (state.blockedUntil > now) {
    return { blocked: true, retryAfterSeconds: Math.ceil((state.blockedUntil - now) / 1000) };
  }
  return { blocked: false, retryAfterSeconds: 0 };
}

export function recordLoginFailure(key: string, now = Date.now()): void {
  const store = attempts();
  const state = store.get(key);
  if (!state || now - state.windowStart > LOGIN_WINDOW_MS) {
    store.set(key, { failures: 1, windowStart: now, blockedUntil: 0 });
    return;
  }
  state.failures += 1;
  if (state.failures >= LOGIN_MAX_FAILURES) {
    state.blockedUntil = now + LOGIN_WINDOW_MS;
    state.failures = 0;
    state.windowStart = now;
  }
}

export function clearLoginFailures(key: string): void {
  attempts().delete(key);
}

export function resetLoginThrottleForTests(): void {
  attempts().clear();
}
