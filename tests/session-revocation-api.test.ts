import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST as logoutAllPost } from "@/app/api/auth/logout-all/route";
import { GET as sessionGet } from "@/app/api/auth/session/route";
import { POST as logoutPost } from "@/app/api/auth/logout/route";
import { GET as slotsGet } from "@/app/api/slots/route";
import { GET as auditGet } from "@/app/api/v1/audit/route";
import { GET as healthGet } from "@/app/api/health/route";
import { auditActorLabel, resetAudit } from "@/src/lib/audit";
import { SESSION_COOKIE, issueSession } from "@/src/lib/auth";
import { getDocStore, resetDocStoreForTests } from "@/src/lib/doc-store";
import { resetRepositoryForTests } from "@/src/lib/repository";
import { SESSION_META_COLLECTION, resetSessionRevocationCacheForTests } from "@/src/lib/session-revocation";
import { issueUserSession } from "@/src/lib/session-user";

const ENV_KEYS = ["BYOK_ADMIN_PASSWORD", "BYOK_SESSION_SECRET", "BYOK_INSECURE_COOKIES"] as const;
const savedEnv: Record<string, string | undefined> = {};

const BASE = "http://localhost:3000";
const SESSION = `${BASE}/api/auth/session`;
const SLOTS = `${BASE}/api/slots`;
const AUDIT = `${BASE}/api/v1/audit`;
const LOGOUT_ALL = `${BASE}/api/auth/logout-all`;

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.BYOK_ADMIN_PASSWORD = "test-admin-password";
  process.env.BYOK_SESSION_SECRET = "test-session-secret-logout-all";
  process.env.BYOK_INSECURE_COOKIES = "1";
  resetRepositoryForTests();
  resetAudit();
  resetDocStoreForTests();
  resetSessionRevocationCacheForTests();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** 기본은 1분 전에 발급한 세션 — 같은 초 경계에 걸리지 않게 한다. */
function userCookie(uid: string, issuedAtMs = Date.now() - 60_000): string {
  const session = issueUserSession(uid, `${uid}@example.com`, process.env, issuedAtMs);
  return `byok_user_session=${encodeURIComponent(session.token)}`;
}

function adminCookie(): string {
  const session = issueSession();
  return `${SESSION_COOKIE}=${encodeURIComponent(session.token)}`;
}

function get(url: string, cookie?: string): Request {
  return new Request(url, { method: "GET", headers: cookie ? { cookie } : {} });
}

function post(url: string, cookie?: string): Request {
  return new Request(url, { method: "POST", headers: cookie ? { cookie } : {} });
}

interface LogoutAllJson {
  ok?: boolean;
  scope?: string;
  sessionsRevoked?: boolean;
  currentDeviceCleared?: boolean;
  revokedBefore?: number | null;
  revokedBeforeIso?: string;
  changed?: boolean;
  note?: string;
  error?: { code: string; message: string };
}

async function logoutAll(cookie?: string): Promise<{ response: Response; data: LogoutAllJson }> {
  const response = await logoutAllPost(post(LOGOUT_ALL, cookie));
  const data = (await response.json()) as LogoutAllJson;
  return { response, data };
}

