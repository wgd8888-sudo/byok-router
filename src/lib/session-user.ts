/**
 * 사용자(회원) 세션과 요청 주체(Principal) 판별.
 *
 * 흐름
 *   Firebase 클라이언트 로그인 → ID 토큰 → POST /api/auth/firebase
 *   → 서명 검증(firebase-id-token.ts) → HMAC 서명한 `byok_user_session` 쿠키 발급
 *
 * 쿠키에는 uid·이메일·만료시각만 들어가고, Firebase 토큰 자체는 저장하지 않는다.
 * 관리자 세션(`byok_admin_session`)은 그대로 유지되며, 두 세션이 함께 있으면 관리자로 본다.
 *
 * 회원 세션은 `userSessionMeta/{uid}.revokedBefore` 로 서버 측 폐기가 가능하다(session-revocation.ts).
 * 그래서 보호 API 는 `requirePrincipal`(async) 을 써야 하며, 서명만 보는 `resolvePrincipal` 은
 * 폐기를 확인하지 않는다는 점을 기억해야 한다.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";
import { SESSION_COOKIE, authConfig, readCookie, verifySession, sessionKeyFor } from "./auth";
import { jsonError } from "./http";
import { ADMIN_OWNER_ID } from "./repository";
import {
  isSessionRevoked,
  loadSessionRevocation,
  type RevocationOptions,
} from "./session-revocation";

export const USER_SESSION_COOKIE = "byok_user_session";
export const USER_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7일
const TOKEN_VERSION = "byokuser1";
const CLOCK_SKEW_SECONDS = 30;

export type Principal =
  | { kind: "admin"; ownerId: string }
  | { kind: "user"; ownerId: string; uid: string; email: string | null; signInProvider: string | null };

export interface IssuedUserSession {
  token: string;
  uid: string;
  email: string | null;
  issuedAt: number;
  expiresAt: number;
  ttlSeconds: number;
}

export type UserSessionVerdict =
  | { valid: true; uid: string; email: string | null; issuedAt: number; expiresAt: number }
  | { valid: false; reason: "missing" | "malformed" | "version" | "signature" | "expired" | "not_yet_valid" };

function b64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function unb64(value: string): string | null {
  try {
    return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch {
    return null;
  }
}

function sign(payload: string, key: Buffer): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Firebase uid 는 영숫자 28자 안팎이지만, 호스트가 이상한 값을 넣지 못하도록 규칙을 둔다. */
export function isValidUid(uid: unknown): uid is string {
  return typeof uid === "string" && /^[A-Za-z0-9_-]{3,128}$/.test(uid);
}

export function issueUserSession(
  uid: string,
  email: string | null,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): IssuedUserSession {
  if (!isValidUid(uid)) throw new Error("uid 형식이 올바르지 않습니다.");
  const { key } = sessionKeyFor(env);
  const issuedAt = Math.floor(now / 1000);
  const expiresAt = issuedAt + USER_SESSION_TTL_SECONDS;
  const nonce = randomBytes(9).toString("base64url");
  const payload = `${TOKEN_VERSION}.${b64(uid)}.${b64(email ?? "")}.${issuedAt}.${expiresAt}.${nonce}`;
  return {
    token: `${payload}.${sign(payload, key)}`,
    uid,
    email,
    issuedAt: issuedAt * 1000,
    expiresAt: expiresAt * 1000,
    ttlSeconds: USER_SESSION_TTL_SECONDS,
  };
}

export function verifyUserSession(
  token: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): UserSessionVerdict {
  if (!token) return { valid: false, reason: "missing" };
  const parts = token.split(".");
  if (parts.length !== 7) return { valid: false, reason: "malformed" };
  const [version, uidPart, emailPart, issuedRaw, expiresRaw, nonce, signature] = parts;
  if (version !== TOKEN_VERSION) return { valid: false, reason: "version" };
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) return { valid: false, reason: "malformed" };
  if (!/^\d{1,12}$/.test(issuedRaw) || !/^\d{1,12}$/.test(expiresRaw)) {
    return { valid: false, reason: "malformed" };
  }
  const uid = unb64(uidPart);
  if (!isValidUid(uid)) return { valid: false, reason: "malformed" };
  const email = unb64(emailPart) || null;

  const issuedAt = Number(issuedRaw);
  const expiresAt = Number(expiresRaw);
  if (expiresAt <= issuedAt) return { valid: false, reason: "malformed" };

  const { key } = sessionKeyFor(env);
  const payload = parts.slice(0, 6).join(".");
  if (!equal(signature, sign(payload, key))) return { valid: false, reason: "signature" };

  const nowSeconds = Math.floor(now / 1000);
  if (nowSeconds > expiresAt) return { valid: false, reason: "expired" };
  if (issuedAt > nowSeconds + CLOCK_SKEW_SECONDS) return { valid: false, reason: "not_yet_valid" };

  return { valid: true, uid, email, issuedAt: issuedAt * 1000, expiresAt: expiresAt * 1000 };
}

