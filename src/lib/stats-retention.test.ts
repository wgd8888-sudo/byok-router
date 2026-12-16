import { describe, expect, it } from "vitest";
import { MemoryDocStore, type DocRecord, type DocStore } from "@/src/lib/doc-store";
import { PROXY_SHARE_STATS } from "@/src/lib/proxy-share-stats";
import { PROXY_STATS, proxyStatsDocId } from "@/src/lib/proxy-stats";
import {
  STATS_RETENTION_DEFAULT_DAYS,
  STATS_RETENTION_DELETE_CAP,
  STATS_RETENTION_MAX_DAYS,
  STATS_RETENTION_MIN_DAYS,
  STATS_RETENTION_SCAN_CAP,
  isExpiredStatsDayKey,
  normalizeRetentionDays,
  parseStatsDocId,
  pruneStats,
  retentionCutoffDayKey,
  shiftDayKey,
} from "@/src/lib/stats-retention";

const TENANT = "t_0123456789ab";
const OTHER = "t_ba9876543210";
const NOW = Date.UTC(2026, 11, 16, 3, 0, 0); // 2026-12-16 12:00 KST
const TODAY = "2026-12-16";

function dayBefore(days: number): string {
  return shiftDayKey(TODAY, -days);
}

async function seed(
  store: MemoryDocStore,
  collection: string,
  tenant: string,
  dayKey: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const id = `${tenant}_${dayKey}`;
  await store.put(collection, id, { tenant, dayKey, calls: 1, ...extra });
  return id;
}

describe("보관 기간 정규화", () => {
  it("기본 30일, 7~90일로 클램프한다", () => {
    expect(STATS_RETENTION_DEFAULT_DAYS).toBe(30);
    expect(normalizeRetentionDays()).toBe(30);
    expect(normalizeRetentionDays(undefined)).toBe(30);
    expect(normalizeRetentionDays(null)).toBe(30);
    expect(normalizeRetentionDays("")).toBe(30);
    expect(normalizeRetentionDays("abc")).toBe(30);
    expect(normalizeRetentionDays(Number.NaN)).toBe(30);
    expect(normalizeRetentionDays(1)).toBe(STATS_RETENTION_MIN_DAYS);
    expect(normalizeRetentionDays(0)).toBe(STATS_RETENTION_MIN_DAYS);
    expect(normalizeRetentionDays(7)).toBe(7);
    expect(normalizeRetentionDays(45.6)).toBe(46);
    expect(normalizeRetentionDays(999)).toBe(STATS_RETENTION_MAX_DAYS);
    expect(normalizeRetentionDays("14")).toBe(14);
  });

  it("기준일은 보관 기간 안에 남는 가장 오래된 날짜다", () => {
    // 30일 보관 · 오늘 12-16 → 11-17 이 가장 오래된 보관 날짜.
    expect(retentionCutoffDayKey(30, NOW)).toBe("2026-11-17");
    expect(retentionCutoffDayKey(7, NOW)).toBe("2026-12-10");
    expect(retentionCutoffDayKey(1, NOW)).toBe(dayBefore(6)); // 1일은 7일로 클램프
    expect(retentionCutoffDayKey(90, NOW)).toBe(dayBefore(89));
  });

  it("날짜 비교는 문자열 비교로 하고 월·연 경계를 넘는다", () => {
    expect(shiftDayKey("2026-01-01", -1)).toBe("2025-12-31");
    expect(shiftDayKey("2026-03-01", -1)).toBe("2026-02-28");
    expect(isExpiredStatsDayKey("2026-11-16", "2026-11-17")).toBe(true);
    expect(isExpiredStatsDayKey("2026-11-17", "2026-11-17")).toBe(false);
    expect(isExpiredStatsDayKey("2026-12-16", "2026-11-17")).toBe(false);
    // 형식이 어긋나면 만료로 보지 않는다(지우지 않는 쪽으로 안전).
    expect(isExpiredStatsDayKey("2026-1-1", "2026-11-17")).toBe(false);
    expect(isExpiredStatsDayKey("nope", "nope")).toBe(false);
  });

  it("문서 ID 는 테넌트 라벨 + 날짜만 받는다", () => {
    expect(parseStatsDocId(proxyStatsDocId(TENANT, TODAY))).toEqual({ tenant: TENANT, dayKey: TODAY });
    expect(parseStatsDocId(`u_abc_${TODAY}`)).toBeNull();
    expect(parseStatsDocId(`${TENANT}_2026-12-16_extra`)).toBeNull();
    expect(parseStatsDocId(`${TENANT}_2026-13-40`)).toMatchObject({ dayKey: "2026-13-40" });
    expect(parseStatsDocId("")).toBeNull();
  });
});

