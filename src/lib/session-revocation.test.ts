import { beforeEach, describe, expect, it } from "vitest";
import { MemoryDocStore, type DocRecord, type DocStore } from "./doc-store";
import {
  REVOCATION_CACHE_TTL_MS,
  SESSION_META_COLLECTION,
  isSessionRevoked,
  loadSessionRevocation,
  parseSessionRevocation,
  resetSessionRevocationCacheForTests,
  revokeAllSessions,
} from "./session-revocation";

class CountingStore extends MemoryDocStore {
  reads = 0;
  writes = 0;

  async get(collection: string, id: string): Promise<Record<string, unknown> | null> {
    this.reads += 1;
    return super.get(collection, id);
  }

  async atomicIncrement(
    ...args: Parameters<MemoryDocStore["atomicIncrement"]>
  ): ReturnType<MemoryDocStore["atomicIncrement"]> {
    this.writes += 1;
    return super.atomicIncrement(...args);
  }
}

/** 읽기만 실패하는 저장소(폐기 판정이 통과 쪽으로 처리되는지 확인용). */
function brokenReadStore(): DocStore {
  return {
    kind: "memory",
    async get(): Promise<Record<string, unknown> | null> {
      throw new Error("firestore down");
    },
    async put(): Promise<void> {},
    async patch(): Promise<Record<string, unknown>> {
      return {};
    },
    async delete(): Promise<boolean> {
      return false;
    },
    async list(): Promise<DocRecord[]> {
      return [];
    },
    async atomicIncrement(): Promise<never> {
      throw new Error("firestore down");
    },
  };
}

const T0 = Date.UTC(2026, 11, 7, 1, 30, 0);

beforeEach(() => {
  resetSessionRevocationCacheForTests();
});

describe("폐기 기준 파싱", () => {
  it("문서가 없거나 손상되면 폐기 없음으로 읽는다", () => {
    expect(parseSessionRevocation(null)).toMatchObject({ revokedBefore: 0, revokedAt: null, version: 0 });
    expect(parseSessionRevocation({})).toMatchObject({ revokedBefore: 0, version: 0 });
    expect(parseSessionRevocation({ revokedBefore: -5, version: "3" })).toMatchObject({
      revokedBefore: 0,
      version: 0,
    });
    expect(parseSessionRevocation({ revokedBefore: Number.NaN })).toMatchObject({ revokedBefore: 0 });
    // 문자열 시각은 신뢰하지 않는다(잘못된 잠금 방지).
    expect(parseSessionRevocation({ revokedBefore: "1765065400" })).toMatchObject({ revokedBefore: 0 });
  });

  it("초 단위로 내림하고 revokedAt 은 ISO·숫자 모두 읽는다", () => {
    const parsed = parseSessionRevocation({
      revokedBefore: 1_765_065_400.9,
      revokedAt: "2026-12-07T01:30:00.000Z",
      version: 2.7,
    });
    expect(parsed.revokedBefore).toBe(1_765_065_400);
    expect(parsed.revokedAt).toBe(Date.UTC(2026, 11, 7, 1, 30, 0));
    expect(parsed.version).toBe(2);
    expect(parseSessionRevocation({ revokedAt: 1_765_065_400_000 }).revokedAt).toBe(1_765_065_400_000);
  });
});

describe("폐기 판정", () => {
  it("기준보다 이전에 발급된 토큰만 폐기한다(같은 초에 발급된 새 세션은 산다)", () => {
    expect(isSessionRevoked(1_765_065_399_000, 1_765_065_400)).toBe(true);
    expect(isSessionRevoked(1_765_065_400_000, 1_765_065_400)).toBe(false);
    expect(isSessionRevoked(1_765_065_401_000, 1_765_065_400)).toBe(false);
  });

  it("폐기 기록이 없거나 값이 이상하면 폐기하지 않는다", () => {
    expect(isSessionRevoked(1_765_065_000_000, 0)).toBe(false);
    expect(isSessionRevoked(1_765_065_000_000, Number.NaN)).toBe(false);
    expect(isSessionRevoked(0, 1_765_065_400)).toBe(false);
  });
});

