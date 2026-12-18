/**
 * 공유 호출(`/api/v1/share/{code}`)의 **키 소유자 관점** 일별 요약 (백로그 #24 · #25).
 *
 * 왜 필요한가
 *  - v0.2.13 은 프록시 결과를 **실행자(호출자) 테넌트** 기준(`proxyStatsDaily`)으로만 남겼다.
 *    그래서 키를 빌려준 소유자는 "내 공유 키가 오늘 몇 번, 몇 명에게 쓰였는지"를 볼 수 없었다.
 *    (`shareUsageDaily` 는 한도 판정용 초대별 호출 수라 테넌트 관점 요약이 아니다.)
 *  - 그래서 공유 호출만 따로 **소유자 라벨 × 날짜** 문서(`proxyShareStatsDaily/{t_…}_{YYYY-MM-DD}`)에 모은다.
 *    실행자 통계와 컬렉션을 나눠 두어 관리자 전체 합계(`proxyStatsDaily`)가 두 번 세지 않는다.
 *
 * 쓰기 — v0.2.15부터 **버퍼링**(v0.2.14는 호출당 1쓰기를 응답 전에 기다려 100~300ms 지연이 있었다)
 *  - 실행자 통계(`proxy-stats.ts`)와 **같은 안전 규칙**을 쓴다: 이 인스턴스 메모리에 모아
 *    **8건이 모이거나 60초가 지나면 1쓰기**(그 1회가 델타 전부를 담는다), 첫 호출은 바로 쓴다
 *    (서버리스에서 1건도 남기지 못하는 것보다 낫다). 쓰기 상한은 프로세스당 시간 240회.
 *  - 버킷(소유자×날짜) **8개**, 버킷당 이벤트 **400건** 상한(넘으면 버림·`dropped` 계수).
 *  - 쓰기 실패는 델타를 버리지 않고 다음 쓰기에서 재시도하고, `maxLatencyMs` 는 문서의 기존 값과
 *    비교해 **줄지 않게** 쓴다. 호출자는 라벨(이미 해시)만 최대 50개까지 세고 넘으면 `callersCapped`.
 *  - `record()` 는 **던지지 않는다** — 통계 때문에 공유 호출 응답이 바뀌면 안 된다.
 *
 * 읽기
 *  - 단일 소유자: 문서 ID 가 정해져 있으므로 최근 N일을 **정확히 그 수만큼** 읽는다(읽기 N회).
 *  - 관리자 전체 뷰(`readShareProxyStatsAll`): 컬렉션을 상한(60건)까지 훑어 테넌트별로 묶고,
 *    상한을 넘으면 `truncated: true` 로 알린다. 컬렉션 안에 이미 날짜가 있는 문서만 쓰므로
 *    읽은 문서 수 = 대략 테넌트 수 × 기록일 수다.
 *  - 두 조회 모두 결과를 인스턴스에 30초 담아 둔다(`fresh=1` 우회). 읽기 실패는 `available: false`.
 */
import { isAuditActorLabel } from "./audit";
import { getDocStore, type DocStore } from "./doc-store";
import {
  PROXY_STATS_FLUSH_EVENTS,
  PROXY_STATS_FLUSH_INTERVAL_MS,
  PROXY_STATS_MAX_BUCKETS,
  PROXY_STATS_MAX_PENDING,
  PROXY_STATS_MAX_WRITES_PER_HOUR,
  PROXY_STATS_WINDOW_MS,
  proxyStatsDayKey,
  recentProxyStatsDayKeys,
  summarizeProxyResult,
} from "./proxy-stats";
import type { ProxyResult } from "./types";

