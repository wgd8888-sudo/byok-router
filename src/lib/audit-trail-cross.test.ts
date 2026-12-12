import { afterEach, describe, expect, it } from "vitest";
import { appendAudit, auditActorLabel, hashAuditEntry, resetAudit } from "./audit";
import {
  AUDIT_TRAIL,
  AUDIT_TRAIL_CROSS_MAX_TENANTS,
  AUDIT_TRAIL_CROSS_TTL_MS,
  auditTrailDocId,
  invalidatePersistedAuditAllCache,
  persistAuditEntry,
  readPersistedAuditAll,
  summarizeTrailDoc,
  type PersistedAuditAllOptions,
} from "./audit-trail";
import { MemoryDocStore } from "./doc-store";
import type { AuditEvent } from "./types";

class CountingStore extends MemoryDocStore {
  listCalls = 0;
  override async list(collection: string, limit?: number) {
    if (collection === AUDIT_TRAIL) this.listCalls += 1;
    return super.list(collection, limit);
  }
}

const ALICE = auditActorLabel("u_alice");
const BOB = auditActorLabel("u_bob");
const CAROL = auditActorLabel("u_carol");

function entryFor(actor: string, event: AuditEvent = "slot.created", note?: string) {
  return appendAudit({
    event,
    actor,
    slotId: "slot_opaque_1",
    ...(note ? { note } : {}),
  });
}

async function record(
  store: MemoryDocStore,
  actor: string,
  at: number,
  event: AuditEvent = "slot.created",
): Promise<void> {
  const result = await persistAuditEntry(entryFor(actor, event), { store, now: at, skipGate: true });
  expect(result.persisted).toBe(true);
}

function options(store: MemoryDocStore, overrides: Partial<PersistedAuditAllOptions> = {}): PersistedAuditAllOptions {
  return { store, now: 1_000_000, ...overrides };
}

afterEach(() => {
  invalidatePersistedAuditAllCache();
  resetAudit();
});

