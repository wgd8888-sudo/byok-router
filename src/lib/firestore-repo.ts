/**
 * Firestore(REST) 저장소 어댑터 — 무료 Spark 플랜 호환.
 *
 * 인메모리 구현과 같은 `SlotRepository` 인터페이스를 만족한다. 이 파일은
 * Firestore SDK 없이 REST 로만 동작하므로 번들 크기·과금 부담이 없다.
 *
 * 필요한 환경변수
 *  - FIREBASE_PROJECT_ID
 *  - FIREBASE_ACCESS_TOKEN  (Firebase Auth ID 토큰 또는 서비스 계정 액세스 토큰)
 *  - FIRESTORE_EMULATOR_HOST (선택, 로컬 에뮬레이터)
 *
 * 주의: 액세스 토큰은 수명이 짧다. 운영 배포(Vercel)에서는 서비스 계정 키를
 * 서버 전용 환경변수로 넣고 토큰을 갱신하는 얇은 래퍼가 필요하다. 1단계에서는
 * "연동 준비 완료, 자격증명 미설정 시 인메모리로 자동 폴백" 상태로 둔다.
 */
import { randomUUID } from "node:crypto";
import { sealSecret, type MasterKey } from "./crypto";
import type { NewSlotInput, SlotPatch, SlotRepository } from "./repository";
import type { SlotRecord } from "./types";

type FsValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { nullValue: null }
  | { mapValue: { fields: Record<string, FsValue> } }
  | { arrayValue: { values: FsValue[] } };

interface FsDocument {
  name?: string;
  fields?: Record<string, FsValue>;
}

const COLLECTION = "slots";

export function encodeValue(value: unknown): FsValue {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (typeof value === "object") {
    const fields: Record<string, FsValue> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      fields[key] = encodeValue(entry);
    }
    return { mapValue: { fields } };
  }
  return { nullValue: null };
}

export function decodeValue(value: FsValue): unknown {
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("nullValue" in value) return null;
  if ("mapValue" in value) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value.mapValue.fields ?? {})) {
      out[key] = decodeValue(entry);
    }
    return out;
  }
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(decodeValue);
  return null;
}

export function encodeDocument(record: Record<string, unknown>): Record<string, FsValue> {
  const fields: Record<string, FsValue> = {};
  for (const [key, value] of Object.entries(record)) fields[key] = encodeValue(value);
  return fields;
}

export function decodeDocument(document: FsDocument): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(document.fields ?? {})) out[key] = decodeValue(value);
  return out;
}

export class FirestoreSlotRepository implements SlotRepository {
  readonly kind = "firestore" as const;
  private readonly projectId: string;
  private readonly token: string | null;
  private readonly emulator: string | null;

  constructor(
    private readonly kek: MasterKey,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.projectId = env.FIREBASE_PROJECT_ID ?? "";
    this.token = env.FIREBASE_ACCESS_TOKEN ?? null;
    this.emulator = env.FIRESTORE_EMULATOR_HOST ?? null;
    if (!this.projectId) throw new Error("FIREBASE_PROJECT_ID 가 없습니다.");
  }

  private endpoint(path = ""): string {
    const suffix = `/v1/projects/${this.projectId}/databases/(default)/documents/${COLLECTION}${path}`;
    return this.emulator ? `http://${this.emulator}${suffix}` : `https://firestore.googleapis.com${suffix}`;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (!this.emulator && this.token) headers.authorization = `Bearer ${this.token}`;
    return headers;
  }

  private async request(url: string, init: RequestInit = {}): Promise<unknown> {
    const response = await fetch(url, { ...init, headers: { ...this.headers(), ...(init.headers ?? {}) }, cache: "no-store" });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Firestore ${response.status}: ${text.slice(0, 300)}`);
    }
    if (response.status === 204) return null;
    return response.json();
  }

  async list(): Promise<SlotRecord[]> {
    const data = (await this.request(`${this.endpoint()}?pageSize=200`)) as {
      documents?: FsDocument[];
    };
    return (data.documents ?? [])
      .map((document) => this.toRecord(document))
      .filter((record): record is SlotRecord => record !== null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<SlotRecord | null> {
    try {
      const document = (await this.request(this.endpoint(`/${encodeURIComponent(id)}`))) as FsDocument;
      return this.toRecord(document);
    } catch {
      return null;
    }
  }

  async create(input: NewSlotInput): Promise<SlotRecord> {
    const now = Date.now();
    const id = `slot_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const envelope = sealSecret(input.apiKey, this.kek);
    const record: SlotRecord = {
      id,
      providerId: input.providerId,
      label: input.label.trim(),
      tier: input.tier ?? "personal",
      maskedKey: maskFor(input.apiKey),
      enabled: true,
      monthlyQuota: input.monthlyQuota ?? 1_000,
      usedQuota: input.usedQuota ?? 0,
      cooldownUntil: null,
      consecutiveFailures: 0,
      weight: input.weight ?? 1,
      caps: { perMinute: input.caps?.perMinute ?? 30, perDay: input.caps?.perDay ?? 1_000 },
      usage: {
        minuteWindowStart: now,
        minuteCalls: 0,
        dayKey: new Date(now).toISOString().slice(0, 10),
        dayCalls: 0,
      },
      lastStatus: null,
      lastUsedAt: null,
      createdAt: new Date(now).toISOString(),
      envelope,
    };
    await this.request(`${this.endpoint()}?documentId=${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify({ fields: encodeDocument({ ...record }) }),
    });
    return record;
  }

  async update(id: string, patch: SlotPatch): Promise<SlotRecord | null> {
    const current = await this.get(id);
    if (!current) return null;
    const next: SlotRecord = { ...current, ...patch };
    await this.request(this.endpoint(`/${encodeURIComponent(id)}`), {
      method: "PATCH",
      body: JSON.stringify({ fields: encodeDocument({ ...next }) }),
    });
    return next;
  }

  async remove(id: string): Promise<boolean> {
    try {
      await this.request(this.endpoint(`/${encodeURIComponent(id)}`), { method: "DELETE" });
      return true;
    } catch {
      return false;
    }
  }

  async findByFingerprint(fingerprint: string): Promise<SlotRecord | null> {
    const records = await this.list();
    return records.find((record) => record.envelope.fingerprint === fingerprint) ?? null;
  }

  private toRecord(document: FsDocument): SlotRecord | null {
    const data = decodeDocument(document);
    const name = document.name ?? "";
    const id = name.split("/").pop() ?? (data.id as string | undefined);
    if (!id || !data.providerId || !data.envelope) return null;
    return { ...(data as unknown as SlotRecord), id };
  }
}

function maskFor(apiKey: string): string {
  const value = apiKey.trim();
  if (value.length <= 8) return `${value.slice(0, 2)}••••`;
  const dash = value.indexOf("-");
  const prefix = dash > 0 && dash <= 6 ? value.slice(0, dash + 1) : value.slice(0, Math.min(4, value.length));
  return `${prefix}...${value.slice(-4)}`;
}
