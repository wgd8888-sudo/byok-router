import { beforeEach, describe, expect, it } from "vitest";
import { auditActorLabel } from "./audit";
import { MemoryDocStore } from "./doc-store";
import {
  PROXY_STATS,
  PROXY_STATS_MAX_BUCKETS,
  PROXY_STATS_MAX_PENDING,
  ProxyStatsRecorder,
  invalidateProxyStatsCache,
  parseProxyStatsDoc,
  proxyStatsDayKey,
  proxyStatsDocId,
  proxyStatsRates,
  readProxyStats,
  recordProxyOutcome,
  recentProxyStatsDayKeys,
  summarizeProxyException,
  summarizeProxyResult,
} from "./proxy-stats";
import type { ProxyResult } from "./types";

const ALICE = auditActorLabel("u_alice");
const BOB = auditActorLabel("u_bob");
const NOW = Date.UTC(2026, 11, 13, 1, 30, 0); // 2026-12-13 01:30 UTC
const DAY = "2026-12-13";

function result(partial: Partial<ProxyResult> & { ok: boolean }): ProxyResult {
  return {
    ok: partial.ok,
    httpStatus: partial.httpStatus ?? 200,
    providerId: partial.providerId ?? "openai",
    latencyMs: partial.latencyMs ?? 120,
    demo: true,
    trace: partial.trace ?? [],
    error: partial.error,
    auditSeq: [],
  };
}

function docCount(store: MemoryDocStore): Promise<number> {
  return store.list(PROXY_STATS, 500).then((docs) => docs.length);
}

beforeEach(() => {
  invalidateProxyStatsCache();
});

describe("summarizeProxyResult — 프록시 결과 요약", () => {
  it("성공한 호출은 시도·폴백 수를 트레이스에서 그대로 센다", () => {
    const outcome = summarizeProxyResult(
      result({
        ok: true,
        latencyMs: 187.6,
        trace: [
          { attempt: 1, slotId: "s1", label: "1순위", tier: "personal", status: 429, note: "429 → 쿨다운" },
          { attempt: 2, slotId: "s2", label: "2순위", tier: "personal", status: 200, note: "성공" },
        ],
      }),
      ALICE,
      NOW,
    );
    expect(outcome).toEqual({
      tenant: ALICE,
      dayKey: DAY,
      kind: "success",
      attempts: 2,
      fallbacks: 1,
      latencyMs: 188,
      code: null,
      providerId: "openai",
    });
  });

  it("가드에서 막힌 호출은 차단으로 센다", () => {
    for (const code of ["ssrf_blocked", "method_not_allowed", "body_too_large", "no_available_slot"]) {
      const outcome = summarizeProxyResult(result({ ok: false, error: { code, message: "x" } }), ALICE, NOW);
      expect(outcome.kind).toBe("blocked");
      expect(outcome.code).toBe(code);
    }
  });

  it("업스트림·슬롯 실패는 실패로 센다(코드 없음 포함)", () => {
    for (const code of ["all_slots_failed", "upstream_rejected", null]) {
      const outcome = summarizeProxyResult(
        result({ ok: false, error: code ? { code, message: "x" } : undefined, trace: [] }),
        BOB,
        NOW,
      );
      expect(outcome.kind).toBe("failed");
      expect(outcome.code).toBe(code);
    }
  });

  it("예외로 끝난 호출도 실패 1건으로 요약한다", () => {
    expect(summarizeProxyException(ALICE, null, 42.4, NOW)).toMatchObject({
      tenant: ALICE,
      dayKey: DAY,
      kind: "failed",
      attempts: 0,
      fallbacks: 0,
      latencyMs: 42,
      code: "internal_error",
      providerId: null,
    });
  });

  it("문서 ID·날짜 키·최근 날짜 목록이 UTC 기준으로 일치한다", () => {
    expect(proxyStatsDayKey(NOW)).toBe(DAY);
    expect(proxyStatsDocId(ALICE, DAY)).toBe(`${ALICE}_${DAY}`);
    expect(recentProxyStatsDayKeys(Date.UTC(2026, 0, 2, 0, 0, 0), 3)).toEqual([
      "2026-01-02",
      "2026-01-01",
      "2025-12-31",
    ]);
    // 상·하한 정규화(조회 가능한 최대 = 보관 기간 기본값 30일)
    expect(recentProxyStatsDayKeys(NOW, 99)).toHaveLength(30);
    expect(recentProxyStatsDayKeys(NOW, 0)).toHaveLength(1);
  });
});

