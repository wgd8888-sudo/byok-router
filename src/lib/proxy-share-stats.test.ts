import { beforeEach, describe, expect, it } from "vitest";
import { auditActorLabel } from "./audit";
import { MemoryDocStore, type DocStore } from "./doc-store";
import {
  PROXY_SHARE_STATS,
  PROXY_SHARE_STATS_CALLER_CAP,
  PROXY_SHARE_STATS_MAX_BUCKETS,
  PROXY_SHARE_STATS_MAX_PENDING,
  ShareStatsRecorder,
  invalidateShareStatsCache,
  parseShareStatsDoc,
  readShareProxyStats,
  readShareProxyStatsAll,
  recordShareProxyOutcome,
  resetShareStatsForTests,
  shareStatsDocId,
} from "./proxy-share-stats";
import { PROXY_STATS, proxyStatsDayKey, proxyStatsDocId } from "./proxy-stats";
import type { ProxyResult } from "./types";

const ALICE = auditActorLabel("u_alice");
const BOB = auditActorLabel("u_bob");
const CAROL = auditActorLabel("u_carol");
const NOW = Date.UTC(2026, 11, 14, 2, 10, 0);
const DAY = "2026-12-14";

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

function success(latencyMs = 120): ProxyResult {
  return result({ ok: true, latencyMs });
}

function blocked(code = "ssrf_blocked"): ProxyResult {
  return result({ ok: false, httpStatus: 400, error: { code, message: "blocked" } });
}

/** `atomicIncrement` 가 정해진 횟수만큼 실패하는 저장소(쓰기 실패·재시도 검증). */
function flakyStore(failTimes: number): { store: DocStore; inner: MemoryDocStore; state: { failures: number } } {
  const inner = new MemoryDocStore();
  const state = { failures: failTimes };
  const store: DocStore = {
    kind: "memory",
    get: inner.get.bind(inner),
    put: inner.put.bind(inner),
    patch: inner.patch.bind(inner),
    delete: inner.delete.bind(inner),
    list: inner.list.bind(inner),
    atomicIncrement: async (collection, id, decide, options) => {
      if (state.failures > 0) {
        state.failures -= 1;
        throw new Error("store down");
      }
      return inner.atomicIncrement(collection, id, decide, options);
    },
  };
  return { store, inner, state };
}

beforeEach(() => {
  resetShareStatsForTests();
});

