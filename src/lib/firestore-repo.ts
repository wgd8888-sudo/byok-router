/**
 * Firestore(REST) 저장소 어댑터 — 무료 Spark 플랜 호환.
 *
 * 인메모리 구현과 같은 `SlotRepository` 인터페이스를 만족한다. Firebase SDK 없이
 * REST 로만 동작하므로 번들 크기·과금 부담이 없다.
 *
 * 자격증명(우선순위)
 *  1. 서비스 계정  `FIREBASE_SERVICE_ACCOUNT_JSON` (또는 `..._BASE64`, `FIREBASE_CLIENT_EMAIL`+`FIREBASE_PRIVATE_KEY`)
 *     → RS256 JWT → OAuth2 액세스 토큰 자동 발급·캐시·갱신. 규칙을 `request.auth != null` 로 잠글 수 있다.
 *  2. 고정 토큰    `FIREBASE_ACCESS_TOKEN`
 *  3. Web API 키   `FIREBASE_API_KEY` — 인증 없이 `?key=` 만 붙는다. 규칙이 공개(test mode)일 때만 동작하며,
 *     운영에서는 서비스 계정을 쓴다(403 이면 그 사실을 메시지로 알린다).
 *  4. 에뮬레이터   `FIRESTORE_EMULATOR_HOST` (프로젝트 ID 필요)
 *
 * 필요한 공통 변수: `FIREBASE_PROJECT_ID`.
 */
import { randomBytes } from "node:crypto";
import { redactSecrets, sealSecret, type MasterKey } from "./crypto";
import {
  firestoreAuthMode,
  getAccessToken,
  serviceAccountFromEnv,
  type FirestoreAuthMode,
  type ServiceAccount,
} from "./firebase-auth";
import type { NewSlotInput, SlotPatch, SlotRepository } from "./repository";
import { ADMIN_OWNER_ID } from "./repository";
import { getProvider } from "./providers";
import type { SlotRecord } from "./types";

export type FsValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { nullValue: null }
  | { mapValue: { fields: Record<string, FsValue> } }
  | { arrayValue: { values: FsValue[] } };

export interface FsDocument {
  name?: string;
  fields?: Record<string, FsValue>;
  /** 낙관적 잠금(compare-and-set)에 쓰는 서버 버전. */
  updateTime?: string;
}

const COLLECTION = "slots";
/** 사용자 슬롯은 `users/{uid}/slots`, 관리자는 기존 최상위 `slots` 컬렉션을 쓴다. */
export function collectionPathFor(ownerId: string): string {
  return ownerId === ADMIN_OWNER_ID ? COLLECTION : `users/${encodeURIComponent(ownerId)}/slots`;
}

export class FirestoreError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "FirestoreError";
    this.status = status;
  }
}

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

