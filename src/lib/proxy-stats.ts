/**
 * 프록시 호출 **일별 요약 영속화** (백로그 #23).
 *
 * 왜 필요한가
 *  - 지금 프록시 호출의 기록은 두 곳뿐이다. ① 프로세스 메모리 감사 체인(최근 300건, 인스턴스마다 따로)
 *    ② 보안 이벤트만 담는 `auditTrail`(슬롯·세션). 그래서 "오늘 몇 번 호출됐고 몇 번 실패했나"를
 *    인스턴스가 바뀐 뒤에는 알 수 없다. Vercel 서버리스에서는 인스턴스가 자주 바뀐다.
 *  - 그래서 호출 결과를 **테넌트 라벨 × 날짜(UTC)** 문서 1건(`proxyStatsDaily/{t_…}_{YYYY-MM-DD}`)에
 *    카운터로 모은다. 인스턴스가 여러 개여도 같은 문서에 원자적으로 더해져 합계가 맞는다.
 *
 * 무료 한도 보호 (핵심)
 *  - 호출마다 쓰지 않는다. 이 인스턴스의 메모리 버퍼에 모아 두었다가 **8건이 모이거나 60초가 지나면**
 *    한 번만 쓴다(그 1회가 그때까지의 델타를 모두 담는다). 쓰기 상한은 프로세스당 시간당 240회.
 *  - 첫 호출은 바로 쓴다 — 인스턴스가 곧바로 얼어붙는 서버리스에서 1건도 남기지 못하는 것보다
 *    한 번 쓰는 편이 낫다. 그래서 **호출이 아주 드물고 매번 새 인스턴스가 뜨는 환경에서는
 *    호출당 1쓰기**가 될 수 있다. 호출량이 큰 배포에서는 `BYOK_PROXY_STATS=0` 으로 끌 수 있다.
 *  - 쓰기 실패는 조용히 넘기지 않고 버퍼를 유지해 다음 호출에서 다시 시도한다(델타 손실 없음).
 *    실패해도 프록시 응답은 그대로 나간다.
 *
 * 안전 원칙
 *  - 저장 필드는 **허용 목록**뿐이다. uid·이메일·키·본문·경로·쿼리는 저장하지 않는다.
 *    테넌트는 이미 해시된 라벨(`t_…`), 마지막 오류는 업스트림 상태 코드 수준의 짧은 코드다.
 *  - 읽기는 테넌트를 지정하면 날짜 문서를 **정확히 그 수만큼** 읽고(최근 N일), 관리자 전체 뷰만
 *    컬렉션을 상한(60건)까지 훑는다. 결과는 인스턴스에 30초 담아 새로고침이 읽기를 파먹지 않게 한다.
 *  - 읽기 실패는 던지지 않고 `available: false` 로 알린다(화면이 깨지지 않게).
 */
import { isAuditActorLabel } from "./audit";
import { getDocStore, type DocStore } from "./doc-store";
import type { ProxyResult } from "./types";

export const PROXY_STATS = "proxyStatsDaily";
/** 한 번에 볼 수 있는 최대 일수(보관 기간 기본값 30일과 같다). */
export const PROXY_STATS_MAX_DAYS = 30;
/** 버퍼가 이만큼 쌓이면 쓴다(그 1회가 델타 전부를 담는다). */
export const PROXY_STATS_FLUSH_EVENTS = 8;
/** 마지막 쓰기 뒤 이만큼 지나면 다음 호출에서 쓴다. */
export const PROXY_STATS_FLUSH_INTERVAL_MS = 60_000;
/** 프로세스(인스턴스)당 시간당 최대 쓰기 수. */
export const PROXY_STATS_MAX_WRITES_PER_HOUR = 240;
export const PROXY_STATS_WINDOW_MS = 60 * 60 * 1000;
/** 이 인스턴스가 동시에 들고 있는 테넌트×날짜 버킷 수 상한. */
export const PROXY_STATS_MAX_BUCKETS = 8;
/** 버킷 하나가 담아 두는 최대 이벤트 수(넘으면 버린다 — 메모리 보호). */
export const PROXY_STATS_MAX_PENDING = 400;
/** 관리자 전체 뷰의 문서 읽기 상한. */
export const PROXY_STATS_READ_CAP = 60;
/** 조회 결과의 인스턴스 캐시 수명. */
export const PROXY_STATS_TTL_MS = 30_000;

