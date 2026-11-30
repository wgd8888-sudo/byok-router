/**
 * 적응형 하이브리드 라우팅 엔진.
 *
 *  1순위  내 슬롯 우선 소진        — 잔여 한도 "비율"이 높은 순
 *  2순위  잔여 한도 가중 배분      — 2층 공유 풀 확장을 위한 가중치 추첨(인터페이스만 존재)
 *  3순위  헬스·쿨다운 우회         — 429/5xx/키오류 시 지수 백오프 쿨다운 후 다음 슬롯
 *  4순위  폭주·무한루프 방어 캡    — 분당/일일 상한에 걸린 슬롯은 후보에서 제외
 *
 * 순수 함수로 유지해 UI 시뮬레이터·단위 테스트·서버가 같은 코드를 쓴다.
 */
import { capStatus } from "./caps";
import {
  MAX_RATE_LIMIT_WAIT_MS,
  NEAR_LIMIT_PENALTY,
  limitVerdict,
  type LimitVerdict,
} from "./rate-limits";
import type { ProviderId, SlotHealth, SlotState, SlotTier } from "./types";

/** 쿨다운 상수: 1초에서 시작해 2배씩, 최대 5분. */
export const COOLDOWN_BASE_MS = 1_000;
export const COOLDOWN_MAX_MS = 5 * 60_000;
export const AUTH_FAILURE_COOLDOWN_MS = 15 * 60_000;
/** 한 요청에서 시도할 최대 슬롯 수(무한 폴백 방지). */
export const DEFAULT_MAX_ATTEMPTS = 4;

export type BlockReason =
  | "kill-switch"
  | "quota-exhausted"
  | "cooldown"
  | "rate-cap-minute"
  | "rate-cap-day"
  | "upstream-exhausted";

export interface SlotEvaluationResult {
  slot: SlotState;
  eligible: boolean;
  blockedReasons: BlockReason[];
  remainingRatio: number;
  health: SlotHealth;
  cooldownRemainingMs: number;
  /** 업스트림 응답 헤더 기반 잔여 한도 판정(선제 회피·순위 감쇠). */
  upstream: LimitVerdict;
}

export type FailureClass = "retryable" | "key" | "terminal";

export function remainingRatio(slot: SlotState): number {
  if (!Number.isFinite(slot.monthlyQuota) || slot.monthlyQuota <= 0) return 0;
  const ratio = (slot.monthlyQuota - slot.usedQuota) / slot.monthlyQuota;
  return Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
}

export function quotaRemaining(slot: SlotState): number {
  return Math.max(0, slot.monthlyQuota - slot.usedQuota);
}

export function cooldownRemainingMs(slot: SlotState, now: number): number {
  if (!slot.cooldownUntil) return 0;
  return Math.max(0, slot.cooldownUntil - now);
}

export function evaluateSlot(slot: SlotState, now: number): SlotEvaluationResult {
  const blockReasons: BlockReason[] = [];
  const ratio = remainingRatio(slot);
  const remainingCooldown = cooldownRemainingMs(slot, now);
  const upstream = limitVerdict(slot.limits, now);
  const upstreamCooldown = upstream.exhausted
    ? Math.max(0, (upstream.cooldownUntil ?? now) - now)
    : 0;

  if (!slot.enabled) blockReasons.push("kill-switch");
  if (slot.monthlyQuota > 0 && slot.usedQuota >= slot.monthlyQuota) blockReasons.push("quota-exhausted");
  // 업스트림이 "잔여 0"이라고 알려온 슬롯은 429 를 한 번 더 맞기 전에 후보에서 뺀다.
  if (upstream.exhausted) blockReasons.push("upstream-exhausted");
  if (remainingCooldown > 0) blockReasons.push("cooldown");

  const caps = capStatus(slot, now);
  if (!caps.allowed && caps.reason) blockReasons.push(caps.reason);

  let health: SlotHealth = "healthy";
  if (!slot.enabled) health = "paused";
  else if (upstream.exhausted) health = "exhausted";
  else if (remainingCooldown > 0) health = "cooldown";
  else if (blockReasons.includes("quota-exhausted")) health = "exhausted";
  else if (blockReasons.length > 0) health = "capped";

  return {
    slot,
    eligible: blockReasons.length === 0,
    blockedReasons: blockReasons,
    remainingRatio: ratio,
    health,
    cooldownRemainingMs: Math.max(remainingCooldown, upstreamCooldown),
    upstream,
  };
}

