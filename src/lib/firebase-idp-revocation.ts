/**
 * Firebase Auth(IDP) 세션 폐기 — **best-effort**.
 *
 * v0.2.7 의 `session-revocation.ts` 는 이 라우터의 무상태 세션(`byok_user_session`)만 폐기한다.
 * 기기 브라우저에 남은 Firebase 로그인(ID 토큰·refresh token)은 그대로라서, 폐기 뒤에도 그 기기가
 * 새 ID 토큰을 받아 `POST /api/auth/firebase` 로 새 세션을 만들 수 있었다.
 *
 * 여기서는 Identity Toolkit REST 로 `accounts:update` 를 한 번 호출해 **refresh token 을 끊는다**.
 *
 *   POST https://identitytoolkit.googleapis.com/v1/projects/{projectId}/accounts:update
 *   { "localId": "<uid>", "validSince": "<epoch seconds>" }
 *
 * 설계 메모
 *  - 라우터 세션 폐기(`userSessionMeta/{uid}.revokedBefore`)가 **항상 먼저**이고, 이 호출은 그 뒤에
 *    붙는 보강이다. 실패·미설정·권한 부족·네트워크 오류는 전부 삼켜 결과(`idpRevoked: false` +
 *    `idpReason`)로만 알린다 — IDP 문제로 "모든 기기에서 로그아웃"이 실패하면 안 된다.
 *  - 필요한 스코프가 Firestore(`datastore`)와 달라서 `IDENTITY_TOOLKIT_SCOPE` 로 토큰을 따로 받는다
 *    (최소 권한). `FIREBASE_IDP_SCOPE` 로 바꿀 수 있지만 기본값을 권장한다.
 *  - 자격증명은 Firestore 와 같은 서비스 계정(`FIREBASE_SERVICE_ACCOUNT_JSON` 등) 또는 고정 토큰.
 *    인메모리(demo)·에뮬레이터·API 키 모드에서는 할 수 없으므로 `not_configured` 로 건너뛴다.
 *  - uid 원문·access token 은 로그·응답에 남기지 않는다(오류 본문도 `redactSecrets` 로 정리).
 *  - 현재 ID 토큰(최대 1시간)은 만료 전까지 유효하다. refresh token 이 끊기므로 그 뒤에는 갱신이
 *    실패하고, 기기는 다시 로그인해야 한다. 이 한계는 응답 문구에 반영한다.
 */
import { redactSecrets } from "./crypto";
import {
  IDENTITY_TOOLKIT_SCOPE,
  firestoreAuthMode,
  getAccessToken,
  isValidGoogleScope,
  serviceAccountFromEnv,
} from "./firebase-auth";

export const IDENTITY_TOOLKIT_HOST = "https://identitytoolkit.googleapis.com";
/** 로그아웃 응답이 IDP 지연에 끌려가지 않도록 짧게 끊는다(실패는 best-effort 로 넘어간다). */
export const IDP_REVOKE_TIMEOUT_MS = 4_000;

/** `not_configured`=자격증명 없음, `admin_session`=관리자 세션(회원 아님), `idp_error`=호출 실패. */
export type IdpRevokeReason = "revoked" | "not_configured" | "admin_session" | "idp_error";

export interface IdpRevokeResult {
  /** Firebase refresh token 이 실제로 끊겼는지(2xx 확인). */
  revoked: boolean;
  reason: IdpRevokeReason;
  /** Identity Toolkit 응답 상태(호출했을 때만). */
  status?: number;
  /** Google 오류 코드(예: `USER_NOT_FOUND`, `PERMISSION_DENIED`) — 비밀값 아님. */
  code?: string;
  /** 정리된 짧은 설명(디버깅용, 비밀값 없음). */
  detail?: string;
  /** 실제로 보낸 validSince(epoch 초). */
  validSince?: number;
}

export interface IdpRevokeOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: number;
  timeoutMs?: number;
  /** 서비스 계정 JWT 서명·토큰 발급에 쓸 시각(테스트용, 기본 now). */
  tokenNow?: number;
}

/** Firebase uid 규칙은 `session-user.isValidUid` 와 같다(순환 import 를 피해 여기서 다시 검사). */
function isValidIdpUid(uid: unknown): uid is string {
  return typeof uid === "string" && /^[A-Za-z0-9_-]{3,128}$/.test(uid);
}

