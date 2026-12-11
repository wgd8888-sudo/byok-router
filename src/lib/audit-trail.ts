/**
 * 보안 감사 이벤트 **경량 영속화** (백로그 #15).
 *
 * 왜 필요한가
 *  - 지금 감사 체인(`audit.ts`)은 프로세스 메모리에 최근 300건만 둔다. Vercel 서버리스에서는
 *    인스턴스가 자주 바뀌고 재시작하면 사라져서, "누가 언제 키를 지웠나 / 세션을 폐기했나" 같은
 *    보안 증거가 남지 않는다.
 *  - 프록시 시도처럼 잦은 이벤트까지 저장하면 Spark 무료 쓰기 한도(2만/일)를 갉아먹는다.
 *    그래서 **보안상 의미 있는 이벤트만** 골라 테넌트별 문서 1건에 최근 40건을 링 버퍼로 남긴다.
 *
 * 안전 원칙
 *  - 문서에는 uid·이메일·키·본문이 없다. 주체는 이미 해시된 테넌트 라벨(`t_…`)이고 slotId 는 불투명 ID 다.
 *  - 저장 필드는 **허용 목록**으로만 골라 담는다(나중에 AuditEntry 에 필드가 늘어도 자동으로 새지 않는다).
 *  - 쓰기는 best-effort: 실패해도 원래 요청은 성공한다. 프로세스당 시간당 120회를 넘으면 건너뛴다.
 *  - 같은 항목(hash)이 이미 있으면 다시 쓰지 않는다(재시도로 인한 중복 방지).
 */
import { createHash } from "node:crypto";
import { hashAuditEntry, isAuditActorLabel } from "./audit";
import { getDocStore, type DocStore } from "./doc-store";
import type { AuditEntry, AuditEvent } from "./types";

export const AUDIT_TRAIL = "auditTrail";
/** 테넌트 문서 하나에 남기는 최근 항목 수. 문서 크기와 읽기 비용을 작게 유지한다. */
export const AUDIT_TRAIL_LIMIT = 40;
/** 한 프로세스(인스턴스)가 한 시간에 영속화할 수 있는 최대 쓰기 수. */
export const AUDIT_TRAIL_MAX_WRITES_PER_HOUR = 120;
export const AUDIT_TRAIL_WINDOW_MS = 60 * 60 * 1000;

/** 영속화 대상 — 키·세션의 수명에 영향을 주는 보안 이벤트만. */
export const PERSISTED_AUDIT_EVENTS: readonly AuditEvent[] = [
  "slot.created",
  "slot.kill",
  "slot.resume",
  "slot.deleted",
  "slot.cooldown.reset",
  "session.revoke_all",
] as const;

export const AUDIT_TRAIL_NOTE =
  "보안 이벤트(슬롯 등록·킬/재개·삭제·쿨다운 해제·전체 로그아웃)만 테넌트별 문서에 최근 40건 남깁니다. " +
  "uid·이메일·키·본문은 저장하지 않으며, 프로세스당 시간당 120회까지만 씁니다.";

const SELECTED = new Set<string>(PERSISTED_AUDIT_EVENTS);
const HEX64 = /^[a-f0-9]{64}$/;

export function shouldPersistAudit(event: AuditEvent): boolean {
  return SELECTED.has(event);
}

/** 테넌트 라벨은 그 자체가 해시라 문서 ID 로 써도 원문이 드러나지 않는다. */
export function auditTrailDocId(actor: string): string {
  if (isAuditActorLabel(actor)) return actor;
  // 형식이 벗어난 값은 해시해 둔다(그래도 원문이 문서 ID 로 나가지 않게).
  return `x_${createHash("sha256").update(actor, "utf8").digest("hex").slice(0, 24)}`;
}

interface TrailGate {
  windowStart: number;
  writes: number;
}

let gate: TrailGate = { windowStart: 0, writes: 0 };

function takeWriteSlot(now: number): boolean {
  if (now < gate.windowStart || now - gate.windowStart >= AUDIT_TRAIL_WINDOW_MS) {
    gate = { windowStart: now, writes: 0 };
  }
  if (gate.writes >= AUDIT_TRAIL_MAX_WRITES_PER_HOUR) return false;
  gate.writes += 1;
  return true;
}

export function resetAuditTrailGateForTests(): void {
  gate = { windowStart: 0, writes: 0 };
}

export function auditTrailGateState(): { windowStart: number; writes: number } {
  return { ...gate };
}

