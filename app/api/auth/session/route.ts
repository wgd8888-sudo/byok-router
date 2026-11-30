import { SESSION_COOKIE, authConfig } from "@/src/lib/auth";
import { firebaseWebConfig } from "@/src/lib/firebase-id-token";
import { jsonOk } from "@/src/lib/http";
import { resolvePrincipal, USER_SESSION_TTL_SECONDS } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * GET /api/auth/session
 *
 * - `kind: "admin"` 관리자 비밀번호 세션
 * - `kind: "user"` Firebase 회원 세션(uid·이메일)
 * - `kind: null` 비로그인
 * `firebase` 는 브라우저가 로그인 UI 를 그릴 수 있도록 공개 설정만 담는다(비밀값 아님).
 */
export async function GET(request: Request): Promise<Response> {
  const config = authConfig();
  const principal = resolvePrincipal(request);
  const firebase = firebaseWebConfig();

  return jsonOk({
    kind: principal?.kind ?? null,
    authenticated: principal !== null,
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
    ttlSeconds: config.ttlSeconds,
    secretSource: config.sessionSecretSource,
    recommendSessionSecret: config.sessionSecretSource === "admin_password",
  });
}
