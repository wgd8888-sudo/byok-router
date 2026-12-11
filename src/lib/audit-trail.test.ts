import { beforeEach, describe, expect, it } from "vitest";
import { appendAudit, auditActorLabel, resetAudit } from "./audit";
import {
  AUDIT_TRAIL,
  AUDIT_TRAIL_LIMIT,
  AUDIT_TRAIL_MAX_WRITES_PER_HOUR,
  auditTrailDocId,
  auditTrailGateState,
  isTrailEntry,
  persistAuditEntry,
  readPersistedAudit,
  resetAuditTrailGateForTests,
  shouldPersistAudit,
  trailEntry,
} from "./audit-trail";
import { MemoryDocStore, type DocStore } from "./doc-store";
import type { AuditEntry } from "./types";

const ALICE = auditActorLabel("u_alice");
const BOB = auditActorLabel("u_bob");

let store: MemoryDocStore;

beforeEach(() => {
  resetAudit();
  resetAuditTrailGateForTests();
  store = new MemoryDocStore();
});

function securityEntry(note = "슬롯 등록"): AuditEntry {
  return appendAudit({ event: "slot.created", actor: ALICE, slotId: "slot_test_1", providerId: "openai", note });
}

async function storedDoc(actor = ALICE): Promise<Record<string, unknown> | null> {
  return store.get(AUDIT_TRAIL, auditTrailDocId(actor));
}

describe("persistAuditEntry — 보안 이벤트만 테넌트 문서에 남긴다", () => {
  it("보안 이벤트는 저장하고 프록시 같은 잦은 이벤트는 건드리지 않는다", async () => {
    expect(shouldPersistAudit("slot.deleted")).toBe(true);
    expect(shouldPersistAudit("session.revoke_all")).toBe(true);
    expect(shouldPersistAudit("proxy.request")).toBe(false);
    expect(shouldPersistAudit("proxy.success")).toBe(false);

    await expect(persistAuditEntry(securityEntry(), { store })).resolves.toEqual({ persisted: true, reason: "ok" });
    const proxyEntry = appendAudit({ event: "proxy.request", actor: ALICE });
    await expect(persistAuditEntry(proxyEntry, { store })).resolves.toEqual({ persisted: false, reason: "not_selected" });

    const doc = await storedDoc();
    expect(doc).not.toBeNull();
    expect((doc?.entries as unknown[]).length).toBe(1);
    expect(doc?.total).toBe(1);
    expect(doc?.tenant).toBe(ALICE);
    expect(await store.list(AUDIT_TRAIL)).toHaveLength(1);
  });

  it("테넌트마다 문서가 하나씩이고 서로 섞이지 않는다", async () => {
    await persistAuditEntry(securityEntry("앨리스 등록"), { store });
    const bobEntry = appendAudit({ event: "slot.kill", actor: BOB, slotId: "slot_bob" });
    await persistAuditEntry(bobEntry, { store });

    const alice = await readPersistedAudit(ALICE, { store });
    const bob = await readPersistedAudit(BOB, { store });

    expect(alice.entries).toHaveLength(1);
    expect(alice.entries[0].note).toBe("앨리스 등록");
    expect(bob.entries).toHaveLength(1);
    expect(bob.entries[0].event).toBe("slot.kill");
    expect(await store.list(AUDIT_TRAIL)).toHaveLength(2);
  });

  it("최근 40건만 남기고 누적 건수는 따로 센다", async () => {
    for (let index = 0; index < AUDIT_TRAIL_LIMIT + 5; index += 1) {
      const entry = appendAudit({ event: "slot.created", actor: ALICE, note: `등록 ${index}` });
      await persistAuditEntry(entry, { store, now: 1_000 + index });
    }

    const doc = await storedDoc();
    const entries = doc?.entries as AuditEntry[];
    expect(entries).toHaveLength(AUDIT_TRAIL_LIMIT);
    expect(doc?.total).toBe(AUDIT_TRAIL_LIMIT + 5);
    // 최신순이고 마지막(최신) 항목이 맨 앞이다.
    expect(entries[0].note).toBe(`등록 ${AUDIT_TRAIL_LIMIT + 4}`);
    expect(entries[entries.length - 1].note).toBe("등록 5");
  });

  it("uid·이메일·키·본문 같은 원문은 문서에 없다(허용 필드만)", async () => {
    const entry = appendAudit({ event: "slot.created", actor: ALICE, slotId: "slot_test_1", providerId: "openai" });
    await persistAuditEntry(entry, { store });

    const doc = (await storedDoc()) ?? {};
    expect(Object.keys(doc).sort()).toEqual(["entries", "tenant", "total", "updatedAt"]);
    const serialized = JSON.stringify(doc);
    for (const forbidden of ["u_alice", "@example.com", "sk-", "apiKey", "ownerId", "authorization"]) {
      expect(serialized).not.toContain(forbidden);
    }
    const saved = (doc.entries as AuditEntry[])[0];
    expect(saved.actor).toBe(ALICE);
    expect(isTrailEntry(saved)).toBe(true);
  });

  it("같은 항목은 두 번 쓰지 않는다(재시도·중복 방지)", async () => {
    const entry = securityEntry();
    await expect(persistAuditEntry(entry, { store })).resolves.toEqual({ persisted: true, reason: "ok" });
    await expect(persistAuditEntry(entry, { store })).resolves.toEqual({ persisted: false, reason: "duplicate" });

    const doc = await storedDoc();
    expect((doc?.entries as unknown[]).length).toBe(1);
    expect(doc?.total).toBe(1);
  });

  it("프로세스당 시간당 상한을 넘으면 조용히 건너뛴다", async () => {
    let lastResult = await persistAuditEntry(appendAudit({ event: "slot.created", actor: ALICE, note: "0" }), {
      store,
      now: 1_000,
    });
    for (let index = 1; index < AUDIT_TRAIL_MAX_WRITES_PER_HOUR; index += 1) {
      lastResult = await persistAuditEntry(
        appendAudit({ event: "slot.created", actor: ALICE, note: `${index}` }),
        { store, now: 1_000 + index },
      );
    }
    expect(lastResult).toEqual({ persisted: true, reason: "ok" });
    expect(auditTrailGateState().writes).toBe(AUDIT_TRAIL_MAX_WRITES_PER_HOUR);

    const blocked = await persistAuditEntry(appendAudit({ event: "slot.deleted", actor: ALICE }), {
      store,
      now: 2_000,
    });
    expect(blocked).toEqual({ persisted: false, reason: "rate_limited" });

    const doc = await storedDoc();
    expect(doc?.total).toBe(AUDIT_TRAIL_MAX_WRITES_PER_HOUR);

    // 한 시간이 지나면 다시 쓴다.
    const nextWindow = await persistAuditEntry(appendAudit({ event: "slot.deleted", actor: ALICE }), {
      store,
      now: 1_000 + 60 * 60 * 1_000,
    });
    expect(nextWindow).toEqual({ persisted: true, reason: "ok" });
  });

  it("테넌트 라벨이 아니면(주체 없음) 저장하지 않는다", async () => {
    const entry = appendAudit({ event: "slot.created", note: "주체 없음" });
    await expect(persistAuditEntry(entry, { store })).resolves.toEqual({ persisted: false, reason: "invalid_tenant" });
    expect(await store.list(AUDIT_TRAIL)).toHaveLength(0);
  });

  it("저장소 오류는 흡수하고 원래 요청을 막지 않는다", async () => {
    const failing: DocStore = {
      kind: "memory",
      get: async () => null,
      put: async () => undefined,
      patch: async () => ({}),
      delete: async () => false,
      list: async () => [],
      atomicIncrement: async () => {
        throw new Error("firestore down");
      },
    };
    await expect(persistAuditEntry(securityEntry(), { store: failing })).resolves.toEqual({
      persisted: false,
      reason: "store_error",
    });
  });

  it("문서 ID 는 테넌트 라벨이고, 형식이 벗어난 값은 해시해 원문을 노출하지 않는다", () => {
    expect(auditTrailDocId(ALICE)).toBe(ALICE);
    const hashed = auditTrailDocId("u_alice");
    expect(hashed.startsWith("x_")).toBe(true);
    expect(hashed).not.toContain("u_alice");
  });

  it("허용 목록 밖 필드는 저장 항목에 들어가지 않는다", () => {
    const entry = { ...securityEntry(), ownerId: "u_alice", email: "alice@example.com" } as unknown as AuditEntry;
    const record = trailEntry(entry);
    expect(record).not.toHaveProperty("ownerId");
    expect(record).not.toHaveProperty("email");
  });
});