describe("readPersistedAuditAll — 영속 기록 횡단 뷰(백로그 #21)", () => {
  it("여러 테넌트를 최근 갱신 순으로 요약하고 최신 이벤트·해시 검증을 담는다", async () => {
    const store = new CountingStore();
    await record(store, ALICE, 1_000);
    await record(store, BOB, 5_000, "slot.deleted");

    const view = await readPersistedAuditAll(options(store, { now: 1_000_000 }));

    expect(view).toMatchObject({ available: true, cached: false, ageMs: 0, truncated: false, readCap: AUDIT_TRAIL_CROSS_MAX_TENANTS });
    expect(view.tenants.map((tenant) => tenant.tenant)).toEqual([BOB, ALICE]);
    expect(view.tenants[0]).toMatchObject({ kept: 1, total: 1, selfValid: true, updatedAt: 5_000 });
    expect(view.tenants[0].latest?.event).toBe("slot.deleted");
    expect(view.tenants[1].latest?.event).toBe("slot.created");
    expect(view.scanned).toBe(2);
  });

  it("문서 읽기 상한을 넘으면 상한만큼만 주고 truncated 로 알린다", async () => {
    const store = new CountingStore();
    for (const [index, actor] of [ALICE, BOB, CAROL].entries()) {
      await record(store, actor, 1_000 + index);
    }

    const view = await readPersistedAuditAll(options(store, { maxTenants: 2, fresh: true }));

    expect(view.tenants).toHaveLength(2);
    expect(view.scanned).toBe(3); // 상한 + 1 로 "더 있음"을 판단한다
    expect(view.truncated).toBe(true);
    expect(view.readCap).toBe(2);
  });

  it("30초 동안은 다시 읽지 않고 캐시에서 준다(fresh 로 건너뛸 수 있다)", async () => {
    const store = new CountingStore();
    await record(store, ALICE, 1_000);

    const first = await readPersistedAuditAll(options(store, { now: 10_000 }));
    const second = await readPersistedAuditAll(options(store, { now: 12_000 }));
    const refreshed = await readPersistedAuditAll(options(store, { now: 12_500, fresh: true }));

    expect(first.cached).toBe(false);
    expect(second).toMatchObject({ cached: true, ageMs: 2_000 });
    expect(store.listCalls).toBe(2);
    expect(refreshed.cached).toBe(false);

    // 수명이 지나면 다시 읽는다.
    const expired = await readPersistedAuditAll(options(store, { now: 12_500 + AUDIT_TRAIL_CROSS_TTL_MS + 1 }));
    expect(expired.cached).toBe(false);
    expect(store.listCalls).toBe(3);
  });

  it("저장소 조회가 실패해도 던지지 않고 available:false 로 알린다", async () => {
    const failing = new MemoryDocStore();
    failing.list = async () => {
      throw new Error("store down");
    };

    const view = await readPersistedAuditAll(options(failing));

    expect(view).toMatchObject({ available: false, tenants: [], scanned: 0, truncated: false });
  });

  it("테넌트 라벨이 아닌 문서는 건너뛴다", async () => {
    const store = new CountingStore();
    await record(store, ALICE, 1_000);
    await store.put(AUDIT_TRAIL, "not-a-tenant", { tenant: "not-a-tenant", entries: [], total: 3 });

    const view = await readPersistedAuditAll(options(store));

    expect(view.tenants.map((tenant) => tenant.tenant)).toEqual([ALICE]);
  });

  it("변조된 항목이 있으면 selfValid:false 와 invalidSeq 로 알린다", async () => {
    const store = new CountingStore();
    await record(store, ALICE, 1_000);
    const docId = auditTrailDocId(ALICE);
    const saved = await store.get(AUDIT_TRAIL, docId);
    const entries = saved?.entries as Array<Record<string, unknown>>;
    entries[0] = { ...entries[0], note: "변조된 메모" };
    await store.put(AUDIT_TRAIL, docId, { ...saved, entries });

    const view = await readPersistedAuditAll(options(store));

    expect(view.tenants[0].selfValid).toBe(false);
    expect(view.tenants[0].invalidSeq).toEqual([entries[0].seq]);
  });

  it("응답에 uid·이메일·키 원문이 없다(테넌트 라벨·불투명 ID 만)", async () => {
    const store = new CountingStore();
    const entry = appendAudit({
      event: "slot.created",
      actor: ALICE,
      slotId: "slot_opaque_9",
    });
    await persistAuditEntry(entry, { store, now: 1_000, skipGate: true });
    await record(store, BOB, 2_000);

    const view = await readPersistedAuditAll(options(store));
    const serialized = JSON.stringify(view);

    expect(serialized).not.toContain("u_alice");
    expect(serialized).not.toContain("u_bob");
    expect(serialized).toContain(ALICE);
  });

  it("빈 항목 문서도 테넌트로 세되 최신 이벤트는 null 이다", () => {
    const summary = summarizeTrailDoc(ALICE, { tenant: ALICE, entries: [], total: 7, updatedAt: 9_000 });
    expect(summary).toMatchObject({ tenant: ALICE, kept: 0, total: 7, latest: null, selfValid: true, updatedAt: 9_000 });

    const invalid = summarizeTrailDoc("not-a-tenant", { entries: [] });
    expect(invalid).toBeNull();
  });

  it("저장된 항목의 해시는 재계산해도 맞는다(영속 기록 무결성)", async () => {
    const store = new CountingStore();
    await record(store, ALICE, 1_000);
    const saved = await store.get(AUDIT_TRAIL, auditTrailDocId(ALICE));
    const first = (saved?.entries as Array<Record<string, unknown>>)[0];
    const { hash, ...rest } = first;

    expect(hashAuditEntry(rest as unknown as Parameters<typeof hashAuditEntry>[0])).toBe(hash);
  });
});
