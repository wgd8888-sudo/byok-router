/**
 * 감사 로그: 요청 본문은 저장하지 않고 해시만 남긴다.
 * 각 항목은 이전 항목의 해시를 이어받는 해시 체인으로 묶여 사후 변조를 감지한다.
 */
import { createHash } from "node:crypto";
import type { AuditEntry, AuditEvent, ProviderId } from "./types";

const GENESIS_HASH = "0".repeat(64);
const MAX_ENTRIES = 300;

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
  slotId?: string;
  providerId?: ProviderId;
  status?: number;
  latencyMs?: number;
  bodyHash?: string;
  bodyBytes?: number;
  note?: string;
}

function canonical(entry: Omit<AuditEntry, "hash">): string {
  return [
    entry.seq,
    entry.ts,
    entry.event,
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