export const PROXY_STATS_NOTE =
  `호출 결과를 테넌트×날짜 문서에 ${PROXY_STATS_FLUSH_EVENTS}건 또는 ${PROXY_STATS_FLUSH_INTERVAL_MS / 1000}초마다 ` +
  `한 번씩 모아 씁니다(프로세스당 시간당 ${PROXY_STATS_MAX_WRITES_PER_HOUR}회 상한). ` +
  "uid·이메일·키·본문·요청 경로는 저장하지 않고, 테넌트 라벨과 건수·지연·마지막 오류 코드만 남깁니다.";

/** 응답하지 못한 요청을 "차단"으로 셀 코드(설정·가드에서 막힌 경우). */
const BLOCKED_CODES = new Set([
  "unknown_provider",
  "ssrf_blocked",
  "method_not_allowed",
  "body_too_large",
  "no_available_slot",
]);

export type ProxyOutcomeKind = "success" | "failed" | "blocked";

/** 기록 1건(호출 1회). 저장 전 메모리에서만 쓰는 값이다. */
export interface ProxyOutcome {
  /** 테넌트 라벨(`t_…`) — uid 원문이 아니다. */
  tenant: string;
  dayKey: string;
  kind: ProxyOutcomeKind;
  /** 실제로 시도한 슬롯 수(트레이스 길이). */
  attempts: number;
  /** 실패해서 다음 후보로 넘어간 횟수. */
  fallbacks: number;
  latencyMs: number;
  /** 마지막 오류 코드(예: `all_slots_failed`, `ssrf_blocked`). 본문·키 없음. */
  code: string | null;
  providerId: string | null;
}

/** UTC 날짜 키 — `sharing.ts` 의 일별 집계와 같은 기준을 쓴다. */
export function proxyStatsDayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** 문서 ID. 테넌트 라벨은 그 자체가 해시라 ID 로 써도 원문이 드러나지 않는다. */
export function proxyStatsDocId(tenant: string, dayKey: string): string {
  return `${tenant}_${dayKey}`;
}

/** 최근 N일의 날짜 키(오늘부터 과거로). */
export function recentProxyStatsDayKeys(now: number, days: number): string[] {
  const safeDays = Math.max(1, Math.min(PROXY_STATS_MAX_DAYS, Math.round(days) || 1));
  const base = new Date(now);
  const keys: string[] = [];
  for (let index = 0; index < safeDays; index += 1) {
    const day = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() - index));
    keys.push(day.toISOString().slice(0, 10));
  }
  return keys;
}

/**
 * 프록시 결과 1건을 요약으로 바꾼다. **순수 함수** — 저장소를 건드리지 않는다.
 * 성공/실패/차단 구분과 시도·폴백 수는 응답의 트레이스에서 그대로 센다.
 */
export function summarizeProxyResult(result: ProxyResult, tenant: string, now: number): ProxyOutcome {
  const trace = Array.isArray(result.trace) ? result.trace : [];
  const code = typeof result.error?.code === "string" ? result.error.code : null;
  const kind: ProxyOutcomeKind = result.ok ? "success" : code && BLOCKED_CODES.has(code) ? "blocked" : "failed";
  return {
    tenant,
    dayKey: proxyStatsDayKey(now),
    kind,
    attempts: trace.length,
    fallbacks: trace.filter((step) => typeof step.status === "number" && step.status >= 400).length,
    latencyMs: Number.isFinite(result.latencyMs) ? Math.max(0, Math.round(result.latencyMs)) : 0,
    code,
    providerId: result.providerId ?? null,
  };
}

/** 예외로 끝난 호출(런타임 오류)의 요약. */
export function summarizeProxyException(
  tenant: string,
  providerId: string | null,
  latencyMs: number,
  now: number,
): ProxyOutcome {
  return {
    tenant,
    dayKey: proxyStatsDayKey(now),
    kind: "failed",
    attempts: 0,
    fallbacks: 0,
    latencyMs: Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs)) : 0,
    code: "internal_error",
    providerId,
  };
}

export type ProxyStatsWriteReason =
  | "flushed"
  | "buffered"
  | "deferred"
  | "dropped"
  | "invalid_tenant"
  | "store_error";