export const PROXY_SHARE_STATS = "proxyShareStatsDaily";
/** 조회에서 한 번에 볼 수 있는 최대 일수(보관 기간 기본값 30일과 같다). */
export const PROXY_SHARE_STATS_MAX_DAYS = 30;
/** 문서 하나가 기억하는 호출자 라벨 상한(문서 크기 보호). */
export const PROXY_SHARE_STATS_CALLER_CAP = 50;
/** 조회 결과의 인스턴스 캐시 수명. */
export const PROXY_SHARE_STATS_TTL_MS = 30_000;
/** 관리자 전체 뷰의 문서 읽기 상한(Spark 무료 읽기 보호). */
export const PROXY_SHARE_STATS_ALL_READ_CAP = 60;
/** 버퍼가 이만큼 쌓이면 쓴다(실행자 통계와 같은 규칙). */
export const PROXY_SHARE_STATS_FLUSH_EVENTS = PROXY_STATS_FLUSH_EVENTS;
/** 마지막 쓰기 뒤 이만큼 지나면 다음 호출에서 쓴다. */
export const PROXY_SHARE_STATS_FLUSH_INTERVAL_MS = PROXY_STATS_FLUSH_INTERVAL_MS;
/** 프로세스(인스턴스)당 시간당 최대 쓰기 수. */
export const PROXY_SHARE_STATS_MAX_WRITES_PER_HOUR = PROXY_STATS_MAX_WRITES_PER_HOUR;
/** 이 인스턴스가 동시에 들고 있는 소유자×날짜 버킷 수 상한. */
export const PROXY_SHARE_STATS_MAX_BUCKETS = PROXY_STATS_MAX_BUCKETS;
/** 버킷 하나가 담아 두는 최대 이벤트 수. */
export const PROXY_SHARE_STATS_MAX_PENDING = PROXY_STATS_MAX_PENDING;

export const PROXY_SHARE_STATS_NOTE =
  "공유 호출은 키 소유자 테넌트 기준으로 따로 셉니다. 호출 결과는 " +
  `${PROXY_SHARE_STATS_FLUSH_EVENTS}건 또는 ${PROXY_SHARE_STATS_FLUSH_INTERVAL_MS / 1000}초마다 1쓰기로 묶고 ` +
  `(인스턴스당 시간 ${PROXY_SHARE_STATS_MAX_WRITES_PER_HOUR}회 상한), 실패하면 델타를 들고 다음에 다시 씁니다. ` +
  "uid·이메일·키·본문은 저장하지 않고 테넌트 라벨, 건수, 지연, 마지막 오류 코드, 호출자 라벨(최대 " +
  `${PROXY_SHARE_STATS_CALLER_CAP}개)만 남깁니다. 실행자 통계(proxyStatsDaily)와 합산하지 않습니다.`;

export const PROXY_SHARE_STATS_ALL_NOTE =
  `관리자 전체 뷰는 ${PROXY_SHARE_STATS} 컬렉션을 상한 ${PROXY_SHARE_STATS_ALL_READ_CAP}건까지만 읽어 ` +
  "소유 테넌트별로 요약합니다(넘으면 truncated). 최근 N일 문서만 세고, 결과는 " +
  `${PROXY_SHARE_STATS_TTL_MS / 1000}초 캐시합니다(fresh=1 우회). 호출자 수는 문서의 라벨 상한까지의 값입니다.`;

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
  truncated: boolean;
  readCap: number;
  cached: boolean;
  ageMs: number;
}

/** 관리자 전체 뷰의 소유 테넌트별 요약. */
export interface ShareStatsTenantSummary {
  tenant: string;
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  attempts: number;
  fallbacks: number;
  /** 이 기간에 공유 호출 기록이 있는 날짜 수. */
  days: number;
  /** 서로 다른 호출자 수(라벨 합집합, 문서 상한까지). */
  callers: number;
  callersCapped: boolean;
  latencyMsAvg: number;
  latencyMsMax: number;
  lastCode: string | null;
  lastProvider: string | null;
  updatedAt: number;
}

/** 관리자 전체 뷰의 일별 행 — 어느 소유 테넌트의 날짜인지 함께 담는다(표시 전용 · v0.2.18). */
export interface ShareStatsTenantDayRow extends ShareStatsRow {
  tenant: string;
}

