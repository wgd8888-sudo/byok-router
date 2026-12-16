/**
 * 일별 통계 문서의 **보관 정책(TTL)과 안전 정리** (백로그 후속 · v0.2.16).
 *
 * 왜 필요한가
 *  - `proxyStatsDaily`(실행자)와 `proxyShareStatsDaily`(키 소유자)는 **테넌트×날짜** 문서라
 *    하루가 지나도 사라지지 않고 계속 쌓인다. 대시보드는 최근 30일만 보는데, 저장은 무한히 늘어
 *    Spark 무료 읽기/쓰기와 컬렉션 조회 비용을 갉아먹는다.
 *  - 그래서 "보관 기간(기본 30일, 7~90일)이 지난 날짜 문서"를 **한 번에 조금씩** 지우는 모듈을 둔다.
 *
 * 안전 원칙 (지우는 일은 되돌릴 수 없다)
 *  - **한 번 호출당 상한**: 컬렉션마다 스캔 40건(`STATS_RETENTION_SCAN_CAP`), 삭제 20건
 *    (`STATS_RETENTION_DELETE_CAP`). 무료 읽기/쓰기 한도를 넘지 않게 하고, 실수로 대량 삭제되는 일을 막는다.
 *  - **미리보기**: `dryRun: true` 면 아무것도 지우지 않고 후보만 알려준다(`candidates`·`deleted: 0`).
 *  - **대상 식별**: 문서 ID 가 `t_…_{YYYY-MM-DD}` 형식이고, 저장된 `dayKey` 가 그 날짜와 일치하며,
 *    보관 기간이 지난 문서만 지운다. 형식이 어긋난 문서는 **건드리지 않고** `skipped` 로 센다.
 *    (다른 컬렉션·다른 목적의 문서가 섞여도 지우지 않는다.)
 *  - **오래된 것부터**: 목록을 `dayKey` 오름차순으로 읽어(저장소가 지원하지 않으면 ID 순으로 폴백)
 *    상한 안에서 가장 오래된 문서부터 지운다. 한 번에 다 못 지우면 다음 호출이 이어받는다.
 *  - **던지지 않는다**: 컬렉션별 오류는 그 컬렉션 결과의 `error` 로 남기고 나머지는 계속한다.
 *  - 출력에는 테넌트 라벨·날짜·건수만 담고 uid·이메일·키 원문은 담지 않는다.
 *
 * 비용
 *  - 호출 1회 = 컬렉션 2곳 × (읽기 최대 41건 + 삭제 최대 20건). 매 요청 자동 실행이 아니라
 *    **관리자가 버튼을 눌렀을 때만** 돈다.
 */
import { isAuditActorLabel } from "./audit";
import { getDocStore, type DocStore } from "./doc-store";
import { PROXY_SHARE_STATS } from "./proxy-share-stats";
import { PROXY_STATS, proxyStatsDayKey } from "./proxy-stats";

/** 기본 보관 기간(일). */
export const STATS_RETENTION_DEFAULT_DAYS = 30;
/** 보관 기간 하한 — 며칠치 추이는 남긴다. */
export const STATS_RETENTION_MIN_DAYS = 7;
/** 보관 기간 상한 — 90일을 넘겨 쌓지 않는다. */
export const STATS_RETENTION_MAX_DAYS = 90;
/** 한 번 호출당 컬렉션별 스캔 문서 수 상한(Spark 무료 읽기 보호). */
export const STATS_RETENTION_SCAN_CAP = 40;
/** 한 번 호출당 컬렉션별 삭제 문서 수 상한(되돌릴 수 없는 일의 범위 제한). */
export const STATS_RETENTION_DELETE_CAP = 20;
/** 정리 대상 컬렉션(일별 통계만 — 다른 문서는 절대 지우지 않는다). */
export const STATS_RETENTION_COLLECTIONS = [PROXY_STATS, PROXY_SHARE_STATS] as const;

export const STATS_RETENTION_NOTE =
  `일별 통계는 테넌트별로 계속 쌓이므로, 보관 기간(기본 ${STATS_RETENTION_DEFAULT_DAYS}일, ` +
  `${STATS_RETENTION_MIN_DAYS}~${STATS_RETENTION_MAX_DAYS}일)이 지난 날짜 문서를 ` +
  `한 번에 스캔 ${STATS_RETENTION_SCAN_CAP}건·삭제 ${STATS_RETENTION_DELETE_CAP}건까지만 지웁니다. ` +
  "미리보기(dryRun)로 지울 문서를 먼저 확인할 수 있고, 형식이 어긋난 문서는 건드리지 않습니다.";

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DOC_ID_PATTERN = /^(t_[a-f0-9]{12})_(\d{4}-\d{2}-\d{2})$/;

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, Math.round(numeric)));
}

