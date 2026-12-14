/**
 * 공유 호출(`/api/v1/share/{code}`)의 **키 소유자 관점** 일별 요약 (백로그 #24).
 *
 * 왜 필요한가
 *  - v0.2.13 은 프록시 결과를 **실행자(호출자) 테넌트** 기준(`proxyStatsDaily`)으로만 남겼다.
 *    그래서 키를 빌려준 소유자는 "내 공유 키가 오늘 몇 번, 몇 명에게 쓰였는지"를 볼 수 없었다.
 *    (`shareUsageDaily` 는 한도 판정용 초대별 호출 수라 테넌트 관점 요약이 아니다.)
 *  - 그래서 공유 호출만 따로 **소유자 라벨 × 날짜** 문서(`proxyShareStatsDaily/{t_…}_{YYYY-MM-DD}`)에 모은다.
 *    실행자 통계와 컬렉션을 나눠 두어 관리자 전체 합계(`proxyStatsDaily`)가 두 번 세지 않는다.
 *
 * 쓰기
 *  - 공유 호출은 드물고 이미 한도 문서(`shareUsage`)를 쓰므로, 여기서는 **호출당 1쓰기**로 단순하게 둔다
 *    (버퍼 없음). 쓰기 실패는 삼키고 `false` 만 돌려준다 — 공유 호출 응답은 바뀌지 않는다.
 *  - 호출자 수는 문서의 `callerKeys`(테넌트 라벨, 최대 50개)로 센다. 라벨은 이미 해시된 값이라
 *    uid·이메일·키가 아니다. 새 호출자가 상한을 넘으면 `callersCapped` 로 알린다.
 *
 * 읽기
 *  - 문서 ID 가 정해져 있으므로 최근 N일을 **정확히 그 수만큼** 읽는다(읽기 N회).
 *  - 결과는 인스턴스에 30초 담아 둔다(`fresh=1` 우회).
 */
import { isAuditActorLabel } from "./audit";
import { getDocStore, type DocStore } from "./doc-store";
import { proxyStatsDayKey, recentProxyStatsDayKeys, summarizeProxyResult } from "./proxy-stats";
import type { ProxyResult } from "./types";

export const PROXY_SHARE_STATS = "proxyShareStatsDaily";
/** 조회에서 한 번에 볼 수 있는 최대 일수. */
export const PROXY_SHARE_STATS_MAX_DAYS = 7;
/** 문서 하나가 기억하는 호출자 라벨 상한(문서 크기 보호). */
export const PROXY_SHARE_STATS_CALLER_CAP = 50;
/** 조회 결과의 인스턴스 캐시 수명. */
export const PROXY_SHARE_STATS_TTL_MS = 30_000;

export const PROXY_SHARE_STATS_NOTE =
  "공유 호출은 키 소유자 테넌트 기준으로 따로 셉니다(호출 1회당 쓰기 1회). " +
  "uid·이메일·키·본문은 저장하지 않고 테넌트 라벨, 건수, 지연, 마지막 오류 코드, 호출자 라벨(최대 " +
  `${PROXY_SHARE_STATS_CALLER_CAP}개)만 남깁니다. 실행자 통계(proxyStatsDaily)와 합산하지 않습니다.`;

export function shareStatsDocId(tenant: string, dayKey: string): string {
  return `${tenant}_${dayKey}`;
}

export interface ShareStatsRow {
  dayKey: string;
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  attempts: number;
  fallbacks: number;
  latencyMsAvg: number;
  latencyMsMax: number;
  lastCode: string | null;
  lastProvider: string | null;
  /** 그날 실제로 호출한 서로 다른 호출자 수(라벨 기준, 상한까지). */
  callers: number;
  updatedAt: number;
}

export interface ShareStatsTotals {
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  attempts: number;
  fallbacks: number;
  /** 기간 안에서 확인한 서로 다른 호출자 수(라벨 합집합, 상한까지). */
  callers: number;
  callersCapped: boolean;
}

