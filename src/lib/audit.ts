/**
 * 감사 로그: 요청 본문은 저장하지 않고 해시만 남긴다.
 * 각 항목은 이전 항목의 해시를 이어받는 해시 체인으로 묶여 사후 변조를 감지한다.
 *
 * 주체(테넌트)
 *  - 항목마다 `actor` 에 **테넌트 라벨**(`t_` + sha256 앞 12자)을 남긴다. uid(`u_…`) 원문은 쓰지 않는다.
 *  - 라벨은 salt 를 섞은 해시라 라벨만으로 uid 를 되돌릴 수 없고, 같은 소유자는 항상 같은 라벨이 된다.
 *  - `actor` 도 해시 계산에 들어가므로 라벨을 바꾸면 체인이 깨진다(테넌트 위조 감지).
 *  - 체인 자체는 전역이다(seq·prevHash). 필터 조회는 전역 체인에서 골라 보여 줄 뿐이고,
 *    무결성 검증은 언제나 보관된 전체 항목을 기준으로 한다.
 */
import { createHash } from "node:crypto";
import type { AuditEntry, AuditEvent, ProviderId } from "./types";

const GENESIS_HASH = "0".repeat(64);
const MAX_ENTRIES = 300;
/** 라벨 salt. 값이 바뀌면 모든 라벨이 바뀌므로 고정한다. */
const TENANT_SALT = "byok-audit-tenant-v1";
const ACTOR_PATTERN = /^t_[a-f0-9]{12}$/;

interface AuditState {
  seq: number;
  prevHash: string;
  entries: AuditEntry[];
  total: number;
}

interface GlobalWithAudit {
  ___byokAudit?: AuditState;
}

function state(): AuditState {
  const holder = globalThis as unknown as GlobalWithAudit;
  if (!holder.___byokAudit) {
    holder.___byokAudit = { seq: 0, prevHash: GENESIS_HASH, entries: [], total: 0 };
  }
  return holder.___byokAudit;
}

export interface AuditInput {
  event: AuditEvent;
  /** 실행 주체의 테넌트 라벨(`auditActorLabel(ownerId)`). */
  actor?: string;
  /** 실행 주체와 다른 테넌트의 슬롯·키가 쓰였을 때 그 테넌트 라벨(공유 호출 등). */
  ownerActor?: string;
  slotId?: string;
  providerId?: ProviderId;
  status?: number;
  latencyMs?: number;
  bodyHash?: string;
  bodyBytes?: number;
  note?: string;
}

/**
 * ownerId(관리자 `admin`, 사용자 `u_<uid>`) → 감사용 테넌트 라벨.
 * salt 를 섞은 sha256 앞 12자라 원문 복원이 어렵고, 같은 ownerId 는 항상 같은 라벨이 된다.
 */
export function auditActorLabel(ownerId: string): string {
  return `t_${createHash("sha256").update(`${TENANT_SALT}:${ownerId}`).digest("hex").slice(0, 12)}`;
}

export function isAuditActorLabel(value: unknown): value is string {
  return typeof value === "string" && ACTOR_PATTERN.test(value);
}

function canonical(entry: Omit<AuditEntry, "hash">): string {
  return [
    entry.seq,
    entry.ts,
    entry.event,
    entry.actor ?? "",
    entry.ownerActor ?? "",
    entry.slotId ?? "",
    entry.providerId ?? "",
    entry.status ?? "",
    entry.latencyMs ?? "",
    entry.bodyHash ?? "",
    entry.bodyBytes ?? "",
    entry.note ?? "",
    entry.prevHash,
  ].join("|");
}

export function hashAuditEntry(entry: Omit<AuditEntry, "hash">): string {
  return createHash("sha256").update(canonical(entry)).digest("hex");
}

export function appendAudit(input: AuditInput): AuditEntry {
  const current = state();
  const seq = current.seq + 1;
  const ts = new Date().toISOString();
  const base = { seq, ts, ...input, prevHash: current.prevHash };
  const entry: AuditEntry = { ...base, hash: hashAuditEntry(base) };

  current.seq = seq;
  current.prevHash = entry.hash;
  current.total += 1;
  current.entries.push(entry);
  if (current.entries.length > MAX_ENTRIES) {
    current.entries.splice(0, current.entries.length - MAX_ENTRIES);
  }
  return entry;
}

export function listAudit(limit = 50): AuditEntry[] {
  const entries = state().entries;
  const safeLimit = Math.max(1, Math.min(MAX_ENTRIES, Math.floor(limit) || 50));
  return entries.slice(-safeLimit).reverse();
}

export function auditTotal(): number {
  return state().total;
}

export interface AuditTenantSummary {
  actor: string;
  count: number;
  firstSeq: number;
  lastSeq: number;
}

/** 보관 중인 항목에서 테넌트별 관련 건수를 센다(최근 300건 창 기준).
 *  실행 주체(actor)와 데이터 소유자(ownerActor) 모두 그 테넌트의 "관련" 건으로 센다. */