describe("recordShareProxyOutcome — 소유자 관점 기록", () => {
  it("첫 호출은 바로 쓰고, 호출·성공·지연·호출자를 남긴다", async () => {
    const store = new MemoryDocStore();
    const verdict = await recordShareProxyOutcome({
      ownerTenant: ALICE,
      callerTenant: BOB,
      result: success(180),
      store,
      now: NOW,
    });
    expect(verdict).toEqual({ written: true, reason: "flushed" });

    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({
      tenant: ALICE,
      dayKey: DAY,
      calls: 1,
      success: 1,
      failed: 0,
      blocked: 0,
      callers: 1,
      lastLatencyMs: 180,
      maxLatencyMs: 180,
    });
    expect(doc?.callerKeys).toEqual([BOB]);
  });

  it("실행자 통계(proxyStatsDaily)와 다른 컬렉션에 쓴다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ShareStatsRecorder({ store });
    await recordShareProxyOutcome({ ownerTenant: BOB, callerTenant: ALICE, result: success(), recorder, now: NOW });
    await recorder.flushAll(NOW);
    expect(await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY))).toBeNull();
    expect(await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY))).toBeNull();
    expect(await store.get(PROXY_SHARE_STATS, shareStatsDocId(BOB, DAY))).toMatchObject({ calls: 1 });
  });

  it("두 번째부터는 버퍼에 모으고, 8건이 모이면 1쓰기로 내보낸다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ShareStatsRecorder({ store });
    const verdicts = [];
    for (let index = 0; index < 9; index += 1) {
      verdicts.push(
        await recordShareProxyOutcome({
          ownerTenant: ALICE,
          callerTenant: index % 2 === 0 ? BOB : CAROL,
          result: success(100 + index),
          recorder,
          now: NOW,
        }),
      );
    }
    expect(verdicts[0]).toEqual({ written: true, reason: "flushed" });
    expect(verdicts.slice(1, 8).every((verdict) => verdict.reason === "buffered")).toBe(true);
    expect(verdicts[8]).toEqual({ written: true, reason: "flushed" });
    // 1쓰기(첫 호출) + 1쓰기(8건째) 로 문서는 2번만 갱신됐지만 합계는 9건이다.
    expect(recorder.peek().flushes).toBe(2);
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({ calls: 9, success: 9, callers: 2, lastLatencyMs: 108 });
    expect(doc?.maxLatencyMs).toBe(108);
    expect(doc?.callerKeys).toEqual([BOB, CAROL]);
    expect(recorder.peek().pendingEvents).toBe(0);
  });

  it("마지막 쓰기에서 60초가 지나면 다음 호출이 바로 쓴다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ShareStatsRecorder({ store });
    await recordShareProxyOutcome({ ownerTenant: ALICE, result: success(), recorder, now: NOW });
    const buffered = await recordShareProxyOutcome({
      ownerTenant: ALICE,
      result: success(),
      recorder,
      now: NOW + 5_000,
    });
    expect(buffered.reason).toBe("buffered");

    const later = await recordShareProxyOutcome({
      ownerTenant: ALICE,
      result: success(),
      recorder,
      now: NOW + 61_000,
    });
    expect(later).toEqual({ written: true, reason: "flushed" });
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({ calls: 3, success: 3 });
  });

  it("같은 호출자는 한 번만 세고, 다른 호출자는 늘린다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ShareStatsRecorder({ store });
    for (const caller of [BOB, BOB, CAROL]) {
      await recordShareProxyOutcome({ ownerTenant: ALICE, callerTenant: caller, result: success(), recorder, now: NOW });
    }
    await recorder.flushAll(NOW);
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({ calls: 3, callers: 2 });
    expect(doc?.callerKeys).toEqual([BOB, CAROL]);
  });

  it("버퍼와 문서에 걸친 호출자도 중복으로 세지 않는다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ShareStatsRecorder({ store });
    await recordShareProxyOutcome({ ownerTenant: ALICE, callerTenant: BOB, result: success(), recorder, now: NOW });
    for (let index = 0; index < 3; index += 1) {
      await recordShareProxyOutcome({
        ownerTenant: ALICE,
        callerTenant: BOB,
        result: success(),
        recorder,
        now: NOW,
      });
    }
    await recorder.flushAll(NOW);
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({ calls: 4, callers: 1 });
    expect(doc?.callerKeys).toEqual([BOB]);
  });

  it("쓰기 실패는 델타를 버리지 않고 다음 쓰기에서 다시 보낸다", async () => {
    const { store, inner } = flakyStore(1);
    const recorder = new ShareStatsRecorder({ store });
    const first = await recordShareProxyOutcome({ ownerTenant: ALICE, callerTenant: BOB, result: success(), recorder, now: NOW });
    expect(first).toEqual({ written: false, reason: "store_error" });
    expect(recorder.peek().lastError).toContain("store down");
    expect(await inner.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY))).toBeNull();

    // 다음 쓰기(60초 뒤)는 실패한 델타까지 함께 보낸다.
    const recovered = await recordShareProxyOutcome({
      ownerTenant: ALICE,
      callerTenant: CAROL,
      result: success(200),
      recorder,
      now: NOW + 61_000,
    });
    expect(recovered).toEqual({ written: true, reason: "flushed" });
    const doc = await inner.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({ calls: 2, success: 2, callers: 2 });
    expect(doc?.callerKeys).toEqual([BOB, CAROL]);
    expect(recorder.peek().pendingEvents).toBe(0);
  });

  it("시간당 쓰기 상한을 넘으면 deferred 로 두고, 창이 지나면 회복한다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ShareStatsRecorder({ store, maxWritesPerHour: 1 });
    await recordShareProxyOutcome({ ownerTenant: ALICE, result: success(), recorder, now: NOW });
    for (let index = 0; index < 8; index += 1) {
      await recordShareProxyOutcome({ ownerTenant: ALICE, result: success(), recorder, now: NOW + index });
    }
    expect(recorder.peek().deferred).toBe(1);
    expect(recorder.peek().pendingEvents).toBe(8);
    expect(await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY))).toMatchObject({ calls: 1 });

    const recovered = await recordShareProxyOutcome({
      ownerTenant: ALICE,
      result: success(),
      recorder,
      now: NOW + 3_600_001,
    });
    expect(recovered).toEqual({ written: true, reason: "flushed" });
    expect(await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY))).toMatchObject({ calls: 10 });
  });

  it("차단·실패를 구분해 센다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ShareStatsRecorder({ store });
    await recordShareProxyOutcome({ ownerTenant: ALICE, callerTenant: BOB, result: blocked(), recorder, now: NOW });
    await recordShareProxyOutcome({
      ownerTenant: ALICE,
      callerTenant: BOB,
      result: result({ ok: false, httpStatus: 502, error: { code: "all_slots_failed", message: "x" } }),
      recorder,
      now: NOW,
    });
    await recorder.flushAll(NOW);
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({ calls: 2, success: 0, blocked: 1, failed: 1, callers: 1 });
  });

  it("최대 지연은 문서·버퍼 모두에서 줄지 않고, 마지막 코드는 남는다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ShareStatsRecorder({ store });
    await recordShareProxyOutcome({ ownerTenant: ALICE, result: success(900), recorder, now: NOW });
    await recordShareProxyOutcome({
      ownerTenant: ALICE,
      result: result({ ok: false, httpStatus: 429, error: { code: "upstream_rejected", message: "x" }, latencyMs: 40 }),
      recorder,
      now: NOW,
    });
    await recordShareProxyOutcome({ ownerTenant: ALICE, result: success(50), recorder, now: NOW + 61_000 });
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc?.maxLatencyMs).toBe(900);
    // 성공 응답에는 코드가 없으므로 마지막 오류 코드를 지우지 않고 유지한다.
    expect(doc?.lastCode).toBe("upstream_rejected");
    expect(doc?.lastProvider).toBe("openai");
    expect(doc?.calls).toBe(3);
  });

  it("호출자 라벨은 형식이 맞는 것만 넣고 상한에서 멈춘다", async () => {
    const store = new MemoryDocStore();
    const recorder = new ShareStatsRecorder({ store });
    await recordShareProxyOutcome({
      ownerTenant: ALICE,
      callerTenant: "u_raw_uid",
      result: success(),
      recorder,
      now: NOW,
    });
    const first = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(first).toMatchObject({ calls: 1, callers: 0 });
    expect(first?.callerKeys).toEqual([]);

    for (let index = 0; index < PROXY_SHARE_STATS_CALLER_CAP + 3; index += 1) {
      await recordShareProxyOutcome({
        ownerTenant: ALICE,
        callerTenant: auditActorLabel(`u_extra_${index}`),
        result: success(),
        recorder,
        now: NOW,
      });
    }
    await recorder.flushAll(NOW);
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect((doc?.callerKeys as string[]).length).toBe(PROXY_SHARE_STATS_CALLER_CAP);
    expect(doc?.callers).toBe(PROXY_SHARE_STATS_CALLER_CAP);
    expect(doc?.callersCapped).toBe(true);
  });

  it("버킷·이벤트 상한을 넘으면 버리고 dropped 로 센다", async () => {
    const { store } = flakyStore(1_000);
    const recorder = new ShareStatsRecorder({ store });
    // 쓰기가 계속 실패하므로 버킷이 비워지지 않는다.
    for (let index = 0; index < PROXY_SHARE_STATS_MAX_BUCKETS; index += 1) {
      await recordShareProxyOutcome({
        ownerTenant: auditActorLabel(`u_owner_${index}`),
        result: success(),
        recorder,
        now: NOW,
      });
    }
    expect(recorder.peek().buckets).toBe(PROXY_SHARE_STATS_MAX_BUCKETS);
    const overflow = await recordShareProxyOutcome({
      ownerTenant: auditActorLabel("u_owner_overflow"),
      result: success(),
      recorder,
      now: NOW,
    });
    expect(overflow).toEqual({ written: false, reason: "dropped" });

    // 한 버킷의 이벤트 상한(400)도 넘지 않는다.
    const single = new ShareStatsRecorder({ store });
    for (let index = 0; index < PROXY_SHARE_STATS_MAX_PENDING; index += 1) {
      await recordShareProxyOutcome({ ownerTenant: ALICE, result: success(), recorder: single, now: NOW });
    }
    const extra = await recordShareProxyOutcome({ ownerTenant: ALICE, result: success(), recorder: single, now: NOW });
    expect(extra).toEqual({ written: false, reason: "dropped" });
    expect(single.peek().dropped).toBeGreaterThanOrEqual(1);
    expect(single.peek().pendingEvents).toBe(PROXY_SHARE_STATS_MAX_PENDING);
  });

  it("형식이 틀린 소유자 라벨·저장소 오류는 조용히 false", async () => {
    const store = new MemoryDocStore();
    expect(
      await recordShareProxyOutcome({ ownerTenant: "u_alice", result: success(), store, now: NOW }),
    ).toEqual({ written: false, reason: "invalid_tenant" });

    const failing = {
      ...store,
      kind: "memory" as const,
      get: store.get.bind(store),
      put: store.put.bind(store),
      patch: store.patch.bind(store),
      delete: store.delete.bind(store),
      list: store.list.bind(store),
      atomicIncrement: async () => {
        throw new Error("store down");
      },
    };
    expect(
      await recordShareProxyOutcome({ ownerTenant: ALICE, callerTenant: BOB, result: success(), store: failing, now: NOW }),
    ).toEqual({ written: false, reason: "store_error" });
  });

  it("uid·이메일·키 원문을 저장하지 않는다", async () => {
    const store = new MemoryDocStore();
    await recordShareProxyOutcome({
      ownerTenant: ALICE,
      callerTenant: BOB,
      result: result({
        ok: true,
        trace: [{ attempt: 1, slotId: "s1", label: "sk-live-secret", tier: "personal", status: 200, note: "ok" }],
      }),
      store,
      now: NOW,
    });
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("sk-live-secret");
  });
});

