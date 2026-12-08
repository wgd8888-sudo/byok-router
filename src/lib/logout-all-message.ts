/**
 * "모든 기기에서 로그아웃" 결과 문구 — 실제로 무엇이 끝났는지 정확히 말한다.
 *
 * v0.2.8 부터 `POST /api/auth/logout-all` 은 라우터 세션 폐기(항상 성공해야 함)와
 * Firebase 로그인(IDP) 세션 폐기(best-effort)를 함께 시도하고, 결과를
 * `idpRevoked`/`idpReason` 으로 알린다. UI 는 이 값에 따라
 *  - true  : "이 라우터와 연결된 모든 기기의 로그인 세션까지 종료했습니다"
 *  - false : "이 라우터 세션을 모두 종료했습니다"
 * 처럼 다른 문구를 보여 줘야 한다(끊지 못한 것을 끊었다고 말하지 않는다).
 */

export interface LogoutAllResultLike {
  scope?: string;
  sessionsRevoked?: boolean;
  changed?: boolean;
  revokedBeforeIso?: string;
  idpRevoked?: boolean;
  idpReason?: string;
  note?: string;
}

/** IDP 를 끊지 못한 이유를 사용자 말로. 알 수 없는 값이면 null(군더더기 문구를 넣지 않는다). */
export function idpReasonHint(reason: string | undefined): string | null {
  switch (reason) {
    case "not_configured":
      return "이 배포에는 Firebase 관리 자격증명이 없어 Firebase 로그인 세션은 끊지 못했습니다.";
    case "idp_error":
      return "Firebase 로그인 세션은 지금 끊지 못했습니다(잠시 뒤 다시 시도하거나 각 기기에서 로그아웃하세요).";
    case "admin_session":
      return "관리자 세션은 회원 계정이 아니라 Firebase 로그인 폐기 대상이 아닙니다.";
    default:
      return null;
  }
}

function revokedBeforeText(data: LogoutAllResultLike): string {
  const iso = data.revokedBeforeIso;
  if (!iso) return "";
  return ` 기준 ${iso.replace("T", " ").slice(0, 19)} UTC 이전 세션이 폐기됐습니다.`;
}

/** 성공 응답(200)을 사용자 문구로 바꾼다. */
export function logoutAllMessage(data: LogoutAllResultLike | null): string {
  if (!data || data.scope !== "user") {
    return data?.note ?? "이 브라우저의 세션 쿠키를 지웠습니다.";
  }

  if (data.idpRevoked) {
    return `이 라우터와 연결된 모든 기기의 로그인 세션까지 종료했습니다.${revokedBeforeText(data)} 이 브라우저도 정리됩니다.`;
  }

  const hint = idpReasonHint(data.idpReason);
  return `이 라우터 세션을 모두 종료했습니다.${revokedBeforeText(data)} 이 브라우저도 정리됩니다.${hint ? ` ${hint}` : ""}`;
}
