import { appendAudit, auditActorLabel } from "@/src/lib/audit";
import { persistAuditEntry } from "@/src/lib/audit-trail";
import { clearedSessionCookie } from "@/src/lib/auth";
import { revokeFirebaseIdpSessions, type IdpRevokeResult } from "@/src/lib/firebase-idp-revocation";
import { jsonError, jsonOk } from "@/src/lib/http";
import { revokeAllSessions, recordIdpRevocation } from "@/src/lib/session-revocation";
import { authorizeRequest, clearedUserSessionCookie } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/** 감사 로그에 남길 idp 결과 문구 — uid·토큰은 넣지 않는다. */
function idpAuditNote(idp: IdpRevokeResult): string {
  const base = `idp ${idp.reason}${idp.revoked ? "(끊음)" : "(유지)"}`;
  return idp.code ? `${base} ${idp.code}` : base;
}

/**
 * POST /api/auth/logout-all
 *
 * 회원 세션을 **서버에서** 폐기한다 — `userSessionMeta/{uid}.revokedBefore` 를 지금으로 올리면
 * 그 이전에 발급된 모든 `byok_user_session` 쿠키가 401 이 된다(다른 기기 포함).
 *
 * 이어서 Firebase Auth(IDP) 세션도 **best-effort** 로 끊는다(`accounts:update` validSince).
 * 라우터 세션 폐기가 우선이며, IDP 호출이 실패하거나 자격증명이 없어도 이 요청은 200 을 돌려주고
 * `idpRevoked: false` + `idpReason` 으로 정직하게 알린다.
 *
 * 그 IDP 결과는 **같은** `userSessionMeta/{uid}` 문서에 덧쓰기한다(`recordIdpRevocation`, v0.2.9).
 * 새 문서를 만들지 않고, 이 쓰기가 실패해도 로그아웃 응답은 그대로 200 이다(응답의 `idpRecorded` 로
 * 기록 여부를 알린다). 저장된 결과는 `/api/auth/session` 의 `lastLogoutAll` 과 `/dashboard` 에서 보인다.
 *
 * 관리자 세션은 12시간 무상태 토큰이라 서버 저장소가 없다. 그래서 관리자로 호출하면 이 브라우저의
 * 쿠키만 지우고 그 사실을 `scope: "admin"` 으로 알린다(회원이 아니므로 IDP 폐기 대상도 아니다).
 *
 * 주의: 현재 기기의 Firebase ID 토큰은 만료 전(최대 1시간)까지 유효하다. refresh token 이 끊기므로
 * 그 뒤로는 갱신이 실패해 다시 로그인해야 한다.
 */
export async function POST(request: Request): Promise<Response> {
  const env = process.env;
  const outcome = await authorizeRequest(request, env);

  if (!outcome.principal) {
    const response =
      outcome.reason === "session_revoked"
        ? jsonError(401, "session_revoked", "이미 폐기된 세션입니다. 다시 로그인하세요.", {
            authenticated: false,
            locked: true,
            reason: "session_revoked",
            idpRevoked: false,
            idpRecorded: false,
          })
        : jsonError(401, "auth_required", "로그인이 필요합니다.", {
            authenticated: false,
            locked: true,
            idpRevoked: false,
            idpRecorded: false,
          });
    response.headers.append("set-cookie", clearedUserSessionCookie(env));
    return response;
  }

  if (outcome.principal.kind === "admin") {
    const response = jsonOk({
      ok: true,
      scope: "admin",
      sessionsRevoked: false,
      currentDeviceCleared: true,
      revokedBefore: null,
      idpRevoked: false,
      idpReason: "admin_session",
      idpRecorded: false,
      note: "관리자 세션은 서버에 저장되지 않는 12시간 토큰이라 다른 기기의 세션을 폐기할 수 없습니다. 이 브라우저의 쿠키만 지웠습니다.",
    });
    response.headers.append("set-cookie", clearedSessionCookie(env));
    response.headers.append("set-cookie", clearedUserSessionCookie(env));
    return response;
  }

  const principal = outcome.principal;
  const result = await revokeAllSessions(principal.uid, { now: Date.now() });

  if (!result.ok) {
    return jsonError(
      503,
      "revocation_store_unavailable",
      "세션 폐기 기록을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요. (지금은 아무 세션도 폐기되지 않았습니다.)",
      { authenticated: true, sessionsRevoked: false, idpRevoked: false, idpRecorded: false },
    );
  }

  // 라우터 세션 폐기는 이미 확정. IDP 폐기는 그 위에 얹는 보강이라 실패해도 여기서 멈추지 않는다.
  const idp = await revokeFirebaseIdpSessions(principal.uid, result.revokedBefore, { env });
  // 결과도 같은 문서에 덧쓴다(추가 문서 없음) — 쓰기 실패는 흡수하고 200 을 유지한다.
  const recorded = await recordIdpRevocation(principal.uid, idp, { version: result.version });

  const auditEntry = appendAudit({
    event: "session.revoke_all",
    actor: auditActorLabel(principal.ownerId),
    status: 200,
    note: `모든 기기 로그아웃 · 기준 ${new Date(result.revokedBefore * 1000).toISOString()} · ${idpAuditNote(idp)}${recorded.ok ? "" : " · 결과 기록 실패"}`,
  });
  // 폐기는 보안 증거를 남긴다 — 테넌트 문서에 최근 40건(best-effort, 실패해도 로그아웃은 200).
  await persistAuditEntry(auditEntry);

  const response = jsonOk({
    ok: true,
    scope: "user",
    sessionsRevoked: true,
    currentDeviceCleared: true,
    revokedBefore: result.revokedBefore,
    revokedBeforeIso: new Date(result.revokedBefore * 1000).toISOString(),
    /** 이번 호출로 기준이 올라갔는지(이미 더 최근 폐기가 있었으면 false). */
    changed: result.changed,
    /** Firebase 로그인(IDP) 세션까지 끊겼는지 — best-effort 결과. */
    idpRevoked: idp.revoked,
    idpReason: idp.reason,
    ...(idp.status ? { idpStatus: idp.status } : {}),
    ...(idp.code ? { idpCode: idp.code } : {}),
    /** IDP 결과를 `userSessionMeta` 문서에 남겼는지(실패해도 로그아웃은 성공). */
    idpRecorded: recorded.ok,
    note: idp.revoked
      ? "이 시각 이전에 발급된 모든 세션이 폐기되었고, Firebase 로그인 세션(refresh token)도 끊었습니다. 각 기기에서는 다시 로그인해야 합니다."
      : "이 시각 이전에 발급된 라우터 세션이 모두 폐기되었습니다. Firebase 로그인 세션까지는 끊지 못했으니, 각 기기에서 로그아웃하거나 새로 로그인해야 이 라우터가 다시 막습니다.",
  });
  response.headers.append("set-cookie", clearedUserSessionCookie(env));
  response.headers.append("set-cookie", clearedSessionCookie(env));
  return response;
}