describe("readShareProxyStats — 소유자 요약 조회", () => {
  it("최근 N일 문서를 정확히 N건 읽고 합계를 낸다", async () => {
    const store = new MemoryDocStore();
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY), {
      tenant: ALICE,
      dayKey: DAY,
      calls: 3,
      success: 2,
      failed: 1,
      blocked: 0,
      attempts: 4,
      fallbacks: 1,
      latencyMsTotal: 600,
      maxLatencyMs: 300,
      callers: 2,
      callerKeys: [BOB, CAROL],
      updatedAt: NOW,
    });
    const view = await readShareProxyStats({ tenant: ALICE, days: 7, store, now: NOW });
    expect(view.available).toBe(true);
    expect(view.scanned).toBe(7);
    expect(view.rows).toHaveLength(1);
    expect(view.rows[0]).toMatchObject({ dayKey: DAY, calls: 3, latencyMsAvg: 200, latencyMsMax: 300, callers: 2 });
    expect(view.totals).toMatchObject({ calls: 3, success: 2, failed: 1, attempts: 4, fallbacks: 1, callers: 2 });
    expect(view.truncated).toBe(false);
    expect(view.readCap).toBe(7);
  });

  it("여러 날의 호출자는 라벨 합집합으로 센다", async () => {
    const store = new MemoryDocStore();
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, "2026-12-13"), {
      tenant: ALICE,
      dayKey: "2026-12-13",
      calls: 1,
      callers: 1,
      callerKeys: [BOB],
    });
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, "2026-12-14"), {
      tenant: ALICE,
      dayKey: "2026-12-14",
      calls: 2,
      callers: 2,
      callerKeys: [BOB, CAROL],
    });
    const view = await readShareProxyStats({ tenant: ALICE, days: 2, store, now: NOW });
    expect(view.totals.callers).toBe(2);
    expect(view.totals.calls).toBe(3);
  });

  it("형식이 어긋난 문서는 그 행만 버린다", async () => {
    const store = new MemoryDocStore();
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY), {
      tenant: "u_alice",
      dayKey: "14-12-2026",
      calls: 9,
    });
    const view = await readShareProxyStats({ tenant: ALICE, days: 1, store, now: NOW });
    expect(view.rows).toEqual([]);
    expect(view.totals.calls).toBe(0);
  });

  it("30초 캐시를 쓰고 fresh=1 로 건너뛴다", async () => {
    const store = new MemoryDocStore();
    await readShareProxyStats({ tenant: ALICE, days: 1, store, now: NOW });
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY), {
      tenant: ALICE,
      dayKey: DAY,
      calls: 5,
      callers: 1,
      callerKeys: [BOB],
    });
    const cached = await readShareProxyStats({ tenant: ALICE, days: 1, store, now: NOW + 5_000 });
    expect(cached.cached).toBe(true);
    expect(cached.totals.calls).toBe(0);

    const fresh = await readShareProxyStats({ tenant: ALICE, days: 1, store, now: NOW + 5_000, fresh: true });
    expect(fresh.cached).toBe(false);
    expect(fresh.totals.calls).toBe(5);

    const expired = await readShareProxyStats({ tenant: ALICE, days: 1, store, now: NOW + 36_000 });
    expect(expired.cached).toBe(false);
    expect(expired.totals.calls).toBe(5);
  });

  it("저장소 오류는 available:false 로 알린다", async () => {
    const store = new MemoryDocStore();
    const failing = {
      ...store,
      kind: "memory" as const,
      get: async () => {
        throw new Error("down");
      },
      put: store.put.bind(store),
      patch: store.patch.bind(store),
      delete: store.delete.bind(store),
      list: store.list.bind(store),
      atomicIncrement: store.atomicIncrement.bind(store),
    };
    const view = await readShareProxyStats({ tenant: ALICE, days: 1, store: failing, now: NOW });
    expect(view.available).toBe(false);
    expect(view.rows).toEqual([]);
  });

  it("형식이 틀린 테넌트는 읽지 않는다", async () => {
    const store = new MemoryDocStore();
    const view = await readShareProxyStats({ tenant: "u_alice", days: 1, store, now: NOW });
    expect(view.available).toBe(false);
    expect(view.scanned).toBe(0);
  });
});

