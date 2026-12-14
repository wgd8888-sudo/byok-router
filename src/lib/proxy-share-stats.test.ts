import { beforeEach, describe, expect, it } from "vitest";
import { auditActorLabel } from "./audit";
import { MemoryDocStore } from "./doc-store";
import {
  PROXY_SHARE_STATS,
  PROXY_SHARE_STATS_CALLER_CAP,
  invalidateShareStatsCache,
  parseShareStatsDoc,
  readShareProxyStats,
  recordShareProxyOutcome,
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

beforeEach(() => {
  invalidateShareStatsCache();
});

describe("recordShareProxyOutcome — 소유자 관점 기록", () => {
  it("호출·성공·지연을 소유자 테넌트 날짜 문서에 남긴다", async () => {
    const store = new MemoryDocStore();
    const ok = await recordShareProxyOutcome({
      ownerTenant: ALICE,
      callerTenant: BOB,
      result: success(180),
      store,
      now: NOW,
    });
    expect(ok).toBe(true);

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
    await recordShareProxyOutcome({ ownerTenant: BOB, callerTenant: ALICE, result: success(), store, now: NOW });
    expect(await store.get(PROXY_STATS, proxyStatsDocId(ALICE, DAY))).toBeNull();
    expect(await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY))).toBeNull();
    expect(await store.get(PROXY_SHARE_STATS, shareStatsDocId(BOB, DAY))).toMatchObject({ calls: 1 });
  });

  it("같은 호출자는 한 번만 세고, 다른 호출자는 늘린다", async () => {
    const store = new MemoryDocStore();
    for (const caller of [BOB, BOB, CAROL]) {
      await recordShareProxyOutcome({ ownerTenant: ALICE, callerTenant: caller, result: success(), store, now: NOW });
    }
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({ calls: 3, callers: 2 });
    expect(doc?.callerKeys).toEqual([BOB, CAROL]);
  });

  it("차단·실패를 구분해 센다", async () => {
    const store = new MemoryDocStore();
    await recordShareProxyOutcome({ ownerTenant: ALICE, callerTenant: BOB, result: blocked(), store, now: NOW });
    await recordShareProxyOutcome({
      ownerTenant: ALICE,
      callerTenant: BOB,
      result: result({ ok: false, httpStatus: 502, error: { code: "all_slots_failed", message: "x" } }),
      store,
      now: NOW,
    });
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc).toMatchObject({ calls: 2, success: 0, blocked: 1, failed: 1, callers: 1 });
  });

  it("최대 지연은 줄지 않고, 마지막 코드는 남는다", async () => {
    const store = new MemoryDocStore();
    await recordShareProxyOutcome({ ownerTenant: ALICE, result: success(900), store, now: NOW });
    await recordShareProxyOutcome({
      ownerTenant: ALICE,
      result: result({ ok: false, httpStatus: 429, error: { code: "upstream_rejected", message: "x" }, latencyMs: 40 }),
      store,
      now: NOW,
    });
    await recordShareProxyOutcome({ ownerTenant: ALICE, result: success(50), store, now: NOW });
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect(doc?.maxLatencyMs).toBe(900);
    // 성공 응답에는 코드가 없으므로 마지막 오류 코드를 지우지 않고 유지한다.
    expect(doc?.lastCode).toBe("upstream_rejected");
    expect(doc?.lastProvider).toBe("openai");
  });

  it("호출자 라벨은 형식이 맞는 것만 넣고 상한에서 멈춘다", async () => {
    const store = new MemoryDocStore();
    await recordShareProxyOutcome({
      ownerTenant: ALICE,
      callerTenant: "u_raw_uid",
      result: success(),
      store,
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
        store,
        now: NOW,
      });
    }
    const doc = await store.get(PROXY_SHARE_STATS, shareStatsDocId(ALICE, DAY));
    expect((doc?.callerKeys as string[]).length).toBe(PROXY_SHARE_STATS_CALLER_CAP);
    expect(doc?.callers).toBe(PROXY_SHARE_STATS_CALLER_CAP);
    expect(doc?.callersCapped).toBe(true);
  });

  it("형식이 틀린 소유자 라벨·저장소 오류는 조용히 false", async () => {
    const store = new MemoryDocStore();
    expect(await recordShareProxyOutcome({ ownerTenant: "u_alice", result: success(), store, now: NOW })).toBe(
      false,
    );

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
    ).toBe(false);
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