export function auditTenants(): AuditTenantSummary[] {
  const byActor = new Map<string, AuditTenantSummary>();
  const bump = (actor: string, seq: number): void => {
    const found = byActor.get(actor);
    if (found) {
      found.count += 1;
      found.firstSeq = Math.min(found.firstSeq, seq);
      found.lastSeq = Math.max(found.lastSeq, seq);
    } else {
      byActor.set(actor, { actor, count: 1, firstSeq: seq, lastSeq: seq });
    }
  };
  for (const entry of state().entries) {
    if (entry.actor) bump(entry.actor, entry.seq);
    if (entry.ownerActor && entry.ownerActor !== entry.actor) bump(entry.ownerActor, entry.seq);
  }
  return [...byActor.values()].sort((a, b) => b.count - a.count || a.actor.localeCompare(b.actor));
}

/** 이 테넌트와 "관련" 있는 항목인지: 내가 한 일이거나, 내 슬롯·키로 일어난 일. */
export function belongsToTenant(entry: AuditEntry, actor: string): boolean {
  return entry.actor === actor || entry.ownerActor === actor;
}

export type AuditScope = "all" | "self" | "tenant";

export interface AuditQueryInput {
  /** 쿼리 파라미터 `owner`. 없으면 관리자=전체, 사용자=본인. */
  owner?: string | null;
  limit?: number;
  isAdmin: boolean;
  /** 호출자 자신의 라벨(`auditActorLabel(principal.ownerId)`). */
  selfActor: string;
}

export type AuditQueryResult =
  | {
      ok: true;
      entries: AuditEntry[];
      scope: AuditScope;
      actor: string | null;
      total: number;
      matched: number;
      tenants: AuditTenantSummary[] | null;
      chain: { valid: boolean; checked: number; scope: "global" };
    }
  | { ok: false; code: "invalid_owner" | "forbidden_owner"; message: string };

/**
 * 감사 조회 규칙.
 *  - 관리자: 전체(기본) 또는 특정 테넌트(`?owner=t_…`, `?owner=me`).
 *  - 사용자: 항상 본인 테넌트만. `?owner=me`/생략은 허용, 다른 라벨은 403.
 *  - 체인 검증은 필터와 무관하게 보관된 전체 체인을 대상으로 한다.
 */
export function queryAudit(query: AuditQueryInput): AuditQueryResult {
  const raw = (query.owner ?? "").trim();
  const safeLimit = Math.max(1, Math.min(MAX_ENTRIES, Math.floor(query.limit ?? 50) || 50));

  let scope: AuditScope = query.isAdmin ? "all" : "self";
  let actor: string | null = query.isAdmin ? null : query.selfActor;

  if (raw && raw !== "all") {
    const requested = raw === "me" ? query.selfActor : raw;
    if (!isAuditActorLabel(requested)) {
      return {
        ok: false,
        code: "invalid_owner",
        message: "owner 는 테넌트 라벨(t_… 12자) 또는 me 여야 합니다.",
      };
    }
    if (!query.isAdmin && requested !== query.selfActor) {
      return {
        ok: false,
        code: "forbidden_owner",
        message: "다른 테넌트의 감사 로그는 볼 수 없습니다.",
      };
    }
    actor = requested;
    scope = query.isAdmin ? "tenant" : "self";
  }

  const retained = state().entries;
  const filtered = actor ? retained.filter((entry) => belongsToTenant(entry, actor)) : retained;
  const entries = filtered.slice(-safeLimit).reverse();

  return {
    ok: true,
    entries,
    scope,
    actor,
    // 관리자는 누적 전체 건수, 사용자는 본인 항목 수만 알린다.
    total: query.isAdmin ? auditTotal() : filtered.length,
    matched: filtered.length,
    tenants: query.isAdmin ? auditTenants() : null,
    chain: { ...verifyAuditChain(), scope: "global" },
  };
}

/** 체인 무결성: 연속 항목의 prevHash 연결과 각 항목 해시 재계산을 함께 확인한다. */
export function verifyAuditChain(entries: AuditEntry[] = [...state().entries].reverse()): {
  valid: boolean;
  checked: number;
  brokenAt?: number;
} {
  const ordered = [...entries].reverse();
  let checked = 0;
  for (let index = 0; index < ordered.length; index += 1) {
    const entry = ordered[index];
    const { hash, ...rest } = entry;
    if (hashAuditEntry(rest) !== hash) {
      return { valid: false, checked, brokenAt: entry.seq };
    }
    if (index > 0 && ordered[index - 1].hash !== entry.prevHash) {
      return { valid: false, checked, brokenAt: entry.seq };
    }
    checked += 1;
  }
  return { valid: true, checked };
}

export function resetAudit(): void {
  const holder = globalThis as unknown as GlobalWithAudit;
  holder.___byokAudit = { seq: 0, prevHash: GENESIS_HASH, entries: [], total: 0 };
}
