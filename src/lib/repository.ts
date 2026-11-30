/**
 * 슬롯 저장소.
 *
 * - 기본: 인메모리(데모/로컬, 환경변수 0개로 100% 동작)
 * - Firestore: 같은 인터페이스 구현(firestore-repo.ts). FIREBASE_PROJECT_ID + 자격증명이 있으면 자동 사용.
 *
 * 멀티테넌시: 저장소는 `ownerId` 로 스코프된다. `repository.forOwner(uid)` 로 그 사용자만의
 * 뷰를 얻고, 그 뷰의 list/get/create 는 자기 문서만 본다. 관리자(admin)는 기존과 같은 전역 뷰다.
 */
import { randomUUID } from "node:crypto";
import { sealSecret, type MasterKey } from "./crypto";
import { firestoreAuthMode, type FirestoreAuthMode } from "./firebase-auth";
import { getProvider } from "./providers";
import { evaluateSlot } from "./router-engine";
import type {
  ApiCategory,
  CustomTarget,
  ProviderId,
  PublicSlot,
  RateCaps,
  SlotRecord,
  SlotTier,
} from "./types";

/** 관리자 소유 슬롯의 ownerId. 기존 단일 테넌트 데이터와 호환된다. */
export const ADMIN_OWNER_ID = "admin";

export interface NewSlotInput {
  providerId: ProviderId;
  label: string;
  apiKey: string;
  tier?: SlotTier;
  monthlyQuota?: number;
  weight?: number;
  caps?: Partial<RateCaps>;
  /** 시드/마이그레이션용. 일반 등록 API 에서는 받지 않는다. */
  usedQuota?: number;
  /** 생략하면 provider 의 카테고리. 커스텀 슬롯은 호출자가 지정한다. */
  category?: ApiCategory;
  /** 커스텀 REST 슬롯의 대상 정의. */
  target?: CustomTarget | null;
}

export type SlotPatch = Partial<
  Pick<
    SlotRecord,
    | "label"
    | "enabled"
    | "monthlyQuota"
    | "weight"
    | "caps"
    | "cooldownUntil"
    | "consecutiveFailures"
    | "usedQuota"
    | "usage"
    | "lastStatus"
    | "lastUsedAt"
    | "limits"
  >
>;

export interface SlotRepository {
  readonly kind: "memory" | "firestore";
  /** 이 뷰가 보는 소유자. */
  readonly ownerId: string;
  /** 같은 저장소의 다른 소유자 뷰. */
  forOwner(ownerId: string): SlotRepository;
  list(): Promise<SlotRecord[]>;
  get(id: string): Promise<SlotRecord | null>;
  create(input: NewSlotInput): Promise<SlotRecord>;
  update(id: string, patch: SlotPatch): Promise<SlotRecord | null>;
  remove(id: string): Promise<boolean>;
  /** 같은 키 지문이 이미 있는지(중복 등록 감지). 이 소유자 안에서만 본다. */
  findByFingerprint(fingerprint: string): Promise<SlotRecord | null>;
}

const DEFAULT_CAPS: RateCaps = { perMinute: 30, perDay: 1_000 };

export function toPublicSlot(record: SlotRecord, now = Date.now()): PublicSlot {
  const evaluation = evaluateSlot(record, now);
  const { envelope: _envelope, ...visible } = record;
  const usedPercent =
    record.monthlyQuota > 0
      ? Math.min(100, Math.round((record.usedQuota / record.monthlyQuota) * 1000) / 10)
      : 0;

  return {
    ...visible,
    remainingRatio: Number(evaluation.remainingRatio.toFixed(4)),
    quotaUsedPercent: usedPercent,
    cooldownRemainingMs: evaluation.cooldownRemainingMs,
    health: evaluation.health,
  };
}

export class InMemorySlotRepository implements SlotRepository {
  readonly kind = "memory" as const;
  readonly ownerId: string;
  private readonly records: Map<string, SlotRecord>;

  constructor(
    private readonly kek: MasterKey,
    options: { seed?: boolean; ownerId?: string; shared?: Map<string, SlotRecord> } = {},
  ) {
    this.ownerId = options.ownerId ?? ADMIN_OWNER_ID;
    this.records = options.shared ?? new Map<string, SlotRecord>();
    if (options.seed !== false) this.seedDemoSlots();
  }

  forOwner(ownerId: string): SlotRepository {
    return new InMemorySlotRepository(this.kek, {
      seed: false,
      ownerId,
      shared: this.records,
    });
  }

  async list(): Promise<SlotRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.ownerId === this.ownerId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<SlotRecord | null> {
    const record = this.records.get(id);
    if (!record || record.ownerId !== this.ownerId) return null;
    return record;
  }

