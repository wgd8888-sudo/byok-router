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
/** 초대·날짜 단위 합계 문서(소유자 화면용). 한도 판정은 `shareUsage` 가 맡는다. */
export const SHARE_USAGE_DAILY = "shareUsageDaily";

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
  return `${inviteId}_${day}_${callerHash(uid)}`;
}

/** 호출자 uid 를 문서 ID·집계 키에 그대로 드러내지 않도록 짧은 해시로 쓴다. */
function callerHash(uid: string): string {
  return createHash("sha256").update(uid, "utf8").digest("hex").slice(0, 12);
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

/**
 * 호출 1건을 소비한다. 한도를 넘으면 아무것도 쓰지 않고 거부한다.
 */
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
    await recordShareUsageDaily(inviteId, uid, store, now);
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
    await recordShareUsageDaily(inviteId, uid, store, now);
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
 * 하루 집계 문서에 이름을 남기는 호출자 최대 수.
 * 호출자가 아주 많아도 문서 크기가 커지지 않게 하고, 넘으면 `callers` 는 덜 세는 쪽을 택한다(화면용 값).
 */
const MAX_TRACKED_DAILY_CALLERS = 200;

function dailyUsageId(inviteId: string, day: string): string {
  return `${inviteId}_${day}`;
}

/**
 * 초대·날짜 단위 합계(`shareUsageDaily`)를 갱신한다.
 *
 * 한도 판정은 계속 (초대, 사용자, 날짜) 문서(`shareUsage`)가 맡고, 이 문서는 소유자 화면의 합계만 센다.
 * `calls` 는 호출마다, `callers` 는 그날 처음 보는 호출자일 때만 원자적으로 더한다.
 * 집계는 부가 기능이므로 실패해도 호출·한도 판정은 그대로 진행한다.
 */
export async function recordShareUsageDaily(
  inviteId: string,
  uid: string,
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<void> {
  const day = dayKey(now);
  const key = callerHash(uid);
  try {
    await store.atomicIncrement(SHARE_USAGE_DAILY, dailyUsageId(inviteId, day), (current) => {
      const seen = Array.isArray(current?.callerKeys)
        ? current.callerKeys.filter((value): value is string => typeof value === "string")
        : [];
      const known = seen.includes(key);
      const callerKeys = known || seen.length >= MAX_TRACKED_DAILY_CALLERS ? seen : [...seen, key];
      const increment: Record<string, number> = { calls: 1 };
      if (!known) increment.callers = 1;
      return {
        commit: true,
        increment,
        set: { inviteId, dayKey: day, updatedAt: now, callerKeys },
      };
    });
  } catch {
    // 집계 쓰기가 막혀도 호출은 성공했으므로 조용히 넘긴다(화면은 예전 방식으로 계산한다).
  }
}

interface DailyUsageAggregate {
  calls: number;
  callers: number;
}

/**
 * 집계 보정 주기.
 * 집계 문서 쓰기가 한 번 실패하면 그 뒤 호출이 쌓여도 표시 합계가 그만큼 적게 남는다.
 * 그래서 가끔(프로세스당 5분에 한 번) 사용 문서를 다시 세어 더 큰 값으로 맞춘다.
 * 대시보드를 새로고침할 때마다 500건을 훑지 않도록 이 간격을 둔다.
 */
const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

interface ReconcileState {
  store: DocStore;
  day: string;
  at: number;
}

let reconcileState: ReconcileState | null = null;

/** 테스트에서 보정 주기를 초기화한다. */
export function resetShareUsageReconcileForTests(): void {
  reconcileState = null;
}

/** 이번 읽기에서 보정 스캔을 돌릴지 판단하고, 돌린다면 시각을 먼저 찍어 동시 요청이 겹치지 않게 한다. */
function shouldReconcile(store: DocStore, day: string, now: number): boolean {
  const current = reconcileState;
  if (current && current.store === store && current.day === day && now - current.at < RECONCILE_INTERVAL_MS) {
    return false;
  }
  reconcileState = { store, day, at: now };
  return true;
}

/** 최근 사용 문서 창에서 (초대, 오늘) 합계를 다시 센다. 창 밖 문서는 세지 못하므로 "더 큰 값" 보정에만 쓴다. */
async function sumUsageDocs(
  inviteIds: Set<string>,
  day: string,
  store: DocStore,
): Promise<Map<string, DailyUsageAggregate>> {
  const sums = new Map<string, DailyUsageAggregate>();
  let docs: DocRecord[] = [];
  try {
    docs = await store.list(SHARE_USAGE, 500);
  } catch {
    return sums;
  }
  for (const doc of docs) {
    if (doc.data.dayKey !== day) continue;
    const inviteId = typeof doc.data.inviteId === "string" ? doc.data.inviteId : "";
    if (!inviteIds.has(inviteId)) continue;
    const calls = typeof doc.data.calls === "number" ? Math.max(0, doc.data.calls) : 0;
    const entry = sums.get(inviteId) ?? { calls: 0, callers: 0 };
    entry.calls += calls;
    if (calls > 0) entry.callers += 1;
    sums.set(inviteId, entry);
  }
  return sums;
}

/** 보정한 값을 집계 문서에 되쓴다(현재 값보다 클 때만, 원자적으로). 실패는 무시한다. */
async function repairDailyAggregate(
  store: DocStore,
  inviteId: string,
  day: string,
  calls: number,
  callers: number,
  now: number,
): Promise<void> {
  try {
    await store.atomicIncrement(SHARE_USAGE_DAILY, dailyUsageId(inviteId, day), (current) => {
      const currentCalls = typeof current?.calls === "number" ? current.calls : 0;
      const currentCallers = typeof current?.callers === "number" ? current.callers : 0;
      const nextCalls = Math.max(currentCalls, calls);
      const nextCallers = Math.max(currentCallers, callers);
      if (nextCalls === currentCalls && nextCallers === currentCallers) return { commit: false };
      return {
        commit: true,
        set: { inviteId, dayKey: day, calls: nextCalls, callers: nextCallers, repairedAt: now },
      };
    });
  } catch {
    // 보정 실패는 무해하다 — 다음 읽기에서 다시 시도한다.
  }
}

/** 집계 문서가 오늘·이 초대의 것인지 확인하고 숫자만 꾽아낸다(손상된 문서 방어). */
function toDailyAggregate(data: Record<string, unknown> | null, day: string): DailyUsageAggregate | null {
  if (!data || data.dayKey !== day) return null;
  const calls = typeof data.calls === "number" && Number.isFinite(data.calls) ? Math.max(0, Math.round(data.calls)) : 0;
  const callers =
    typeof data.callers === "number" && Number.isFinite(data.callers) ? Math.max(0, Math.round(data.callers)) : 0;
  return { calls, callers };
}

/** 집계 문서를 초대별로 읽는다. 작은 배치로 나눠 동시에 읽어 응답 시간을 묶는다. */
async function readDailyAggregates(
  inviteIds: string[],
  day: string,
  store: DocStore,
): Promise<Map<string, DailyUsageAggregate>> {
  const found = new Map<string, DailyUsageAggregate>();
  const batchSize = 8;
  for (let start = 0; start < inviteIds.length; start += batchSize) {
    const batch = inviteIds.slice(start, start + batchSize);
    const results = await Promise.all(
      batch.map(async (inviteId) => {
        try {
          return [inviteId, toDailyAggregate(await store.get(SHARE_USAGE_DAILY, dailyUsageId(inviteId, day)), day)] as const;
        } catch {
          // 읽기 실패는 "집계 없음" 과 같이 다뤄 예전 방식으로 메운다.
          return [inviteId, null] as const;
        }
      }),
    );
    for (const [inviteId, aggregate] of results) {
      if (aggregate) found.set(inviteId, aggregate);
    }
  }
  return found;
}

/**
 * 초대별 오늘 사용량 합계 — 소유자 화면용 읽기 전용 조회.
 *
 * 새 기록은 (초대, 날짜) 집계 문서(`shareUsageDaily`)에서 바로 읽는다. 전체 사용 문서를 훑지 않으므로
 * 초대·사용자가 늘어도 500건 창 밖으로 밀리는 문제가 없다.
 * 집계 문서가 없거나 읽지 못한 초대(이 기능 이전에 쌓인 기록)만 예전처럼 최근 500건에서 오늘 것만 더한다.
 * 어느 경로든 한도 판정에는 쓰지 않고, 조회가 실패해도 0 부터 시작한 합계를 돌려준다.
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

  const aggregates = await readDailyAggregates([...totals.keys()], day, store);
  const missing = new Set<string>();
  for (const [inviteId, entry] of totals) {
    const aggregate = aggregates.get(inviteId);
    if (aggregate) {
      entry.used = aggregate.calls;
      entry.callers = aggregate.callers;
    } else {
      missing.add(inviteId);
    }
  }

  if (missing.size > 0) {
    let docs: DocRecord[];
    try {
      docs = await store.list(SHARE_USAGE, 500);
    } catch {
      docs = [];
    }
    for (const doc of docs) {
      if (doc.data.dayKey !== day) continue;
      const inviteId = typeof doc.data.inviteId === "string" ? doc.data.inviteId : "";
      if (!missing.has(inviteId)) continue;
      const entry = totals.get(inviteId);
      if (!entry) continue;
      const calls = typeof doc.data.calls === "number" ? doc.data.calls : 0;
      entry.used += calls;
      if (calls > 0) entry.callers += 1;
    }
  }

  // 집계 문서가 있는 초대는 한 번씩 사용 문서와 대조해 "적게 남은" 합계를 보정한다.
  // 집계 쓰기가 실패한 뒤에도 화면 값이 실제 호출 수를 따라가고, 집계 문서도 스스로 고쳐진다.
  const withAggregate = [...totals.values()].filter((entry) => aggregates.has(entry.inviteId));
  if (withAggregate.length > 0 && shouldReconcile(store, day, now)) {
    const sums = await sumUsageDocs(new Set(withAggregate.map((entry) => entry.inviteId)), day, store);
    await Promise.all(
      withAggregate.map(async (entry) => {
        const sum = sums.get(entry.inviteId);
        if (!sum) return;
        if (sum.calls <= entry.used && sum.callers <= entry.callers) return;
        entry.used = Math.max(entry.used, sum.calls);
        entry.callers = Math.max(entry.callers, sum.callers);
        entry.remaining = Math.max(0, entry.limit - entry.used);
        await repairDailyAggregate(store, entry.inviteId, day, entry.used, entry.callers, now);
      }),
    );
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