describe("readShareProxyStatsAll — 관리자 전체 뷰", () => {
  async function seed(store: MemoryDocStore): Promise<void> {
    const dave = auditActorLabel("u_dave");
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY), {
      tenant: ALICE,
      dayKey: DAY,
      calls: 4,
      success: 3,
      failed: 1,
      blocked: 0,
      attempts: 5,
      fallbacks: 1,
      latencyMsTotal: 800,
      maxLatencyMs: 400,
      lastCode: "all_slots_failed",
      lastProvider: "openai",
      callers: 2,
      callerKeys: [BOB, CAROL],
      updatedAt: NOW,
    });
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, "2026-12-13"), {
      tenant: ALICE,
      dayKey: "2026-12-13",
      calls: 2,
      success: 2,
      blocked: 0,
      latencyMsTotal: 200,
      maxLatencyMs: 150,
      callers: 1,
      callerKeys: [BOB],
      updatedAt: NOW - 86_400_000,
    });
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(dave, DAY), {
      tenant: dave,
      dayKey: DAY,
      calls: 1,
      success: 0,
      blocked: 1,
      latencyMsTotal: 60,
      maxLatencyMs: 60,
      callers: 1,
      callerKeys: [BOB],
      updatedAt: NOW,
    });
  }

  it("소유 테넌트별로 묶어 호출·성공/실패/차단·호출자·최대 지연을 요약한다", async () => {
    const store = new MemoryDocStore();
    await seed(store);
    const view = await readShareProxyStatsAll({ days: 7, store, now: NOW });
    expect(view.available).toBe(true);
    expect(view.scanned).toBe(3);
    expect(view.truncated).toBe(false);
    expect(view.readCap).toBe(60);
    expect(view.tenants).toHaveLength(2);

    const first = view.tenants[0];
    expect(first).toMatchObject({
      tenant: ALICE,
      calls: 6,
      success: 5,
      failed: 1,
      blocked: 0,
      days: 2,
      callers: 2,
      callersCapped: false,
      latencyMsMax: 400,
    });
    // (800 + 200) / 6 = 166.67 → 167ms
    expect(first.latencyMsAvg).toBe(167);
    expect(first.lastCode).toBe("all_slots_failed");
    expect(view.tenants[1]).toMatchObject({ tenant: auditActorLabel("u_dave"), calls: 1, blocked: 1 });

    // 전체 합계: 호출 7건, 호출자는 라벨 합집합(밥·캐럴) 2명.
    expect(view.totals).toMatchObject({ calls: 7, success: 5, failed: 1, blocked: 1, callers: 2 });
  });

  it("기간을 벗어난 날짜·형식 오류 문서는 세지 않는다", async () => {
    const store = new MemoryDocStore();
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY), {
      tenant: ALICE,
      dayKey: DAY,
      calls: 2,
      callers: 1,
      callerKeys: [BOB],
    });
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, "2026-11-01"), {
      tenant: ALICE,
      dayKey: "2026-11-01",
      calls: 99,
    });
    await store.put(PROXY_SHARE_STATS, "broken_1", { tenant: "u_alice", dayKey: DAY, calls: 50 });
    await store.put(PROXY_SHARE_STATS, "broken_2", { tenant: ALICE, dayKey: "today", calls: 50 });
    const view = await readShareProxyStatsAll({ days: 2, store, now: NOW });
    expect(view.scanned).toBe(4);
    expect(view.tenants).toHaveLength(1);
    expect(view.totals.calls).toBe(2);
  });

  it("읽기 상한을 넘으면 truncated 로 알린다", async () => {
    const store = new MemoryDocStore();
    await seed(store);
    const view = await readShareProxyStatsAll({ days: 7, store, now: NOW, maxDocs: 2 });
    expect(view.scanned).toBe(3);
    expect(view.readCap).toBe(2);
    expect(view.truncated).toBe(true);
  });

  it("30초 캐시를 쓰고 fresh=1 로 건너뛴다", async () => {
    const store = new MemoryDocStore();
    await seed(store);
    const first = await readShareProxyStatsAll({ days: 7, store, now: NOW });
    expect(first.totals.calls).toBe(7);

    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY), {
      tenant: ALICE,
      dayKey: DAY,
      calls: 50,
      callers: 1,
      callerKeys: [BOB],
    });
    const cached = await readShareProxyStatsAll({ days: 7, store, now: NOW + 5_000 });
    expect(cached.cached).toBe(true);
    expect(cached.totals.calls).toBe(7);

    const fresh = await readShareProxyStatsAll({ days: 7, store, now: NOW + 5_000, fresh: true });
    expect(fresh.cached).toBe(false);
    expect(fresh.totals.calls).toBe(53);
  });

  it("저장소 오류는 available:false, 호출자 상한은 그대로 알린다", async () => {
    const store = new MemoryDocStore();
    await store.put(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY), {
      tenant: ALICE,
      dayKey: DAY,
      calls: 3,
      callers: PROXY_SHARE_STATS_CALLER_CAP,
      callerKeys: [BOB],
      callersCapped: true,
    });
    const view = await readShareProxyStatsAll({ days: 1, store, now: NOW });
    expect(view.tenants[0]?.callersCapped).toBe(true);
    expect(view.totals.callersCapped).toBe(true);

    const failing = {
      ...store,
      kind: "memory" as const,
      get: store.get.bind(store),
      put: store.put.bind(store),
      patch: store.patch.bind(store),
      delete: store.delete.bind(store),
      list: async () => {
        throw new Error("down");
      },
      atomicIncrement: store.atomicIncrement.bind(store),
    };
    const broken = await readShareProxyStatsAll({ days: 1, store: failing, now: NOW });
    expect(broken.available).toBe(false);
    expect(broken.tenants).toEqual([]);
  });

  it("uid·이메일·키 원문이 응답에 없다", async () => {
    const store = new MemoryDocStore();
    await seed(store);
    const view = await readShareProxyStatsAll({ days: 7, store, now: NOW });
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("sk-");
  });
});

describe("parseShareStatsDoc", () => {
  it("허용 필드만 읽고 계산 값을 만든다", () => {
    const row = parseShareStatsDoc({
      dayKey: DAY,
      calls: 4,
      success: 3,
      failed: 1,
      latencyMsTotal: 800,
      maxLatencyMs: 400,
      callers: 2.4,
      extra: "ignored",
    });
    expect(row).toMatchObject({ dayKey: DAY, calls: 4, latencyMsAvg: 200, latencyMsMax: 400, callers: 2 });
  });

  it("필수 필드가 없으면 null", () => {
    expect(parseShareStatsDoc(null)).toBeNull();
    expect(parseShareStatsDoc({ dayKey: "today" })).toBeNull();
    expect(proxyStatsDayKey(NOW)).toBe(DAY);
  });
});