describe("POST /api/auth/logout-all", () => {
  it("비로그인 요청은 401 이고 폐기 기록을 만들지 않는다", async () => {
    const { response, data } = await logoutAll();
    expect(response.status).toBe(401);
    expect(data.error?.code).toBe("auth_required");
    expect(await getDocStore().list(SESSION_META_COLLECTION)).toHaveLength(0);
  });

  it("회원은 서버에 폐기 기준을 남기고 이 브라우저 쿠키도 지운다", async () => {
    const cookie = userCookie("alice");
    const before = Math.floor(Date.now() / 1000);
    const { response, data } = await logoutAll(cookie);

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ ok: true, scope: "user", sessionsRevoked: true, currentDeviceCleared: true });
    expect(data.revokedBefore).toBeGreaterThanOrEqual(before);
    expect(data.revokedBeforeIso).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("byok_user_session=");
    expect(setCookie).toContain("Max-Age=0");

    const doc = await getDocStore().get(SESSION_META_COLLECTION, "alice");
    expect(doc).toMatchObject({ revokedBefore: data.revokedBefore, version: 1 });
    // 이메일·토큰은 저장하지 않는다.
    expect(JSON.stringify(doc)).not.toContain("alice@example.com");
    expect(Object.keys(doc ?? {})).not.toContain("email");
  });

  it("폐기 뒤에는 예전 세션 쿠키가 모든 보호 API 에서 401(session_revoked) 이 된다", async () => {
    const cookie = userCookie("alice");
    expect((await slotsGet(get(SLOTS, cookie))).status).toBe(200);

    await logoutAll(cookie);

    const slots = await slotsGet(get(SLOTS, cookie));
    expect(slots.status).toBe(401);
    expect(((await slots.json()) as { error: { code: string } }).error.code).toBe("session_revoked");
    // 죽은 쿠키는 서버가 함께 지운다.
    expect(slots.headers.get("set-cookie") ?? "").toContain("byok_user_session=");

    const audit = await auditGet(get(AUDIT, cookie));
    expect(audit.status).toBe(401);

    const session = await sessionGet(get(SESSION, cookie));
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({ kind: null, authenticated: false, revoked: true });
  });

  it("폐기 뒤 다시 로그인한 새 세션은 정상 동작한다", async () => {
    const oldCookie = userCookie("alice");
    await logoutAll(oldCookie);

    const freshCookie = userCookie("alice", Date.now());
    const slots = await slotsGet(get(SLOTS, freshCookie));
    expect(slots.status).toBe(200);
    const session = await sessionGet(get(SESSION, freshCookie));
    expect(await session.json()).toMatchObject({ kind: "user", authenticated: true, revoked: false, revocable: true });
  });

  it("다른 사용자의 세션은 폐기되지 않는다", async () => {
    const alice = userCookie("alice");
    const bob = userCookie("bob");
    await logoutAll(alice);

    expect((await slotsGet(get(SLOTS, alice))).status).toBe(401);
    expect((await slotsGet(get(SLOTS, bob))).status).toBe(200);
  });

  it("짧은 캐시가 있어도 폐기를 요청한 인스턴스는 즉시 새 기준으로 판정한다", async () => {
    const cookie = userCookie("alice");
    // 세션 조회로 "폐기 없음"을 캐시에 올린다.
    expect(await (await sessionGet(get(SESSION, cookie))).json()).toMatchObject({ authenticated: true });
    // 폐기 write 가 그 캐시를 즉시 덮어써야 한다(15초 기다리지 않음).
    await logoutAll(cookie);
    expect((await slotsGet(get(SLOTS, cookie))).status).toBe(401);
  });

  it("폐기 자체도 감사 로그에 테넌트 라벨로 남고 uid 원문은 남지 않는다", async () => {
    await logoutAll(userCookie("alice"));

    const response = await auditGet(get(AUDIT, userCookie("alice", Date.now())));
    expect(response.status).toBe(200);
    const data = (await response.json()) as {
      entries: Array<{ event: string; actor?: string; note?: string }>;
      selfActor: string;
      chain: { valid: boolean };
    };

    const entry = data.entries.find((row) => row.event === "session.revoke_all");
    expect(entry).toBeTruthy();
    expect(entry?.actor).toBe(auditActorLabel("u_alice"));
    expect(entry?.note).toContain("모든 기기 로그아웃");
    expect(data.selfActor).toBe(auditActorLabel("u_alice"));
    expect(JSON.stringify(data)).not.toContain("u_alice");
    expect(data.chain.valid).toBe(true);
  });

  it("이미 폐기된 세션으로 다시 호출하면 401 이고 기준은 그대로다", async () => {
    const cookie = userCookie("alice");
    const first = await logoutAll(cookie);
    const second = await logoutAll(cookie);

    expect(second.response.status).toBe(401);
    expect(second.data.error?.code).toBe("session_revoked");
    const doc = await getDocStore().get(SESSION_META_COLLECTION, "alice");
    expect(doc?.revokedBefore).toBe(first.data.revokedBefore);
    expect(doc?.version).toBe(1);
  });

  it("관리자 세션은 서버 폐기 대신 이 브라우저 쿠키만 지우고 그렇게 안내한다", async () => {
    const cookie = adminCookie();
    const { response, data } = await logoutAll(cookie);

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ ok: true, scope: "admin", sessionsRevoked: false, currentDeviceCleared: true });
    expect(data.note ?? "").toContain("관리자");
    expect(response.headers.get("set-cookie") ?? "").toContain(`${SESSION_COOKIE}=`);
    expect(await getDocStore().list(SESSION_META_COLLECTION)).toHaveLength(0);
  });
});

