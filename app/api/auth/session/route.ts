import { SESSION_COOKIE, authConfig } from "@/src/lib/auth";
import { firebaseWebConfig } from "@/src/lib/firebase-id-token";
import { jsonOk } from "@/src/lib/http";
import { loadSessionRevocation, summarizeLastLogoutAll } from "@/src/lib/session-revocation";
import { authorizeRequest, USER_SESSION_TTL_SECONDS } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * GET /api/auth/session
 *
 * - `kind: "admin"` 관리자 비밀번호 세션
 * - `kind: "user"` Firebase 회원 세션(uid·이메일)
 * - `kind: null` 비로그인 (폐기된 세션도 여기로 온다 — `revoked: true`)
 * `firebase` 는 브라우저가 로그인 UI 를 그릴 수 있도록 공개 설정만 담는다(비밀값 아님).
 *
 * `lastLogoutAll` 은 그 계정의 **최근 전체 로그아웃**(폐기 시각·IDP 결과)이다 — 폐기 기록이 없으면 null.
 * 회원 세션은 물론, **서명이 유효한 폐기 쿠키**로 부른 경우에도 그 uid 의 요약을 싣는다(v0.2.10).
 * 폐기된 세션은 주체가 없어(`authenticated: false`) 화면이 로그인 안내로 떨어지는데, 그 화면에서
 * "언제 전체 로그아웃됐고 Firebase 로그인까지 끊겼는지"를 보여 주기 위해서다.
 * 서명이 깨졌거나 만료된 쿠키는 uid 를 믿을 수 없으므로 null 이다(개인정보 노출 없음).
 * 응답에는 uid·이메일 원문이 들어가지 않는다(요약에는 시각·횟수·결과만).
 */
export async function GET(request: Request): Promise<Response> {
  const config = authConfig();
  const outcome = await authorizeRequest(request);
  const principal = outcome.principal;
  const firebase = firebaseWebConfig();
  // 요약을 읽을 계정: 로그인한 회원, 또는 서명이 유효한 폐기 쿠키의 uid(폐기된 세션 화면용).
  const revocationOwner =
    principal?.kind === "user"
      ? principal.uid
      : outcome.reason === "session_revoked"
        ? (outcome.revokedUid ?? null)
        : null;
  // authorizeRequest 가 이미 폐기 상태를 읽었다(15초 캐시) — 여기서 다시 읽어도 저장소를 또 때리지 않는다.
  const revocation = revocationOwner ? await loadSessionRevocation(revocationOwner) : null;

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
    /**
     * 최근 전체 로그아웃 기록 — 회원 세션, 그리고 서명이 유효한 폐기 쿠키로 부른 경우.
     * 각 항목은 session-revocation.ts 의 요약 형태(uid·이메일 없음). 폐기 기록이 없으면 null.
     */
    lastLogoutAll: revocation ? summarizeLastLogoutAll(revocation) : null,
    ttlSeconds: config.ttlSeconds,
    secretSource: config.sessionSecretSource,
    recommendSessionSecret: config.sessionSecretSource === "admin_password",
  });
}