export interface ProxyStatsWriteVerdict {
  written: boolean;
  reason: ProxyStatsWriteReason;
}

export interface ProxyStatsRecorderState {
  /** 아직 쓰지 않은 이벤트 수(버퍼 전체). */
  pendingEvents: number;
  /** 지금 들고 있는 버킷 수. */
  buckets: number;
  /** 성공한 쓰기 수. */
  flushes: number;
  /** 시간당 상한·버퍼 상한으로 쓰지 못한 횟수. */
  deferred: number;
  /** 버킷/이벤트 상한을 넘어 버린 이벤트 수. */
  dropped: number;
  lastError: string | null;
  lastFlushAt: number;
}

interface Bucket {
  tenant: string;
  dayKey: string;
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  attempts: number;
  fallbacks: number;
  latencyMsTotal: number;
  latencyMsMax: number;
  lastLatencyMs: number;
  lastCode: string | null;
  lastProvider: string | null;
  events: number;
  lastFlushAt: number;
  lastActivityAt: number;
}

function emptyBucket(tenant: string, dayKey: string, now: number): Bucket {
  return {
    tenant,
    dayKey,
    calls: 0,
    success: 0,
    failed: 0,
    blocked: 0,
    attempts: 0,
    fallbacks: 0,
    latencyMsTotal: 0,
    latencyMsMax: 0,
    lastLatencyMs: 0,
    lastCode: null,
    lastProvider: null,
    events: 0,
    // 0 이면 첫 호출이 바로 쓰인다(서버리스에서 1건도 남기지 못하는 것보다 낫다).
    lastFlushAt: 0,
    lastActivityAt: now,
  };
}

export interface ProxyStatsRecorderOptions {
  /** 저장소. 없으면 flush 시점의 `getDocStore()`(테스트에서 교체 가능). */
  store?: DocStore;
  now?: () => number;
  /** 쓰기 실패 관측(로그·테스트). 던지지 않는다. */
  onError?: (error: unknown) => void;
  /** 시간당 쓰기 상한 변경(테스트). */
  maxWritesPerHour?: number;
}

/**
 * 프록시 결과를 메모리에 모았다가 제한된 횟수로 저장하는 기록기.
 * `record()` 는 **던지지 않는다** — 프록시 응답이 통계 때문에 깨지면 안 된다.
 */
export class ProxyStatsRecorder {
  private readonly buckets = new Map<string, Bucket>();
  private readonly store: DocStore | null;
  private readonly now: () => number;
  private readonly onError: ((error: unknown) => void) | null;
  private readonly maxWritesPerHour: number;
  private windowStart = 0;
  private windowWrites = 0;
  private state: ProxyStatsRecorderState = {
    pendingEvents: 0,
    buckets: 0,
    flushes: 0,
    deferred: 0,
    dropped: 0,
    lastError: null,
    lastFlushAt: 0,
  };

  constructor(options: ProxyStatsRecorderOptions = {}) {
    this.store = options.store ?? null;
    this.now = options.now ?? Date.now;
    this.onError = options.onError ?? null;
    this.maxWritesPerHour = Math.max(1, options.maxWritesPerHour ?? PROXY_STATS_MAX_WRITES_PER_HOUR);
  }

  /** 이 인스턴스의 버퍼·쓰기 상태(관측용). */
  peek(): ProxyStatsRecorderState {
    return { ...this.state, buckets: this.buckets.size, pendingEvents: this.pendingEvents() };
  }

  private pendingEvents(): number {
    let total = 0;
    for (const bucket of this.buckets.values()) total += bucket.events;
    return total;
  }

  private takeWriteSlot(now: number): boolean {
    if (now < this.windowStart || now - this.windowStart >= PROXY_STATS_WINDOW_MS) {
      this.windowStart = now;
      this.windowWrites = 0;
    }
    if (this.windowWrites >= this.maxWritesPerHour) return false;
    this.windowWrites += 1;
    return true;
  }