describe("ProxyStatsRecorder — 버퍼링 쓰기", () => {
  it("첫 호출은 바로 쓰고, 이후는 8건이 모일 때까지 모은다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ProxyStatsRecorder({ store, now: () => NOW });
    const outcome = summarizeProxyResult(result({ ok: true }), ALICE, NOW);

    expect(await recorder.record(outcome)).toEqual({ written: true, reason: "flushed" });
    const afterFirst = await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY));
    expect(afterFirst).toMatchObject({ tenant: ALICE, dayKey: DAY, calls: 1, success: 1, attempts: 0 });
    expect(afterFirst?.updatedAt).toBe(NOW);

    for (let index = 0; index < 7; index += 1) {
      expect(await recorder.record(outcome)).toEqual({ written: false, reason: "buffered" });
    }
    expect((await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY)))?.calls).toBe(1);

    // 첫 쓰기 뒤 8번째 이벤트에서 한 번 더 쓴다.
    expect(await recorder.record(outcome)).toEqual({ written: true, reason: "flushed" });
    expect((await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY)))?.calls).toBe(9);
    expect(await docCount(store)).toBe(1);
  });

  it("60초가 지나면 다음 호출에서 쓴다", async () => {
    const store = new MemoryDocStore();
    let now = NOW;
    const recorder = new ProxyStatsRecorder({ store, now: () => now });
    const outcome = summarizeProxyResult(result({ ok: true }), ALICE, now);

    await recorder.record(outcome); // 첫 쓰기
    now += 30_000;
    expect(await recorder.record(summarizeProxyResult(result({ ok: true }), ALICE, now))).toEqual({
      written: false,
      reason: "buffered",
    });
    now += 31_000;
    expect(await recorder.record(summarizeProxyResult(result({ ok: true }), ALICE, now))).toEqual({
      written: true,
      reason: "flushed",
    });
    expect((await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY)))?.calls).toBe(3);
  });

  it("날짜가 바뀌면 다른 문서에 쌓인다", async () => {
    const store = new MemoryDocStore();
    let now = NOW;
    const recorder = new ProxyStatsRecorder({ store, now: () => now });
    await recorder.record(summarizeProxyResult(result({ ok: true }), ALICE, now));
    now += 24 * 60 * 60 * 1000;
    await recorder.record(summarizeProxyResult(result({ ok: false, error: { code: "all_slots_failed", message: "x" } }), ALICE, now));

    const today = proxyStatsDayKey(now);
    const first = await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY));
    const second = await store.get(PROXY_STATS, proxyStatsDocId(ALICE, today));
    expect(first).toMatchObject({ calls: 1, success: 1, failed: 0 });
    expect(second).toMatchObject({ calls: 1, success: 0, failed: 1 });
  });

  it("최대 지연은 줄지 않고, 합계·평균이 맞는다", async () => {
    const store = new MemoryDocStore();
    let now = NOW;
    const recorder = new ProxyStatsRecorder({ store, now: () => now });
    await recorder.record(summarizeProxyResult(result({ ok: true, latencyMs: 900 }), ALICE, now));
    now += 120_000;
    await recorder.record(summarizeProxyResult(result({ ok: true, latencyMs: 300 }), ALICE, now));

    const doc = await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({ calls: 2, latencyMsTotal: 1200, maxLatencyMs: 900, lastLatencyMs: 300 });
    const row = parseProxyStatsDoc(doc);
    expect(row?.latencyMsAvg).toBe(600);
    expect(row?.latencyMsMax).toBe(900);
  });

  it("저장이 실패해도 델타를 잃지 않고 다음 쓰기에서 함께 보낸다", async () => {
    const store = new MemoryDocStore();
    let failing = true;
    const flaky = {
      ...store,
      kind: "memory" as const,
      get: store.get.bind(store),
      put: store.put.bind(store),
      patch: store.patch.bind(store),
      delete: store.delete.bind(store),
      list: store.list.bind(store),
      atomicIncrement: async (...args: Parameters<MemoryDocStore["atomicIncrement"]>) => {
        if (failing) throw new Error("firestore unavailable");
        return store.atomicIncrement(...args);
      },
    };
    const errors: unknown[] = [];
    let now = NOW;
    const recorder = new ProxyStatsRecorder({ store: flaky, now: () => now, onError: (error) => errors.push(error) });
    const outcome = summarizeProxyResult(result({ ok: true }), ALICE, now);

    expect(await recorder.record(outcome)).toEqual({ written: false, reason: "store_error" });
    expect(errors).toHaveLength(1);
    expect(recorder.peek().pendingEvents).toBe(1);
    expect((recorder.peek().lastError ?? "").length).toBeGreaterThan(0);

    failing = false;
    now += 61_000;
    expect(await recorder.record(summarizeProxyResult(result({ ok: true }), ALICE, now))).toEqual({
      written: true,
      reason: "flushed",
    });
    // 실패했던 1건이 함께 반영된다.
    expect((await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY)))?.calls).toBe(2);
    expect(recorder.peek().pendingEvents).toBe(0);
  });

  it("시간당 쓰기 상한을 넘으면 버퍼에 두고 나중에 쓴다(데이터 유지)", async () => {
    const store = new MemoryDocStore();
    let now = NOW;
    const recorder = new ProxyStatsRecorder({ store, now: () => now, maxWritesPerHour: 1 });
    await recorder.record(summarizeProxyResult(result({ ok: true }), ALICE, now)); // 쓰기 1/1
    now += 61_000;
    expect(await recorder.record(summarizeProxyResult(result({ ok: true }), ALICE, now))).toEqual({
      written: false,
      reason: "deferred",
    });
    expect(recorder.peek().deferred).toBe(1);

    now += 60 * 60 * 1000; // 창이 지나 상한이 풀린다
    expect(await recorder.record(summarizeProxyResult(result({ ok: true }), ALICE, now))).toEqual({
      written: true,
      reason: "flushed",
    });
    expect((await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY)))?.calls).toBe(3);
  });

  it("형식이 틀린 테넌트는 저장하지 않는다(uid 원문 방지)", async () => {
    const store = new MemoryDocStore();
    const recorder = new ProxyStatsRecorder({ store, now: () => NOW });
    expect(await recorder.record(summarizeProxyResult(result({ ok: true }), "u_alice", NOW))).toEqual({
      written: false,
      reason: "invalid_tenant",
    });
    expect(await docCount(store)).toBe(0);
    expect(recorder.peek().dropped).toBe(1);
  });

  it("버퍼 상한(테넌트×날짜 8개·이벤트 400건)을 넘으면 버린다", async () => {
    const store = new MemoryDocStore();
    const now = NOW;
    // 쓰기를 막아(deferred) 버킷이 쌓이게 한다.
    const recorder = new ProxyStatsRecorder({ store, now: () => now, maxWritesPerHour: 1 });
    await recorder.record(summarizeProxyResult(result({ ok: true }), auditActorLabel("u_first"), now)); // 쓰기 1회 소진
    for (let index = 0; index < PROXY_STATS_MAX_BUCKETS + 2; index += 1) {
      await recorder.record(summarizeProxyResult(result({ ok: true }), auditActorLabel(`u_t${index}`), now));
    }
    expect(recorder.peek().buckets).toBeLessThanOrEqual(PROXY_STATS_MAX_BUCKETS);
    expect(recorder.peek().dropped).toBeGreaterThan(0);

    // 이벤트 상한: 쓰기가 막혀 버퍼가 계속 쌓이는 상황에서 400건을 넘으면 버린다.
    const tight = new ProxyStatsRecorder({ store: new MemoryDocStore(), now: () => now, maxWritesPerHour: 1 });
    await tight.record(summarizeProxyResult(result({ ok: true }), ALICE, now)); // 첫 쓰기로 시간당 상한 소진
    for (let index = 0; index < PROXY_STATS_MAX_PENDING; index += 1) {
      await tight.record(summarizeProxyResult(result({ ok: true }), ALICE, now));
    }
    expect(tight.peek().pendingEvents).toBe(PROXY_STATS_MAX_PENDING);
    expect(await tight.record(summarizeProxyResult(result({ ok: true }), ALICE, now))).toEqual({
      written: false,
      reason: "dropped",
    });
  });

  it("저장 문서에는 허용 필드만 들어간다(uid·이메일·키·본문·경로 없음)", async () => {
    const store = new MemoryDocStore();
    const recorder = new ProxyStatsRecorder({ store, now: () => NOW });
    await recorder.record(summarizeProxyResult(result({ ok: true }), ALICE, NOW));
    const doc = await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY));
    expect(Object.keys(doc ?? {}).sort()).toEqual(
      [
        "tenant",
        "dayKey",
        "calls",
        "success",
        "failed",
        "blocked",
        "attempts",
        "fallbacks",
        "latencyMsTotal",
        "maxLatencyMs",
        "lastLatencyMs",
        "lastCode",
        "lastProvider",
        "updatedAt",
      ].sort(),
    );
    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("@");
  });

  it("recordProxyOutcome 은 저장소가 죽어도 던지지 않는다", async () => {
    const broken = {
      kind: "memory" as const,
      get: async () => null,
      put: async () => undefined,
      patch: async () => ({}),
      delete: async () => false,
      list: async () => [],
      atomicIncrement: async () => {
        throw new Error("down");
      },
    };
    const recorder = new ProxyStatsRecorder({ store: broken, now: () => NOW });
    const verdict = await recordProxyOutcome(result({ ok: true }), ALICE, { now: NOW, recorder });
    expect(verdict).toEqual({ written: false, reason: "store_error" });
  });
});