describe("로그아웃 경로 정리", () => {
  it("일반 로그아웃은 서버 폐기 기록을 만들지 않는다(그 브라우저만 정리)", async () => {
    const cookie = userCookie("alice");
    const response = await logoutPost();
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie") ?? "").toContain("byok_user_session=");
    expect(await getDocStore().list(SESSION_META_COLLECTION)).toHaveLength(0);
    expect((await slotsGet(get(SLOTS, cookie))).status).toBe(200);
  });

  it("health 가 logout-all 을 보호 API 로 알리고 세션 폐기 기능을 설명한다", async () => {
    const response = await healthGet();
    const data = (await response.json()) as {
      version: string;
      auth: { protectedEndpoints: string[] };
      features: Record<string, string>;
      auditTrail: {
        collection: string;
        keptPerTenant: number;
        maxWritesPerHour: number;
        events: string[];
        api: string;
        crossTenant: { api: string; maxTenants: number; ttlSeconds: number; requires: string };
      };
      marketCache: {
        shared: string;
        tag: string;
        revalidateSeconds: number;
        fallback: string;
        invalidation: string;
      };
    };
    expect(data.version).toBe("0.2.12");
    expect(data.auth.protectedEndpoints).toContain("/api/auth/logout-all");
    expect(data.features.sessions).toContain("revokedBefore");
    // v0.2.8: Firebase IDP(refresh token) best-effort 폐기까지 광고한다.
    expect(data.features.sessions).toContain("validSince");
    expect(data.features.sessions).toContain("idpRevoked");
    // v0.2.9: IDP 결과를 같은 문서에 남기고 lastLogoutAll 로 보여 준다.
    expect(data.features.sessions).toContain("lastLogoutAll");
    expect(data.features.sessions).toContain("idpVersion");
    // v0.2.10: 서명이 유효한 폐기 쿠키로도 lastLogoutAll 을 준다.
    expect(data.features.sessions).toContain("revoked cookie");
    // v0.2.10: 카운터 자기 점검 경로를 광고한다(수동·제한적 실행).
    expect(data.features.counters).toContain("/api/health/counters?run=1");
    // v0.2.11: 보안 이벤트 영속 기록(auditTrail)을 광고한다.
    expect(data.auditTrail).toMatchObject({
      collection: "auditTrail",
      keptPerTenant: 40,
      maxWritesPerHour: 120,
      api: "/api/v1/audit?persisted=1",
    });
    expect(data.auditTrail.events).toContain("session.revoke_all");
    expect(data.features.audit).toContain("auditTrail");
    // v0.2.12: 관리자 전 테넌트 영속 기록 요약(읽기 상한·30초 캐시).
    expect(data.auditTrail.crossTenant).toMatchObject({
      api: "/api/v1/audit?persisted=1&owner=all",
      maxTenants: 20,
      ttlSeconds: 30,
      requires: "admin session",
    });
    expect(data.features.audit).toContain("cross-tenant summary");
    // v0.2.12: 공개 마켓 목록을 인스턴스 간 데이터 캐시로 공유하고, 등록·중지·삭제 시 태그 무효화.
    expect(data.marketCache).toMatchObject({
      shared: "next data cache (unstable_cache)",
      tag: "market-public-listings",
      revalidateSeconds: 30,
      invalidation: "create/pause/delete → revalidateTag",
    });
    expect(data.marketCache.fallback).toContain("process memory");
    expect(data.features.market).toContain("cross-instance Next data cache");
  });
});

