/**
 * 회원 세션 서버 측 폐기("모든 기기에서 로그아웃").
 *
 * 회원 세션(`byok_user_session`)은 무상태 HMAC 토큰이라 지금까지는 서버가 폐기할 수 없었다.
 * 여기서는 **발급 시각(iat)** 을 기준으로 폐기 시점을 저장한다.
 *
 *   userSessionMeta/{uid}
 *     revokedBefore : 폐기 기준 시각(epoch **초**). 이 값보다 **이전에 발급된** 토큰은 401.
 *     revokedAt     : 마지막 폐기 시각(ISO)
 *     version       : 폐기 횟수(원자적 증가)
 *     updatedAt     : 마지막 갱신(ISO)
 *     idpRevoked / idpReason / idpRevokedAt / idpCode / idpStatus / idpVersion
 *                   : 그 폐기에서 Firebase IDP(refresh token)까지 끊었는지의 **결과 기록**(v0.2.9).
 *                     별도 문서를 만들지 않고 같은 문서에 덧쓴다(추가 쓰기 1회, 실패해도 폐기는 유효).
 *                     `idpVersion` 은 그 결과가 어느 폐기(version)에 대한 것인지 표시해, 뒤에 생긴
 *                     폐기의 결과를 옛 기록으로 오해하지 않게 한다.
 *
 * 설계 메모
 *  - 초 단위 비교: 토큰 iat 도 초 단위다. `iat < revokedBefore` 만 폐기하므로, 폐기 직후 같은 초에
 *    다시 로그인해도 새 세션은 살아 있다(로그아웃 직후 재로그인이 막히지 않는다).
 *  - 문서 ID 는 uid 그 자체다(슬롯의 `users/{uid}` 와 같은 관례). 이메일·토큰은 저장하지 않는다.
 *  - 읽기는 프로세스당 짧게(기본 15초) 캐시한다. 보호 API 마다 저장소를 때리지 않으면서도
 *    다른 기기의 폐기가 곧 반영된다. 폐기 write 를 한 인스턴스는 자기 캐시를 즉시 갱신한다.
 *  - 저장소 조회가 실패하면 **열린 쪽(통과)** 으로 처리하고 `failed: true` 로 알린다. Firestore 장애로
 *    전체 로그인이 잠기는 편이 더 큰 피해이기 때문이며, 이 판단은 호출자가 응답·로그로 확인할 수 있다.
 */
import { getDocStore, type DocStore } from "./doc-store";
import type { LastLogoutAllLike } from "./last-logout";

export const SESSION_META_COLLECTION = "userSessionMeta";
/** 세션 폐기 판정 캐시 유효 시간. 짧게 둬 다른 기기 폐기가 빨리 반영되게 한다. */
export const REVOCATION_CACHE_TTL_MS = 15_000;
/** 저장소 조회가 실패했을 때의 재시도 간격(장애 중 매 요청마다 저장소를 때리지 않는다). */
export const REVOCATION_FAILURE_RETRY_MS = 5_000;

export interface IdpRevocationRecord {
  /** IDP 폐기 결과를 남긴 시각(epoch ms) 또는 null(기록 없음). */
  at: number | null;
  /** Firebase refresh token 이 실제로 끊겼는지. null 이면 시도 기록 없음. */
  revoked: boolean | null;
  /** `revoked` | `not_configured` | `admin_session` | `idp_error`. null 이면 기록 없음. */
  reason: string | null;
  /** Google 오류 코드(비밀값 아님) 또는 null. */
  code: string | null;
  /** Identity Toolkit 응답 상태 또는 null. */
  status: number | null;
  /** 이 결과가 어느 폐기(version)에 대한 것인지 — 뒤 폐기의 결과를 옛 기록으로 오해하지 않게. */
  version: number | null;
}

export interface SessionRevocation {
  /** 폐기 기준 시각(epoch 초). 0 이면 폐기 없음. */
  revokedBefore: number;
  /** 마지막 폐기 시각(epoch ms) 또는 null. */
  revokedAt: number | null;
  /** 폐기 횟수(문서가 손상됐으면 0). */
  version: number;
  /** 그 폐기에 대한 Firebase IDP 폐기 결과 기록. */
  idp: IdpRevocationRecord;
}

export interface RevocationLookup extends SessionRevocation {
  /** 캐시에서 답했는지. */
  cached: boolean;
  /** 저장소 조회가 실패해 캐시 값(또는 0)으로 답했는지. */
  failed: boolean;
}

export interface RevocationOptions {
  store?: DocStore;
  now?: number;
  /** 캐시 유효 시간 재정의(테스트용). */
  cacheTtlMs?: number;
  /** 캐시를 건너뛰고 저장소를 읽는다. */
  skipCache?: boolean;
}