export interface ShareStatsView {
  available: boolean;
  tenant: string | null;
  /** 날짜 내림차순. */
  rows: ShareStatsRow[];
  totals: ShareStatsTotals;
  days: number;
  /** 실제로 읽은 문서 수(읽기 비용). */
  scanned: number;
  cached: boolean;
  ageMs: number;
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function readCallerKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && isAuditActorLabel(entry) && !keys.includes(entry)) keys.push(entry);
    if (keys.length >= PROXY_SHARE_STATS_CALLER_CAP) break;
  }
  return keys;
}

/** 저장된 문서 1건 → 행. 형식이 어긋나면 null(그 행만 버린다). */
export function parseShareStatsDoc(data: Record<string, unknown> | null): ShareStatsRow | null {
  if (!data) return null;
  const dayKey = typeof data.dayKey === "string" && DAY_PATTERN.test(data.dayKey) ? data.dayKey : null;
  if (!dayKey) return null;
  const calls = readNumber(data.calls);
  return {
    dayKey,
    calls,
    success: readNumber(data.success),
    failed: readNumber(data.failed),
    blocked: readNumber(data.blocked),
    attempts: readNumber(data.attempts),
    fallbacks: readNumber(data.fallbacks),
    latencyMsAvg: calls > 0 ? Math.round(readNumber(data.latencyMsTotal) / calls) : 0,
    latencyMsMax: readNumber(data.maxLatencyMs),
    lastCode: readText(data.lastCode),
    lastProvider: readText(data.lastProvider),
    callers: Math.max(0, Math.round(readNumber(data.callers))),
    updatedAt: readNumber(data.updatedAt),
  };
}

export interface ShareStatsRecordInput {
  /** 키 소유자 테넌트 라벨. */
  ownerTenant: string;
  /** 공유 호출을 실행한 호출자 테넌트 라벨(없으면 호출자 수에 넣지 않는다). */
  callerTenant?: string | null;
  result: ProxyResult;
  store?: DocStore;
  now?: number;
}

/**
 * 공유 호출 결과 1건을 소유자 관점 문서에 더한다. **던지지 않는다.**
 * 반환값은 반영 여부(테스트·관측용)이며 공유 호출 응답에는 쓰지 않는다.
 */
export async function recordShareProxyOutcome(input: ShareStatsRecordInput): Promise<boolean> {
  try {
    const { ownerTenant } = input;
    if (!isAuditActorLabel(ownerTenant)) return false;
    const now = input.now ?? Date.now();
    const dayKey = proxyStatsDayKey(now);
    const caller = typeof input.callerTenant === "string" && isAuditActorLabel(input.callerTenant)
      ? input.callerTenant
      : null;
    const summary = summarizeProxyResult(input.result, ownerTenant, now);
    const store = input.store ?? getDocStore();

    await store.atomicIncrement(
      PROXY_SHARE_STATS,
      shareStatsDocId(ownerTenant, dayKey),
      (current) => {
        const existing = readCallerKeys(current?.callerKeys);
        const isNewCaller = caller !== null && !existing.includes(caller);
        const keys =
          isNewCaller && existing.length < PROXY_SHARE_STATS_CALLER_CAP ? [...existing, caller] : existing;
        const capped =
          current?.callersCapped === true || (isNewCaller && existing.length >= PROXY_SHARE_STATS_CALLER_CAP);
        return {
          commit: true,
          increment: {
            calls: 1,
            success: summary.kind === "success" ? 1 : 0,
            failed: summary.kind === "failed" ? 1 : 0,
            blocked: summary.kind === "blocked" ? 1 : 0,
            attempts: Math.max(0, Math.round(summary.attempts) || 0),
            fallbacks: Math.max(0, Math.round(summary.fallbacks) || 0),
            latencyMsTotal: summary.latencyMs,
            callers: isNewCaller && keys !== existing ? 1 : 0,
          },
          set: {
            tenant: ownerTenant,
            dayKey,
            updatedAt: now,
            maxLatencyMs: Math.max(readNumber(current?.maxLatencyMs), summary.latencyMs),
            lastLatencyMs: summary.latencyMs,
            lastCode: summary.code ?? readText(current?.lastCode),
            lastProvider: summary.providerId ?? readText(current?.lastProvider),
            callerKeys: keys,
            callersCapped: capped,
          },
        };
      },
    );
    return true;
  } catch {
    // 통계는 부가 정보다 — 공유 호출 응답을 바꾸지 않는다.
    return false;
  }
}