describe("GET /api/auth/session — 최근 전체 로그아웃", () => {
  interface LastLogoutJson {
    revokedAt: string | null;
    revokedBefore: number;
    version: number;
    idpRecorded: boolean;
    idpRevoked: boolean;
    idpReason: string | null;
    idpCode: string | null;
    idpStatus: number | null;
  }

  async function sessionOf(cookie?: string): Promise<{ lastLogoutAll?: LastLogoutJson | null; authenticated?: boolean }> {
    const response = await sessionGet(get(SESSION, cookie));
    return (await response.json()) as { lastLogoutAll?: LastLogoutJson | null; authenticated?: boolean };
  }

  it("폐기 기록이 없으면 null 이다", async () => {
    expect((await sessionOf(userCookie("alice"))).lastLogoutAll).toBeNull();
  });

  it("전체 로그아웃 뒤 새 세션에서 시각·IDP 결과를 함께 보여 준다", async () => {
    const revoke = await logoutAll(userCookie("alice"));
    const session = await sessionOf(userCookie("alice", Date.now() + 1_000));

    expect(session.authenticated).toBe(true);
    expect(session.lastLogoutAll).toMatchObject({
      revokedBefore: revoke.data.revokedBefore,
      version: 1,
      idpRecorded: true,
      idpRevoked: false,
      idpReason: "not_configured",
    });
    // revokedAt 은 ms 까지, revokedBeforeIso 는 초 단위 — 초까지 같은 시각이다.
    expect(session.lastLogoutAll?.revokedAt?.slice(0, 19)).toBe(revoke.data.revokedBeforeIso?.slice(0, 19));
    // 요약에는 uid 원문이 들어가지 않는다.
    expect(JSON.stringify(session.lastLogoutAll)).not.toContain("alice");
  });

  it("관리자·비로그인 응답에서는 null 이다(회원 본인 기록만)", async () => {
    expect((await sessionOf(adminCookie())).lastLogoutAll ?? null).toBeNull();
    expect((await sessionOf()).lastLogoutAll ?? null).toBeNull();
  });
});

describe("GET /api/auth/session — 폐기된 세션 화면의 마지막 로그아웃(v0.2.10)", () => {
  interface RevokedSessionJson {
    authenticated?: boolean;
    revoked?: boolean;
    principal?: unknown;
    lastLogoutAll?: {
      revokedAt: string | null;
      revokedBefore: number;
      version: number;
      idpRecorded: boolean;
      idpRevoked: boolean;
      idpReason: string | null;
    } | null;
  }

  async function sessionOf(cookie?: string): Promise<RevokedSessionJson> {
    const response = await sessionGet(get(SESSION, cookie));
    return (await response.json()) as RevokedSessionJson;
  }

  it("서명이 유효한 폐기 쿠키면 revoked:true 와 함께 그 계정의 마지막 전체 로그아웃을 싣는다", async () => {
    const cookie = userCookie("alice", Date.now() - 60_000);
    const revoke = await logoutAll(cookie);
    expect(revoke.response.status).toBe(200);

    const session = await sessionOf(cookie);
    expect(session.authenticated).toBe(false);
    expect(session.revoked).toBe(true);
    expect(session.principal).toBeNull();
    expect(session.lastLogoutAll).toMatchObject({
      revokedBefore: revoke.data.revokedBefore,
      version: 1,
      idpRecorded: true,
      idpRevoked: false,
      idpReason: "not_configured",
    });
    expect(typeof session.lastLogoutAll?.revokedAt).toBe("string");
    // 요약에는 uid·이메일이 들어가지 않는다(폐기 화면이 그대로 받는 값).
    const summary = JSON.stringify(session.lastLogoutAll);
    expect(summary).not.toContain("alice");
    expect(summary).not.toContain("@example.com");
  });

  it("서명이 깨긴 쿠키는 폐기 화면으로 보지 않고 요약도 주지 않는다", async () => {
    const cookie = userCookie("alice", Date.now() - 60_000);
    await logoutAll(cookie);
    const lastDot = cookie.lastIndexOf(".");
    const signature = cookie.slice(lastDot + 1);
    const tampered = `${cookie.slice(0, lastDot + 1)}${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;

    const session = await sessionOf(tampered);
    expect(session.authenticated).toBe(false);
    expect(session.revoked).toBe(false);
    expect(session.lastLogoutAll ?? null).toBeNull();
  });

  it("폐기되지 않은 세션은 정상 로그인이고 요약은 null 이다", async () => {
    // 서명은 유효하지만 폐기되지 않은 세션은 정상 로그인(authenticated:true)이고 기록이 없다.
    const session = await sessionOf(userCookie("bob"));
    expect(session.authenticated).toBe(true);
    expect(session.revoked).toBe(false);
    expect(session.lastLogoutAll ?? null).toBeNull();
  });
});
