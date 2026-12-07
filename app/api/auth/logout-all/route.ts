import { appendAudit, auditActorLabel } from "@/src/lib/audit";
import { clearedSessionCookie } from "@/src/lib/auth";
import { jsonError, jsonOk } from "@/src/lib/http";
import { revokeAllSessions } from "@/src/lib/session-revocation";
import { authorizeRequest, clearedUserSessionCookie } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/logout-all
 *
 * 회원 세션을 **서버에서** 폐기한다 — `userSessionMeta/{uid}.revokedBefore` 를 지금으로 올리면
 * 그 이전에 발급된 모든 `byok_user_session` 쿠키가 401 이 된다(다른 기기 포함). 이 브라우저 쿠키도 지운다.
 *
 * 관리자 세션은 12시간 무상태 토큰이라 서버 저장소가 없다. 그래서 관리자로 호출하면 이 브라우저의
 * 쿠키만 지우고 그 사실을 `scope: "admin"` 으로 정직하게 알린다.
 *
 * 주의: 이 라우터의 세션만 폐기한다. 기기 브라우저에 남은 Firebase 로그인 자체는 그 기기에서
 * `signOut` 해야 정리된다(앱은 이 호출 뒤 Firebase 로그아웃도 함께 수행한다).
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
          })
        : jsonError(401, "auth_required", "로그인이 필요합니다.", { authenticated: false, locked: true });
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
      { authenticated: true, sessionsRevoked: false },
    );
  }

  appendAudit({
    event: "session.revoke_all",
    actor: auditActorLabel(principal.ownerId),
    status: 200,
    note: `모든 기기 로그아웃 · 기준 ${new Date(result.revokedBefore * 1000).toISOString()}`,
  });

  const response = jsonOk({
    ok: true,
    scope: "user",
    sessionsRevoked: true,
    currentDeviceCleared: true,
    revokedBefore: result.revokedBefore,
    revokedBeforeIso: new Date(result.revokedBefore * 1000).toISOString(),
    /** 이번 호출로 기준이 올라갔는지(이미 더 최근 폐기가 있었으면 false). */
    changed: result.changed,
    note: "이 시각 이전에 발급된 모든 세션이 폐기되었습니다. 각 기기에서는 다시 로그인해야 합니다.",
  });
  response.headers.append("set-cookie", clearedUserSessionCookie(env));
  response.headers.append("set-cookie", clearedSessionCookie(env));
  return response;
}