export interface FirestoreRepoDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class FirestoreSlotRepository implements SlotRepository {
  readonly kind = "firestore" as const;
  readonly authMode: FirestoreAuthMode;
  readonly ownerId: string;
  private readonly projectId: string;
  private readonly apiKey: string | null;
  private readonly staticToken: string | null;
  private readonly serviceAccount: ServiceAccount | null;
  private readonly emulator: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly kek: MasterKey,
    env: NodeJS.ProcessEnv = process.env,
    deps: FirestoreRepoDeps = {},
    ownerId: string = ADMIN_OWNER_ID,
  ) {
    this.env = env;
    this.ownerId = ownerId;
    this.projectId = env.FIREBASE_PROJECT_ID?.trim() ?? "";
    if (!this.projectId) throw new FirestoreError(500, "FIREBASE_PROJECT_ID 가 없습니다.");

    const mode = firestoreAuthMode(env);
    if (!mode) throw new FirestoreError(500, "Firestore 자격증명이 없습니다.");

    this.authMode = mode;
    this.emulator = mode === "emulator" ? (env.FIRESTORE_EMULATOR_HOST?.trim() ?? null) : null;
    this.apiKey = env.FIREBASE_API_KEY?.trim() || null;
    this.staticToken = env.FIREBASE_ACCESS_TOKEN?.trim() || null;
    this.serviceAccount = mode === "service_account" ? serviceAccountFromEnv(env) : null;
    if (mode === "service_account" && !this.serviceAccount) {
      throw new FirestoreError(500, "Firebase 서비스 계정 설정을 해석하지 못했습니다.");
    }
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  forOwner(ownerId: string): SlotRepository {
    return new FirestoreSlotRepository(this.kek, this.env, { fetchImpl: this.fetchImpl, now: this.now }, ownerId);
  }

  private endpoint(path = "", query: Record<string, string> = {}): string {
    const suffix = `/v1/projects/${this.projectId}/databases/(default)/documents/${collectionPathFor(this.ownerId)}${path}`;
    const base = this.emulator
      ? `http://${this.emulator}${suffix}`
      : `https://firestore.googleapis.com${suffix}`;
    const url = new URL(base);
    // API 키만 있는 모드에서는 인증 헤더 대신 `?key=` 를 쓴다.
    if (this.authMode === "api_key" && this.apiKey) url.searchParams.set("key", this.apiKey);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url.toString();
  }

  private async authHeaders(): Promise<Record<string, string>> {
    if (this.authMode === "emulator") return {};
    if (this.serviceAccount) {
      const { accessToken } = await getAccessToken(this.serviceAccount, {
        fetchImpl: this.fetchImpl,
        now: this.now(),
      });
      return { authorization: `Bearer ${accessToken}` };
    }
    if (this.staticToken) return { authorization: `Bearer ${this.staticToken}` };
    return {};
  }

  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    const auth = await this.authHeaders();
    return this.fetchImpl(url, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...auth,
        ...((init.headers as Record<string, string> | undefined) ?? {}),
      },
      cache: "no-store",
    });
  }

  private errorFor(status: number, body: string): FirestoreError {
    const hint =
      status === 403 && this.authMode === "api_key"
        ? " Firestore 보안 규칙이 인증을 요구합니다. FIREBASE_SERVICE_ACCOUNT_JSON(서버 전용)을 설정하세요."
        : "";
    const detail = redactSecrets(body).slice(0, 300);
    return new FirestoreError(status, `Firestore ${status}: ${detail}${hint}`);
  }

  private async request(url: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.call(url, init);
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw this.errorFor(response.status, text);
    }
    if (response.status === 204) return null;
    return response.json();
  }

  async list(): Promise<SlotRecord[]> {
    const data = (await this.request(this.endpoint("", { pageSize: "200" }))) as {
      documents?: FsDocument[];
    };
    return (data.documents ?? [])
      .map((document) => this.toRecord(document))
      .filter((record): record is SlotRecord => record !== null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<SlotRecord | null> {
    const response = await this.call(this.endpoint(`/${encodeURIComponent(id)}`));
    if (response.status === 404) return null;
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw this.errorFor(response.status, text);
    }
    const document = (await response.json()) as FsDocument;
    return this.toRecord(document);
  }

  async create(input: NewSlotInput): Promise<SlotRecord> {
    const now = this.now();
    const id = `slot_${randomBytes(8).toString("hex")}`;
    const envelope = sealSecret(input.apiKey, this.kek);
    const record: SlotRecord = {
      id,
      ownerId: this.ownerId,
      category: input.category ?? getProvider(input.providerId)?.category ?? "custom",
      target: input.target ?? null,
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
      limits: null,
    };

    // 문서 ID 는 서버가 정하고(추측 불가), 본문에는 봉투만 저장한다.
    await this.request(this.endpoint("", { documentId: id }), {
      method: "POST",
      body: JSON.stringify({ fields: encodeDocument({ ...record }) }),
    });
    return record;
  }

  async update(id: string, patch: SlotPatch): Promise<SlotRecord | null> {
    const current = await this.get(id);
    if (!current) return null;
    const next: SlotRecord = { ...current, ...patch };

    // 넘긴 필드만 갱신한다(다른 인스턴스가 동시에 바꾼 필드를 지우지 않도록 updateMask 사용).
    const url = new URL(this.endpoint(`/${encodeURIComponent(id)}`));
    for (const key of Object.keys(patch)) url.searchParams.append("updateMask.fieldPaths", key);

    await this.request(url.toString(), {
      method: "PATCH",
      body: JSON.stringify({ fields: encodeDocument({ ...next }) }),
    });
    return next;
  }

  async remove(id: string): Promise<boolean> {
    const response = await this.call(this.endpoint(`/${encodeURIComponent(id)}`), { method: "DELETE" });
    if (response.status === 404) return false;
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw this.errorFor(response.status, text);
    }
    return true;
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
    const record = { ...(data as unknown as SlotRecord), id };
    // 멀티테넌시 이전에 저장된 문서는 ownerId/category/target 이 없다.
    if (!record.ownerId) record.ownerId = this.ownerId;
    if (!record.category) record.category = getProvider(record.providerId)?.category ?? "custom";
    if (record.target === undefined) record.target = null;
    return record;
  }
}

function maskFor(apiKey: string): string {
  const value = apiKey.trim();
  if (value.length <= 8) return `${value.slice(0, 2)}••••`;
  const dash = value.indexOf("-");
  const prefix = dash > 0 && dash <= 6 ? value.slice(0, dash + 1) : value.slice(0, Math.min(4, value.length));
  return `${prefix}...${value.slice(-4)}`;
}