export function userSessionCookie(
  token: string,
  maxAgeSeconds = USER_SESSION_TTL_SECONDS,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const parts = [
    `${USER_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (env.BYOK_INSECURE_COOKIES !== "1") parts.push("Secure");
  return parts.join("; ");
}

export function clearedUserSessionCookie(env: NodeJS.ProcessEnv = process.env): string {
  const parts = [
    `${USER_SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  ];
  if (env.BYOK_INSECURE_COOKIES !== "1") parts.push("Secure");
  return parts.join("; ");
}

/** 사용자 uid → 슬롯 저장소 ownerId. 관리자와 절대 겹치지 않게 접두사를 붙인다. */
export function ownerIdForUid(uid: string): string {
  return `u_${uid}`;
}

export function resolvePrincipal(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Principal | null {
  const cookie = request.headers.get("cookie");
  const adminToken = readCookie(cookie, SESSION_COOKIE);
  if (verifySession(adminToken, env).valid) {
    return { kind: "admin", ownerId: ADMIN_OWNER_ID };
  }

  const userToken = readCookie(cookie, USER_SESSION_COOKIE);
  const user = verifyUserSession(userToken, env);
  if (user.valid) {
    return {
      kind: "user",
      ownerId: ownerIdForUid(user.uid),
      uid: user.uid,
      email: user.email,
      signInProvider: null,
    };
  }

  // 잠금이 꺼진 로컬 데모에서는 예전처럼 모두 관리자로 취급한다(환경변수 0개로 동작).
  if (!authConfig(env).locked) {
    return { kind: "admin", ownerId: ADMIN_OWNER_ID };
  }
  return null;
}

export type AuthorizeReason = "ok" | "unauthenticated" | "session_revoked";

export interface AuthorizeOutcome {
  principal: Principal | null;
  reason: AuthorizeReason;
  /** `session_revoked` 일 때 서버에 저장된 폐기 기준(epoch 초). */
  revokedBefore?: number;
}

/**
 * `resolvePrincipal` 과 같지만, 회원 세션이면 **서버 측 폐기 기준**까지 확인한다.
 *
 *   userSessionMeta/{uid}.revokedBefore > 토큰 iat  →  세션 폐기(401)
 *
 * 관리자 세션은 서버 저장소가 없는 12시간 무상태 토큰이라 그대로 둔다(로그아웃은 쿠키 삭제).
 * 저장소 조회가 실패하면 통과 쪽으로 처리한다(session-revocation.ts 주석 참고).
 */
export async function authorizeRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  options: RevocationOptions = {},
): Promise<AuthorizeOutcome> {
  const cookie = request.headers.get("cookie");
  const adminToken = readCookie(cookie, SESSION_COOKIE);
  if (verifySession(adminToken, env).valid) {
    return { principal: { kind: "admin", ownerId: ADMIN_OWNER_ID }, reason: "ok" };
  }

  const userToken = readCookie(cookie, USER_SESSION_COOKIE);
  const user = verifyUserSession(userToken, env, options.now);
  if (user.valid) {
    const revocation = await loadSessionRevocation(user.uid, options);
    if (isSessionRevoked(user.issuedAt, revocation.revokedBefore)) {
      return { principal: null, reason: "session_revoked", revokedBefore: revocation.revokedBefore };
    }
    return {
      principal: {
        kind: "user",
        ownerId: ownerIdForUid(user.uid),
        uid: user.uid,
        email: user.email,
        signInProvider: null,
      },
      reason: "ok",
    };
  }

  if (!authConfig(env).locked) {
    return { principal: { kind: "admin", ownerId: ADMIN_OWNER_ID }, reason: "ok" };
  }
  return { principal: null, reason: "unauthenticated" };
}

export type PrincipalGuard =
  | { principal: Principal }
  | { response: NextResponse };

/**
 * 보호된 API 가드. 세션이 없거나 만료면 401, 서버에서 폐기된 회원 세션이면 401(`session_revoked`)과
 * 함께 그 쿠키를 지운다(브라우저가 죽은 세션을 계속 보내지 않도록).
 */
export async function requirePrincipal(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  options: RevocationOptions = {},
): Promise<PrincipalGuard> {
  const outcome = await authorizeRequest(request, env, options);
  if (outcome.principal) return { principal: outcome.principal };

  if (outcome.reason === "session_revoked") {
    const response = jsonError(
      401,
      "session_revoked",
      "이 계정의 세션이 서버에서 폐기되었습니다(모든 기기에서 로그아웃). 다시 로그인하세요.",
      { authenticated: false, locked: true, reason: "session_revoked" },
    );
    response.headers.append("set-cookie", clearedUserSessionCookie(env));
    return { response };
  }

  return {
    response: jsonError(
      401,
      "auth_required",
      "로그인이 필요합니다. 이메일·Google 로그인 후 다시 시도하거나, 관리자 비밀번호로 로그인하세요.",
      { authenticated: false, locked: true },
    ),
  };
}
