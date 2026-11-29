import { describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  adminPasswordOf,
  authConfig,
  checkLoginThrottle,
  clearLoginFailures,
  clearedSessionCookie,
  issueSession,
  readCookie,
  recordLoginFailure,
  requireAdminSession,
  resetLoginThrottleForTests,
  sessionCookie,
  verifyAdminPassword,
  verifySession,
} from "@/src/lib/auth";

const PASSWORD = "correct-horse-battery";
const SECRET = "session-signing-secret-for-tests";

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { ...overrides } as NodeJS.ProcessEnv;
}

const LOCKED = env({ BYOK_ADMIN_PASSWORD: PASSWORD, BYOK_SESSION_SECRET: SECRET });

describe("auth config", () => {
  it("locks only when BYOK_ADMIN_PASSWORD is set and non-blank", () => {
    expect(authConfig(env()).locked).toBe(false);
    expect(authConfig(env({ BYOK_ADMIN_PASSWORD: "   " })).locked).toBe(false);
    expect(authConfig(LOCKED).locked).toBe(true);
    expect(adminPasswordOf(env({ BYOK_ADMIN_PASSWORD: "  pass  " }))).toBe("pass");
  });

  it("prefers a dedicated session secret, then the master key, then the password", () => {
    expect(authConfig(LOCKED).sessionSecretSource).toBe("session_secret");

    const master = Buffer.alloc(32, 9).toString("base64");
    expect(authConfig(env({ BYOK_ADMIN_PASSWORD: PASSWORD, BYOK_MASTER_KEY: master })).sessionSecretSource).toBe(
      "master_key",
    );
    expect(authConfig(env({ BYOK_ADMIN_PASSWORD: PASSWORD })).sessionSecretSource).toBe("admin_password");
    expect(authConfig(env()).sessionSecretSource).toBe("demo");
  });

  it("falls back when BYOK_MASTER_KEY is malformed", () => {
    const config = authConfig(env({ BYOK_ADMIN_PASSWORD: PASSWORD, BYOK_MASTER_KEY: "too-short" }));
    expect(config.sessionSecretSource).toBe("admin_password");
  });
});

describe("password verification", () => {
  it("accepts the configured password and trims surrounding spaces", () => {
    expect(verifyAdminPassword(PASSWORD, LOCKED)).toBe(true);
    expect(verifyAdminPassword(`  ${PASSWORD}  `, LOCKED)).toBe(true);
    expect(verifyAdminPassword(PASSWORD, env({ BYOK_ADMIN_PASSWORD: `  ${PASSWORD} ` }))).toBe(true);
  });

  it("rejects wrong, empty, non-string and oversized inputs", () => {
    expect(verifyAdminPassword("wrong", LOCKED)).toBe(false);
    expect(verifyAdminPassword("", LOCKED)).toBe(false);
    expect(verifyAdminPassword(null, LOCKED)).toBe(false);
    expect(verifyAdminPassword(1234, LOCKED)).toBe(false);
    expect(verifyAdminPassword("x".repeat(300), LOCKED)).toBe(false);
    expect(verifyAdminPassword("anything", env())).toBe(false);
  });
});

