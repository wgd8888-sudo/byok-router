import { authConfig, clearedSessionCookie } from "@/src/lib/auth";
import { jsonOk } from "@/src/lib/http";
import { clearedUserSessionCookie } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/logout
 * 관리자·회원 세션 쿠키를 모두 만료시킨다. 토큰이 무상태이므로 서버 쪽 폐기는 없다.
 */
export async function POST(): Promise<Response> {
  const env = process.env;
  const config = authConfig(env);
  const response = jsonOk({ authenticated: false, locked: config.locked });
  response.headers.append("set-cookie", clearedSessionCookie(env));
  response.headers.append("set-cookie", clearedUserSessionCookie(env));
  return response;
}
