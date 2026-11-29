/**
 * byok-router 공통 타입.
 *
 * 원칙: 이 파일을 포함해 서버 코드 어디에도 API 키 "원문"을 담는 필드를
 * 공개 타입으로 두지 않는다. 원문은 `SecretEnvelope` 안의 암호문으로만 존재하고,
 * 복호화된 값은 요청을 만드는 순간에만 메모리에 머문다.
 */

export type ProviderId =
  | "openai"
  | "anthropic"
  | "google"
  | "groq"
  | "openrouter"
  | "kakao";

export type SlotTier = "personal" | "pool";

export type SlotHealth = "healthy" | "cooldown" | "paused" | "exhausted" | "capped";

/** AES-256-GCM 한 덩어리의 암호문. iv/tag 는 base64. */
export interface CipherBlob {
  iv: string;
  tag: string;
  ciphertext: string;
}

/**
 * 2단 봉투(envelope) 레코드.
 * - wrappedDek: 마스터 키(KEK)로 감싼 레코드별 DEK
 * - data: DEK 로 암호화한 API 키 원문
 */
export interface SecretEnvelope {
  v: 1;
  kekId: string;
  wrappedDek: CipherBlob;
  data: CipherBlob;
  /** KEK 로 계산한 키 지문(HMAC-SHA256 앞 16자). 중복 등록 감지용, 역산 불가. */
  fingerprint: string;
  createdAt: string;
}

export interface RateCaps {
  perMinute: number;
  perDay: number;
}

export interface UsageCounter {
  minuteWindowStart: number;
  minuteCalls: number;
  dayKey: string;
  dayCalls: number;
}

/** 클라이언트로 내보내도 되는 슬롯 상태(키 원문·암호문·지문 제외). */
export interface SlotState {
  id: string;
  providerId: ProviderId;
  label: string;
  tier: SlotTier;
  maskedKey: string;
  enabled: boolean;
  monthlyQuota: number;
  usedQuota: number;
  cooldownUntil: number | null;
  consecutiveFailures: number;
  /** 2층 풀 가중치(1~10). 개인 슬롯은 1로 둔다. */
  weight: number;
  caps: RateCaps;
  usage: UsageCounter;
  lastStatus: number | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** 저장소에만 존재하는 레코드. `envelope` 는 절대 API 응답에 싣지 않는다. */
export interface SlotRecord extends SlotState {
  envelope: SecretEnvelope;
}

export interface PublicSlot extends SlotState {
  remainingRatio: number;
  quotaUsedPercent: number;
  cooldownRemainingMs: number;
  health: SlotHealth;
}

export type AuditEvent =
  | "slot.created"
  | "slot.kill"
  | "slot.resume"
  | "slot.cooldown.reset"
  | "slot.deleted"
  | "proxy.request"
  | "proxy.attempt"
  | "proxy.fallback"
  | "proxy.success"
  | "proxy.failed"
  | "proxy.blocked"
  | "proxy.ssrf_blocked";

export interface AuditEntry {
  seq: number;
  ts: string;
  event: AuditEvent;
  slotId?: string;
  providerId?: ProviderId;
  status?: number;
  latencyMs?: number;
  /** 요청 본문의 SHA-256 앞 16자. 본문 자체는 저장하지 않는다. */
  bodyHash?: string;
  bodyBytes?: number;
  note?: string;
  prevHash: string;
  hash: string;
}

export type SimulatedFailure = 429 | 500 | 401;

export interface ProxyRequestInput {
  providerId: ProviderId;
  /** 생략하면 provider 의 defaultPath 를 쓴다. */
  path?: string;
  method?: "POST" | "GET";
  body?: unknown;
  model?: string;
  prompt?: string;
  maxTokens?: number;
  /** 데모 모드에서만: 앞선 시도에 주입할 장애 응답. */
  simulate?: { failures?: SimulatedFailure[] };
}

export interface ProxyTraceStep {
  attempt: number;
  slotId: string;
  label: string;
  tier: SlotTier;
  status?: number;
  latencyMs?: number;
  cooldownUntil?: number | null;
  note: string;
}

export interface ProxyResult {
  ok: boolean;
  httpStatus: number;
  providerId: ProviderId;
  slotId?: string;
  latencyMs: number;
  demo: boolean;
  trace: ProxyTraceStep[];
  response?: unknown;
  error?: { code: string; message: string };
  auditSeq: number[];
  /** 후보에서 제외된 슬롯과 사유(킬 스위치·쿨다운 등). */
  skipped?: Array<{ slotId: string; label: string; reasons: string[] }>;
}