export interface ShareStatsAllView {
  available: boolean;
  /** 소유 테넌트별 요약(호출 많은 순). */
  tenants: ShareStatsTenantSummary[];
  /**
   * 소유 테넌트별 날짜 행 — 이미 읽은 문서로 만든 값이라 추가 읽기가 없다(백로그 #33).
   * 관리자 전체 뷰에서 테넌트를 골라 추이(스파크라인)를 그릴 때 쓴다.
   * 테넌트 → 날짜 내림차순.
   */
  tenantRows: ShareStatsTenantDayRow[];
  /** 전체 합계. `callers` 는 기간 안 전체 호출자 라벨 합집합 수. */
  totals: ShareStatsTotals;
  days: number;
  /** 실제로 읽은 문서 수(읽기 비용). */
  scanned: number;
  truncated: boolean;
  readCap: number;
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

/* ───────────────────────────── 쓰기(버퍼링) ───────────────────────────── */

export type ShareStatsWriteReason =
  | "flushed"
  | "buffered"
  | "deferred"
  | "dropped"
  | "invalid_tenant"
  | "store_error";

export interface ShareStatsWriteVerdict {
  written: boolean;
  reason: ShareStatsWriteReason;
}

export interface ShareStatsRecorderState {
  /** 아직 쓰지 않은 이벤트 수(버퍼 전체). */
  pendingEvents: number;
  /** 지금 들고 있는 버킷 수. */
  buckets: number;
  /** 성공한 쓰기 수. */
  flushes: number;
  /** 시간당 상한으로 쓰지 못한 횟수. */
  deferred: number;
  /** 버킷/이벤트 상한을 넘어 버린 이벤트 수. */
  dropped: number;
  lastError: string | null;
  lastFlushAt: number;
}

interface ShareBucket {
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
  /** 이 버퍼가 처음 보는 호출자 라벨(문서에 이미 있는지는 flush 때 판단한다). */
  callers: Set<string>;
  callersCapped: boolean;
  /** flush 진행 중 표시 — 같은 버킷의 델타가 두 번 합산되지 않게 한다. */
  flushing: boolean;
}

function emptyShareBucket(tenant: string, dayKey: string, now: number): ShareBucket {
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
    callers: new Set<string>(),
    callersCapped: false,
    flushing: false,
  };
}

export interface ShareStatsRecorderOptions {
  /** 저장소. 없으면 flush 시점의 `getDocStore()`(테스트에서 교체 가능). */
  store?: DocStore;
  now?: () => number;
  /** 쓰기 실패 관측(로그·테스트). 던지지 않는다. */
  onError?: (error: unknown) => void;
  /** 시간당 쓰기 상한 변경(테스트). */
  maxWritesPerHour?: number;
}

export interface ShareStatsRecordInput {
  /** 키 소유자 테넌트 라벨. */
  ownerTenant: string;
  /** 공유 호출을 실행한 호출자 테넌트 라벨(없으면 호출자 수에 넣지 않는다). */
  callerTenant?: string | null;
  result: ProxyResult;
  store?: DocStore;
  recorder?: ShareStatsRecorder;
  now?: number;
}

/**
 * 공유 호출 결과를 메모리에 모았다가 제한된 횟수로 저장하는 기록기.
 * 실행자 통계 기록기(`ProxyStatsRecorder`)와 같은 규칙을 쓰되, 호출자 라벨 집합을 함께 들고 다닌다.
 */
export class ShareStatsRecorder {
  private readonly buckets = new Map<string, ShareBucket>();
  private readonly store: DocStore | null;
  private readonly now: () => number;
  private readonly onError: ((error: unknown) => void) | null;
  private readonly maxWritesPerHour: number;
  private windowStart = 0;
  private windowWrites = 0;
  private state: ShareStatsRecorderState = {
    pendingEvents: 0,
    buckets: 0,
    flushes: 0,
    deferred: 0,
    dropped: 0,
    lastError: null,
    lastFlushAt: 0,
  };

