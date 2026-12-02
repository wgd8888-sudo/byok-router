/**
 * 팀·워크스페이스 안전 공유.
 *
 * 소유자는 자기 슬롯 일부를 초대 코드로 넘긴다. 코드에는 **일일 호출 한도·만료일·허용 카테고리**가
 * 묶여 있고, 코드 원문은 저장하지 않는다(sha256 해시를 문서 ID 로 쓴다). 초대받은 사람은 코드를
 * 한 번 등록하면 그 범위 안에서만 호출할 수 있고, 소유자는 언제든 폐기할 수 있다.
 *
 * 제3자 유료 키의 풀링·재판매는 이 기능의 대상이 아니다. 자기 키를 자기 팀에 한도와 함께
 * 여는 것까지만 다룬다.
 */
import { createHash, randomBytes } from "node:crypto";
import type { ApiCategory } from "./types";
import { getDocStore, type DocRecord, type DocStore } from "./doc-store";

export const SHARE_INVITES = "shareInvites";
export const SHARE_GRANTS = "shareGrants";
export const SHARE_USAGE = "shareUsage";

const CODE_PATTERN = /^[A-Za-z0-9_-]{16,40}$/;
const MAX_PER_DAY = 10_000;
const MAX_TTL_DAYS = 90;

export interface ShareInvite {
  id: string;
  ownerId: string;
  ownerLabel: string;
  label: string;
  /** 공유할 슬롯 ID 목록. "all" 이면 소유자의 모든 슬롯(카테고리 범위 안). */
  slotIds: string[] | "all";
  categories: ApiCategory[];
  perDayCalls: number;
  expiresAt: number;
  createdAt: number;
  revokedAt: number | null;
}

export interface CreateInviteInput {
  ownerId: string;
  ownerLabel?: string;
  label: string;
  slotIds: string[] | "all";
  categories: ApiCategory[];
  perDayCalls: number;
  ttlDays: number;
}

export type InviteRejectReason = "missing" | "revoked" | "expired" | "malformed";

export function newShareCode(): string {
  return randomBytes(16).toString("base64url");
}

export function isValidShareCode(code: unknown): code is string {
  return typeof code === "string" && CODE_PATTERN.test(code);
}

/** 코드 원문 대신 해시를 문서 ID 로 쓴다(DB 유출 시 코드 재사용 방지). */
export function inviteIdForCode(code: string): string {
  return `inv_${createHash("sha256").update(code, "utf8").digest("hex").slice(0, 32)}`;
}

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function toInvite(id: string, data: Record<string, unknown>): ShareInvite | null {
  const ownerId = typeof data.ownerId === "string" ? data.ownerId : "";
  const label = typeof data.label === "string" ? data.label : "";
  if (!ownerId || !label) return null;
  const slots = data.slotIds;
  const slotIds: string[] | "all" = slots === "all"
    ? "all"
    : Array.isArray(slots)
      ? slots.filter((value): value is string => typeof value === "string")
      : "all";
  const categories = Array.isArray(data.categories)
    ? (data.categories.filter((value): value is ApiCategory => typeof value === "string") as ApiCategory[])
    : [];
  return {
    id,
    ownerId,
    ownerLabel: typeof data.ownerLabel === "string" ? data.ownerLabel : "",
    label,
    slotIds,
    categories,
    perDayCalls: typeof data.perDayCalls === "number" ? data.perDayCalls : 50,
    expiresAt: typeof data.expiresAt === "number" ? data.expiresAt : 0,
    createdAt: typeof data.createdAt === "number" ? data.createdAt : 0,
    revokedAt: typeof data.revokedAt === "number" ? data.revokedAt : null,
  };
}

export function inviteUsable(invite: ShareInvite | null, now = Date.now()): { ok: boolean; reason?: InviteRejectReason } {
  if (!invite) return { ok: false, reason: "missing" };
  if (invite.revokedAt !== null) return { ok: false, reason: "revoked" };
  if (!Number.isFinite(invite.expiresAt) || invite.expiresAt <= now) return { ok: false, reason: "expired" };
  if (invite.perDayCalls < 1) return { ok: false, reason: "malformed" };
  return { ok: true };
}