describe("readPersistedAudit — 영속 기록 조회", () => {
  it("문서가 없으면 available:true · 빈 목록이다", async () => {
    const view = await readPersistedAudit(ALICE, { store });
    expect(view).toMatchObject({ available: true, tenant: ALICE, kept: 0, total: 0, selfValid: true });
    expect(view.entries).toEqual([]);
  });

  it("limit 으로 개수를 줄여도 보관 건수는 그대로 알린다", async () => {
    for (let index = 0; index < 5; index += 1) {
      await persistAuditEntry(appendAudit({ event: "slot.created", actor: ALICE, note: `${index}` }), { store });
    }
    const view = await readPersistedAudit(ALICE, { store, limit: 2 });
    expect(view.entries).toHaveLength(2);
    expect(view.kept).toBe(5);
    expect(view.total).toBe(5);
  });

  it("저장된 항목을 변조하면 selfValid:false 와 해당 seq 를 알린다", async () => {
    const entry = securityEntry();
    await persistAuditEntry(entry, { store });

    const doc = (await storedDoc()) ?? {};
    const entries = doc.entries as AuditEntry[];
    await store.put(AUDIT_TRAIL, auditTrailDocId(ALICE), {
      ...doc,
      entries: [{ ...entries[0], note: "변조된 메모" }],
    });

    const view = await readPersistedAudit(ALICE, { store });
    expect(view.selfValid).toBe(false);
    expect(view.invalidSeq).toEqual([entry.seq]);
    expect(view.entries[0].note).toBe("변조된 메모");
  });

  it("형식이 잘못된 테넌트 라벨은 읽지 않는다", async () => {
    const view = await readPersistedAudit("u_alice", { store });
    expect(view).toMatchObject({ available: false, tenant: "", entries: [] });
  });

  it("저장소 조회 실패는 available:false 로 알린다", async () => {
    const failing: DocStore = {
      kind: "memory",
      get: async () => {
        throw new Error("boom");
      },
      put: async () => undefined,
      patch: async () => ({}),
      delete: async () => false,
      list: async () => [],
      atomicIncrement: async () => ({ committed: false, data: null, attempts: 1 }),
    };
    const view = await readPersistedAudit(ALICE, { store: failing });
    expect(view.available).toBe(false);
  });
});
