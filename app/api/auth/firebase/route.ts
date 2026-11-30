import { IdTokenError, firebaseWebConfig, verifyFirebaseIdToken } from "@/src/lib/firebase-id-token";
import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { issueUserSession, userSessionCookie } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/firebase
 * body: { idToken }
 *
 * 브라우저에서 Firebase 로 로그인한 뒤 받은 ID 토큰을 검증하고, 회원 세션 쿠키를 발급한다.
 * ID 토큰 자체는 저장하지 않으며 응답에도 싣지 않는다(uid·이메일·만료만).
 */
export async function POST(request: Request): Promise<Response> {
  const config = firebaseWebConfig();
  if (!config) {
    return jsonError(
      503,
      "firebase_not_configured",
      "이 배포에는 회원 로그인이 설정되어 있지 않다. 관리자 비밀번호로 로그인하거나 NEXT_PUBLIC_FIREBASE_* 설정을 넣어야 한다.",
    );
  }

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const payload = body.value as { idToken?: unknown } | null;
  const idToken = payload && typeof payload.idToken === "string" ? payload.idToken : "";
  if (!idToken) {
    return jsonError(422, "validation_failed", "idToken 이 필요합니다.", { field: "idToken" });
  }

  try {
    const identity = await verifyFirebaseIdToken(idToken, { projectId: config.projectId });
    const session = issueUserSession(identity.uid, identity.email);
    const response = jsonOk({
      authenticated: true,
      kind: "user",
      uid: identity.uid,
      email: identity.email,
      emailVerified: identity.emailVerified,
      signInProvider: identity.signInProvider,
      expiresAt: new Date(session.expiresAt).toISOString(),
      ttlSeconds: session.ttlSeconds,
    });
    response.headers.append("set-cookie", userSessionCookie(session.token, session.ttlSeconds));
    return response;
  } catch (error) {
    if (error instanceof IdTokenError) {
      return jsonError(401, `token_${error.code}`, error.message, { authenticated: false });
    }
    return jsonError(500, "token_verification_failed", "로그인 확인 중 오류가 발생했습니다.");
  }
}