  async create(input: NewSlotInput): Promise<SlotRecord> {
    const now = Date.now();
    const id = `slot_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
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
      caps: { ...DEFAULT_CAPS, ...(input.caps ?? {}) },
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
    this.records.set(id, record);
    return record;
  }

  async update(id: string, patch: SlotPatch): Promise<SlotRecord | null> {
    const current = this.records.get(id);
    if (!current || current.ownerId !== this.ownerId) return null;
    const next: SlotRecord = { ...current, ...patch };
    this.records.set(id, next);
    return next;
  }

  async remove(id: string): Promise<boolean> {
    const current = this.records.get(id);
    if (!current || current.ownerId !== this.ownerId) return false;
    return this.records.delete(id);
  }

  async findByFingerprint(fingerprint: string): Promise<SlotRecord | null> {
    for (const record of this.records.values()) {
      if (record.ownerId !== this.ownerId) continue;
      if (record.envelope.fingerprint === fingerprint) return record;
    }
    return null;
  }

  clear(): void {
    this.records.clear();
  }

  /** 데모 시드: 키 원문은 여기서만 쓰이고 즉시 봉인되며, 이후로는 마스킹 값만 노출된다. */
  private seedDemoSlots(): void {
    const now = Date.now();
    const seeds: Array<NewSlotInput & { usedQuota: number }> = [
      {
        providerId: "openai",
        label: "내 OpenAI (개인)",
        apiKey: "sk-demo-openai-7f3a2c9e4b1d6a8c",
        tier: "personal",
        monthlyQuota: 1200,
        usedQuota: 214,
        weight: 1,
        caps: { perMinute: 30, perDay: 1000 },
      },
      {
        providerId: "anthropic",
        label: "내 Claude (개인)",
        apiKey: "sk-ant-demo-4b8e1c2f9a7d3e5b",
        tier: "personal",
        monthlyQuota: 800,
        usedQuota: 702,
        weight: 1,
        caps: { perMinute: 20, perDay: 600 },
      },
      {
        providerId: "groq",
        label: "Groq 공유 풀",
        apiKey: "gsk_demo_groq_9a2f4c6e8b0d1a3c",
        tier: "pool",
        monthlyQuota: 5000,
        usedQuota: 900,
        weight: 4,
        caps: { perMinute: 60, perDay: 3000 },
      },
      {
        providerId: "google",
        label: "Gemini 공유 풀",
        apiKey: "AIzaSyDemo_gemini_2f8c4a6e0b9d1c3f",
        tier: "pool",
        monthlyQuota: 3000,
        usedQuota: 1500,
        weight: 2,
        caps: { perMinute: 40, perDay: 2000 },
      },
    ];

    seeds.forEach((seed, index) => {
      const id = `slot_demo${String(index + 1).padStart(4, "0")}`;
      const createdAt = new Date(now - (index + 1) * 60_000).toISOString();
      this.records.set(id, {
        id,
        ownerId: this.ownerId,
        category: getProvider(seed.providerId)?.category ?? "ai",
        target: null,
        providerId: seed.providerId,
        label: seed.label,
        tier: seed.tier ?? "personal",
        maskedKey: maskFor(seed.apiKey),
        enabled: true,
        monthlyQuota: seed.monthlyQuota ?? 1000,
        usedQuota: seed.usedQuota,
        cooldownUntil: null,
        consecutiveFailures: 0,
        weight: seed.weight ?? 1,
        caps: { ...DEFAULT_CAPS, ...(seed.caps ?? {}) },
        usage: {
          minuteWindowStart: now,
          minuteCalls: 0,
          dayKey: new Date(now).toISOString().slice(0, 10),
          dayCalls: 0,
        },
        lastStatus: null,
        lastUsedAt: null,
        createdAt,
        envelope: sealSecret(seed.apiKey, this.kek),
        // 데모 시드 하나에 "잔여 1회 · 곧 리셋" 헤더 스냅샷을 넣어 선제 우회를 보여 준다.
        limits:
          seed.providerId === "groq"
            ? {
                observedAt: now,
                remainingRequests: 1,
                limitRequests: 60,
                remainingTokens: 18_000,
                limitTokens: 20_000,
                retryAfterMs: null,
                resetAt: now + 28_000,
                tokenResetAt: null,
              }
            : null,
      });
    });
  }
}

function maskFor(apiKey: string): string {
  // crypto.ts 의 maskSecret 과 같은 규칙. 순환 import 를 피하려고 여기서만 복제한다.
  const value = apiKey.trim();
  if (value.length <= 8) return `${value.slice(0, 2)}••••`;
  const dash = value.indexOf("-");
  const prefix = dash > 0 && dash <= 6 ? value.slice(0, dash + 1) : value.slice(0, Math.min(4, value.length));
  return `${prefix}...${value.slice(-4)}`;
}

export function firestoreConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.FIREBASE_PROJECT_ID?.trim()) return false;
  return firestoreAuthMode(env) !== null;
}

export function firestoreCredentialMode(env: NodeJS.ProcessEnv = process.env): FirestoreAuthMode | null {
  return firestoreAuthMode(env);
}

interface GlobalWithRepo {
  ___byokRepo?: SlotRepository;
  ___byokFirestoreError?: string | null;
}

/** Firestore 초기화에 실패해 인메모리로 폴백한 경우 그 사유(없으면 null). */
export function firestoreLastError(): string | null {
  const holder = globalThis as unknown as GlobalWithRepo;
  return holder.___byokFirestoreError ?? null;
}

export async function getRepository(kek: MasterKey): Promise<SlotRepository> {
  const holder = globalThis as unknown as GlobalWithRepo;
  if (holder.___byokRepo) return holder.___byokRepo;

  let repository: SlotRepository;
  if (firestoreConfigured()) {
    try {
      const { FirestoreSlotRepository } = await import("./firestore-repo");
      repository = new FirestoreSlotRepository(kek);
      holder.___byokFirestoreError = null;
    } catch (error) {
      // 자격증명 오류로 서비스 전체가 죽지 않게 인메모리로 폴백하되, 상태 화면에 사유를 남긴다.
      holder.___byokFirestoreError = error instanceof Error ? error.message : "Firestore 초기화 실패";
      repository = new InMemorySlotRepository(kek, { seed: process.env.BYOK_DEMO_SEED !== "0" });
    }
  } else {
    repository = new InMemorySlotRepository(kek, { seed: process.env.BYOK_DEMO_SEED !== "0" });
  }
  holder.___byokRepo = repository;
  return repository;
}

export function resetRepositoryForTests(): void {
  const holder = globalThis as unknown as GlobalWithRepo;
  delete holder.___byokRepo;
  delete holder.___byokFirestoreError;
}
