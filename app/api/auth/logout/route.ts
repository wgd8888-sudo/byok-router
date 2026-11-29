import { authConfig, clearedSessionCookie } from "@/src/lib/auth";
import { jsonOk } from "@/src/lib/http";

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/logout
 * 세션 쿠키를 즉시 만료시킨다. 토큰이 무상태이므로 서버 쪽 폐기는 없고,
 * 브라우저에서 쿠키를 지우는 방식이다(만료 시각이 지나면 자동 무효).
 */
export async function POST(): Promise<Response> {
  const env = process.env;
  const config = authConfig(env);
  const response = jsonOk({ authenticated: false, locked: config.locked });
  response.headers.append("set-cookie", clearedSessionCookie(env));
  return response;
}
