import {
  adminPasswordOf,
  authConfig,
  checkLoginThrottle,
  clearLoginFailures,
  issueSession,
  loginThrottleKey,
  recordLoginFailure,
  sessionCookie,
  verifyAdminPassword,
} from "@/src/lib/auth";
import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/login
 * body: { password }
 *
 * `BYOK_ADMIN_PASSWORD` 가 설정된 경우에만 의미가 있다. 성공하면 HMAC-SHA256 으로
 * 서명한 세션을 HttpOnly · SameSite=Lax · Secure 쿠키로 내려준다. 응답 본문에는
 * 토큰을 싣지 않는다.
 */
export async function POST(request: Request): Promise<Response> {
  const env = process.env;
  const config = authConfig(env);

  if (!config.locked) {
    // 잠금이 꺼진 로컬 데모 모드: 검증할 비밀번호가 없다. 상태만 정직하게 알린다.
    return jsonOk({
      authenticated: true,
      locked: false,
      demoMode: true,
      message: "BYOK_ADMIN_PASSWORD 가 설정되지 않아 잠금이 꺼져 있습니다.",
    });
  }

  const throttleKey = loginThrottleKey(request);
  const throttle = checkLoginThrottle(throttleKey);
  if (throttle.blocked) {
    return jsonError(
      429,
      "too_many_attempts",
      `로그인 시도가 너무 많습니다. ${throttle.retryAfterSeconds}초 후 다시 시도하세요.`,
      { retryAfterSeconds: throttle.retryAfterSeconds },
    );
  }

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const payload = body.value;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return jsonError(422, "validation_failed", "JSON 객체 본문이 필요합니다.");
  }
  const password = (payload as Record<string, unknown>).password;
  if (typeof password !== "string" || password.length === 0) {
    return jsonError(422, "validation_failed", "password 는 비어 있지 않은 문자열이어야 합니다.", {
      field: "password",
    });
  }

  if (!verifyAdminPassword(password, env)) {
    recordLoginFailure(throttleKey);
    return jsonError(401, "invalid_password", "비밀번호가 올바르지 않습니다.", { authenticated: false, locked: true });
  }

  clearLoginFailures(throttleKey);
  const session = issueSession(env);

  const response = jsonOk({
    authenticated: true,
    locked: true,
    expiresAt: new Date(session.expiresAt).toISOString(),
    ttlSeconds: session.ttlSeconds,
    secretSource: session.secretSource,
    passwordConfigured: adminPasswordOf(env) !== null,
  });
  response.headers.append("set-cookie", sessionCookie(session.token, session.ttlSeconds, env));
  return response;
}