/** 실패 응답 분류. terminal 은 다른 슬롯으로 재시도해도 결과가 같다. */
export function classifyFailure(status: number): FailureClass {
  if (status === 429 || status === 408 || status >= 500) return "retryable";
  if (status === 401 || status === 403) return "key";
  return "terminal";
}

export interface CooldownOptions {
  baseMs?: number;
  maxMs?: number;
  /** ±jitter 비율(0~1). 테스트에서는 0 으로 고정한다. */
  jitterRatio?: number;
  random?: () => number;
  /** retry-after·리셋 시각으로 안내된 대기(ms). 지수 백오프보다 길면 그쪽을 따른다. */
  upstreamWaitMs?: number;
}

/** 지수 백오프: 1s → 2s → 4s → 8s … (최대 5분), 지터 포함. */
export function computeCooldownMs(failures: number, options: CooldownOptions = {}): number {
  const base = options.baseMs ?? COOLDOWN_BASE_MS;
  const max = options.maxMs ?? COOLDOWN_MAX_MS;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const random = options.random ?? Math.random;
  const exponent = Math.max(0, Math.min(20, failures - 1));
  const raw = Math.min(max, base * 2 ** exponent);
  if (jitterRatio <= 0) return Math.round(raw);
  const jitter = raw * jitterRatio * (random() * 2 - 1);
  return Math.round(Math.min(max, Math.max(base, raw + jitter)));
}

/** 실패를 반영한 새 슬롯 상태. 쿨다운이 걸리고 연속 실패가 누적된다. */
export function applyFailure(
  slot: SlotState,
  status: number,
  now: number,
  options: CooldownOptions = {},
): SlotState {
  const failures = slot.consecutiveFailures + 1;
  const failureClass = classifyFailure(status);
  const rawWait = options.upstreamWaitMs ?? 0;
  const upstreamWait = Number.isFinite(rawWait)
    ? Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(0, Math.round(rawWait)))
    : 0;
  const cooldown =
    failureClass === "key"
      ? AUTH_FAILURE_COOLDOWN_MS
      : failureClass === "retryable"
        ? Math.max(computeCooldownMs(failures, options), upstreamWait)
        : 0;

  return {
    ...slot,
    consecutiveFailures: failures,
    cooldownUntil: cooldown > 0 ? now + cooldown : slot.cooldownUntil,
    lastStatus: status,
  };
}

/** 성공을 반영한 새 슬롯 상태. 연속 실패·쿨다운을 초기화하고 사용량을 1 소모한다. */
export function applySuccess(slot: SlotState, now: number, status = 200): SlotState {
  return {
    ...slot,
    consecutiveFailures: 0,
    cooldownUntil: null,
    lastStatus: status,
    lastUsedAt: new Date(now).toISOString(),
    usedQuota: Math.min(slot.monthlyQuota, slot.usedQuota + 1),
  };
}

export function resetCooldown(slot: SlotState): SlotState {
  return { ...slot, cooldownUntil: null, consecutiveFailures: 0 };
}

export interface RouteCandidate {
  slot: SlotState;
  tier: SlotTier;
  rank: number;
  score: number;
  reason: string;
}

export interface RoutePlan {
  candidates: RouteCandidate[];
  skipped: Array<{ slotId: string; label: string; reasons: BlockReason[] }>;
  chosen: RouteCandidate | null;
  strategy: "personal-first" | "pool-weighted" | "none";
  maxAttempts: number;
}

export interface PlanOptions {
  now?: number;
  random?: () => number;
  providerId?: ProviderId;
  maxAttempts?: number;
}

/**
 * 후보 정렬.
 * - 1층(개인): 잔여 비율 내림차순. 동률이면 생성 순.
 * - 2층(풀): weight × (0.25 + 0.75×잔여비율) 가중치로 추첨 순서를 정한다.
 *   개인 슬롯이 하나라도 살아 있으면 항상 그 뒤에 온다.
 */