describe("readProxyStats — 테넌트·전체 조회", () => {
  const store = new MemoryDocStore();

  async function seed(
    tenant: string,
    dayKey: string,
    values: Partial<Record<string, number | string>> = {},
  ): Promise<void> {
    await store.put(PROXY_STATS, proxyStatsDocId(tenant, dayKey), {
      tenant,
      dayKey,
      calls: 10,
      success: 7,
      failed: 2,
      blocked: 1,
      attempts: 12,
      fallbacks: 3,
      latencyMsTotal: 1_000,
      maxLatencyMs: 400,
      lastLatencyMs: 90,
      lastCode: "proxy.error.code",
      lastProvider: "openai",
      updatedAt: NOW,
      ...values,
    });
  }

  beforeEach(async () => {
    invalidateProxyStatsCache();
    for (const doc of await store.list(PROXY_STATS, 500)) await store.delete(PROXY_STATS, doc.id);
  });

  it("테넌트를 지정하면 최근 N일 문서만 정확히 읽는다", async () => {
    await seed(ALICE, DAY);
    await seed(ALICE, "2026-12-12", { calls: 5, success: 5, failed: 0, blocked: 0, latencyMsTotal: 250 });
    await seed(ALICE, "2026-12-01", { calls: 99 }); // 7일 밖
    await seed(BOB, DAY, { calls: 3 });

    const view = await readProxyStats({ store, tenant: ALICE, days: 7, now: NOW });
    expect(view.available).toBe(true);
    expect(view.rows.map((row) => row.dayKey)).toEqual([DAY, "2026-12-12"]);
    expect(view.scanned).toBe(7);
    expect(view.tenants).toBeNull();
    expect(view.totals).toEqual({ calls: 15, success: 12, failed: 2, blocked: 1, attempts: 24, fallbacks: 6 });
    expect(view.rows[1].latencyMsAvg).toBe(50);
  });

  it("관리자 전체 조회는 테넌트별 합계를 준다", async () => {
    await seed(ALICE, DAY);
    await seed(ALICE, "2026-12-12", { calls: 5 });
    await seed(BOB, DAY, { calls: 30, success: 30, failed: 0, blocked: 0 });

    const view = await readProxyStats({ store, all: true, days: 7, now: NOW });
    expect(view.scope).toBe("all");
    expect(view.tenants?.map((tenant) => [tenant.tenant, tenant.calls, tenant.days])).toEqual([
      [BOB, 30, 1],
      [ALICE, 15, 2],
    ]);
    expect(view.rows).toHaveLength(3);
    expect(view.truncated).toBe(false);
    expect(view.readCap).toBe(60);
  });

  it("읽기 상한을 넘으면 truncated 로 알린다", async () => {
    await seed(ALICE, DAY);
    await seed(BOB, DAY);
    await seed(auditActorLabel("u_carol"), DAY);
    const view = await readProxyStats({ store, all: true, days: 7, now: NOW, maxDocs: 2 });
    // 상한 + 1건까지 읽어 "더 있음"을 판단한다(읽은 행은 모두 보여 준다).
    expect(view.scanned).toBe(3);
    expect(view.truncated).toBe(true);
    expect(view.tenants).toHaveLength(3);
  });

  it("형식이 어긋난 문서는 그 행만 버린다", async () => {
    await seed(ALICE, DAY);
    await store.put(PROXY_STATS, "broken_1", { tenant: "u_alice", dayKey: DAY, calls: 5 });
    await store.put(PROXY_STATS, "broken_2", { tenant: ALICE, dayKey: "13-12-2026", calls: 5 });
    const view = await readProxyStats({ store, tenant: ALICE, days: 7, now: NOW });
    expect(view.rows).toHaveLength(1);
    expect(view.totals.calls).toBe(10);
  });

  it("30초 캐시를 쓰고 fresh 로 건너뛴다", async () => {
    await seed(ALICE, DAY);
    const first = await readProxyStats({ store, tenant: ALICE, days: 7, now: NOW });
    expect(first.cached).toBe(false);

    await seed(ALICE, DAY, { calls: 40 });
    const second = await readProxyStats({ store, tenant: ALICE, days: 7, now: NOW + 5_000 });
    expect(second.cached).toBe(true);
    expect(second.ageMs).toBe(5_000);
    expect(second.totals.calls).toBe(10);

    const fresh = await readProxyStats({ store, tenant: ALICE, days: 7, now: NOW + 5_000, fresh: true });
    expect(fresh.cached).toBe(false);
    expect(fresh.totals.calls).toBe(40);

    // 만료 뒤에는 다시 읽는다(fresh 결과가 캐시를 덮어썼으므로 그로부터 30초 뒤).
    const expired = await readProxyStats({ store, tenant: ALICE, days: 7, now: NOW + 36_000 });
    expect(expired.cached).toBe(false);
  });

  it("저장소 오류는 available:false 로 알린다", async () => {
    const view = await readProxyStats({
      store: {
        kind: "memory",
        get: async () => {
          throw new Error("down");
        },
        put: async () => undefined,
        patch: async () => ({}),
        delete: async () => false,
        list: async () => [],
        atomicIncrement: async () => ({ committed: false, data: null, attempts: 1 }),
      },
      tenant: ALICE,
      days: 7,
      now: NOW,
    });
    expect(view.available).toBe(false);
    expect(view.rows).toEqual([]);
    expect(view.totals.calls).toBe(0);
  });
});

