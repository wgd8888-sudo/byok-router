import { beforeEach, describe, expect, it } from "vitest";
import { MemoryDocStore, type DocStore } from "./doc-store";
import {
  categoryAllowed,
  consumeShareUsage,
  createShareInvite,
  hasGrant,
  inviteIdForCode,
  inviteUsable,
  isValidShareCode,
  listShareInvites,
  loadInviteByCode,
  peekShareUsage,
  redeemShareInvite,
  revokeShareInvite,
  shareUsageToday,
} from "./sharing";

const NOW = Date.UTC(2026, 10, 30, 3, 0, 0);
let store: MemoryDocStore;

beforeEach(() => {
  store = new MemoryDocStore();
});

async function makeInvite(code?: string) {
  return createShareInvite(
    {
      ownerId: "u_owner",
      label: "팀 공유",
      slotIds: ["slot_a", "slot_b"],
      categories: ["ai"],
      perDayCalls: 3,
      ttlDays: 7,
    },
    store,
    NOW,
  );
}

describe("share invites", () => {
  it("코드는 원문이 아니라 해시를 문서 ID 로 저장한다", async () => {
    const { invite, code } = await makeInvite();
    expect(isValidShareCode(code)).toBe(true);
    expect(invite.id).toBe(inviteIdForCode(code));
    expect(invite.id.startsWith("inv_")).toBe(true);
    expect(invite.id).not.toContain(code);
  });

  it("코드로 다시 찾을 수 있다", async () => {
    const { code } = await makeInvite();
    const loaded = await loadInviteByCode(code, store);
    expect(loaded).toMatchObject({ ownerId: "u_owner", perDayCalls: 3, slotIds: ["slot_a", "slot_b"] });
  });

  it("형식이 틀린 코드는 null", async () => {
    expect(await loadInviteByCode("short", store)).toBeNull();
    expect(await loadInviteByCode("x".repeat(40), store)).toBeNull();
  });

  it("등록하면 권한이 생기고 다시 등록해도 한 번만 기록된다", async () => {
    const { invite, code } = await makeInvite();
    const first = await redeemShareInvite(code, "u_member", store, NOW);
    expect(first.ok).toBe(true);
    expect(await hasGrant(invite.id, "u_member", store)).toBe(true);
    const second = await redeemShareInvite(code, "u_member", store, NOW + 1000);
    expect(second.ok).toBe(true);
    expect(await hasGrant(invite.id, "u_member", store)).toBe(true);
  });

  it("만료된 초대는 거부한다", async () => {
    const { code } = await makeInvite();
    const result = await redeemShareInvite(code, "u_member", store, NOW + 8 * 24 * 60 * 60 * 1000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
  });

  it("폐기한 초대는 거부한다", async () => {
    const { invite, code } = await makeInvite();
    expect(await revokeShareInvite("u_owner", invite.id, store, NOW)).toBe(true);
    const result = await redeemShareInvite(code, "u_member", store, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("revoked");
  });

  it("남의 초대는 폐기할 수 없다", async () => {
    const { invite } = await makeInvite();
    expect(await revokeShareInvite("u_other", invite.id, store, NOW)).toBe(false);
  });

  it("소유자별 목록만 돌려준다", async () => {
    await makeInvite();
    await createShareInvite(
      { ownerId: "u_other", label: "다른 팀", slotIds: "all", categories: [], perDayCalls: 10, ttlDays: 1 },
      store,
      NOW,
    );
    const mine = await listShareInvites("u_owner", store);
    expect(mine).toHaveLength(1);
    expect(mine[0].ownerId).toBe("u_owner");
  });

  it("일일 한도를 넘으면 호출을 거부한다", async () => {
    const { invite } = await makeInvite();
    for (let i = 0; i < 3; i += 1) {
      const usage = await consumeShareUsage(invite.id, "u_member", 3, store, NOW);
      expect(usage.allowed).toBe(true);
      expect(usage.used).toBe(i + 1);
    }
    const blocked = await consumeShareUsage(invite.id, "u_member", 3, store, NOW);
    expect(blocked).toMatchObject({ allowed: false, used: 3, remaining: 0 });
  });

  it("엿보기는 카운터를 올리지 않는다", async () => {
    const { invite } = await makeInvite();
    await consumeShareUsage(invite.id, "u_member", 3, store, NOW);
    const peek = await peekShareUsage(invite.id, "u_member", 3, store, NOW);
    expect(peek.used).toBe(1);
    expect(peek.remaining).toBe(2);
  });

  it("호출자는 서로의 카운터를 공유하지 않는다", async () => {
    const { invite } = await makeInvite();
    await consumeShareUsage(invite.id, "u_a", 1, store, NOW);
    const other = await consumeShareUsage(invite.id, "u_b", 1, store, NOW);
    expect(other.allowed).toBe(true);
  });

  it("동시에 몰려도 한도까지만 허용하고 호출 수가 유실되지 않는다", async () => {
    const { invite } = await makeInvite();
    const results = await Promise.all(
      Array.from({ length: 30 }, () => consumeShareUsage(invite.id, "u_parallel", 5, store, NOW)),
    );
    expect(results.filter((usage) => usage.allowed)).toHaveLength(5);
    const peek = await peekShareUsage(invite.id, "u_parallel", 5, store, NOW);
    expect(peek.used).toBe(5);
    expect(peek.remaining).toBe(0);
    const granted = results.filter((usage) => usage.allowed).map((usage) => usage.used);
    expect([...granted].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it("원자적 경로가 실패해도 호출을 막지 않고 예전 방식으로 기록한다", async () => {
    const { invite } = await makeInvite();
    const inner = new MemoryDocStore();
    const broken: DocStore = {
      kind: inner.kind,
      get: (collection, id) => inner.get(collection, id),
      put: (collection, id, data) => inner.put(collection, id, data),
      patch: (collection, id, partial) => inner.patch(collection, id, partial),
      delete: (collection, id) => inner.delete(collection, id),
      list: (collection, limit) => inner.list(collection, limit),
      atomicIncrement: async () => {
        throw new Error("store down");
      },
    };
    const first = await consumeShareUsage(invite.id, "u_member", 2, broken, NOW);
    expect(first).toMatchObject({ allowed: true, used: 1 });
    const second = await consumeShareUsage(invite.id, "u_member", 2, broken, NOW);
    expect(second).toMatchObject({ allowed: true, used: 2, remaining: 0 });
    const third = await consumeShareUsage(invite.id, "u_member", 2, broken, NOW);
    expect(third.allowed).toBe(false);
  });

  it("카테고리 범위를 지킨다", async () => {
    const { invite } = await makeInvite();
    expect(categoryAllowed(invite, "ai").allowed).toBe(true);
    expect(categoryAllowed(invite, "maps").allowed).toBe(false);
    const all = { ...invite, categories: [] as typeof invite.categories };
    expect(categoryAllowed(all, "maps").allowed).toBe(true);
  });

  it("초대 상태를 요약한다", async () => {
    const { invite } = await makeInvite();
    expect(inviteUsable(invite, NOW).ok).toBe(true);
    expect(inviteUsable({ ...invite, revokedAt: NOW }, NOW).reason).toBe("revoked");
    expect(inviteUsable(null, NOW).reason).toBe("missing");
  });
});

describe("invite usage summary", () => {
  it("초대별 오늘 사용량과 남은 한도를 모은다", async () => {
    const { invite } = await makeInvite();
    await consumeShareUsage(invite.id, "u_a", 5, store, NOW);
    await consumeShareUsage(invite.id, "u_a", 5, store, NOW);
    await consumeShareUsage(invite.id, "u_b", 5, store, NOW);

    const totals = await shareUsageToday([{ id: invite.id, perDayCalls: 5 }], store, NOW);
    const summary = totals.get(invite.id);
    expect(summary).toMatchObject({ used: 3, limit: 5, remaining: 2, callers: 2 });
  });

  it("다른 날·다른 초대의 사용량은 세지 않는다", async () => {
    const first = await makeInvite();
    const second = await createShareInvite(
      { ownerId: "u_owner", label: "둘째", slotIds: "all", categories: [], perDayCalls: 7, ttlDays: 7 },
      store,
      NOW,
    );
    await consumeShareUsage(first.invite.id, "u_a", 5, store, NOW);
    await consumeShareUsage(second.invite.id, "u_a", 7, store, NOW);
    // 하루 전 사용량은 오늘 합계에서 빠진다.
    await consumeShareUsage(first.invite.id, "u_a", 5, store, NOW - 24 * 60 * 60 * 1000);

    const totals = await shareUsageToday(
      [
        { id: first.invite.id, perDayCalls: first.invite.perDayCalls },
        { id: second.invite.id, perDayCalls: second.invite.perDayCalls },
      ],
      store,
      NOW,
    );
    expect(totals.get(first.invite.id)).toMatchObject({ used: 1, limit: 3, remaining: 2 });
    expect(totals.get(second.invite.id)).toMatchObject({ used: 1, limit: 7, remaining: 6 });
  });

  it("사용 기록이 없는 초대도 0 으로 채워 돌려준다", async () => {
    const { invite } = await makeInvite();
    const totals = await shareUsageToday([{ id: invite.id, perDayCalls: 10 }], store, NOW);
    expect(totals.get(invite.id)).toMatchObject({ used: 0, remaining: 10, callers: 0 });
  });

  it("조회가 실패해도 초대 목록을 깨지 않는다", async () => {
    const inner = new MemoryDocStore();
    const broken: DocStore = {
      kind: inner.kind,
      get: (collection, id) => inner.get(collection, id),
      put: (collection, id, data) => inner.put(collection, id, data),
      patch: (collection, id, partial) => inner.patch(collection, id, partial),
      delete: (collection, id) => inner.delete(collection, id),
      list: async () => {
        throw new Error("store down");
      },
      atomicIncrement: (collection, id, decide, options) => inner.atomicIncrement(collection, id, decide, options),
    };
    const totals = await shareUsageToday([{ id: "inv_x", perDayCalls: 4 }], broken, NOW);
    expect(totals.get("inv_x")).toMatchObject({ used: 0, remaining: 4 });
  });
});
