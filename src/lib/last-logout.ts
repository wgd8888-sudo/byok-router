/**
 * "마지막 전체 로그아웃" 표시 — 서버(`/api/auth/session`)가 돌려주는 `lastLogoutAll` 을
 * 사용자 문구로 바꾼다.
 *
 * v0.2.9 부터 `POST /api/auth/logout-all` 은 라우터 세션 폐기(`userSessionMeta/{uid}`)에
 * Firebase IDP 폐기 결과(`idpRevoked`·`idpReason`·`idpCode`·`idpVersion`)를 함께 남기고,
 * `/api/auth/session` 이 그 최근 기록을 `lastLogoutAll` 로 돌려준다.
 *
 * 그래서 화면은 "라우터 세션만 끝났는지, Firebase 로그인 세션까지 끊겼는지"를 **기록된 사실대로**
 * 말할 수 있다. 기록이 없으면 끊겼다고 말하지 않는다.
 *
 * 이 모듈은 클라이언트 컴포넌트가 import 하므로 Node 전용 모듈(저장소·암호화)을 가져오지 않는다.
 */

/** `/api/auth/session` 의 `lastLogoutAll` 과 같은 모양(서버 `summarizeLastLogoutAll` 결과). */
export interface LastLogoutAllLike {
  /** 마지막 전체 로그아웃 시각(ISO 8601, UTC). */
  revokedAt: string | null;
  /** 폐기 기준(epoch 초) — 이 시각 이전에 발급된 세션이 죽었다. */
  revokedBefore: number;
  /** 폐기 횟수(같은 계정의 전체 로그아웃 누적). */
  version: number;
  /** 이 폐기에 대한 IDP 결과가 기록돼 있는지. */
  idpRecorded: boolean;
  /** Firebase 로그인 세션(refresh token)이 함께 끊겼는지(기록이 없으면 false). */
  idpRevoked: boolean;
  /** `revoked` | `not_configured` | `admin_session` | `idp_error` — 기록이 없으면 null. */
  idpReason: string | null;
  idpCode: string | null;
  idpStatus: number | null;
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * ISO 시각을 한국 시간(KST) `YYYY-MM-DD HH:mm` 로. 해석할 수 없으면 null.
 *
 * 브라우저 로캘·시간대에 따라 문구가 달라지지 않도록 고정 오프셋으로 계산한다(테스트도 같은 값).
 */
export function formatKstDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const kst = new Date(ms + KST_OFFSET_MS);
  return `${kst.getUTCFullYear()}-${pad(kst.getUTCMonth() + 1)}-${pad(kst.getUTCDate())} ${pad(kst.getUTCHours())}:${pad(kst.getUTCMinutes())}`;
}

/** IDP 를 끊지 못한 이유를 한 마디로(사용자에게는 짧게). 모르는 값이면 null. */
export function lastLogoutIdpDetail(last: LastLogoutAllLike): string | null {
  if (last.idpRevoked) return null;
  if (!last.idpRecorded) return "IDP 결과 기록 없음";
  switch (last.idpReason) {
    case "not_configured":
      return "관리 자격증명 없음";
    case "idp_error":
      return last.idpCode ? `IDP 일시 오류(${last.idpCode})` : "IDP 일시 오류";
    case "admin_session":
      return "관리자 세션";
    default:
      return null;
  }
}

/**
 * 대시보드 상태 한 줄.
 *
 * 예) `마지막 전체 로그아웃: 2026-12-09 19:12 KST · Firebase 로그인 세션까지 끊김`
 *     `마지막 전체 로그아웃: 2026-12-09 19:12 KST · 라우터 세션만 종료(관리 자격증명 없음)`
 */
export function lastLogoutStatusText(last: LastLogoutAllLike | null | undefined): string | null {
  if (!last) return null;
  const when = formatKstDateTime(last.revokedAt);
  const head = when ? `마지막 전체 로그아웃: ${when} KST` : "마지막 전체 로그아웃 기록이 있습니다";
  if (last.idpRevoked) return `${head} · Firebase 로그인 세션까지 끊김`;
  const detail = lastLogoutIdpDetail(last);
  return detail ? `${head} · 라우터 세션만 종료(${detail})` : `${head} · 라우터 세션만 종료`;
}