describe("proxyStatsRates", () => {
  it("성공률·폴백률·차단률을 0~100 소수 1자리로 계산한다", () => {
    expect(
      proxyStatsRates({ calls: 4, success: 3, failed: 1, blocked: 0, attempts: 6, fallbacks: 2 }),
    ).toEqual({ successRate: 75, fallbackRate: 33.3, blockRate: 0 });
  });

  it("호출·시도가 없으면 null 이다(0% 로 오해하지 않게)", () => {
    expect(proxyStatsRates({ calls: 0, success: 0, failed: 0, blocked: 0, attempts: 0, fallbacks: 0 })).toEqual({
      successRate: null,
      fallbackRate: null,
      blockRate: null,
    });
    // 호출은 있지만 시도가 0인 경우(런타임 예외) 폴백률만 null.
    const exceptionOnly = proxyStatsRates({ calls: 1, success: 0, failed: 1, blocked: 0, attempts: 0, fallbacks: 0 });
    expect(exceptionOnly.successRate).toBe(0);
    expect(exceptionOnly.fallbackRate).toBeNull();
  });

  it("차단만 있는 호출은 차단률 100% 다", () => {
    const rates = proxyStatsRates({ calls: 2, success: 0, failed: 0, blocked: 2, attempts: 0, fallbacks: 0 });
    expect(rates).toEqual({ successRate: 0, fallbackRate: null, blockRate: 100 });
  });

  it("폴백률의 분모는 호출이 아니라 시도 수다", () => {
    // 1회 호출이 3개 슬롯을 시도해 2번 폴백 → 66.7%
    const rates = proxyStatsRates({ calls: 1, success: 1, failed: 0, blocked: 0, attempts: 3, fallbacks: 2 });
    expect(rates.fallbackRate).toBe(66.7);
  });
});
