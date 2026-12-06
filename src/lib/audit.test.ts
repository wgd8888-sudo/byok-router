import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendAudit,
  auditActorLabel,
  auditTenants,
  auditTotal,
  belongsToTenant,
  hashAuditEntry,
  isAuditActorLabel,
  listAudit,
  queryAudit,
  resetAudit,
  verifyAuditChain,
} from "./audit";

const ALICE = auditActorLabel("u_alice");
const BOB = auditActorLabel("u_bob");
const ADMIN = auditActorLabel("admin");

beforeEach(() => {
  resetAudit();
});

afterEach(() => {
  resetAudit();
});

describe("auditActorLabel", () => {
  it("ownerId 를 t_ + 12자 해시 라벨로 바꾸고 원문을 담지 않는다", () => {
    expect(ALICE).toMatch(/^t_[a-f0-9]{12}$/);
    expect(ALICE).not.toContain("alice");
    expect(ADMIN).not.toBe(ALICE);
    expect(auditActorLabel("u_alice")).toBe(ALICE);
    expect(auditActorLabel("u_alice2")).not.toBe(ALICE);
  });

  it("라벨 형식을 검사한다", () => {
    expect(isAuditActorLabel(ALICE)).toBe(true);
    expect(isAuditActorLabel("me")).toBe(false);
    expect(isAuditActorLabel("t_SHORT")).toBe(false);
    expect(isAuditActorLabel(undefined)).toBe(false);
  });
});

describe("appendAudit 주체 기록", () => {
  it("항목에 주체를 남기고 체인을 유지한다", () => {
    appendAudit({ event: "proxy.request", actor: ALICE, note: "첫 요청" });
    appendAudit({ event: "proxy.request", actor: BOB, note: "둘째 요청" });

    const [latest, first] = listAudit();
    expect(latest.actor).toBe(BOB);
    expect(first.actor).toBe(ALICE);
    expect(verifyAuditChain().valid).toBe(true);
    expect(auditTotal()).toBe(2);
  });

  it("주체·대상 테넌트를 바꾸면 체인이 깨진다", () => {
    appendAudit({ event: "proxy.success", actor: ALICE, ownerActor: BOB });
    const [entry] = listAudit();

    const tamperedActor = { ...entry, actor: BOB };
    expect(verifyAuditChain([tamperedActor]).valid).toBe(false);

    const tamperedOwner = { ...entry, ownerActor: ADMIN };
    expect(verifyAuditChain([tamperedOwner]).valid).toBe(false);
  });

  it("주체를 바꾸고 해시까지 다시 맞춰도 다음 항목의 연결이 끊긴다", () => {
    appendAudit({ event: "proxy.request", actor: ALICE });
    appendAudit({ event: "proxy.success", actor: ALICE });
    const [second, first] = listAudit();

    const { hash: _hash, ...rest } = { ...first, actor: BOB };
    const rehashedFirst = { ...rest, hash: hashAuditEntry(rest) };
    expect(verifyAuditChain([second, rehashedFirst]).valid).toBe(false);
  });

  it("주체가 없는 항목도 체인 검증에 포함된다", () => {
    appendAudit({ event: "proxy.blocked", note: "주체 없음" });
    const [entry] = listAudit();
    expect(entry.actor).toBeUndefined();
    expect(verifyAuditChain().valid).toBe(true);
  });
});

describe("belongsToTenant", () => {
  it("실행 주체이거나 데이터 소유자일 때 관련 항목으로 본다", () => {
    appendAudit({ event: "proxy.success", actor: BOB, ownerActor: ALICE });
    const [entry] = listAudit();
    expect(belongsToTenant(entry, ALICE)).toBe(true);
    expect(belongsToTenant(entry, BOB)).toBe(true);
    expect(belongsToTenant(entry, ADMIN)).toBe(false);
  });
});

describe("auditTenants", () => {
  it("실행 주체와 소유 테넌트를 모두 세고 많이 쌓인 순서로 정렬한다", () => {
    appendAudit({ event: "proxy.request", actor: ALICE });
    appendAudit({ event: "proxy.success", actor: ALICE });
    appendAudit({ event: "proxy.success", actor: BOB, ownerActor: ALICE });

    const tenants = auditTenants();
    const alice = tenants.find((tenant) => tenant.actor === ALICE);
    const bob = tenants.find((tenant) => tenant.actor === BOB);
    expect(alice).toMatchObject({ count: 3, firstSeq: 1, lastSeq: 3 });
    expect(bob).toMatchObject({ count: 1, firstSeq: 3, lastSeq: 3 });
    expect(tenants[0].actor).toBe(ALICE);
  });

  it("주체와 소유자가 같으면 한 번만 센다", () => {
    appendAudit({ event: "proxy.success", actor: ALICE, ownerActor: ALICE });
    expect(auditTenants()).toEqual([{ actor: ALICE, count: 1, firstSeq: 1, lastSeq: 1 }]);
  });
});

