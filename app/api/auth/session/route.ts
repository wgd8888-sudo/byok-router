import { SESSION_COOKIE, authConfig, readCookie, verifySession } from "@/src/lib/auth";
import { jsonOk } from "@/src/lib/http";

export const dynamic = "force-dynamic";

/**
 * GET /api/auth/session
 * 현재 세션 상태와 잠금 활성 여부를 돌려준다. 잠금이 꺼져 있으면 demoMode=true.
 */
export async function GET(request: Request): Promise<Response> {
  const env = process.env;
  const config = authConfig(env);
  const token = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  const verdict = verifySession(token, env);

  return jsonOk({
    authenticated: !config.locked || verdict.valid,
    locked: config.locked,
    demoMode: !config.locked,
    cookieName: SESSION_COOKIE,
    ttlSeconds: config.ttlSeconds,
    secretSource: config.sessionSecretSource,
    /** 세션 서명 키가 관리자 비밀번호에서 유도된 상태 — 전용 시크릿 권장. */
    recommendSessionSecret: config.sessionSecretSource === "admin_password",
    expiresAt: verdict.valid && verdict.expiresAt ? new Date(verdict.expiresAt).toISOString() : null,
    reason: verdict.valid ? null : (verdict.reason ?? "missing"),
  });
}
