import { SESSION_COOKIE, authConfig } from "@/src/lib/auth";
import { firebaseWebConfig } from "@/src/lib/firebase-id-token";
import { jsonOk } from "@/src/lib/http";
import { authorizeRequest, USER_SESSION_TTL_SECONDS } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * GET /api/auth/session
 *
 * - `kind: "admin"` 관리자 비밀번호 세션
 * - `kind: "user"` Firebase 회원 세션(uid·이메일)
 * - `kind: null` 비로그인 (폐기된 세션도 여기로 온다 — `revoked: true`)
 * `firebase` 는 브라우저가 로그인 UI 를 그릴 수 있도록 공개 설정만 담는다(비밀값 아님).
 */
export async function GET(request: Request): Promise<Response> {
  const config = authConfig();
  const outcome = await authorizeRequest(request);
  const principal = outcome.principal;
  const firebase = firebaseWebConfig();

  return jsonOk({
    kind: principal?.kind ?? null,
    authenticated: principal !== null,
    /** 서버에서 폐기된 세션으로 요청했는지(401 과 같은 판정). */
    revoked: outcome.reason === "session_revoked",
    principal:
      principal === null
        ? null
        : {
            kind: principal.kind,
            ownerId: principal.ownerId,
            uid: principal.kind === "user" ? principal.uid : null,
            email: principal.kind === "user" ? principal.email : null,
          },
    locked: config.locked,
    demoMode: !config.locked,
    cookieName: SESSION_COOKIE,
    /** 관리자 비밀번호 로그인을 쓸 수 있는지(설정돼 있는지). */
    adminLoginAvailable: config.locked,
    /** 회원(이메일·Google) 로그인을 쓸 수 있는지. */
    firebase,
    userSessionTtlSeconds: USER_SESSION_TTL_SECONDS,
    /** 서버 측 폐기("모든 기기에서 로그아웃")가 가능한 세션 종류. 관리자 세션은 무상태라 이 브라우저만 지운다. */
    revocable: principal?.kind === "user",
    ttlSeconds: config.ttlSeconds,
    secretSource: config.sessionSecretSource,
    recommendSessionSecret: config.sessionSecretSource === "admin_password",
  });
}