interface ShareStatsCacheEntry {
  store: DocStore;
  at: number;
  view: Omit<ShareStatsView, "cached" | "ageMs">;
}

const shareStatsCache = new Map<string, ShareStatsCacheEntry>();

/** 조회 캐시를 비운다(테스트·운영 점검). */
export function invalidateShareStatsCache(): void {
  shareStatsCache.clear();
}

export interface ShareStatsQuery {
  /** 소유자 테넌트 라벨. */
  tenant: string;
  store?: DocStore;
  now?: number;
  days?: number;
  ttlMs?: number;
  fresh?: boolean;
}

function emptyShareTotals(): ShareStatsTotals {
  return { calls: 0, success: 0, failed: 0, blocked: 0, attempts: 0, fallbacks: 0, callers: 0, callersCapped: false };
}

/**
 * 소유자 테넌트의 공유 호출 요약을 읽는다. **던지지 않는다.**
 * 최근 N일 문서를 정확히 N건 읽고, 30초 캐시로 반복 새로고침의 읽기를 줄인다.
 */
export async function readShareProxyStats(query: ShareStatsQuery): Promise<ShareStatsView> {
  const store = query.store ?? getDocStore();
  const now = query.now ?? Date.now();
  const days = Math.max(
    1,
    Math.min(PROXY_SHARE_STATS_MAX_DAYS, Math.round(query.days ?? PROXY_SHARE_STATS_MAX_DAYS) || 1),
  );
  const ttlMs = query.ttlMs ?? PROXY_SHARE_STATS_TTL_MS;
  const tenant = isAuditActorLabel(query.tenant) ? query.tenant : null;
  const cacheKey = `${tenant ?? "-"}|${days}`;

  const hit = shareStatsCache.get(cacheKey);
  if (!query.fresh && hit && hit.store === store) {
    const ageMs = Math.max(0, now - hit.at);
    if (ageMs < ttlMs) return { ...hit.view, cached: true, ageMs };
  }

  const empty: ShareStatsView = {
    available: false,
    tenant,
    rows: [],
    totals: emptyShareTotals(),
    days,
    scanned: 0,
    cached: false,
    ageMs: 0,
  };
  if (!tenant) return empty;

  try {
    const dayKeys = recentProxyStatsDayKeys(now, days);
    const docs = await Promise.all(
      dayKeys.map(async (dayKey) => {
        const data = await store.get(PROXY_SHARE_STATS, shareStatsDocId(tenant, dayKey));
        if (!data) return { row: parseShareStatsDoc(null), keys: [] as string[], capped: false };
        return {
          row: parseShareStatsDoc(data),
          keys: readCallerKeys(data.callerKeys),
          capped: data.callersCapped === true,
        };
      }),
    );
    const rows = docs
      .map((entry) => entry.row)
      .filter((row): row is ShareStatsRow => row !== null)
      .sort((a, b) => b.dayKey.localeCompare(a.dayKey));

    const totals = emptyShareTotals();
    const callerUnion = new Set<string>();
    let capped = false;
    for (const entry of docs) {
      if (entry.row) {
        totals.calls += entry.row.calls;
        totals.success += entry.row.success;
        totals.failed += entry.row.failed;
        totals.blocked += entry.row.blocked;
        totals.attempts += entry.row.attempts;
        totals.fallbacks += entry.row.fallbacks;
      }
      for (const key of entry.keys) callerUnion.add(key);
      if (entry.capped) capped = true;
    }
    totals.callers = callerUnion.size;
    totals.callersCapped = capped;

    const view: Omit<ShareStatsView, "cached" | "ageMs"> = {
      available: true,
      tenant,
      rows,
      totals,
      days,
      scanned: dayKeys.length,
    };
    shareStatsCache.set(cacheKey, { store, at: now, view });
    return { ...view, cached: false, ageMs: 0 };
  } catch {
    return empty;
  }
}