/** 보관 기간을 7~90일로 정규화한다(값이 없거나 이상하면 기본 30일). */
export function normalizeRetentionDays(value?: unknown): number {
  if (value === undefined || value === null || value === "") return STATS_RETENTION_DEFAULT_DAYS;
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return STATS_RETENTION_DEFAULT_DAYS;
  return Math.max(STATS_RETENTION_MIN_DAYS, Math.min(STATS_RETENTION_MAX_DAYS, Math.round(numeric)));
}

/** UTC 날짜 키를 일 단위로 옮긴다(하루=86400000ms). */
export function shiftDayKey(dayKey: string, deltaDays: number): string {
  const base = new Date(`${dayKey}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

/**
 * 보관 기간 안에 남기는 **가장 오래된 날짜 키**. 이 날짜보다 **이전(<)** 문서가 만료다.
 * 예: 보관 30일 · 오늘 2026-12-16 → 2026-11-17 (11-17~12-16 = 30일).
 */
export function retentionCutoffDayKey(retentionDays: number, now: number): string {
  const days = normalizeRetentionDays(retentionDays);
  return shiftDayKey(proxyStatsDayKey(now), -(days - 1));
}

/** 문서 ID(`t_…_{YYYY-MM-DD}`)에서 테넌트 라벨과 날짜를 꺼낸다. 형식이 다르면 null. */
export function parseStatsDocId(id: string): { tenant: string; dayKey: string } | null {
  if (typeof id !== "string") return null;
  const match = DOC_ID_PATTERN.exec(id);
  if (!match) return null;
  const [, tenant, dayKey] = match;
  if (!isAuditActorLabel(tenant) || !DAY_PATTERN.test(dayKey)) return null;
  return { tenant, dayKey };
}

/** 날짜 키가 만료인지(보관 기간 밖). */
export function isExpiredStatsDayKey(dayKey: string, cutoffDayKey: string): boolean {
  if (!DAY_PATTERN.test(dayKey) || !DAY_PATTERN.test(cutoffDayKey)) return false;
  return dayKey < cutoffDayKey;
}

export interface StatsPruneCollectionResult {
  collection: string;
  /** 실제로 읽은 문서 수(상한 적용 뒤). */
  scanned: number;
  scanCap: number;
  /** 읽은 범위에서 보관 기간이 지난 문서 수(삭제 상한과 무관). */
  candidates: number;
  /** 이번 호출에서 지우기로 고른 문서 수(= 실제 삭제 시도 수). */
  selected: number;
  /** 실제로 지운 문서 수. */
  deleted: number;
  /** 삭제에 실패한 문서 수(다음 호출에서 재시도). */
  failed: number;
  /** 형식이 어긋나 건드리지 않은 문서 수. */
  skipped: number;
  /** 스캔 상한 때문에 더 볼 문서가 남아 있을 수 있다. */
  truncated: boolean;
  /** 어떤 순서로 읽었는지(`dayKey` 정렬이 안 되면 `id`). */
  order: "dayKey" | "id";
  /** 지운(또는 지울) 가장 오래된 날짜·최신 날짜. */
  oldestDayKey: string | null;
  newestDayKey: string | null;
  /** 컬렉션 조회 자체가 실패했을 때의 짧은 메시지(성공이면 null). */
  error: string | null;
}

export interface StatsPruneResult {
  available: boolean;
  dryRun: boolean;
  retentionDays: number;
  /** 이 날짜 이전(<) 문서가 만료다. */
  cutoffDayKey: string;
  today: string;
  scanCap: number;
  deleteCap: number;
  collections: StatsPruneCollectionResult[];
  /** 컬렉션 전체 합계. */
  candidates: number;
  selected: number;
  deleted: number;
  failed: number;
  /** 상한 때문에 남은 후보가 있을 수 있다. */
  more: boolean;
  note: string;
}

export interface StatsPruneOptions {
  store?: DocStore;
  now?: number;
  /** 보관 기간(일). 7~90으로 클램프된다. */
  retentionDays?: number;
  /** true 면 아무것도 지우지 않고 후보만 센다. */
  dryRun?: boolean;
  /** 컬렉션별 스캔 상한(기본 40, 최대 200). */
  scanCap?: number;
  /** 컬렉션별 삭제 상한(기본 20, 최대 100). */
  deleteCap?: number;
  /** 정리할 컬렉션(기본 일별 통계 2곳). 테스트·운영 점검용. */
  collections?: readonly string[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 160) : "store_error";
}

/**
 * 일별 통계 문서에서 보관 기간이 지난 것을 **조금씩** 지운다. **던지지 않는다.**
 * `dryRun` 이면 읽기만 하고 아무것도 지우지 않는다.
 */
export async function pruneStats(options: StatsPruneOptions = {}): Promise<StatsPruneResult> {
  const store = options.store ?? getDocStore();
  const now = options.now ?? Date.now();
  const retentionDays = normalizeRetentionDays(options.retentionDays);
  const scanCap = clampInteger(options.scanCap, STATS_RETENTION_SCAN_CAP, 1, 200);
  const deleteCap = clampInteger(options.deleteCap, STATS_RETENTION_DELETE_CAP, 1, 100);
  const dryRun = options.dryRun === true;
  const cutoffDayKey = retentionCutoffDayKey(retentionDays, now);
  const today = proxyStatsDayKey(now);
  const collections = options.collections ?? STATS_RETENTION_COLLECTIONS;

  const results: StatsPruneCollectionResult[] = [];

  for (const collection of collections) {
    let docs: Awaited<ReturnType<DocStore["list"]>> = [];
    let order: "dayKey" | "id" = "dayKey";
    let error: string | null = null;

    try {
      // 오래된 것부터 보려고 `dayKey` 정렬을 시도한다.
      docs = await store.list(collection, scanCap + 1, { orderBy: "dayKey" });
    } catch {
      order = "id";
      try {
        // 정렬을 지원하지 않는 저장소 — ID 순으로 읽고 후보를 그 안에서 고른다(정직하게 order 로 알린다).
        docs = await store.list(collection, scanCap + 1);
      } catch (fallbackError) {
        error = errorText(fallbackError);
        docs = [];
      }
    }

    const truncated = docs.length > scanCap;
    const scannedDocs = docs.slice(0, scanCap);
    let skipped = 0;

    const candidates: Array<{ id: string; dayKey: string }> = [];
    for (const doc of scannedDocs) {
      const parsed = parseStatsDocId(doc.id);
      if (!parsed) {
        skipped += 1;
        continue;
      }
      const storedDay = doc.data?.dayKey;
      // 저장된 dayKey 가 있으면 ID 의 날짜와 **일치해야** 한다(어긋나면 건드리지 않는다).
      if (typeof storedDay === "string" && storedDay !== parsed.dayKey) {
        skipped += 1;
        continue;
      }
      if (typeof storedDay === "string" && !DAY_PATTERN.test(storedDay)) {
        skipped += 1;
        continue;
      }
      if (!isExpiredStatsDayKey(parsed.dayKey, cutoffDayKey)) continue;
      candidates.push({ id: doc.id, dayKey: parsed.dayKey });
    }

    candidates.sort((a, b) => a.dayKey.localeCompare(b.dayKey) || a.id.localeCompare(b.id));
    const selected = candidates.slice(0, deleteCap);

    let deleted = 0;
    let failed = 0;
    if (!dryRun) {
      for (const candidate of selected) {
        try {
          const removed = await store.delete(collection, candidate.id);
          if (removed) deleted += 1;
          else failed += 1;
        } catch {
          failed += 1;
        }
      }
    }

    results.push({
      collection,
      scanned: scannedDocs.length,
      scanCap,
      candidates: candidates.length,
      selected: selected.length,
      deleted,
      failed,
      skipped,
      truncated,
      order,
      oldestDayKey: selected.length > 0 ? selected[0].dayKey : null,
      newestDayKey: selected.length > 0 ? selected[selected.length - 1].dayKey : null,
      error,
    });
  }

  const sum = (pick: (row: StatsPruneCollectionResult) => number) =>
    results.reduce((total, row) => total + (row.error ? 0 : pick(row)), 0);

  return {
    available: results.every((row) => row.error === null),
    dryRun,
    retentionDays,
    cutoffDayKey,
    today,
    scanCap,
    deleteCap,
    collections: results,
    candidates: sum((row) => row.candidates),
    selected: sum((row) => row.selected),
    deleted: sum((row) => row.deleted),
    failed: sum((row) => row.failed),
    // 삭제 상한에 걸렸거나 스캔 상한 밖 문서가 남아 있으면 "더 있음".
    more: results.some((row) => !row.error && (row.candidates > row.selected || row.truncated)),
    note: STATS_RETENTION_NOTE,
  };
}
