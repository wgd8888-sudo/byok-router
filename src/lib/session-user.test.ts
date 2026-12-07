import { describe, expect, it } from "vitest";
import { SESSION_COOKIE, issueSession, sessionCookie } from "./auth";
import {
  USER_SESSION_COOKIE,
  authorizeRequest,
  isValidUid,
  issueUserSession,
  ownerIdForUid,
  requirePrincipal,
  userSessionCookie,
  verifyUserSession,
} from "./session-user";

const ENV = {
  BYOK_ADMIN_PASSWORD: "admin-pass",
  BYOK_SESSION_SECRET: "test-session-secret-0123456789",
  BYOK_INSECURE_COOKIES: "1",
} as unknown as NodeJS.ProcessEnv;

const NOW = Date.UTC(2026, 10, 30, 3, 0, 0);

function request(cookies: Array<[string, string]> = []): Request {
  const header = cookies.map(([name, value]) => `${name}=${value}`).join("; ");
  return new Request("http://localhost/api/slots", { headers: header ? { cookie: header } : {} });
}

describe("user session", () => {
  it("발급한 세션을 검증해 uid·이메일을 돌려준다", () => {
    const session = issueUserSession("firebase-uid-1234", "user@example.com", ENV, NOW);
    const verdict = verifyUserSession(session.token, ENV, NOW + 1000);
    expect(verdict.valid).toBe(true);
    if (!verdict.valid) return;
    expect(verdict.uid).toBe("firebase-uid-1234");
    expect(verdict.email).toBe("user@example.com");
  });

  it("서명이 변조되면 거부한다", () => {
    const session = issueUserSession("uid-abc", null, ENV, NOW);
    const parts = session.token.split(".");
    parts[5] = parts[5].slice(0, -2) + "aa";
    const verdict = verifyUserSession(parts.join("."), ENV, NOW);
    expect(verdict).toMatchObject({ valid: false, reason: "signature" });
  });

  it("만료되면 거부한다", () => {
    const session = issueUserSession("uid-abc", null, ENV, NOW);
    const verdict = verifyUserSession(session.token, ENV, NOW + 8 * 24 * 60 * 60 * 1000);
    expect(verdict).toMatchObject({ valid: false, reason: "expired" });
  });

  it("다른 서명 키로는 검증되지 않는다", () => {
    const session = issueUserSession("uid-abc", null, ENV, NOW);
    const other = { ...ENV, BYOK_SESSION_SECRET: "another-secret" } as unknown as NodeJS.ProcessEnv;
    expect(verifyUserSession(session.token, other, NOW)).toMatchObject({ valid: false, reason: "signature" });
  });

  it("uid 규칙을 지킨다", () => {
    expect(isValidUid("abc123_-XYZ")).toBe(true);
    expect(isValidUid("ab")).toBe(false);
    expect(isValidUid("bad/uid")).toBe(false);
    expect(isValidUid(null)).toBe(false);
    expect(() => issueUserSession("bad uid", null, ENV, NOW)).toThrow();
  });

  it("ownerId 는 관리자와 겹치지 않게 접두사를 붙인다", () => {
    expect(ownerIdForUid("abc")).toBe("u_abc");
    expect(ownerIdForUid("abc")).not.toBe("admin");
  });

  it("세션 쿠키는 HttpOnly·SameSite=Lax 로 내려간다", () => {
    const cookie = userSessionCookie("token", 3600, ENV);
    expect(cookie).toContain(`${USER_SESSION_COOKIE}=token`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).not.toContain("Secure");
  });
});

describe("principal resolution", () => {
  // 쿠키 만료는 실제 시각(Date.now)으로 검증되므로 발급도 현재 시각 기준으로 한다.
  const fresh = () => Date.now();

  it("관리자 세션이 있으면 admin 이다", async () => {
    const admin = issueSession(ENV, fresh());
    const outcome = await authorizeRequest(request([[SESSION_COOKIE, encodeURIComponent(admin.token)]]), ENV);
    expect(outcome).toMatchObject({ reason: "ok", principal: { kind: "admin", ownerId: "admin" } });
  });

  it("회원 세션이 있으면 그 uid 의 ownerId 를 쓴다", async () => {
    const user = issueUserSession("uid-xyz", "a@b.c", ENV, fresh());
    const outcome = await authorizeRequest(request([[USER_SESSION_COOKIE, encodeURIComponent(user.token)]]), ENV);
    expect(outcome.principal).toMatchObject({ kind: "user", ownerId: "u_uid-xyz", uid: "uid-xyz", email: "a@b.c" });
  });

  it("둘 다 있으면 관리자를 우선한다", async () => {
    const admin = issueSession(ENV, fresh());
    const user = issueUserSession("uid-xyz", null, ENV, fresh());
    const outcome = await authorizeRequest(
      request([
        [SESSION_COOKIE, encodeURIComponent(admin.token)],
        [USER_SESSION_COOKIE, encodeURIComponent(user.token)],
      ]),
      ENV,
    );
    expect(outcome.principal?.kind).toBe("admin");
  });

  it("잠긴 배포에서 세션이 없으면 null", async () => {
    expect(await authorizeRequest(request(), ENV)).toMatchObject({ principal: null, reason: "unauthenticated" });
  });

  it("잠금이 꺼진 데모에서는 관리자로 통과한다", async () => {
    const outcome = await authorizeRequest(
      request(),
      { BYOK_INSECURE_COOKIES: "1" } as unknown as NodeJS.ProcessEnv,
    );
    expect(outcome.principal).toMatchObject({ kind: "admin" });
  });

  it("가드가 미로그인 요청에 401 을 만든다", async () => {
    const guard = await requirePrincipal(request(), ENV);
    expect("response" in guard).toBe(true);
    if ("response" in guard) {
      expect(guard.response.status).toBe(401);
    }
  });

  it("authorizeRequest 는 관리자·회원을 구분하고 비로그인을 401 로 만든다", async () => {
    const admin = issueSession(ENV, fresh());
    const adminOutcome = await authorizeRequest(
      request([[SESSION_COOKIE, encodeURIComponent(admin.token)]]),
      ENV,
    );
    expect(adminOutcome).toMatchObject({ reason: "ok", principal: { kind: "admin" } });

    const user = issueUserSession("uid-xyz", "a@b.c", ENV, fresh());
    const userOutcome = await authorizeRequest(
      request([[USER_SESSION_COOKIE, encodeURIComponent(user.token)]]),
      ENV,
    );
    expect(userOutcome).toMatchObject({
      reason: "ok",
      principal: { kind: "user", ownerId: "u_uid-xyz" },
    });

    expect(await authorizeRequest(request(), ENV)).toMatchObject({ principal: null, reason: "unauthenticated" });
  });
});