describe("session tokens", () => {
  it("round-trips a signed session and reports expiry", () => {
    const issued = issueSession(LOCKED, 1_700_000_000_000);
    expect(issued.token.split(".")).toHaveLength(5);
    expect(issued.expiresAt - issued.issuedAt).toBe(SESSION_TTL_SECONDS * 1000);

    const verdict = verifySession(issued.token, LOCKED, 1_700_000_000_000);
    expect(verdict.valid).toBe(true);
    expect(verdict.expiresAt).toBe(issued.expiresAt);
  });

  it("rejects tampered payloads and signatures", () => {
    const issued = issueSession(LOCKED, 1_700_000_000_000);
    const parts = issued.token.split(".");

    const tamperedExpiry = [...parts];
    tamperedExpiry[2] = String(Number(parts[2]) + 86_400);
    expect(verifySession(tamperedExpiry.join("."), LOCKED, 1_700_000_000_000).reason).toBe("signature");

    const tamperedSignature = [...parts];
    tamperedSignature[4] = `${parts[4].slice(0, -2)}aa`;
    expect(verifySession(tamperedSignature.join("."), LOCKED, 1_700_000_000_000).reason).toBe("signature");
  });

  it("rejects expired, future-dated, malformed and foreign-key sessions", () => {
    const issued = issueSession(LOCKED, 1_700_000_000_000);
    expect(verifySession(issued.token, LOCKED, 1_700_000_000_000 + (SESSION_TTL_SECONDS + 1) * 1000).reason).toBe(
      "expired",
    );
    expect(verifySession("nonsense", LOCKED).reason).toBe("malformed");
    expect(verifySession(null, LOCKED).reason).toBe("missing");

    const future = issueSession(LOCKED, 1_700_000_000_000);
    expect(verifySession(future.token, LOCKED, 1_600_000_000_000).reason).toBe("not_yet_valid");

    const other = env({ BYOK_ADMIN_PASSWORD: PASSWORD, BYOK_SESSION_SECRET: "another-secret" });
    expect(verifySession(issued.token, other, 1_700_000_000_000).reason).toBe("signature");
  });

  it("never validates tokens signed by the demo key when a real secret exists", () => {
    const demoToken = issueSession(env(), 1_700_000_000_000).token;
    expect(verifySession(demoToken, LOCKED, 1_700_000_000_000).valid).toBe(false);
  });
});

describe("cookies", () => {
  it("marks the session cookie HttpOnly, SameSite=Lax and Secure by default", () => {
    const cookie = sessionCookie("token-value", 60, LOCKED);
    expect(cookie).toContain(`${SESSION_COOKIE}=token-value`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("Max-Age=60");
  });

  it("can drop Secure for plain-http local checks only when explicitly asked", () => {
    const insecure = env({ BYOK_INSECURE_COOKIES: "1" });
    expect(sessionCookie("t", 60, insecure)).not.toContain("Secure");
    expect(clearedSessionCookie(insecure)).toContain("Max-Age=0");
    expect(clearedSessionCookie(insecure)).not.toContain("Secure");
  });

  it("reads a single cookie out of a multi-cookie header", () => {
    expect(readCookie("theme=dark; byok_admin_session=abc.def; other=1", SESSION_COOKIE)).toBe("abc.def");
    expect(readCookie("theme=dark", SESSION_COOKIE)).toBeNull();
    expect(readCookie(null, SESSION_COOKIE)).toBeNull();
    expect(readCookie(`${SESSION_COOKIE}=`, SESSION_COOKIE)).toBeNull();
  });
});

describe("requireAdminSession", () => {
  it("returns 401 without a valid cookie while locked", () => {
    const denied = requireAdminSession(new Request("http://localhost/api/slots"), LOCKED);
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(401);
  });

  it("returns 401 for a token signed with another secret", () => {
    const token = issueSession(env({ BYOK_ADMIN_PASSWORD: PASSWORD, BYOK_SESSION_SECRET: "x" })).token;
    const request = new Request("http://localhost/api/slots", {
      headers: { cookie: `${SESSION_COOKIE}=${token}` },
    });
    expect(requireAdminSession(request, LOCKED)?.status).toBe(401);
  });

  it("passes with a valid cookie and always passes in demo mode", () => {
    const token = issueSession(LOCKED).token;
    const request = new Request("http://localhost/api/slots", {
      headers: { cookie: `theme=dark; ${SESSION_COOKIE}=${token}` },
    });
    expect(requireAdminSession(request, LOCKED)).toBeNull();
    expect(requireAdminSession(new Request("http://localhost/api/slots"), env())).toBeNull();
  });
});

describe("login throttling", () => {
  it("blocks after the configured number of failures and clears on success", () => {
    resetLoginThrottleForTests();
    const key = "203.0.113.9";
    const now = 1_700_000_000_000;
    for (let index = 0; index < 7; index += 1) recordLoginFailure(key, now);
    expect(checkLoginThrottle(key, now).blocked).toBe(false);

    recordLoginFailure(key, now);
    const blocked = checkLoginThrottle(key, now);
    expect(blocked.blocked).toBe(true);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    clearLoginFailures(key);
    expect(checkLoginThrottle(key, now).blocked).toBe(false);
  });
});