export interface RevokeAllResult extends SessionRevocation {
  /** 이번 호출로 기준 시각이 올라갔는지(이미 더 최근 폐기가 있었으면 false). */
  changed: boolean;
  /** 저장소 반영에 성공했는지. false 면 라우트는 성공을 알리면 안 된다. */
  ok: boolean;
  attempts: number;
}

const EMPTY_IDP: IdpRevocationRecord = {
  at: null,
  revoked: null,
  reason: null,
  code: null,
  status: null,
  version: null,
};

/** 공유 객체를 반환하지 않도록 매번 새로 만든다(호출자가 만져도 캐시가 오염되지 않게). */
function emptyState(): SessionRevocation {
  return { revokedBefore: 0, revokedAt: null, version: 0, idp: { ...EMPTY_IDP } };
}

interface CacheEntry extends SessionRevocation {
  at: number;
  failed: boolean;
}

/** 저장소 인스턴스별 캐시 — 저장소가 바뀌면(테스트 reset 포함) 캐시도 함께 버려진다. */
let cache = new WeakMap<DocStore, Map<string, CacheEntry>>();

function cacheFor(store: DocStore, create: boolean): Map<string, CacheEntry> | null {
  let bucket = cache.get(store);
  if (!bucket && create) {
    bucket = new Map<string, CacheEntry>();
    cache.set(store, bucket);
  }
  return bucket ?? null;
}

