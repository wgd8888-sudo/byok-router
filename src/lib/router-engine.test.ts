import { describe, expect, it } from "vitest";
import {
  AUTH_FAILURE_COOLDOWN_MS,
  COOLDOWN_MAX_MS,
  applyFailure,
  applySuccess,
  classifyFailure,
  computeCooldownMs,
  evaluateSlot,
  planRoute,
  remainingRatio,
  resetCooldown,
} from "@/src/lib/router-engine";
import type { SlotState } from "@/src/lib/types";

const NOW = Date.UTC(2026, 10, 30, 3, 0, 0);

function makeSlot(overrides: Partial<SlotState> & { id: string }): SlotState {
  const now = NOW;
  return {
    providerId: "openai",
    label: overrides.id,
    tier: "personal",
    maskedKey: "sk-...0000",
    enabled: true,
    monthlyQuota: 1000,
    usedQuota: 0,
    cooldownUntil: null,
    consecutiveFailures: 0,
    weight: 1,
    caps: { perMinute: 100, perDay: 10_000 },
    usage: { minuteWindowStart: now, minuteCalls: 0, dayKey: "2026-11-30", dayCalls: 0 },
    lastStatus: null,
    lastUsedAt: null,
    createdAt: new Date(NOW - 1000).toISOString(),
    ...overrides,
  };
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("slot evaluation", () => {
  it("computes remaining ratio safely", () => {
    expect(remainingRatio(makeSlot({ id: "a", usedQuota: 250 }))).toBe(0.75);
    expect(remainingRatio(makeSlot({ id: "b", monthlyQuota: 0, usedQuota: 0 }))).toBe(0);
    expect(remainingRatio(makeSlot({ id: "c", usedQuota: 1200 }))).toBe(0);
  });

  it("blocks kill switch, cooldown, quota and caps", () => {
    expect(evaluateSlot(makeSlot({ id: "a", enabled: false }), NOW).blockedReasons).toContain("kill-switch");
    expect(
      evaluateSlot(makeSlot({ id: "b", cooldownUntil: NOW + 5000 }), NOW).blockedReasons,
    ).toContain("cooldown");
    expect(
      evaluateSlot(makeSlot({ id: "c", monthlyQuota: 10, usedQuota: 10 }), NOW).blockedReasons,
    ).toContain("quota-exhausted");
    expect(
      evaluateSlot(
        makeSlot({
          id: "d",
          caps: { perMinute: 2, perDay: 100 },
          usage: { minuteWindowStart: NOW, minuteCalls: 2, dayKey: "2026-11-30", dayCalls: 2 },
        }),
        NOW,
      ).blockedReasons,
    ).toContain("rate-cap-minute");
  });

  it("resets expired minute windows", () => {
    const evaluation = evaluateSlot(
      makeSlot({
        id: "a",
        caps: { perMinute: 2, perDay: 100 },
        usage: { minuteWindowStart: NOW - 61_000, minuteCalls: 2, dayKey: "2026-11-30", dayCalls: 2 },
      }),
      NOW,
    );
    expect(evaluation.eligible).toBe(true);
  });
});

describe("routing priority", () => {
  it("prefers personal slots with the highest remaining ratio", () => {
    const slots = [
      makeSlot({ id: "low", usedQuota: 900 }),
      makeSlot({ id: "high", usedQuota: 100 }),
      makeSlot({ id: "mid", usedQuota: 500 }),
    ];
    const plan = planRoute(slots, { now: NOW });
    expect(plan.candidates.map((candidate) => candidate.slot.id)).toEqual(["high", "mid", "low"]);
    expect(plan.strategy).toBe("personal-first");
  });

  it("keeps pool slots behind every personal slot", () => {
    const slots = [
      makeSlot({ id: "pool", tier: "pool", weight: 9, usedQuota: 0 }),
      makeSlot({ id: "personal", usedQuota: 950 }),
    ];
    const plan = planRoute(slots, { now: NOW });
    expect(plan.chosen?.slot.id).toBe("personal");
  });

  it("skips disabled and cooling slots with reasons", () => {
    const slots = [
      makeSlot({ id: "killed", enabled: false }),
      makeSlot({ id: "cooling", cooldownUntil: NOW + 30_000 }),
      makeSlot({ id: "healthy", usedQuota: 500 }),
    ];
    const plan = planRoute(slots, { now: NOW });
    expect(plan.chosen?.slot.id).toBe("healthy");
    expect(plan.skipped.map((entry) => entry.slotId).sort()).toEqual(["cooling", "killed"]);
    expect(plan.skipped.flatMap((entry) => entry.reasons)).toEqual(
      expect.arrayContaining(["kill-switch", "cooldown"]),
    );
  });

  it("filters by provider", () => {
    const slots = [
      makeSlot({ id: "oa", providerId: "openai" }),
      makeSlot({ id: "an", providerId: "anthropic" }),
    ];
    const plan = planRoute(slots, { now: NOW, providerId: "anthropic" });
    expect(plan.chosen?.slot.id).toBe("an");
    expect(plan.candidates).toHaveLength(1);
  });

  it("distributes pool traffic by weight", () => {
    const slots = [
      makeSlot({ id: "heavy", tier: "pool", weight: 10 }),
      makeSlot({ id: "light", tier: "pool", weight: 1 }),
    ];
    const random = seeded(42);
    const counts: Record<string, number> = { heavy: 0, light: 0 };
    for (let index = 0; index < 800; index += 1) {
      const plan = planRoute(slots, { now: NOW, random });
      const id = plan.chosen?.slot.id ?? "none";
      counts[id] = (counts[id] ?? 0) + 1;
    }
    expect(counts.heavy).toBeGreaterThan(counts.light * 3);
    expect(counts.light).toBeGreaterThan(0);
    expect(planRoute(slots, { now: NOW, random: seeded(7) }).strategy).toBe("pool-weighted");
  });

  it("returns no candidates when everything is blocked", () => {
    const plan = planRoute([makeSlot({ id: "a", enabled: false })], { now: NOW });
    expect(plan.chosen).toBeNull();
    expect(plan.strategy).toBe("none");
  });
});

describe("cooldown and failover", () => {
  it("classifies upstream failures", () => {
    expect(classifyFailure(429)).toBe("retryable");
    expect(classifyFailure(500)).toBe("retryable");
    expect(classifyFailure(503)).toBe("retryable");
    expect(classifyFailure(401)).toBe("key");
    expect(classifyFailure(403)).toBe("key");
    expect(classifyFailure(400)).toBe("terminal");
    expect(classifyFailure(422)).toBe("terminal");
  });

  it("backs off exponentially and caps at five minutes", () => {
    expect(computeCooldownMs(1, { jitterRatio: 0 })).toBe(1000);
    expect(computeCooldownMs(2, { jitterRatio: 0 })).toBe(2000);
    expect(computeCooldownMs(3, { jitterRatio: 0 })).toBe(4000);
    expect(computeCooldownMs(10, { jitterRatio: 0 })).toBe(COOLDOWN_MAX_MS);
    expect(computeCooldownMs(99, { jitterRatio: 0 })).toBe(COOLDOWN_MAX_MS);
  });

  it("applies a long cooldown for key errors", () => {
    const failed = applyFailure(makeSlot({ id: "a" }), 401, NOW, { jitterRatio: 0 });
    expect(failed.cooldownUntil).toBe(NOW + AUTH_FAILURE_COOLDOWN_MS);
    expect(failed.consecutiveFailures).toBe(1);
    expect(failed.lastStatus).toBe(401);
  });

  it("fails over to the next healthy slot after a 429", () => {
    const first = makeSlot({ id: "first", usedQuota: 100 });
    const second = makeSlot({ id: "second", usedQuota: 300 });
    const failed = applyFailure(first, 429, NOW, { jitterRatio: 0 });
    expect(failed.cooldownUntil).toBe(NOW + 1000);

    const plan = planRoute([failed, second], { now: NOW });
    expect(plan.chosen?.slot.id).toBe("second");
    expect(plan.skipped[0].reasons).toContain("cooldown");
  });

  it("recovers after the cooldown expires", () => {
    const cooling = makeSlot({ id: "a", cooldownUntil: NOW - 1 });
    expect(planRoute([cooling], { now: NOW }).chosen?.slot.id).toBe("a");
  });

  it("resets on success and increments usage once", () => {
    const slot = makeSlot({ id: "a", usedQuota: 10, consecutiveFailures: 3, cooldownUntil: NOW + 5000 });
    const success = applySuccess(slot, NOW, 200);
    expect(success.usedQuota).toBe(11);
    expect(success.consecutiveFailures).toBe(0);
    expect(success.cooldownUntil).toBeNull();
    expect(success.lastUsedAt).toBe(new Date(NOW).toISOString());
    expect(resetCooldown(slot).cooldownUntil).toBeNull();
  });
});
