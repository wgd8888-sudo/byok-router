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
  | "kakao"
  | "kakao-map"
  | "vworld"
  | "datago"
  | "naver-search"
  | "custom";

/** 키를 등록할 수 있는 API 분류. 화면에서는 이 다섯 묶음으로 보여 준다. */
export type ApiCategory = "ai" | "maps" | "public-data" | "search" | "custom";

/** 업스트림에 키를 붙이는 방식. */
export type AuthMode = "bearer" | "x-api-key" | "query" | "header-pair" | "kakao" | "none";

/**
 * 사용자가 직접 넣은 REST 엔드포인트(커스텀 API)의 대상 정의.
 * baseUrl 은 https 오리진(+경로 접두사)이고, 경로는 baseUrl 아래로만 붙는다.
 */
export interface CustomTarget {
  baseUrl: string;
  authMode: AuthMode;
  /** x-api-key · header-pair 에서 키를 담을 헤더 이름. */
  headerName?: string;
  /** query 방식에서 키를 담을 쿼리 파라미터 이름. */
  queryParam?: string;
  /** header-pair 에서 시크릿을 담을 헤더 이름(키 값은 `id:secret` 형식). */
  secretHeaderName?: string;
}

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

/**
 * 업스트림 응답 헤더에서 읽은 잔여 한도 스냅샷.
 *
 * 값은 전부 숫자·시각만이며 키 원문이나 provider 응답 본문은 담지 않는다.
 * 헤더가 없는 provider 는 `null` 로 남는다.
 */
export interface UpstreamLimits {
  /** 관찰 시각(ms epoch). */
  observedAt: number;
  /** 남은 요청 수. 헤더가 없으면 null. */
  remainingRequests: number | null;
  /** 요청 한도(창 크기). */
  limitRequests: number | null;
  /** 남은 토큰 수. */
  remainingTokens: number | null;
  /** 토큰 한도. */
  limitTokens: number | null;
  /** retry-after 로 안내된 대기 시간(ms). */
  retryAfterMs: number | null;
  /** 요청 한도가 리셋되는 시각(ms epoch). 알 수 없으면 null. */
  resetAt: number | null;
  /** 토큰 한도가 리셋되는 시각(ms epoch). */
  tokenResetAt: number | null;
}

/** 클라이언트로 내보내도 되는 슬롯 상태(키 원문·암호문·지문 제외). */
export interface SlotState {
  id: string;
  /** 이 슬롯을 소유한 사용자(관리자는 "admin"). */
  ownerId: string;
  /** 키의 API 분류 — 공유·마켓의 허용 범위 판정에 쓴다. */
  category: ApiCategory;
  /** 커스텀 REST 슬롯일 때의 대상. 프리셋 슬롯은 null. */
  target: CustomTarget | null;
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
  /** 마지막 업스트림 응답 헤더의 잔여 한도. 없으면 null. */
  limits: UpstreamLimits | null;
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
  | "proxy.ssrf_blocked"
  | "proxy.ratelimit"
  | "session.revoke_all"
  | "stats.prune";

export interface AuditEntry {
  seq: number;
  ts: string;
  event: AuditEvent;
  /** 실행 주체의 테넌트 라벨(`t_` + sha256 앞 12자). uid 원문은 저장하지 않는다. */
  actor?: string;
  /** 실행 주체와 다른 테넌트의 슬롯·키가 쓰였을 때 그 테넌트 라벨(공유 호출 등). */
  ownerActor?: string;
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
  /** 커스텀 엔드포인트를 지정 호출할 때의 슬롯 ID(선택). */
  slotId?: string;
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