function positiveSeconds(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function epochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** 저장소에 넣을 짧은 라벨(이유·오류 코드). 제어문자를 지우고 길이를 끊는다. */
export function cleanRevocationLabel(value: unknown, max = 48): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

/** 문서의 IDP 결과 필드 → 기록. 값이 이상하면 "기록 없음"(null)으로 낮춰 읽는다. */
export function parseIdpRevocation(data: Record<string, unknown> | null): IdpRevocationRecord {
  if (!data) return { ...EMPTY_IDP };
  const status = typeof data.idpStatus === "number" && Number.isFinite(data.idpStatus) ? data.idpStatus : null;
  const versionRaw = typeof data.idpVersion === "number" && Number.isFinite(data.idpVersion) ? data.idpVersion : null;
  return {
    at: epochMs(data.idpRevokedAt),
    revoked: typeof data.idpRevoked === "boolean" ? data.idpRevoked : null,
    reason: cleanRevocationLabel(data.idpReason),
    code: cleanRevocationLabel(data.idpCode),
    status,
    version: versionRaw !== null && versionRaw >= 0 ? Math.floor(versionRaw) : null,
  };
}

/** 저장소 문서 → 폐기 상태. 손상된 값은 "폐기 없음"으로 낮춰 읽는다(잘못된 잠금 방지). */
export function parseSessionRevocation(data: Record<string, unknown> | null): SessionRevocation {
  if (!data) return emptyState();
  const version = typeof data.version === "number" && Number.isFinite(data.version) ? Math.max(0, Math.floor(data.version)) : 0;
  return {
    revokedBefore: positiveSeconds(data.revokedBefore),
    revokedAt: epochMs(data.revokedAt),
    version,
    idp: parseIdpRevocation(data),
  };
}

/**
 * 발급 시각(ms)이 폐기 기준보다 이전인지. 초 단위로 비교하므로 폐기와 같은 초에 발급된 토큰은 살아 있다.
 */
export function isSessionRevoked(issuedAtMs: number, revokedBeforeSeconds: number): boolean {
  if (!Number.isFinite(issuedAtMs) || issuedAtMs <= 0) return false;
  if (!Number.isFinite(revokedBeforeSeconds) || revokedBeforeSeconds <= 0) return false;
  return Math.floor(issuedAtMs / 1000) < Math.floor(revokedBeforeSeconds);
}

function readCache(store: DocStore, uid: string, now: number, ttlMs: number): CacheEntry | null {
  const entry = cacheFor(store, false)?.get(uid) ?? null;
  if (!entry) return null;
  const window = entry.failed ? Math.min(ttlMs, REVOCATION_FAILURE_RETRY_MS) : ttlMs;
  if (now - entry.at >= window) return null;
  return entry;
}

function writeCache(store: DocStore, uid: string, entry: CacheEntry): void {
  cacheFor(store, true)?.set(uid, entry);
}

/** 현재 사용자의 폐기 상태를 읽는다(캐시 우선). */
export async function loadSessionRevocation(
  uid: string,
  options: RevocationOptions = {},
): Promise<RevocationLookup> {
  const store = options.store ?? getDocStore();
  const now = options.now ?? Date.now();
  const ttlMs = Math.max(0, options.cacheTtlMs ?? REVOCATION_CACHE_TTL_MS);

  if (!options.skipCache && ttlMs > 0) {
    const hit = readCache(store, uid, now, ttlMs);
    if (hit) {
      return {
        revokedBefore: hit.revokedBefore,
        revokedAt: hit.revokedAt,
        version: hit.version,
        idp: { ...hit.idp },
        cached: true,
        failed: hit.failed,
      };
    }
  }

  try {
    const data = await store.get(SESSION_META_COLLECTION, uid);
    const state = parseSessionRevocation(data);
    writeCache(store, uid, { ...state, idp: { ...state.idp }, at: now, failed: false });
    return { ...state, idp: { ...state.idp }, cached: false, failed: false };
  } catch {
    // 저장소 장애: 알던 값(없으면 0)으로 답하고 실패를 표시한다.
    const known = cacheFor(store, false)?.get(uid) ?? null;
    const state: SessionRevocation = known
      ? { revokedBefore: known.revokedBefore, revokedAt: known.revokedAt, version: known.version, idp: { ...known.idp } }
      : emptyState();
    writeCache(store, uid, { ...state, idp: { ...state.idp }, at: now, failed: true });
    return { ...state, idp: { ...state.idp }, cached: known !== null, failed: true };
  }
}

/**
 * 지금 시각을 폐기 기준으로 기록한다(단조 증가 — 이미 더 최근 값이 있으면 낮추지 않는다).
 * 인스턴스 캐시도 즉시 갱신해, 폐기를 요청한 인스턴스는 바로 새 기준으로 판정한다.
 */
export async function revokeAllSessions(
  uid: string,
  options: RevocationOptions = {},
): Promise<RevokeAllResult> {
  const store = options.store ?? getDocStore();
  const now = options.now ?? Date.now();
  const atSeconds = Math.floor(now / 1000);

  const attempt = async (): Promise<RevokeAllResult> => {
    const result = await store.atomicIncrement(SESSION_META_COLLECTION, uid, (current) => {
      const state = parseSessionRevocation(current);
      const next = Math.max(state.revokedBefore, atSeconds);
      if (next === state.revokedBefore) {
        // 이미 같은 시각 이후로 폐기돼 있다 — 문서는 건드리지 않는다.
        return { commit: false };
      }
      return {
        commit: true,
        set: {
          revokedBefore: next,
          revokedAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
          // 새 폐기의 IDP 결과는 아직 모른다 — 옛 결과가 지금 것처럼 보이지 않게 지운다
          // (결과는 이어지는 recordIdpRevocation 이 같은 문서에 덧썼다).
          idpRevoked: null,
          idpReason: null,
          idpRevokedAt: null,
          idpCode: null,
          idpStatus: null,
          idpVersion: null,
        },
        increment: { version: 1 },
      };
    });
    const state = parseSessionRevocation(result.data);
    const changed = result.committed;
    const finalState: SessionRevocation = changed
      ? { revokedBefore: state.revokedBefore, revokedAt: state.revokedAt, version: state.version, idp: { ...state.idp } }
      : state;
    writeCache(store, uid, { ...finalState, idp: { ...finalState.idp }, at: now, failed: false });
    return { ...finalState, changed, ok: true, attempts: result.attempts };
  };

  try {
    return await attempt();
  } catch {
    // 충돌 소진·일시 오류: 한 번만 더 시도한다. 그래도 실패하면 라우트가 503 으로 정직하게 알린다.
    try {
      return await attempt();
    } catch {
      const known = cacheFor(store, false)?.get(uid) ?? null;
      return {
        revokedBefore: known?.revokedBefore ?? 0,
        revokedAt: known?.revokedAt ?? null,
        version: known?.version ?? 0,
        idp: known ? { ...known.idp } : { ...EMPTY_IDP },
        changed: false,
        ok: false,
        attempts: 0,
      };
    }
  }
}

/** 이 라우터의 IDP 폐기 결과(구조적으로 `IdpRevokeResult` 와 호환). */
export interface IdpOutcomeLike {
  revoked: boolean;
  reason: string;
  code?: string;
  status?: number;
}

export interface RecordIdpOptions {
  store?: DocStore;
  now?: number;
  /** 이 결과가 속한 폐기 횟수(`revokeAllSessions().version`). 더 새 폐기가 있으면 덮지 않는다. */
  version?: number | null;
}

export interface RecordIdpResult {
  /** 결과를 문서에 남겼는지. false 여도 호출자(로그아웃)는 성공으로 답해야 한다. */
  ok: boolean;
  /** 쓰지 않은 이유. `no_revocation`=폐기 기록 없음, `newer_revocation`=그 사이 더 새 폐기가 있음. */
  skipped: "no_revocation" | "newer_revocation" | null;
}

const UID_PATTERN = /^[A-Za-z0-9_-]{3,128}$/;

/**
 * IDP 폐기 결과를 **같은** `userSessionMeta/{uid}` 문서에 남긴다(추가 문서 없음).
 *
 * - 모르는 사이에 더 새 폐기가 생겼으면(`state.version > version`) 쓰지 않는다 — 뒤 폐기의 결과를
 *   옛 시도의 결과로 덮지 않기 위해서다.
 * - 폐기 기록이 아예 없으면 쓰지 않는다(IDP 결과만 떠 있는 문서를 만들지 않는다).
 * - 어떤 예외도 던지지 않는다. 로그아웃은 이미 성공했고, 이 기록은 조회용 보강이다.
 * - uid·이메일·토큰 원문은 남기지 않는다(이유·오류 코드·상태·시각만).
 */
export async function recordIdpRevocation(
  uid: string,
  outcome: IdpOutcomeLike,
  options: RecordIdpOptions = {},
): Promise<RecordIdpResult> {
  if (!UID_PATTERN.test(uid)) return { ok: false, skipped: null };
  const store = options.store ?? getDocStore();
  const now = options.now ?? Date.now();
  const version =
    typeof options.version === "number" && Number.isFinite(options.version) && options.version >= 0
      ? Math.floor(options.version)
      : null;
  const reason = cleanRevocationLabel(outcome.reason) ?? "unknown";
  const code = cleanRevocationLabel(outcome.code);
  const status = typeof outcome.status === "number" && Number.isFinite(outcome.status) ? outcome.status : null;

  try {
    const result = await store.atomicIncrement(SESSION_META_COLLECTION, uid, (current) => {
      if (!current) return { commit: false };
      const state = parseSessionRevocation(current);
      if (state.revokedBefore <= 0 && state.version === 0) return { commit: false };
      if (version !== null && state.version > version) return { commit: false };
      return {
        commit: true,
        set: {
          idpRevoked: outcome.revoked === true,
          idpReason: reason,
          idpRevokedAt: new Date(now).toISOString(),
          idpCode: code,
          idpStatus: status,
          idpVersion: version ?? state.version,
        },
      };
    });

    if (!result.committed) {
      const state = parseSessionRevocation(result.data);
      return { ok: true, skipped: result.data && state.version > 0 ? "newer_revocation" : "no_revocation" };
    }

    // 캐시를 바로 새 결과로 바꿈 — 이 인스턴스의 다음 조회가 15초 기다리지 않는다.
    const state = parseSessionRevocation(result.data);
    writeCache(store, uid, {
      revokedBefore: state.revokedBefore,
      revokedAt: state.revokedAt,
      version: state.version,
      idp: { ...state.idp },
      at: now,
      failed: false,
    });
    return { ok: true, skipped: null };
  } catch {
    return { ok: false, skipped: null };
  }
}

/**
 * 최근 전체 로그아웃을 `/api/auth/session`·`/dashboard` 가 보여 줄 모양으로. 폐기 기록이 없으면 null.
 * uid·이메일은 들어가지 않는다(이 객체가 그대로 응답에 실린다).
 */
export function summarizeLastLogoutAll(state: SessionRevocation): LastLogoutAllLike | null {
  if (state.revokedBefore <= 0 && state.version === 0) return null;
  const revokedAtMs = state.revokedAt ?? (state.revokedBefore > 0 ? state.revokedBefore * 1000 : null);
  // 이 폐기에 대한 결과만 현재 것으로 본다(`idpVersion` 이 없는 옛 문서는 있는 그대로 신뢰).
  const idpRecorded =
    state.idp.revoked !== null && (state.idp.version === null || state.idp.version === state.version);
  return {
    revokedAt: revokedAtMs !== null ? new Date(revokedAtMs).toISOString() : null,
    revokedBefore: state.revokedBefore,
    version: state.version,
    idpRecorded,
    idpRevoked: idpRecorded ? state.idp.revoked === true : false,
    idpReason: idpRecorded ? state.idp.reason : null,
    idpCode: idpRecorded ? state.idp.code : null,
    idpStatus: idpRecorded ? state.idp.status : null,
  };
}

/** 테스트에서 캐시를 비운다. */
export function resetSessionRevocationCacheForTests(): void {
  cache = new WeakMap<DocStore, Map<string, CacheEntry>>();
}