describe("queryAudit", () => {
  beforeEach(() => {
    appendAudit({ event: "slot.created", actor: ALICE });
    appendAudit({ event: "proxy.request", actor: ALICE });
    appendAudit({ event: "slot.created", actor: BOB });
    appendAudit({ event: "proxy.success", actor: BOB, ownerActor: ALICE });
    appendAudit({ event: "slot.created", actor: ADMIN });
  });

  it("관리자는 기본으로 전체를 본다", () => {
    const result = queryAudit({ isAdmin: true, selfActor: ADMIN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope).toBe("all");
    expect(result.actor).toBeNull();
    expect(result.entries).toHaveLength(5);
    expect(result.total).toBe(5);
    expect(result.tenants?.map((tenant) => tenant.actor)).toEqual([ALICE, BOB, ADMIN]);
    expect(result.chain).toMatchObject({ valid: true, checked: 5, scope: "global" });
  });

  it("관리자는 특정 테넌트로 좁힐 수 있다(내 키로 일어난 일 포함)", () => {
    const result = queryAudit({ owner: ALICE, isAdmin: true, selfActor: ADMIN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope).toBe("tenant");
    expect(result.actor).toBe(ALICE);
    expect(result.matched).toBe(3);
    expect(result.entries.map((entry) => entry.event)).toEqual([
      "proxy.success",
      "proxy.request",
      "slot.created",
    ]);
    expect(result.chain.valid).toBe(true);
  });

  it("관리자의 owner=me 는 자기 테넌트로 좁힌다", () => {
    const result = queryAudit({ owner: "me", isAdmin: true, selfActor: ADMIN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.actor).toBe(ADMIN);
    expect(result.entries).toHaveLength(1);
  });

  it("사용자는 본인 테넌트만 보고, 총계도 본인 것만 알린다", () => {
    const result = queryAudit({ isAdmin: false, selfActor: ALICE });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope).toBe("self");
    expect(result.actor).toBe(ALICE);
    expect(result.entries).toHaveLength(3);
    expect(result.total).toBe(3);
    expect(result.tenants).toBeNull();
    expect(result.chain.checked).toBe(5);
  });

  it("사용자가 다른 테넌트를 요청하면 거부한다", () => {
    const result = queryAudit({ owner: BOB, isAdmin: false, selfActor: ALICE });
    expect(result).toEqual(
      expect.objectContaining({ ok: false, code: "forbidden_owner" }),
    );
  });

  it("사용자의 owner=all/me 는 본인 범위로 처리한다", () => {
    for (const owner of ["all", "me", ""]) {
      const result = queryAudit({ owner, isAdmin: false, selfActor: ALICE });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.actor).toBe(ALICE);
      expect(result.entries.every((entry) => belongsToTenant(entry, ALICE))).toBe(true);
    }
  });

  it("형식이 틀린 owner 는 invalid_owner 로 거부한다", () => {
    const result = queryAudit({ owner: "u_alice", isAdmin: true, selfActor: ADMIN });
    expect(result).toEqual(expect.objectContaining({ ok: false, code: "invalid_owner" }));
  });

  it("limit 을 정규화하고 최신순으로 자른다", () => {
    const result = queryAudit({ limit: 2, isAdmin: true, selfActor: ADMIN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((entry) => entry.seq)).toEqual([5, 4]);
    expect(result.matched).toBe(5);

    const tiny = queryAudit({ limit: -3, isAdmin: true, selfActor: ADMIN });
    expect(tiny.ok && tiny.entries).toHaveLength(1);
  });

  it("필터 결과가 비어도 전체 체인 검증은 그대로 유효하다", () => {
    const result = queryAudit({ owner: "t_000000000000", isAdmin: true, selfActor: ADMIN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries).toHaveLength(0);
    expect(result.matched).toBe(0);
    expect(result.chain).toMatchObject({ valid: true, checked: 5 });
  });
});