function cleanText(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * 저장할 필드만 골라 담는다(uid·이메일·키·본문은 애초에 들어오지 않는다).
 * 값은 **그대로** 옮긴다 — 읽을 때 `hashAuditEntry` 로 재계산해 변조를 판별하려면 원문이 같아야 한다.
 */
export function trailEntry(entry: AuditEntry): Record<string, unknown> {
  const record: Record<string, unknown> = {
    seq: entry.seq,
    ts: entry.ts,
    event: entry.event,
    prevHash: entry.prevHash,
    hash: entry.hash,
  };
  if (isAuditActorLabel(entry.actor)) record.actor = entry.actor;
  if (isAuditActorLabel(entry.ownerActor)) record.ownerActor = entry.ownerActor;
  if (typeof entry.slotId === "string") record.slotId = entry.slotId;
  if (typeof entry.providerId === "string") record.providerId = entry.providerId;
  if (typeof entry.status === "number" && Number.isFinite(entry.status)) record.status = entry.status;
  if (typeof entry.latencyMs === "number" && Number.isFinite(entry.latencyMs)) record.latencyMs = entry.latencyMs;
  if (typeof entry.bodyHash === "string") record.bodyHash = entry.bodyHash;
  if (typeof entry.bodyBytes === "number" && Number.isFinite(entry.bodyBytes)) record.bodyBytes = entry.bodyBytes;
  const note = cleanText(entry.note);
  if (note) record.note = note;
  return record;
}

/** 저장된 항목인지(형태 검사). 해시 일치 여부는 `selfValid` 로 따로 알린다. */
export function isTrailEntry(value: unknown): value is AuditEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.seq === "number" &&
    Number.isFinite(entry.seq) &&
    typeof entry.ts === "string" &&
    typeof entry.event === "string" &&
    typeof entry.prevHash === "string" &&
    HEX64.test(entry.prevHash) &&
    typeof entry.hash === "string" &&
    HEX64.test(entry.hash)
  );
}

function selfHashValid(entry: AuditEntry): boolean {
  const { hash, ...rest } = entry;
  return hashAuditEntry(rest) === hash;
}

export type PersistReason = "ok" | "not_selected" | "invalid_tenant" | "rate_limited" | "duplicate" | "store_error";

export interface PersistResult {
  persisted: boolean;
  reason: PersistReason;
}

export interface PersistOptions {
  store?: DocStore;
  now?: number;
  /** 시간당 상한을 건너뛴다(운영 도구·테스트용). */
  skipGate?: boolean;
}

/**
 * 보안 감사 항목 1건을 테넌트 문서에 남긴다. **던지지 않는다.**
 * 호출하는 라우트는 결과를 응답에 넣지 않아도 된다(부가 정보다).
 */
export async function persistAuditEntry(entry: AuditEntry, options: PersistOptions = {}): Promise<PersistResult> {
  if (!shouldPersistAudit(entry.event)) return { persisted: false, reason: "not_selected" };
  if (!entry.actor || !isAuditActorLabel(entry.actor)) return { persisted: false, reason: "invalid_tenant" };

  const now = options.now ?? Date.now();
  if (!options.skipGate && !takeWriteSlot(now)) return { persisted: false, reason: "rate_limited" };

  const store = options.store ?? getDocStore();
  const record = trailEntry(entry);
  try {
    const result = await store.atomicIncrement(AUDIT_TRAIL, auditTrailDocId(entry.actor), (current) => {
      const previous = Array.isArray(current?.entries) ? current.entries.filter(isTrailEntry) : [];
      if (previous.some((saved) => saved.hash === entry.hash)) return { commit: false };
      return {
        commit: true,
        increment: { total: 1 },
        set: {
          tenant: entry.actor,
          entries: [record, ...previous.map((saved) => trailEntry(saved))].slice(0, AUDIT_TRAIL_LIMIT),
          updatedAt: now,
        },
      };
    });
    return result.committed ? { persisted: true, reason: "ok" } : { persisted: false, reason: "duplicate" };
  } catch {
    return { persisted: false, reason: "store_error" };
  }
}

export interface PersistedAuditView {
  /** 문서를 읽을 수 있었는지(형식이 잘못됐거나 저장소 오류면 false). */
  available: boolean;
  tenant: string;
  /** 최신순. */
  entries: AuditEntry[];
  /** 지금 보관 중인 건수. */
  kept: number;
  /** 이 문서에 쌓인 누적 건수(링 버퍼 밖으로 밀린 것 포함). */
  total: number;
  /** 각 항목의 자체 해시가 맞는지. 하나라도 틀리면 false. */
  selfValid: boolean;
  /** 해시가 맞지 않는 항목의 seq. */
  invalidSeq: number[];
}

function clampLimit(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return AUDIT_TRAIL_LIMIT;
  return Math.max(1, Math.min(AUDIT_TRAIL_LIMIT, Math.round(value as number)));
}

/** 테넌트 문서를 읽는다. **던지지 않는다** — 실패하면 `available: false`. */
export async function readPersistedAudit(
  actor: string,
  options: { store?: DocStore; limit?: number } = {},
): Promise<PersistedAuditView> {
  const empty: PersistedAuditView = {
    available: false,
    tenant: isAuditActorLabel(actor) ? actor : "",
    entries: [],
    kept: 0,
    total: 0,
    selfValid: true,
    invalidSeq: [],
  };
  if (!isAuditActorLabel(actor)) return empty;

  const store = options.store ?? getDocStore();
  try {
    const data = await store.get(AUDIT_TRAIL, auditTrailDocId(actor));
    if (!data) return { ...empty, available: true };
    const entries = Array.isArray(data.entries)
      ? data.entries.filter(isTrailEntry).map((entry) => trailEntry(entry) as unknown as AuditEntry)
      : [];
    const invalidSeq = entries.filter((entry) => !selfHashValid(entry)).map((entry) => entry.seq);
    return {
      available: true,
      tenant: isAuditActorLabel(data.tenant) ? data.tenant : actor,
      entries: entries.slice(0, clampLimit(options.limit)),
      kept: entries.length,
      total: typeof data.total === "number" && Number.isFinite(data.total) ? data.total : entries.length,
      selfValid: invalidSeq.length === 0,
      invalidSeq,
    };
  } catch {
    return empty;
  }
}
