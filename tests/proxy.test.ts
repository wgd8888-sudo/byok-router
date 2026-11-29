import { beforeEach, describe, expect, it } from "vitest";
import { listAudit, resetAudit, verifyAuditChain } from "@/src/lib/audit";
import { resolveMasterKey } from "@/src/lib/crypto";
import { createDemoTransport } from "@/src/lib/demo-transport";
import { runProxy, type ProxyDeps } from "@/src/lib/proxy-service";
import { InMemorySlotRepository } from "@/src/lib/repository";
import type { Transport } from "@/src/lib/transport";
import type { ProxyResult } from "@/src/lib/types";

const NOW = Date.UTC(2026, 10, 30, 1, 0, 0);
const KEK = resolveMasterKey({} as NodeJS.ProcessEnv);
const PRIMARY_KEY = "sk-test-primary-1234567890abcdef";
const SECOND_KEY = "sk-test-secondary-0987654321fedcba";

function makeDeps(
  repository: InMemorySlotRepository,
  transport: Transport = createDemoTransport({ latencyMs: 0 }),
): ProxyDeps {
  return {
    repository,
    kek: KEK,
    transport,
    now: () => NOW,
    random: () => 0.5,
    demo: true,
  };
}

async function seedRepository(): Promise<InMemorySlotRepository> {
  const repository = new InMemorySlotRepository(KEK, { seed: false });
  await repository.create({
    providerId: "openai",
    label: "1순위 키",
    apiKey: PRIMARY_KEY,
    monthlyQuota: 100,
    tier: "personal",
  });
  return repository;
}

async function addSecondSlot(repository: InMemorySlotRepository): Promise<void> {
  await repository.create({
    providerId: "openai",
    label: "2순위 키",
    apiKey: SECOND_KEY,
    monthlyQuota: 100,
    tier: "personal",
  });
}

function expectNoSecretLeak(result: ProxyResult, secrets: string[]): void {
  const serialized = JSON.stringify(result);
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
  expect(serialized).not.toContain("Authorization");
  expect(serialized).not.toContain("authorization");
}

beforeEach(() => {
  resetAudit();
});

describe("proxy — happy path", () => {
  it("routes to the only slot, consumes quota and returns the demo response", async () => {
    const repository = await seedRepository();
    const result = await runProxy(
      { providerId: "openai", path: "/v1/chat/completions", prompt: "안녕" },
      makeDeps(repository),
    );

    expect(result.ok).toBe(true);
    expect(result.demo).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.trace).toHaveLength(1);
    expect(result.trace[0].status).toBe(200);
    expect((result.response as { _byok?: { demo?: boolean } })._byok?.demo).toBe(true);

    const stored = await repository.get(result.slotId ?? "");
    expect(stored?.usedQuota).toBe(1);
    expect(stored?.lastStatus).toBe(200);
    expectNoSecretLeak(result, [PRIMARY_KEY]);

    const events = listAudit().map((entry) => entry.event);
    expect(events).toContain("proxy.request");
    expect(events).toContain("proxy.success");
    expect(verifyAuditChain().valid).toBe(true);
  });

  it("never stores the request body, only its hash", async () => {
    const repository = await seedRepository();
    const prompt = "이 문장은 감사 로그에 남으면 안 됩니다";
    await runProxy({ providerId: "openai", prompt }, makeDeps(repository));

    const serialized = JSON.stringify(listAudit());
    expect(serialized).not.toContain(prompt);
    const entry = listAudit().find((item) => item.event === "proxy.success");
    expect(entry?.bodyHash).toHaveLength(16);
    expect(entry?.bodyBytes).toBeGreaterThan(0);
  });
});

