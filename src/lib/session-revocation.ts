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

export const SESSION_META_COLLECTION = "userSessionMeta";
/** 세션 폐기 판정 캐시 유효 시간. 짧게 둬 다른 기기 폐기가 빨리 반영되게 한다. */
export const REVOCATION_CACHE_TTL_MS = 15_000;
/** 저장소 조회가 실패했을 때의 재시도 간격(장애 중 매 요청마다 저장소를 때리지 않는다). */
export const REVOCATION_FAILURE_RETRY_MS = 5_000;

export interface SessionRevocation {
  /** 폐기 기준 시각(epoch 초). 0 이면 폐기 없음. */
  revokedBefore: number;
  /** 마지막 폐기 시각(epoch ms) 또는 null. */
  revokedAt: number | null;
  /** 폐기 횟수(문서가 손상됐으면 0). */
  version: number;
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

const EMPTY: SessionRevocation = { revokedBefore: 0, revokedAt: null, version: 0 };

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

/** 저장소 문서 → 폐기 상태. 손상된 값은 "폐기 없음"으로 낮춰 읽는다(잘못된 잠금 방지). */
export function parseSessionRevocation(data: Record<string, unknown> | null): SessionRevocation {
  if (!data) return { ...EMPTY };
  const version = typeof data.version === "number" && Number.isFinite(data.version) ? Math.max(0, Math.floor(data.version)) : 0;
  return {
    revokedBefore: positiveSeconds(data.revokedBefore),
    revokedAt: epochMs(data.revokedAt),
    version,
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
        cached: true,
        failed: hit.failed,
      };
    }
  }

  try {
    const data = await store.get(SESSION_META_COLLECTION, uid);
    const state = parseSessionRevocation(data);
    writeCache(store, uid, { ...state, at: now, failed: false });
    return { ...state, cached: false, failed: false };
  } catch {
    // 저장소 장애: 알던 값(없으면 0)으로 답하고 실패를 표시한다.
    const known = cacheFor(store, false)?.get(uid) ?? null;
    const state: SessionRevocation = known
      ? { revokedBefore: known.revokedBefore, revokedAt: known.revokedAt, version: known.version }
      : { ...EMPTY };
    writeCache(store, uid, { ...state, at: now, failed: true });
    return { ...state, cached: known !== null, failed: true };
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
        set: { revokedBefore: next, revokedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() },
        increment: { version: 1 },
      };
    });
    const state = parseSessionRevocation(result.data);
    const changed = result.committed;
    const finalState: SessionRevocation = changed
      ? { revokedBefore: state.revokedBefore, revokedAt: state.revokedAt, version: state.version }
      : state;
    writeCache(store, uid, { ...finalState, at: now, failed: false });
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
        changed: false,
        ok: false,
        attempts: 0,
      };
    }
  }
}

/** 테스트에서 캐시를 비운다. */
export function resetSessionRevocationCacheForTests(): void {
  cache = new WeakMap<DocStore, Map<string, CacheEntry>>();
}