  constructor(options: ShareStatsRecorderOptions = {}) {
    this.store = options.store ?? null;
    this.now = options.now ?? Date.now;
    this.onError = options.onError ?? null;
    this.maxWritesPerHour = Math.max(1, options.maxWritesPerHour ?? PROXY_SHARE_STATS_MAX_WRITES_PER_HOUR);
  }

  /** 이 인스턴스의 버퍼·쓰기 상태(관측용). */
  peek(): ShareStatsRecorderState {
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

  /** 결과 1건을 버퍼에 넣고, 규칙에 걸리면 그 자리에서 저장한다. **던지지 않는다.** */
  async record(input: ShareStatsRecordInput, nowInput?: number): Promise<ShareStatsWriteVerdict> {
    const now = nowInput ?? input.now ?? this.now();
    const ownerTenant = input.ownerTenant;
    if (!isAuditActorLabel(ownerTenant)) {
      this.state.dropped += 1;
      return { written: false, reason: "invalid_tenant" };
    }
    const caller =
      typeof input.callerTenant === "string" && isAuditActorLabel(input.callerTenant) ? input.callerTenant : null;

    const dayKey = proxyStatsDayKey(now);
    const key = `${ownerTenant}|${dayKey}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      // 이미 다 내보낸 버킷은 자리만 차지한다 — 먼저 치운다(버킷은 남겨 lastFlushAt 을 기억한다).
      for (const [bucketKey, candidate] of this.buckets) {
        if (candidate.events === 0 && !candidate.flushing) this.buckets.delete(bucketKey);
      }
      if (this.buckets.size >= PROXY_SHARE_STATS_MAX_BUCKETS) {
        // 가장 오래 손대지 않은 버킷을 먼저 내보내 자리를 만든다.
        const stalest = [...this.buckets.values()].sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
        if (stalest) await this.flushBucket(stalest, now);
        if (this.buckets.size >= PROXY_SHARE_STATS_MAX_BUCKETS) {
          this.state.dropped += 1;
          return { written: false, reason: "dropped" };
        }
      }
      bucket = emptyShareBucket(ownerTenant, dayKey, now);
      this.buckets.set(key, bucket);
    }

    if (bucket.events >= PROXY_SHARE_STATS_MAX_PENDING) {
      this.state.dropped += 1;
      return { written: false, reason: "dropped" };
    }

    const summary = summarizeProxyResult(input.result, ownerTenant, now);
    bucket.calls += 1;
    if (summary.kind === "success") bucket.success += 1;
    else if (summary.kind === "blocked") bucket.blocked += 1;
    else bucket.failed += 1;
    bucket.attempts += Math.max(0, Math.round(summary.attempts) || 0);
    bucket.fallbacks += Math.max(0, Math.round(summary.fallbacks) || 0);
    const latency = Number.isFinite(summary.latencyMs) ? Math.max(0, Math.round(summary.latencyMs)) : 0;
    bucket.latencyMsTotal += latency;
    bucket.latencyMsMax = Math.max(bucket.latencyMsMax, latency);
    bucket.lastLatencyMs = latency;
    // 마지막 **오류 코드·provider** 는 성공 응답에 덮어쓰지 않는다(가장 최근 실패를 계속 보여 준다).
    if (summary.code) bucket.lastCode = summary.code;
    if (summary.providerId) bucket.lastProvider = summary.providerId;
    bucket.events += 1;
    bucket.lastActivityAt = now;

    if (caller) {
      if (bucket.callers.has(caller)) {
        // 이미 이 버퍼에서 센 호출자.
      } else if (bucket.callers.size < PROXY_SHARE_STATS_CALLER_CAP) {
        bucket.callers.add(caller);
      } else {
        bucket.callersCapped = true;
      }
    }

    const due =
      bucket.events >= PROXY_SHARE_STATS_FLUSH_EVENTS ||
      now - bucket.lastFlushAt >= PROXY_SHARE_STATS_FLUSH_INTERVAL_MS;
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
  private async flushBucket(bucket: ShareBucket, now: number): Promise<ShareStatsWriteVerdict> {
    if (bucket.events === 0) return { written: false, reason: "buffered" };
    if (bucket.flushing) return { written: false, reason: "buffered" };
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
      callers: [...bucket.callers],
      callersCapped: bucket.callersCapped,
      events: bucket.events,
    };

    bucket.flushing = true;
    try {
      const store = this.store ?? getDocStore();
      await store.atomicIncrement(PROXY_SHARE_STATS, shareStatsDocId(bucket.tenant, bucket.dayKey), (current) => {
        // 문서에 이미 있는 호출자 라벨과 합쳐 **새 라벨만** 센다(상한 50).
        const merged = readCallerKeys(current?.callerKeys);
        let capped = current?.callersCapped === true || delta.callersCapped;
        let added = 0;
        for (const caller of delta.callers) {
          if (merged.includes(caller)) continue;
          if (merged.length >= PROXY_SHARE_STATS_CALLER_CAP) {
            capped = true;
            break;
          }
          merged.push(caller);
          added += 1;
        }
        return {
          commit: true,
          increment: {
            calls: delta.calls,
            success: delta.success,
            failed: delta.failed,
            blocked: delta.blocked,
            attempts: delta.attempts,
            fallbacks: delta.fallbacks,
            latencyMsTotal: delta.latencyMsTotal,
            callers: added,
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
            callerKeys: merged,
            callersCapped: capped,
          },
        };
      });

      bucket.calls -= delta.calls;
      bucket.success -= delta.success;
      bucket.failed -= delta.failed;
      bucket.blocked -= delta.blocked;
      bucket.attempts -= delta.attempts;
      bucket.fallbacks -= delta.fallbacks;
      bucket.latencyMsTotal -= delta.latencyMsTotal;
      bucket.latencyMsMax = 0;
      bucket.events -= delta.events;
      bucket.callers.clear();
      bucket.callersCapped = false;
      bucket.lastFlushAt = now;
      bucket.flushing = false;
      this.state.flushes += 1;
      this.state.lastFlushAt = now;
      this.state.lastError = null;
      // 버킷은 지우지 않는다 — `lastFlushAt` 을 기억해야 다음 호출이 바로 쓰기를 반복하지 않는다.
      return { written: true, reason: "flushed" };
    } catch (error) {
      bucket.flushing = false;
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

let sharedShareRecorder: ShareStatsRecorder | null = null;
let storeRecorders = new WeakMap<DocStore, ShareStatsRecorder>();

/** 프로세스 공용 기록기 — 요청 사이에 버퍼가 이어진다. */
export function getShareStatsRecorder(): ShareStatsRecorder {
  if (!sharedShareRecorder) sharedShareRecorder = new ShareStatsRecorder();
  return sharedShareRecorder;
}

/** 저장소별 기록기(테스트·교체 저장소) — 같은 저장소 안에서 버퍼가 이어진다. */
function recorderForStore(store: DocStore): ShareStatsRecorder {
  let recorder = storeRecorders.get(store);
  if (!recorder) {
    recorder = new ShareStatsRecorder({ store });
    storeRecorders.set(store, recorder);
  }
  return recorder;
}

/** 프로세스 공용 기록기의 버퍼를 지금 비운다(점검·테스트). */
export async function flushShareStats(now?: number): Promise<void> {
  if (!sharedShareRecorder) return;
  await sharedShareRecorder.flushAll(now);
}

/**
 * 공유 호출 결과 1건을 소유자 관점 문서에 더한다(**버퍼링**). **던지지 않는다.**
 * 반환값은 반영 방식(테스트·관측용)이며 공유 호출 응답에는 쓰지 않는다.
 */
export async function recordShareProxyOutcome(input: ShareStatsRecordInput): Promise<ShareStatsWriteVerdict> {
  try {
    const recorder = input.recorder ?? (input.store ? recorderForStore(input.store) : getShareStatsRecorder());
    return await recorder.record(input);
  } catch {
    // 통계는 부가 정보다 — 공유 호출 응답을 바꾸지 않는다.
    return { written: false, reason: "store_error" };
  }
}

/* ───────────────────────────── 조회 ───────────────────────────── */

interface ShareStatsCacheEntry {
  store: DocStore;
  at: number;
  view: Omit<ShareStatsView, "cached" | "ageMs">;
}

interface ShareStatsAllCacheEntry {
  store: DocStore;
  at: number;
  view: Omit<ShareStatsAllView, "cached" | "ageMs">;
}

const shareStatsCache = new Map<string, ShareStatsCacheEntry>();
const shareStatsAllCache = new Map<string, ShareStatsAllCacheEntry>();

/** 조회 캐시를 비운다(테스트·운영 점검). */
export function invalidateShareStatsCache(): void {
  shareStatsCache.clear();
  shareStatsAllCache.clear();
}

/** 테스트용: 공용 기록기와 조회 캐시를 모두 초기화한다. */
export function resetShareStatsForTests(): void {
  sharedShareRecorder = null;
  storeRecorders = new WeakMap<DocStore, ShareStatsRecorder>();
  invalidateShareStatsCache();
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

export interface ShareStatsAllQuery {
  store?: DocStore;
  now?: number;
  days?: number;
  ttlMs?: number;
  fresh?: boolean;
  /** 문서 읽기 상한(기본 60, 최대 200). */
  maxDocs?: number;
}

function emptyShareTotals(): ShareStatsTotals {
  return { calls: 0, success: 0, failed: 0, blocked: 0, attempts: 0, fallbacks: 0, callers: 0, callersCapped: false };
}

function normalizeDays(days: number | undefined): number {
  return Math.max(1, Math.min(PROXY_SHARE_STATS_MAX_DAYS, Math.round(days ?? PROXY_SHARE_STATS_MAX_DAYS) || 1));
}

/**
 * 소유자 테넌트의 공유 호출 요약을 읽는다. **던지지 않는다.**
 * 최근 N일 문서를 정확히 N건 읽고, 30초 캐시로 반복 새로고침의 읽기를 줄인다.
 */
export async function readShareProxyStats(query: ShareStatsQuery): Promise<ShareStatsView> {
  const store = query.store ?? getDocStore();
  const now = query.now ?? Date.now();
  const days = normalizeDays(query.days);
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
    truncated: false,
    readCap: days,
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
      truncated: false,
      readCap: days,
    };
    shareStatsCache.set(cacheKey, { store, at: now, view });
    return { ...view, cached: false, ageMs: 0 };
  } catch {
    return empty;
  }
}

/**
 * 관리자 전체 뷰 — `proxyShareStatsDaily` 컬렉션을 상한까지 읽어 **소유 테넌트별로** 요약한다.
 * **던지지 않는다.** 상한을 넘으면 `truncated: true`.
 */
export async function readShareProxyStatsAll(query: ShareStatsAllQuery = {}): Promise<ShareStatsAllView> {
  const store = query.store ?? getDocStore();
  const now = query.now ?? Date.now();
  const days = normalizeDays(query.days);
  const ttlMs = query.ttlMs ?? PROXY_SHARE_STATS_TTL_MS;
  const readCap = Math.max(
    1,
    Math.min(200, Math.round(query.maxDocs ?? PROXY_SHARE_STATS_ALL_READ_CAP) || PROXY_SHARE_STATS_ALL_READ_CAP),
  );
  const cacheKey = `*|${days}|${readCap}`;

  const hit = shareStatsAllCache.get(cacheKey);
  if (!query.fresh && hit && hit.store === store) {
    const ageMs = Math.max(0, now - hit.at);
    if (ageMs < ttlMs) return { ...hit.view, cached: true, ageMs };
  }

  const empty: ShareStatsAllView = {
    available: false,
    tenants: [],
    tenantRows: [],
    totals: emptyShareTotals(),
    days,
    scanned: 0,
    truncated: false,
    readCap,
    cached: false,
    ageMs: 0,
  };

  try {
    const allowedDays = new Set(recentProxyStatsDayKeys(now, days));
    const docs = await store.list(PROXY_SHARE_STATS, readCap + 1);
    const perTenant = new Map<
      string,
      ShareStatsTenantSummary & { latencyMsTotal: number; callerSet: Set<string> }
    >();
    const tenantRows: ShareStatsTenantDayRow[] = [];
    const allCallers = new Set<string>();
    let capped = false;

    for (const doc of docs) {
      const data = doc.data;
      const tenant = isAuditActorLabel(data.tenant) ? data.tenant : null;
      const row = parseShareStatsDoc(data);
      if (!tenant || !row || !allowedDays.has(row.dayKey)) continue;
      const keys = readCallerKeys(data.callerKeys);
      const docCapped = data.callersCapped === true;
      tenantRows.push({ tenant, ...row });

      let summary = perTenant.get(tenant);
      if (!summary) {
        summary = {
          tenant,
          calls: 0,
          success: 0,
          failed: 0,
          blocked: 0,
          attempts: 0,
          fallbacks: 0,
          days: 0,
          callers: 0,
          callersCapped: false,
          latencyMsAvg: 0,
          latencyMsMax: 0,
          lastCode: null,
          lastProvider: null,
          updatedAt: 0,
          latencyMsTotal: 0,
          callerSet: new Set<string>(),
        };
        perTenant.set(tenant, summary);
      }
      summary.calls += row.calls;
      summary.success += row.success;
      summary.failed += row.failed;
      summary.blocked += row.blocked;
      summary.attempts += row.attempts;
      summary.fallbacks += row.fallbacks;
      summary.days += 1;
      summary.latencyMsTotal += readNumber(data.latencyMsTotal);
      summary.latencyMsMax = Math.max(summary.latencyMsMax, row.latencyMsMax);
      summary.updatedAt = Math.max(summary.updatedAt, row.updatedAt);
      if (row.lastCode) summary.lastCode = row.lastCode;
      if (row.lastProvider) summary.lastProvider = row.lastProvider;
      for (const key of keys) {
        summary.callerSet.add(key);
        allCallers.add(key);
      }
      if (docCapped) {
        summary.callersCapped = true;
        capped = true;
      }
    }

    const tenants: ShareStatsTenantSummary[] = [...perTenant.values()]
      .map((summary) => {
        const { latencyMsTotal, callerSet, ...rest } = summary;
        return {
          ...rest,
          callers: callerSet.size,
          latencyMsAvg: rest.calls > 0 ? Math.round(latencyMsTotal / rest.calls) : 0,
        };
      })
      .sort((a, b) => b.calls - a.calls || a.tenant.localeCompare(b.tenant));

    const totals = emptyShareTotals();
    for (const tenant of tenants) {
      totals.calls += tenant.calls;
      totals.success += tenant.success;
      totals.failed += tenant.failed;
      totals.blocked += tenant.blocked;
      totals.attempts += tenant.attempts;
      totals.fallbacks += tenant.fallbacks;
    }
    totals.callers = allCallers.size;
    totals.callersCapped = capped;

    tenantRows.sort((a, b) => a.tenant.localeCompare(b.tenant) || b.dayKey.localeCompare(a.dayKey));
    const view: Omit<ShareStatsAllView, "cached" | "ageMs"> = {
      available: true,
      tenants,
      tenantRows,
      totals,
      days,
      scanned: docs.length,
      truncated: docs.length > readCap,
      readCap,
    };
    shareStatsAllCache.set(cacheKey, { store, at: now, view });
    return { ...view, cached: false, ageMs: 0 };
  } catch {
    return empty;
  }
}