describe("폐기 상태 읽기", () => {
  it("문서가 없으면 0 이고, TTL 안에서는 저장소를 다시 읽지 않는다", async () => {
    const store = new CountingStore();
    const first = await loadSessionRevocation("uid-a", { store, now: T0 });
    expect(first).toMatchObject({ revokedBefore: 0, cached: false, failed: false });
    expect(store.reads).toBe(1);

    const second = await loadSessionRevocation("uid-a", { store, now: T0 + REVOCATION_CACHE_TTL_MS - 1 });
    expect(second).toMatchObject({ revokedBefore: 0, cached: true });
    expect(store.reads).toBe(1);

    const third = await loadSessionRevocation("uid-a", { store, now: T0 + REVOCATION_CACHE_TTL_MS });
    expect(third.cached).toBe(false);
    expect(store.reads).toBe(2);
  });

  it("skipCache 면 바로 저장소를 읽고, 사용자별로 따로 캐시한다", async () => {
    const store = new CountingStore();
    await store.put(SESSION_META_COLLECTION, "uid-a", { revokedBefore: 1_765_065_400 });
    await store.put(SESSION_META_COLLECTION, "uid-b", { revokedBefore: 1_765_065_500 });

    expect((await loadSessionRevocation("uid-a", { store, now: T0 })).revokedBefore).toBe(1_765_065_400);
    expect((await loadSessionRevocation("uid-b", { store, now: T0 })).revokedBefore).toBe(1_765_065_500);
    expect(store.reads).toBe(2);

    // 캐시에 0 이 있어도 skipCache 면 실제 값을 본다(다른 인스턴스가 쓴 폐기를 확인할 때).
    await store.put(SESSION_META_COLLECTION, "uid-c", { revokedBefore: 1_765_065_600 });
    expect((await loadSessionRevocation("uid-c", { store, now: T0, skipCache: true })).revokedBefore).toBe(
      1_765_065_600,
    );
  });

  it("저장소 조회가 실패하면 통과 쪽(알던 값 또는 0)으로 답하고 실패를 표시한다", async () => {
    const broken = brokenReadStore();
    const result = await loadSessionRevocation("uid-a", { store: broken, now: T0 });
    expect(result).toMatchObject({ revokedBefore: 0, failed: true });
  });

  it("장애 중에는 15초를 기다리지 않고 5초 뒤 다시 시도한다", async () => {
    let calls = 0;
    const store: DocStore = {
      ...brokenReadStore(),
      async get(): Promise<Record<string, unknown> | null> {
        calls += 1;
        throw new Error("down");
      },
    };
    await loadSessionRevocation("uid-a", { store, now: T0 });
    await loadSessionRevocation("uid-a", { store, now: T0 + 4_000 });
    expect(calls).toBe(1);
    await loadSessionRevocation("uid-a", { store, now: T0 + 5_000 });
    expect(calls).toBe(2);
  });
});

describe("모든 세션 폐기", () => {
  it("현재 시각(초)을 기준으로 기록하고 폐기 횟수를 올린다", async () => {
    const store = new CountingStore();
    const first = await revokeAllSessions("uid-a", { store, now: T0 });
    expect(first).toMatchObject({ ok: true, changed: true, revokedBefore: Math.floor(T0 / 1000), version: 1 });
    expect(first.revokedAt).toBe(T0);

    const second = await revokeAllSessions("uid-a", { store, now: T0 + 60_000 });
    expect(second).toMatchObject({ ok: true, changed: true, revokedBefore: Math.floor((T0 + 60_000) / 1000), version: 2 });
  });

  it("이미 더 최근 폐기가 있으면 기준을 낮추지 않는다", async () => {
    const store = new MemoryDocStore();
    await revokeAllSessions("uid-a", { store, now: T0 + 60_000 });
    const older = await revokeAllSessions("uid-a", { store, now: T0 });
    expect(older).toMatchObject({ ok: true, changed: false, revokedBefore: Math.floor((T0 + 60_000) / 1000) });
    const doc = await store.get(SESSION_META_COLLECTION, "uid-a");
    expect(doc).toMatchObject({ revokedBefore: Math.floor((T0 + 60_000) / 1000), version: 1 });
  });

  it("폐기 직후 같은 인스턴스 캐시가 즉시 새 기준으로 바뀐다", async () => {
    const store = new CountingStore();
    await loadSessionRevocation("uid-a", { store, now: T0 });
    expect(store.reads).toBe(1);

    const result = await revokeAllSessions("uid-a", { store, now: T0 });
    const after = await loadSessionRevocation("uid-a", { store, now: T0 + 1_000 });
    expect(after.revokedBefore).toBe(result.revokedBefore);
    expect(after.cached).toBe(true);
    expect(store.reads).toBe(1);
  });

  it("저장소에 쓰지 못하면 ok: false 로 알린다(성공을 꾸며내지 않는다)", async () => {
    const result = await revokeAllSessions("uid-a", { store: brokenReadStore(), now: T0 });
    expect(result).toMatchObject({ ok: false, changed: false, revokedBefore: 0 });
  });

  it("저장소 인스턴스가 바뀌면 캐시도 함께 버려진다", async () => {
    const one = new MemoryDocStore();
    await loadSessionRevocation("uid-a", { store: one, now: T0 });
    await revokeAllSessions("uid-a", { store: one, now: T0 });

    const two = new MemoryDocStore();
    expect((await loadSessionRevocation("uid-a", { store: two, now: T0 })).revokedBefore).toBe(0);
  });
});