export async function createShareInvite(
  input: CreateInviteInput,
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<{ invite: ShareInvite; code: string }> {
  if (!input.ownerId) throw new Error("ownerId 가 필요합니다.");
  const label = input.label.trim().slice(0, 60) || "팀 공유";
  const perDayCalls = Math.max(1, Math.min(MAX_PER_DAY, Math.round(input.perDayCalls)));
  const ttlDays = Math.max(1, Math.min(MAX_TTL_DAYS, Math.round(input.ttlDays)));
  const code = newShareCode();
  const invite: ShareInvite = {
    id: inviteIdForCode(code),
    ownerId: input.ownerId,
    ownerLabel: (input.ownerLabel ?? "").slice(0, 60),
    label,
    slotIds: input.slotIds,
    categories: input.categories,
    perDayCalls,
    expiresAt: now + ttlDays * 24 * 60 * 60 * 1000,
    createdAt: now,
    revokedAt: null,
  };
  await store.put(SHARE_INVITES, invite.id, { ...invite });
  return { invite, code };
}

export async function loadInviteByCode(code: string, store: DocStore = getDocStore()): Promise<ShareInvite | null> {
  if (!isValidShareCode(code)) return null;
  const data = await store.get(SHARE_INVITES, inviteIdForCode(code));
  if (!data) return null;
  return toInvite(inviteIdForCode(code), data);
}

export async function listShareInvites(
  ownerId: string,
  store: DocStore = getDocStore(),
): Promise<ShareInvite[]> {
  const docs = await store.list(SHARE_INVITES, 200);
  return docs
    .map((doc) => toInvite(doc.id, doc.data))
    .filter((invite): invite is ShareInvite => invite !== null && invite.ownerId === ownerId)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function revokeShareInvite(
  ownerId: string,
  id: string,
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<boolean> {
  const data = await store.get(SHARE_INVITES, id);
  if (!data) return false;
  const invite = toInvite(id, data);
  if (!invite || invite.ownerId !== ownerId) return false;
  await store.patch(SHARE_INVITES, id, { revokedAt: now });
  return true;
}

export interface ShareGrant {
  inviteId: string;
  uid: string;
  redeemedAt: number;
}

function grantId(inviteId: string, uid: string): string {
  return `${inviteId}_${createHash("sha256").update(uid, "utf8").digest("hex").slice(0, 16)}`;
}

/** 코드를 등록한다. 만료·폐기된 코드는 거부하고, 이미 등록한 사용자는 그대로 통과시킨다. */
export async function redeemShareInvite(
  code: string,
  uid: string,
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<{ ok: true; invite: ShareInvite } | { ok: false; reason: InviteRejectReason; message: string }> {
  const invite = await loadInviteByCode(code, store);
  const usable = inviteUsable(invite, now);
  if (!usable.ok || !invite) {
    const reason = usable.reason ?? "missing";
    const message =
      reason === "expired"
        ? "초대가 만료되었습니다. 소유자에게 새 코드를 요청하세요."
        : reason === "revoked"
          ? "소유자가 이 초대를 폐기했습니다."
          : "초대 코드를 찾을 수 없습니다.";
    return { ok: false, reason, message };
  }
  const id = grantId(invite.id, uid);
  const existing = await store.get(SHARE_GRANTS, id);
  if (!existing) {
    await store.put(SHARE_GRANTS, id, { inviteId: invite.id, uid, redeemedAt: now });
  }
  return { ok: true, invite };
}

export async function hasGrant(
  inviteId: string,
  uid: string,
  store: DocStore = getDocStore(),
): Promise<boolean> {
  return (await store.get(SHARE_GRANTS, grantId(inviteId, uid))) !== null;
}

export interface ShareUsageSnapshot {
  allowed: boolean;
  used: number;
  limit: number;
  remaining: number;
  dayKey: string;
}

function usageId(inviteId: string, uid: string, day: string): string {
  return `${inviteId}_${day}_${createHash("sha256").update(uid, "utf8").digest("hex").slice(0, 12)}`;
}

export async function peekShareUsage(
  inviteId: string,
  uid: string,
  limit: number,
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<ShareUsageSnapshot> {
  const day = dayKey(now);
  const data = await store.get(SHARE_USAGE, usageId(inviteId, uid, day));
  const used = typeof data?.calls === "number" ? data.calls : 0;
  return { allowed: used < limit, used, limit, remaining: Math.max(0, limit - used), dayKey: day };
}

/** 호출 1건을 소비한다. 한도를 넘으면 아무것도 쓰지 않고 거부한다. */
export async function consumeShareUsage(
  inviteId: string,
  uid: string,
  limit: number,
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<ShareUsageSnapshot> {
  const day = dayKey(now);
  const id = usageId(inviteId, uid, day);
  try {
    // 동시 호출이 겹쳐도 한도를 넘기지 않도록 읽기·판단·증가를 저장소 안에서 원자적으로 한다.
    const result = await store.atomicIncrement(SHARE_USAGE, id, (current) => {
      const used = typeof current?.calls === "number" ? current.calls : 0;
      if (used >= limit) return { commit: false };
      return {
        commit: true,
        increment: { calls: 1 },
        set: { inviteId, uid, dayKey: day, updatedAt: now },
      };
    });
    const used = typeof result.data?.calls === "number" ? result.data.calls : 0;
    if (!result.committed) {
      return { allowed: false, used, limit, remaining: 0, dayKey: day };
    }
    return { allowed: true, used, limit, remaining: Math.max(0, limit - used), dayKey: day };
  } catch {
    // 원자적 경로 자체가 실패하면(저장소 장애) 예전 방식으로 최소한 기록한다 — 호출을 막지 않는 쪽을 택한다.
    const data = await store.get(SHARE_USAGE, id);
    const used = typeof data?.calls === "number" ? data.calls : 0;
    if (used >= limit) {
      return { allowed: false, used, limit, remaining: 0, dayKey: day };
    }
    const next = used + 1;
    await store.put(SHARE_USAGE, id, { inviteId, uid, dayKey: day, calls: next, updatedAt: now });
    return { allowed: true, used: next, limit, remaining: Math.max(0, limit - next), dayKey: day };
  }
}

export interface InviteUsageToday {
  inviteId: string;
  used: number;
  limit: number;
  remaining: number;
  /** 오늘 이 초대로 호출한 서로 다른 사용자 수. */
  callers: number;
  dayKey: string;
}

/**
 * 초대별 오늘 사용량 합계 — 소유자 화면용 읽기 전용 조회.
 *
 * 사용 기록은 (초대, 사용자, 날짜) 단위 문서라서, 초대 하나의 오늘 합계는 오늘 문서를 모아 더한다.
 * 최근 500건 창에서 오늘 것만 합산하며(개인·팀 규모 전제), 한도 판정에는 쓰지 않는다.
 * 조회가 실패해도 화면이 깨지지 않도록 0 부터 시작한 합계를 돌려준다.
 */
export async function shareUsageToday(
  invites: Array<Pick<ShareInvite, "id" | "perDayCalls">>,
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<Map<string, InviteUsageToday>> {
  const day = dayKey(now);
  const totals = new Map<string, InviteUsageToday>();
  for (const invite of invites) {
    totals.set(invite.id, {
      inviteId: invite.id,
      used: 0,
      limit: invite.perDayCalls,
      remaining: Math.max(0, invite.perDayCalls),
      callers: 0,
      dayKey: day,
    });
  }
  if (totals.size === 0) return totals;

  let docs: DocRecord[];
  try {
    docs = await store.list(SHARE_USAGE, 500);
  } catch {
    return totals;
  }
  for (const doc of docs) {
    if (doc.data.dayKey !== day) continue;
    const inviteId = typeof doc.data.inviteId === "string" ? doc.data.inviteId : "";
    const entry = totals.get(inviteId);
    if (!entry) continue;
    const calls = typeof doc.data.calls === "number" ? doc.data.calls : 0;
    entry.used += calls;
    if (calls > 0) entry.callers += 1;
  }
  for (const entry of totals.values()) entry.remaining = Math.max(0, entry.limit - entry.used);
  return totals;
}

export interface ShareCategoryCheck {
  allowed: boolean;
  blocked: ApiCategory[];
}

/** 공유 범위에 들어오는 카테고리만 통과시킨다. 목록이 비었으면 전부 허용. */
export function categoryAllowed(invite: ShareInvite, category: ApiCategory): ShareCategoryCheck {
  if (invite.categories.length === 0) return { allowed: true, blocked: [] };
  const allowed = invite.categories.includes(category);
  return { allowed, blocked: allowed ? [] : [category] };
}
