import { beforeEach, describe, expect, it } from "vitest";
import { MemoryDocStore, type DocRecord, type DocStore } from "./doc-store";
import {
  REVOCATION_CACHE_TTL_MS,
  SESSION_META_COLLECTION,
  isSessionRevoked,
  loadSessionRevocation,
  parseIdpRevocation,
  parseSessionRevocation,
  recordIdpRevocation,
  resetSessionRevocationCacheForTests,
  revokeAllSessions,
  summarizeLastLogoutAll,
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

describe("IDP 폐기 결과 파싱", () => {
  it("문서의 idp* 필드를 기록으로 읽는다", () => {
    const record = parseIdpRevocation({
      idpRevoked: true,
      idpReason: "revoked",
      idpRevokedAt: "2026-12-09T01:30:00.000Z",
      idpCode: "PERMISSION_DENIED",
      idpStatus: 403,
      idpVersion: 2,
    });
    expect(record).toEqual({
      at: Date.UTC(2026, 11, 9, 1, 30, 0),
      revoked: true,
      reason: "revoked",
      code: "PERMISSION_DENIED",
      status: 403,
      version: 2,
    });
  });

  it("이상한 값은 '기록 없음'으로 낮춰 읽고 제어문자는 지운다", () => {
    expect(parseIdpRevocation(null)).toMatchObject({ revoked: null, reason: null, at: null, version: null });
    expect(parseIdpRevocation({ idpRevoked: "yes", idpVersion: -1, idpStatus: "403" })).toMatchObject({
      revoked: null,
      version: null,
      status: null,
    });
    expect(parseIdpRevocation({ idpReason: "  idp\u0000revoked\n  " }).reason).toBe("idprevoked");
  });
});

describe("마지막 전체 로그아웃 요약", () => {
  it("폐기 기록이 없으면 null", () => {
    expect(summarizeLastLogoutAll(parseSessionRevocation(null))).toBeNull();
    expect(summarizeLastLogoutAll(parseSessionRevocation({ idpRevoked: true }))).toBeNull();
  });

  it("현재 폐기의 IDP 결과만 현재 것으로 보여 준다(옛 버전 결과는 무시)", () => {
    const current = summarizeLastLogoutAll(
      parseSessionRevocation({
        revokedBefore: 1_796_824_350,
        revokedAt: "2026-12-09T10:12:30.000Z",
        version: 2,
        idpRevoked: true,
        idpReason: "revoked",
        idpStatus: 200,
        idpVersion: 2,
      }),
    );
    expect(current).toMatchObject({
      revokedAt: "2026-12-09T10:12:30.000Z",
      version: 2,
      idpRecorded: true,
      idpRevoked: true,
      idpReason: "revoked",
      idpStatus: 200,
    });

    const stale = summarizeLastLogoutAll(
      parseSessionRevocation({
        revokedBefore: 1_796_824_350,
        version: 3,
        idpRevoked: true,
        idpReason: "revoked",
        idpVersion: 2,
      }),
    );
    expect(stale).toMatchObject({ version: 3, idpRecorded: false, idpRevoked: false, idpReason: null });
  });

  it("revokedAt 이 없으면 폐기 기준(초)으로 시각을 채운다", () => {
    const summary = summarizeLastLogoutAll(
      parseSessionRevocation({ revokedBefore: 1_796_824_350, version: 1, idpRevoked: false, idpReason: "not_configured", idpVersion: 1 }),
    );
    expect(summary?.revokedAt).toBe(new Date(1_796_824_350 * 1000).toISOString());
    expect(summary).toMatchObject({ idpRecorded: true, idpRevoked: false, idpReason: "not_configured" });
  });
});

describe("IDP 결과 기록", () => {
  it("같은 문서에 결과를 덧쓰고, 폐기 기준·이메일·uid 는 건드리지 않는다", async () => {
    const store = new MemoryDocStore();
    const revoked = await revokeAllSessions("uid-a", { store, now: T0 });

    const result = await recordIdpRevocation(
      "uid-a",
      { revoked: true, reason: "revoked", status: 200 },
      { store, now: T0 + 2_000, version: revoked.version },
    );
    expect(result).toEqual({ ok: true, skipped: null });

    const doc = await store.get(SESSION_META_COLLECTION, "uid-a");
    expect(doc).toMatchObject({
      revokedBefore: revoked.revokedBefore,
      version: 1,
      idpRevoked: true,
      idpReason: "revoked",
      idpStatus: 200,
      idpVersion: 1,
      idpRevokedAt: new Date(T0 + 2_000).toISOString(),
    });
    // 기록에는 uid 원문·이메일·토큰이 들어가지 않는다.
    expect(JSON.stringify(doc)).not.toContain("uid-a");
    expect(JSON.stringify(doc)).not.toContain("@example.com");
    expect(Object.keys(doc ?? {})).not.toContain("email");
  });

  it("읽기 캐시도 즉시 새 결과로 바뀌어 다음 조회가 15초 기다리지 않는다", async () => {
    const store = new CountingStore();
    await revokeAllSessions("uid-a", { store, now: T0 });
    // 세션 조회로 캐시를 데운다(IDP 결과 없음).
    expect((await loadSessionRevocation("uid-a", { store, now: T0 + 1_000 })).idp.revoked).toBeNull();
    const readsBefore = store.reads;

    await recordIdpRevocation("uid-a", { revoked: false, reason: "not_configured" }, { store, now: T0 + 2_000, version: 1 });

    const after = await loadSessionRevocation("uid-a", { store, now: T0 + 3_000 });
    expect(after.idp).toMatchObject({ revoked: false, reason: "not_configured", version: 1 });
    expect(store.reads).toBe(readsBefore);
  });

  it("그 사이 더 새 폐기가 생겼으면 옛 시도의 결과로 덮지 않는다", async () => {
    const store = new MemoryDocStore();
    const first = await revokeAllSessions("uid-a", { store, now: T0 });
    const second = await revokeAllSessions("uid-a", { store, now: T0 + 60_000 });
    expect(second.version).toBe(first.version + 1);

    const result = await recordIdpRevocation(
      "uid-a",
      { revoked: true, reason: "revoked", status: 200 },
      { store, now: T0 + 61_000, version: first.version },
    );
    expect(result).toEqual({ ok: true, skipped: "newer_revocation" });
    expect(await store.get(SESSION_META_COLLECTION, "uid-a")).toMatchObject({ idpRevoked: null });
  });

  it("폐기 기록이 없는 사용자에게는 결과만 따로 만들지 않는다", async () => {
    const store = new MemoryDocStore();
    const result = await recordIdpRevocation("uid-ghost", { revoked: false, reason: "not_configured" }, { store, now: T0 });
    expect(result).toEqual({ ok: true, skipped: "no_revocation" });
    expect(await store.get(SESSION_META_COLLECTION, "uid-ghost")).toBeNull();
  });

  it("저장소 쓰기가 실패해도 던지지 않고 ok:false 로 알린다", async () => {
    const result = await recordIdpRevocation(
      "uid-a",
      { revoked: false, reason: "idp_error", code: "http_503" },
      { store: brokenReadStore(), now: T0, version: 1 },
    );
    expect(result).toEqual({ ok: false, skipped: null });
  });

  it("이상한 uid 는 저장소를 건드리지 않고 거절한다", async () => {
    const store = new CountingStore();
    expect(await recordIdpRevocation("../etc/passwd", { revoked: true, reason: "revoked" }, { store })).toEqual({
      ok: false,
      skipped: null,
    });
    expect(store.writes).toBe(0);
  });

  it("새 전체 로그아웃은 옛 IDP 결과를 지워 지금 결과처럼 보이지 않게 한다", async () => {
    const store = new MemoryDocStore();
    const first = await revokeAllSessions("uid-a", { store, now: T0 });
    await recordIdpRevocation("uid-a", { revoked: true, reason: "revoked", status: 200 }, { store, now: T0 + 1_000, version: first.version });
    expect(summarizeLastLogoutAll(await loadSessionRevocation("uid-a", { store, now: T0 + 2_000 }))?.idpRevoked).toBe(true);

    const second = await revokeAllSessions("uid-a", { store, now: T0 + 60_000 });
    const doc = await store.get(SESSION_META_COLLECTION, "uid-a");
    expect(doc).toMatchObject({ idpRevoked: null, idpReason: null, idpVersion: null, version: second.version });

    const summary = summarizeLastLogoutAll(await loadSessionRevocation("uid-a", { store, now: T0 + 61_000, skipCache: true }));
    expect(summary).toMatchObject({ version: 2, idpRecorded: false, idpRevoked: false, idpReason: null });
  });
});