  /** 결과 1건을 버퍼에 넣고, 규칙에 걸리면 그 자리에서 저장한다. */
  async record(outcome: ProxyOutcome, nowInput?: number): Promise<ProxyStatsWriteVerdict> {
    const now = nowInput ?? this.now();
    if (!isAuditActorLabel(outcome.tenant)) {
      this.state.dropped += 1;
      return { written: false, reason: "invalid_tenant" };
    }

    const key = `${outcome.tenant}|${outcome.dayKey}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      // 이미 다 내보낸 버킷은 자리만 차지한다 — 먼저 치운다(버킷은 남겨 lastFlushAt 을 기억한다).
      for (const [bucketKey, candidate] of this.buckets) {
        if (candidate.events === 0) this.buckets.delete(bucketKey);
      }
      if (this.buckets.size >= PROXY_STATS_MAX_BUCKETS) {
        // 가장 오래 손대지 않은 버킷을 먼저 내보내 자리를 만든다.
        const stalest = [...this.buckets.values()].sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
        if (stalest) await this.flushBucket(stalest, now);
        if (this.buckets.size >= PROXY_STATS_MAX_BUCKETS) {
          this.state.dropped += 1;
          return { written: false, reason: "dropped" };
        }
      }
      bucket = emptyBucket(outcome.tenant, outcome.dayKey, now);
      this.buckets.set(key, bucket);
    }

    if (bucket.events >= PROXY_STATS_MAX_PENDING) {
      this.state.dropped += 1;
      return { written: false, reason: "dropped" };
    }

    bucket.calls += 1;
    if (outcome.kind === "success") bucket.success += 1;
    else if (outcome.kind === "blocked") bucket.blocked += 1;
    else bucket.failed += 1;
    bucket.attempts += Math.max(0, Math.round(outcome.attempts) || 0);
    bucket.fallbacks += Math.max(0, Math.round(outcome.fallbacks) || 0);
    const latency = Number.isFinite(outcome.latencyMs) ? Math.max(0, Math.round(outcome.latencyMs)) : 0;
    bucket.latencyMsTotal += latency;
    bucket.latencyMsMax = Math.max(bucket.latencyMsMax, latency);
    bucket.lastLatencyMs = latency;
    bucket.lastCode = outcome.code;
    bucket.lastProvider = outcome.providerId;
    bucket.events += 1;
    bucket.lastActivityAt = now;

    const due =
      bucket.events >= PROXY_STATS_FLUSH_EVENTS || now - bucket.lastFlushAt >= PROXY_STATS_FLUSH_INTERVAL_MS;
    if (!due) return { written: false, reason: "buffered" };
    return this.flushBucket(bucket, now);
  }

  /** 버퍼에 남은 모든 버킷을 지금 쓰려고 시도한다(테스트·종료 시). */
  async flushAll(nowInput?: number): Promise<void> {
    const now = nowInput ?? this.now();
    for (const bucket of [...this.buckets.values()]) {
      if (bucket.events > 0) await this.flushBucket(bucket, now);
    }
  }

  /** 버킷 하나를 문서에 더한다. 성공해야 버퍼에서 델타를 뺀다(실패 시 다음에 재시도). */
  private async flushBucket(bucket: Bucket, now: number): Promise<ProxyStatsWriteVerdict> {
    if (bucket.events === 0) return { written: false, reason: "buffered" };
    if (!this.takeWriteSlot(now)) {
      this.state.deferred += 1;
      return { written: false, reason: "deferred" };
    }

    const delta = {
      calls: bucket.calls,
      success: bucket.success,
      failed: bucket.failed,
      blocked: bucket.blocked,
      attempts: bucket.attempts,
      fallbacks: bucket.fallbacks,
      latencyMsTotal: bucket.latencyMsTotal,
      latencyMsMax: bucket.latencyMsMax,
      lastLatencyMs: bucket.lastLatencyMs,
      lastCode: bucket.lastCode,
      lastProvider: bucket.lastProvider,
      events: bucket.events,
    };

    try {
      const store = this.store ?? getDocStore();
      await store.atomicIncrement(PROXY_STATS, proxyStatsDocId(bucket.tenant, bucket.dayKey), (current) => ({
        commit: true,
        increment: {
          calls: delta.calls,
          success: delta.success,
          failed: delta.failed,
          blocked: delta.blocked,
          attempts: delta.attempts,
          fallbacks: delta.fallbacks,
          latencyMsTotal: delta.latencyMsTotal,
        },
        set: {
          tenant: bucket.tenant,
          dayKey: bucket.dayKey,
          updatedAt: now,
          // 최대 지연은 문서의 기존 값과 비교해 **줄어들지 않게** 쓴다(여러 인스턴스가 겹쳐도 안전).
          maxLatencyMs: Math.max(readNumber(current?.maxLatencyMs), delta.latencyMsMax),
          lastLatencyMs: delta.lastLatencyMs,
          lastCode: delta.lastCode ?? readText(current?.lastCode),
          lastProvider: delta.lastProvider ?? readText(current?.lastProvider),
        },
      }));

      bucket.calls -= delta.calls;
      bucket.success -= delta.success;
      bucket.failed -= delta.failed;
      bucket.blocked -= delta.blocked;
      bucket.attempts -= delta.attempts;
      bucket.fallbacks -= delta.fallbacks;
      bucket.latencyMsTotal -= delta.latencyMsTotal;
      bucket.latencyMsMax = 0;
      bucket.events -= delta.events;
      bucket.lastFlushAt = now;
      this.state.flushes += 1;
      this.state.lastFlushAt = now;
      this.state.lastError = null;
      // 버킷은 지우지 않는다 — `lastFlushAt` 을 기억해야 다음 호출이 바로 쓰기를 반복하지 않는다.
      // (다 내보낸(events 0) 버킷은 새 버킷을 만들 때 정리된다.)
      return { written: true, reason: "flushed" };
    } catch (error) {
      this.state.lastError = error instanceof Error ? error.message.slice(0, 200) : "store_error";
      try {
        this.onError?.(error);
      } catch {
        // 관측 훅의 오류도 삼킨다.
      }
      return { written: false, reason: "store_error" };
    }
  }
}

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

let sharedRecorder: ProxyStatsRecorder | null = null;

/** 프로세스 공용 기록기 — 요청 사이에 버퍼가 이어진다. */
export function getProxyStatsRecorder(): ProxyStatsRecorder {
  if (!sharedRecorder) sharedRecorder = new ProxyStatsRecorder();
  return sharedRecorder;
}

/** 통계 기록은 기본 켜짐, `BYOK_PROXY_STATS=0` 이면 끈다(호출량이 큰 배포용). */
export function proxyStatsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BYOK_PROXY_STATS?.trim() !== "0";
}

/**
 * 프록시 결과를 요약해 기록한다. **던지지 않는다** — 호출 경로가 통계 때문에 실패하면 안 된다.
 * 반환값은 관측용(테스트)이며 라우트 응답에는 쓰지 않아도 된다.
 */
export async function recordProxyOutcome(
  result: ProxyResult,
  tenant: string,
  options: { now?: number; recorder?: ProxyStatsRecorder } = {},
): Promise<ProxyStatsWriteVerdict | null> {
  try {
    const now = options.now ?? Date.now();
    const recorder = options.recorder ?? getProxyStatsRecorder();
    return await recorder.record(summarizeProxyResult(result, tenant, now), now);
  } catch {
    return null;
  }
}

/* ───────────────────────────── 조회 ───────────────────────────── */

export interface ProxyStatsRow {
  tenant: string;
  dayKey: string;
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  attempts: number;
  fallbacks: number;
  /** 호출 1회 평균 지연(ms). */
  latencyMsAvg: number;
  latencyMsMax: number;
  lastLatencyMs: number;
  lastCode: string | null;
  lastProvider: string | null;
  updatedAt: number;
}

export interface ProxyStatsTenantSummary {
  tenant: string;
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  /** 이 기간에 기록이 있는 날짜 수. */
  days: number;
  updatedAt: number;
}

export interface ProxyStatsTotals {
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  attempts: number;
  fallbacks: number;
}

/** 요약 패널의 배지용 비율(0~100, 소수 1자리). 계산할 수 없으면 null. */
export interface ProxyStatsRates {
  /** 성공률 = 성공 / 호출. */
  successRate: number | null;
  /** 폴백률 = 다음 후보로 넘어간 시도 / 시도(슬롯 시도 수). */
  fallbackRate: number | null;
  /** 차단률 = 가드에서 막힌 요청 / 호출. */
  blockRate: number | null;
}

function percent(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1000) / 10;
}

/**
 * 합계에서 성공률·폴백률·차단률을 계산한다. **순수 함수**.
 * 폴백률의 분모는 호출 수가 아니라 **시도(attempts)** 다 — 한 호출이 여러 슬롯을 시도할 수 있기 때문이다.
 */
export function proxyStatsRates(totals: ProxyStatsTotals): ProxyStatsRates {
  return {
    successRate: percent(totals.success, totals.calls),
    fallbackRate: percent(totals.fallbacks, totals.attempts),
    blockRate: percent(totals.blocked, totals.calls),
  };
}

export interface ProxyStatsView {
  available: boolean;
  scope: "all" | "self" | "tenant";
  /** 단일 테넌트 조회일 때 그 라벨(전체 조회면 null). */
  tenant: string | null;
  /** 날짜 내림차순(전체 조회는 테넌트 → 날짜). */
  rows: ProxyStatsRow[];
  /** 전체 조회일 때 테넌트별 합계. 단일 조회면 null. */
  tenants: ProxyStatsTenantSummary[] | null;
  totals: ProxyStatsTotals;
  days: number;
  /** 실제로 읽은 문서 수(읽기 비용). */
  scanned: number;
  truncated: boolean;
  readCap: number;
  cached: boolean;
  ageMs: number;
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** 저장된 문서 1건 → 행. 형식이 어긋나면 null(그 행만 버린다). */
export function parseProxyStatsDoc(data: Record<string, unknown> | null): ProxyStatsRow | null {
  if (!data) return null;
  const tenant = isAuditActorLabel(data.tenant) ? data.tenant : null;
  const dayKey = typeof data.dayKey === "string" && DAY_PATTERN.test(data.dayKey) ? data.dayKey : null;
  if (!tenant || !dayKey) return null;
  const calls = readNumber(data.calls);
  return {
    tenant,
    dayKey,
    calls,
    success: readNumber(data.success),
    failed: readNumber(data.failed),
    blocked: readNumber(data.blocked),
    attempts: readNumber(data.attempts),
    fallbacks: readNumber(data.fallbacks),
    latencyMsAvg: calls > 0 ? Math.round(readNumber(data.latencyMsTotal) / calls) : 0,
    latencyMsMax: readNumber(data.maxLatencyMs),
    lastLatencyMs: readNumber(data.lastLatencyMs),
    lastCode: readText(data.lastCode),
    lastProvider: readText(data.lastProvider),
    updatedAt: readNumber(data.updatedAt),
  };
}

function emptyTotals(): ProxyStatsTotals {
  return { calls: 0, success: 0, failed: 0, blocked: 0, attempts: 0, fallbacks: 0 };
}

function addTotals(totals: ProxyStatsTotals, row: ProxyStatsRow): void {
  totals.calls += row.calls;
  totals.success += row.success;
  totals.failed += row.failed;
  totals.blocked += row.blocked;
  totals.attempts += row.attempts;
  totals.fallbacks += row.fallbacks;
}

export interface ProxyStatsQuery {
  store?: DocStore;
  now?: number;
  /** 단일 테넌트 조회(라벨). */
  tenant?: string | null;
  /** 관리자 전체 조회. true 면 tenant 는 무시된다. */
  all?: boolean;
  days?: number;
  ttlMs?: number;
  fresh?: boolean;
  /** 전체 조회의 문서 읽기 상한(기본 60, 최대 200). */
  maxDocs?: number;
}

interface StatsCacheEntry {
  store: DocStore;
  at: number;
  view: Omit<ProxyStatsView, "cached" | "ageMs">;
}

const statsCache = new Map<string, StatsCacheEntry>();

/** 조회 캐시를 비운다(테스트·운영 점검). */
export function invalidateProxyStatsCache(): void {
  statsCache.clear();
}

/** 테스트용: 공용 기록기와 캐시를 모두 초기화한다. */
export function resetProxyStatsForTests(): void {
  sharedRecorder = null;
  statsCache.clear();
}

/**
 * 프록시 요약을 읽는다. **던지지 않는다.**
 *  - 단일 테넌트: 최근 N일 문서를 **그 수만큼만** `get` 한다(정확·저렴).
 *  - 전체(관리자): 컬렉션을 상한까지 훑어 테넌트별로 묶는다(상한 초과 시 `truncated`).
 */
export async function readProxyStats(query: ProxyStatsQuery = {}): Promise<ProxyStatsView> {
  const store = query.store ?? getDocStore();
  const now = query.now ?? Date.now();
  const days = Math.max(1, Math.min(PROXY_STATS_MAX_DAYS, Math.round(query.days ?? PROXY_STATS_MAX_DAYS) || 1));
  const ttlMs = query.ttlMs ?? PROXY_STATS_TTL_MS;
  const all = query.all === true;
  const tenant = !all && typeof query.tenant === "string" && isAuditActorLabel(query.tenant) ? query.tenant : null;
  const scope: ProxyStatsView["scope"] = all ? "all" : tenant ? "tenant" : "self";
  const cacheKey = `${all ? "*" : tenant ?? "-"}|${days}`;

  const hit = statsCache.get(cacheKey);
  if (!query.fresh && hit && hit.store === store) {
    const ageMs = Math.max(0, now - hit.at);
    if (ageMs < ttlMs) return { ...hit.view, cached: true, ageMs };
  }

  const empty: ProxyStatsView = {
    available: false,
    scope,
    tenant: all ? null : tenant,
    rows: [],
    tenants: null,
    totals: emptyTotals(),
    days,
    scanned: 0,
    truncated: false,
    readCap: all ? Math.max(1, Math.min(200, Math.round(query.maxDocs ?? PROXY_STATS_READ_CAP))) : days,
    cached: false,
    ageMs: 0,
  };

  try {
    const dayKeys = recentProxyStatsDayKeys(now, days);
    if (all) {
      const readCap = Math.max(1, Math.min(200, Math.round(query.maxDocs ?? PROXY_STATS_READ_CAP)));
      const docs = await store.list(PROXY_STATS, readCap + 1);
      const allowed = new Set(dayKeys);
      const rows = docs
        .map((doc) => parseProxyStatsDoc(doc.data))
        .filter((row): row is ProxyStatsRow => row !== null && allowed.has(row.dayKey))
        .sort((a, b) => b.dayKey.localeCompare(a.dayKey) || a.tenant.localeCompare(b.tenant));
      const byTenant = new Map<string, ProxyStatsTenantSummary>();
      for (const row of rows) {
        const found = byTenant.get(row.tenant);
        if (found) {
          found.calls += row.calls;
          found.success += row.success;
          found.failed += row.failed;
          found.blocked += row.blocked;
          found.days += 1;
          found.updatedAt = Math.max(found.updatedAt, row.updatedAt);
        } else {
          byTenant.set(row.tenant, {
            tenant: row.tenant,
            calls: row.calls,
            success: row.success,
            failed: row.failed,
            blocked: row.blocked,
            days: 1,
            updatedAt: row.updatedAt,
          });
        }
      }
      const totals = emptyTotals();
      for (const row of rows) addTotals(totals, row);
      const view: Omit<ProxyStatsView, "cached" | "ageMs"> = {
        available: true,
        scope,
        tenant: null,
        rows,
        tenants: [...byTenant.values()].sort((a, b) => b.calls - a.calls || a.tenant.localeCompare(b.tenant)),
        totals,
        days,
        scanned: docs.length,
        truncated: docs.length > readCap,
        readCap,
      };
      statsCache.set(cacheKey, { store, at: now, view });
      return { ...view, cached: false, ageMs: 0 };
    }

    if (!tenant) return empty;
    // 날짜 문서는 ID 가 정해져 있으니 최근 N일만 정확히 읽는다(읽기 N회, 상한 없음).
    const docs = await Promise.all(dayKeys.map((dayKey) => store.get(PROXY_STATS, proxyStatsDocId(tenant, dayKey))));
    const rows = docs
      .map((data) => parseProxyStatsDoc(data))
      .filter((row): row is ProxyStatsRow => row !== null)
      .sort((a, b) => b.dayKey.localeCompare(a.dayKey));
    const totals = emptyTotals();
    for (const row of rows) addTotals(totals, row);
    const view: Omit<ProxyStatsView, "cached" | "ageMs"> = {
      available: true,
      scope,
      tenant,
      rows,
      tenants: null,
      totals,
      days,
      scanned: dayKeys.length,
      truncated: false,
      readCap: days,
    };
    statsCache.set(cacheKey, { store, at: now, view });
    return { ...view, cached: false, ageMs: 0 };
  } catch {
    return empty;
  }
}
