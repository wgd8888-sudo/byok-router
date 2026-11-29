/**
 * 폭주·무한루프 방어 캡(분당/일일 호출 상한).
 * 카운터는 슬롯 레코드에 함께 저장해 Firestore 로 옮겨도 그대로 쓸 수 있게 했다.
 */
import type { SlotState, UsageCounter } from "./types";

export const MINUTE_MS = 60_000;

export function dayKeyOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function normalizeUsage(slot: Pick<SlotState, "usage">, now: number): UsageCounter {
  const current = slot.usage;
  const minuteElapsed = now - current.minuteWindowStart >= MINUTE_MS;
  const dayKey = dayKeyOf(now);
  return {
    minuteWindowStart: minuteElapsed || !current.minuteWindowStart ? now : current.minuteWindowStart,
    minuteCalls: minuteElapsed ? 0 : current.minuteCalls,
    dayKey,
    dayCalls: current.dayKey === dayKey ? current.dayCalls : 0,
  };
}

export interface CapStatus {
  allowed: boolean;
  reason?: "rate-cap-minute" | "rate-cap-day";
  minuteRemaining: number;
  dayRemaining: number;
}

export function capStatus(slot: SlotState, now: number): CapStatus {
  const usage = normalizeUsage(slot, now);
  const perMinute = Math.max(0, slot.caps.perMinute);
  const perDay = Math.max(0, slot.caps.perDay);
  const minuteRemaining = Math.max(0, perMinute - usage.minuteCalls);
  const dayRemaining = Math.max(0, perDay - usage.dayCalls);

  if (minuteRemaining <= 0) {
    return { allowed: false, reason: "rate-cap-minute", minuteRemaining, dayRemaining };
  }
  if (dayRemaining <= 0) {
    return { allowed: false, reason: "rate-cap-day", minuteRemaining, dayRemaining };
  }
  return { allowed: true, minuteRemaining, dayRemaining };
}

/** 호출을 시도할 때마다 카운터를 올린 새 슬롯 상태를 돌려준다. */
export function consumeAttempt(slot: SlotState, now: number): SlotState {
  const usage = normalizeUsage(slot, now);
  return {
    ...slot,
    usage: {
      ...usage,
      minuteCalls: usage.minuteCalls + 1,
      dayCalls: usage.dayCalls + 1,
    },
  };
}