describe("proxy — failover and cooldown", () => {
  it("falls back to the next slot on 429 and cools the first one down", async () => {
    const repository = await seedRepository();
    await addSecondSlot(repository);
    const transport = createDemoTransport({ failures: [429], latencyMs: 0 });

    const result = await runProxy(
      { providerId: "openai", prompt: "폴백 확인" },
      makeDeps(repository, transport),
    );

    expect(result.ok).toBe(true);
    expect(result.trace).toHaveLength(2);
    expect(result.trace[0].status).toBe(429);
    expect(result.trace[1].status).toBe(200);
    expect(result.trace[0].cooldownUntil).toBe(NOW + 1000);

    const slots = await repository.list();
    const fallen = slots.find((slot) => slot.id === result.trace[0].slotId);
    expect(fallen?.cooldownUntil).toBe(NOW + 1000);
    expect(fallen?.consecutiveFailures).toBe(1);
    expect(result.slotId).toBe(result.trace[1].slotId);

    const fallbackAudit = listAudit().find((entry) => entry.event === "proxy.fallback");
    expect(fallbackAudit?.status).toBe(429);
    expectNoSecretLeak(result, [PRIMARY_KEY, SECOND_KEY]);
  });

  it("returns 502 when every slot fails, with each slot in cooldown", async () => {
    const repository = await seedRepository();
    await addSecondSlot(repository);
    const transport = createDemoTransport({ failures: [429, 500], latencyMs: 0 });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));

    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(502);
    expect(result.error?.code).toBe("all_slots_failed");
    expect(result.trace.map((step) => step.status)).toEqual([429, 500]);
    const slots = await repository.list();
    expect(slots.every((slot) => (slot.cooldownUntil ?? 0) > NOW)).toBe(true);
  });

  it("applies a 15 minute cooldown on key errors", async () => {
    const repository = await seedRepository();
    await addSecondSlot(repository);
    const transport = createDemoTransport({ failures: [401], latencyMs: 0 });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));
    expect(result.ok).toBe(true);

    const slots = await repository.list();
    const rejected = slots.find((slot) => slot.id === result.trace[0].slotId);
    expect(rejected?.cooldownUntil).toBe(NOW + 15 * 60_000);
    expect(rejected?.lastStatus).toBe(401);
  });

  it("does not fail over on a non-retryable 4xx", async () => {
    const repository = await seedRepository();
    await addSecondSlot(repository);
    const transport: Transport = async () => ({
      status: 400,
      headers: {},
      text: JSON.stringify({ error: { message: "invalid model" } }),
    });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error?.code).toBe("upstream_rejected");
    expect(result.trace).toHaveLength(1);
    const slots = await repository.list();
    expect(slots.filter((slot) => slot.cooldownUntil)).toHaveLength(0);
  });

  it("redacts a key echoed back in an upstream error message", async () => {
    const repository = await seedRepository();
    const transport: Transport = async () => ({
      status: 400,
      headers: {},
      text: JSON.stringify({ error: { message: `Incorrect API key provided: ${PRIMARY_KEY}` } }),
    });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));
    expect(result.error?.message).not.toContain(PRIMARY_KEY);
    expect(result.error?.message).toContain("[redacted]");
  });
});

describe("proxy — kill switch, caps and guards", () => {
  it("blocks the request when the only slot's kill switch is on", async () => {
    const repository = await seedRepository();
    const [slot] = await repository.list();
    await repository.update(slot.id, { enabled: false });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository));
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(503);
    expect(result.error?.code).toBe("no_available_slot");
    expect(listAudit()[0]?.event).toBe("proxy.blocked");
  });

  it("enforces the per-minute cap", async () => {
    const repository = await seedRepository();
    const [slot] = await repository.list();
    await repository.update(slot.id, {
      caps: { perMinute: 1, perDay: 100 },
      usage: { minuteWindowStart: NOW, minuteCalls: 1, dayKey: "2026-11-30", dayCalls: 1 },
    });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository));
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(503);
  });

  it("excludes slots whose monthly quota is exhausted", async () => {
    const repository = await seedRepository();
    const [slot] = await repository.list();
    await repository.update(slot.id, { usedQuota: 100, monthlyQuota: 100 });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository));
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(503);
  });

  it("rejects path traversal before any outbound call", async () => {
    const repository = await seedRepository();
    const result = await runProxy(
      { providerId: "openai", path: "/v1/chat/completions/../../admin" },
      makeDeps(repository),
    );
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error?.code).toBe("ssrf_blocked");
    expect(listAudit()[0]?.event).toBe("proxy.ssrf_blocked");
  });

  it("rejects a provider with no registered slot", async () => {
    const repository = await seedRepository();
    const result = await runProxy({ providerId: "anthropic" }, makeDeps(repository));
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(503);
  });
});