export function planRoute(slots: SlotState[], options: PlanOptions = {}): RoutePlan {
  const now = options.now ?? Date.now();
  const random = options.random ?? Math.random;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  const pool = options.providerId
    ? slots.filter((slot) => slot.providerId === options.providerId)
    : slots;

  const evaluated = pool.map((slot) => evaluateSlot(slot, now));
  const skipped = evaluated
    .filter((entry) => !entry.eligible)
    .map((entry) => ({
      slotId: entry.slot.id,
      label: entry.slot.label,
      reasons: entry.blockedReasons,
    }));

  const eligible = evaluated.filter((entry) => entry.eligible);
  // 잔여가 임박한(1회 이하·토큰 2,000 이하) 슬롯은 건강해도 먼저 쓰지 않는다.
  // "429 를 맞고 나서"가 아니라 "잔여 한도 헤더를 보고" 다음 키로 우회하는 것이 목적이다.
  const personal = eligible
    .filter((entry) => entry.slot.tier === "personal")
    .sort((a, b) => {
      const nearA = a.upstream.nearLimit ? 1 : 0;
      const nearB = b.upstream.nearLimit ? 1 : 0;
      if (nearA !== nearB) return nearA - nearB;
      if (b.remainingRatio !== a.remainingRatio) return b.remainingRatio - a.remainingRatio;
      if (a.slot.usedQuota !== b.slot.usedQuota) return a.slot.usedQuota - b.slot.usedQuota;
      return a.slot.createdAt.localeCompare(b.slot.createdAt);
    });
  const poolEntries = weightedOrder(
    eligible.filter((entry) => entry.slot.tier === "pool"),
    random,
  );

  const ordered = [...personal, ...poolEntries];
  const candidates: RouteCandidate[] = ordered.map((entry, index) => ({
    slot: entry.slot,
    tier: entry.slot.tier,
    rank: index + 1,
    score: Number((entry.remainingRatio * 100).toFixed(1)),
    reason:
      entry.slot.tier === "personal"
        ? `개인 슬롯 · 잔여 ${Math.round(entry.remainingRatio * 100)}%${headroomNote(entry)}`
        : `공유 풀 · 가중치 ${entry.slot.weight} · 잔여 ${Math.round(entry.remainingRatio * 100)}%${headroomNote(entry)}`,
  }));

  return {
    candidates,
    skipped,
    chosen: candidates[0] ?? null,
    strategy:
      personal.length > 0 ? "personal-first" : poolEntries.length > 0 ? "pool-weighted" : "none",
    maxAttempts,
  };
}

interface EvaluatedPool {
  slot: SlotState;
  remainingRatio: number;
  upstream: LimitVerdict;
}

/** 잔여 임박 슬롯에 붙이는 사유 문구. */
function headroomNote(entry: EvaluatedPool): string {
  if (!entry.upstream.nearLimit) return "";
  const remaining = entry.upstream.remainingRequests;
  return remaining !== null ? ` · 잔여 ${remaining}회 임박` : " · 잔여 임박";
}

function weightedOrder(entries: EvaluatedPool[], random: () => number): EvaluatedPool[] {
  const remaining = [...entries];
  const ordered: EvaluatedPool[] = [];
  while (remaining.length > 0) {
    const weights = remaining.map((entry) =>
      Math.max(
        0.0001,
        entry.slot.weight *
          (0.25 + 0.75 * entry.remainingRatio) *
          (entry.upstream.nearLimit ? NEAR_LIMIT_PENALTY : 1),
      ),
    );
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let ticket = random() * total;
    let picked = remaining.length - 1;
    for (let index = 0; index < remaining.length; index += 1) {
      ticket -= weights[index];
      if (ticket <= 0) {
        picked = index;
        break;
      }
    }
    ordered.push(remaining.splice(picked, 1)[0]);
  }
  return ordered;
}

export function blockReasonLabel(reason: BlockReason): string {
  switch (reason) {
    case "kill-switch":
      return "킬 스위치";
    case "quota-exhausted":
      return "월 한도 소진";
    case "cooldown":
      return "쿨다운";
    case "rate-cap-minute":
      return "분당 상한";
    case "rate-cap-day":
      return "일일 상한";
    case "upstream-exhausted":
      return "업스트림 잔여 0";
    default:
      return reason;
  }
}