describe("pruneStats", () => {
  it("보관 기간이 지난 문서만 지우고 최근 문서·다른 형식·다른 컬렉션은 그대로 둔다", async () => {
    const store = new MemoryDocStore();
    const expired = await seed(store, PROXY_STATS, TENANT, dayBefore(40));
    const boundary = await seed(store, PROXY_STATS, TENANT, dayBefore(29));
    const recent = await seed(store, PROXY_STATS, TENANT, TODAY);
    const malformed = "주제_아닌_문서";
    await store.put(PROXY_STATS, malformed, { note: "통계 문서가 아니다" });
    await store.put("otherCollection", "keep", { note: "다른 컬렉션" });

    const result = await pruneStats({ store, now: NOW });
    expect(result.available).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(result.retentionDays).toBe(30);
    expect(result.cutoffDayKey).toBe(dayBefore(29));
    expect(result.today).toBe(TODAY);
    expect(result.deleted).toBe(1);
    expect(result.candidates).toBe(1);

    expect(await store.get(PROXY_STATS, expired)).toBeNull();
    expect(await store.get(PROXY_STATS, boundary)).not.toBeNull();
    expect(await store.get(PROXY_STATS, recent)).not.toBeNull();
    expect(await store.get(PROXY_STATS, malformed)).not.toBeNull();
    expect(await store.get("otherCollection", "keep")).not.toBeNull();

    const statsRow = result.collections.find((row) => row.collection === PROXY_STATS);
    expect(statsRow).toMatchObject({ scanned: 4, candidates: 1, selected: 1, deleted: 1, skipped: 1, order: "dayKey" });
    // 두 컬렉션을 모두 본다(공유 통계 포함).
    expect(result.collections.map((row) => row.collection)).toEqual([PROXY_STATS, PROXY_SHARE_STATS]);
  });

  it("공유 통계(키 소유자) 문서도 같은 규칙으로 정리한다", async () => {
    const store = new MemoryDocStore();
    const expired = await seed(store, PROXY_SHARE_STATS, OTHER, dayBefore(75), { callers: 2 });
    const kept = await seed(store, PROXY_SHARE_STATS, OTHER, dayBefore(5), { callers: 1 });

    const result = await pruneStats({ store, now: NOW });
    expect(result.deleted).toBe(1);
    expect(await store.get(PROXY_SHARE_STATS, expired)).toBeNull();
    expect(await store.get(PROXY_SHARE_STATS, kept)).not.toBeNull();
  });

  it("dryRun 은 아무것도 지우지 않고 후보만 알려준다", async () => {
    const store = new MemoryDocStore();
    const expired = await seed(store, PROXY_STATS, TENANT, dayBefore(31));
    const result = await pruneStats({ store, now: NOW, dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.candidates).toBe(1);
    expect(result.selected).toBe(1);
    expect(result.deleted).toBe(0);
    expect(await store.get(PROXY_STATS, expired)).not.toBeNull();
  });

  it("한 번에 삭제 상한까지만, 오래된 날짜부터 지운다", async () => {
    const store = new MemoryDocStore();
    for (let index = 0; index < 25; index += 1) {
      await seed(store, PROXY_STATS, TENANT, dayBefore(40 + index));
    }
    const first = await pruneStats({ store, now: NOW });
    expect(first.candidates).toBe(25);
    expect(first.selected).toBe(STATS_RETENTION_DELETE_CAP);
    expect(first.deleted).toBe(20);
    expect(first.more).toBe(true);
    // 날짜 오름차순 = 가장 오래된 것부터 → 64일 전 문서가 지워지고 40일 전은 남는다.
    expect(await store.get(PROXY_STATS, `${TENANT}_${dayBefore(64)}`)).toBeNull();
    expect(await store.get(PROXY_STATS, `${TENANT}_${dayBefore(40)}`)).not.toBeNull();

    const second = await pruneStats({ store, now: NOW });
    expect(second.deleted).toBe(5);
    expect(second.more).toBe(false);
  });

  it("스캔 상한을 넘으면 truncated 로 알리고 다음 호출이 이어받는다", async () => {
    const store = new MemoryDocStore();
    for (let index = 0; index < STATS_RETENTION_SCAN_CAP + 8; index += 1) {
      await seed(store, PROXY_STATS, TENANT, dayBefore(31 + index));
    }
    const result = await pruneStats({ store, now: NOW, deleteCap: 5 });
    const row = result.collections.find((item) => item.collection === PROXY_STATS);
    expect(row?.scanned).toBe(STATS_RETENTION_SCAN_CAP);
    expect(row?.truncated).toBe(true);
    expect(row?.deleted).toBe(5);
    expect(result.more).toBe(true);
    // 스캔 상한 안에서 가장 오래된 것부터 지웠다.
    expect(await store.get(PROXY_STATS, `${TENANT}_${dayBefore(78)}`)).toBeNull();
    expect(await store.get(PROXY_STATS, `${TENANT}_${dayBefore(73)}`)).not.toBeNull();
  });

  it("ID 의 날짜와 저장된 dayKey 가 어긋난 문서는 건드리지 않는다", async () => {
    const store = new MemoryDocStore();
    const id = `${TENANT}_${dayBefore(50)}`;
    await store.put(PROXY_STATS, id, { tenant: TENANT, dayKey: TODAY, calls: 3 });
    const result = await pruneStats({ store, now: NOW });
    expect(result.deleted).toBe(0);
    expect(result.collections.find((row) => row.collection === PROXY_STATS)?.skipped).toBe(1);
    expect(await store.get(PROXY_STATS, id)).not.toBeNull();
  });

  it("삭제 실패는 던지지 않고 failed 로 세어 다음 호출에서 재시도하게 한다", async () => {
    const store = new MemoryDocStore();
    await seed(store, PROXY_STATS, TENANT, dayBefore(40));
    const failing: DocStore = {
      kind: store.kind,
      get: (collection, id) => store.get(collection, id),
      put: (collection, id, data) => store.put(collection, id, data),
      patch: (collection, id, partial) => store.patch(collection, id, partial),
      list: (collection, limit, options) => store.list(collection, limit, options),
      atomicIncrement: (collection, id, decide, options) => store.atomicIncrement(collection, id, decide, options),
      delete: async () => {
        throw new Error("delete denied");
      },
    };
    const result = await pruneStats({ store: failing, now: NOW });
    expect(result.deleted).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.collections.find((row) => row.collection === PROXY_STATS)?.error).toBeNull();
    expect(await store.get(PROXY_STATS, `${TENANT}_${dayBefore(40)}`)).not.toBeNull();
  });

  it("컬렉션 조회가 실패해도 던지지 않고 그 컬렉션만 error 로 알린다", async () => {
    const store = new MemoryDocStore();
    await seed(store, PROXY_STATS, TENANT, dayBefore(40));
    const broken: DocStore = {
      kind: store.kind,
      get: (collection, id) => store.get(collection, id),
      put: (collection, id, data) => store.put(collection, id, data),
      patch: (collection, id, partial) => store.patch(collection, id, partial),
      delete: (collection, id) => store.delete(collection, id),
      atomicIncrement: (collection, id, decide, options) => store.atomicIncrement(collection, id, decide, options),
      list: async () => {
        throw new Error("list unavailable");
      },
    };
    const result = await pruneStats({ store: broken, now: NOW });
    expect(result.available).toBe(false);
    expect(result.deleted).toBe(0);
    expect(result.collections.every((row) => row.error?.includes("list unavailable"))).toBe(true);
  });

  it("정렬을 지원하지 않는 저장소는 ID 순으로 폴백하고 order 로 알린다", async () => {
    const store = new MemoryDocStore();
    await seed(store, PROXY_STATS, TENANT, dayBefore(40));
    const noOrder: DocStore = {
      kind: store.kind,
      get: (collection, id) => store.get(collection, id),
      put: (collection, id, data) => store.put(collection, id, data),
      patch: (collection, id, partial) => store.patch(collection, id, partial),
      delete: (collection, id) => store.delete(collection, id),
      atomicIncrement: (collection, id, decide, options) => store.atomicIncrement(collection, id, decide, options),
      list: async (collection: string, limit?: number, options?: { orderBy?: string }): Promise<DocRecord[]> => {
        if (options?.orderBy) throw new Error("orderBy not supported");
        return store.list(collection, limit);
      },
    };
    const result = await pruneStats({ store: noOrder, now: NOW });
    expect(result.deleted).toBe(1);
    expect(result.collections.find((row) => row.collection === PROXY_STATS)?.order).toBe("id");
  });

  it("결과에는 테넌트 라벨·날짜·건수만 담긴다(uid·키 원문 없음)", async () => {
    const store = new MemoryDocStore();
    await store.put(PROXY_STATS, `${TENANT}_${dayBefore(40)}`, {
      tenant: TENANT,
      dayKey: dayBefore(40),
      calls: 2,
      apiKey: "sk-should-not-leak-123",
      ownerId: "u_secret_uid",
      email: "leak@example.com",
    });
    const result = await pruneStats({ store, now: NOW });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sk-should-not-leak");
    expect(serialized).not.toContain("u_secret_uid");
    expect(serialized).not.toContain("leak@example.com");
    expect(result.deleted).toBe(1);
  });
});