export function identityToolkitUrl(projectId: string): string {
  return `${IDENTITY_TOOLKIT_HOST}/v1/projects/${encodeURIComponent(projectId)}/accounts:update`;
}

/**
 * `accounts:update` 본문. `validSince` 는 epoch **초**를 문자열로 보낸다(JSON int64 관례).
 * 이 시각 이전에 발급된 refresh token 이 모두 폐기된다.
 */
export function accountsUpdateBody(uid: string, validSinceEpochSec: number): { localId: string; validSince: string } {
  return { localId: uid, validSince: String(Math.floor(validSinceEpochSec)) };
}

/** 요청 스코프 — 기본은 Identity Toolkit 최소 권한, env 로만 바꿀 수 있다. */
export function idpScopeFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.FIREBASE_IDP_SCOPE?.trim();
  return override && isValidGoogleScope(override) ? override : IDENTITY_TOOLKIT_SCOPE;
}

/** 응답 본문에서 Google 오류 코드만 뽑는다(`{"error":{"message":"USER_NOT_FOUND"}}`). */
export function googleErrorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    const error = parsed.error;
    if (typeof error === "string") return error.slice(0, 40);
    if (error && typeof error === "object") {
      const status = (error as { status?: unknown }).status;
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) {
        // 메시지 첫 토큰이 코드인 경우가 많다(예: "USER_NOT_FOUND : ...").
        return message.trim().split(/\s+/)[0].slice(0, 60);
      }
      if (typeof status === "string") return status.slice(0, 60);
    }
  } catch {
    // JSON 이 아니면 코드 없음.
  }
  return undefined;
}

/**
 * Firebase IDP(모든 기기의 Firebase 로그인)를 best-effort 로 끊는다.
 *
 * **던지지 않는다.** 호출자는 `revoked`/`reason` 만 보고 응답을 만든다.
 */
export async function revokeFirebaseIdpSessions(
  uid: string,
  validSinceEpochSec: number,
  options: IdpRevokeOptions = {},
): Promise<IdpRevokeResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();

  if (!isValidIdpUid(uid)) {
    return { revoked: false, reason: "idp_error", code: "invalid_uid" };
  }
  const validSince = Number.isFinite(validSinceEpochSec) ? Math.floor(validSinceEpochSec) : 0;
  if (validSince <= 0) {
    return { revoked: false, reason: "idp_error", code: "invalid_valid_since" };
  }

  const projectId = env.FIREBASE_PROJECT_ID?.trim() ?? "";
  const mode = firestoreAuthMode(env);
  if (!projectId || !mode || mode === "api_key" || mode === "emulator") {
    return { revoked: false, reason: "not_configured" };
  }

  const account = mode === "service_account" ? serviceAccountFromEnv(env) : null;
  const staticToken = mode === "access_token" ? (env.FIREBASE_ACCESS_TOKEN?.trim() || null) : null;
  if (!account && !staticToken) return { revoked: false, reason: "not_configured" };

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(100, options.timeoutMs ?? IDP_REVOKE_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let token = staticToken;
    if (!token && account) {
      const issued = await getAccessToken(account, {
        fetchImpl,
        now: options.tokenNow ?? now,
        scope: idpScopeFromEnv(env),
      });
      token = issued.accessToken;
    }

    const response = await fetchImpl(identityToolkitUrl(projectId), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(accountsUpdateBody(uid, validSince)),
      cache: "no-store",
      signal: controller.signal,
    });

    if (response.ok) {
      return { revoked: true, reason: "revoked", status: response.status, validSince };
    }

    const text = await response.text().catch(() => "");
    return {
      revoked: false,
      reason: "idp_error",
      status: response.status,
      code: googleErrorCode(text) ?? `http_${response.status}`,
      detail: redactSecrets(text).slice(0, 160),
      validSince,
    };
  } catch (error) {
    const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    // 토큰 단계 실패(ServiceAccountError)와 네트워크 실패를 구분해 둔다(운영 점검에 유용).
    const code = aborted
      ? "timeout"
      : error instanceof Error && error.name === "ServiceAccountError"
        ? "token_error"
        : "network_error";
    return {
      revoked: false,
      reason: "idp_error",
      code,
      detail: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 160),
      validSince,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 관리자 세션처럼 회원이 아닌 호출 — IDP 폐기 대상이 아님을 같은 형태로 알린다. */
export function idpNotApplicable(reason: IdpRevokeReason = "admin_session"): IdpRevokeResult {
  return { revoked: false, reason };
}
