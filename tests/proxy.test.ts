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

describe("proxy — upstream rate-limit headers", () => {
  function headerTransport(headers: Record<string, string>, statuses: number[] = [200]): Transport {
    const pending = [...statuses];
    return async () => {
      const status = pending.shift() ?? 200;
      return {
        status,
        headers,
        text:
          status >= 200 && status < 300
            ? JSON.stringify({ ok: true, _byok: { demo: true } })
            : JSON.stringify({ error: { message: `upstream ${status}` } }),
      };
    };
  }

  it("honours retry-after on a 429 and records the limit signal", async () => {
    const repository = await seedRepository();
    await addSecondSlot(repository);
    const transport = headerTransport(
      {
        "retry-after": "30",
        "x-ratelimit-limit-requests": "60",
        "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-reset-requests": "30s",
      },
      [429, 200],
    );

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));

    expect(result.ok).toBe(true);
    expect(result.trace).toHaveLength(2);
    expect(result.trace[0].status).toBe(429);
    expect(result.trace[0].cooldownUntil).toBe(NOW + 30_000);
    expect(result.trace[0].note).toContain("retry-after 30초 반영");

    const fallen = await repository.get(result.trace[0].slotId);
    expect(fallen?.cooldownUntil).toBe(NOW + 30_000);
    expect(fallen?.limits?.remainingRequests).toBe(0);
    expect(fallen?.limits?.resetAt).toBe(NOW + 30_000);

    const events = listAudit().map((entry) => entry.event);
    expect(events).toContain("proxy.ratelimit");
    expectNoSecretLeak(result, [PRIMARY_KEY, SECOND_KEY]);
  });

  it("applies a preemptive cooldown when a 200 says nothing is left", async () => {
    const repository = await seedRepository();
    const transport = headerTransport({
      "x-ratelimit-limit-requests": "60",
      "x-ratelimit-remaining-requests": "0",
      "x-ratelimit-reset-requests": "45s",
    });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));

    expect(result.ok).toBe(true);
    expect(result.trace[0].note).toContain("선제 쿨다운 45초");

    const stored = await repository.get(result.slotId ?? "");
    expect(stored?.cooldownUntil).toBe(NOW + 45_000);
    expect(stored?.usedQuota).toBe(1);
    expect(stored?.limits).toMatchObject({
      observedAt: NOW,
      remainingRequests: 0,
      limitRequests: 60,
      resetAt: NOW + 45_000,
    });
  });

  it("keeps the slot healthy when headers show headroom", async () => {
    const repository = await seedRepository();
    const transport = headerTransport({
      "x-ratelimit-limit-requests": "60",
      "x-ratelimit-remaining-requests": "57",
      "x-ratelimit-reset-requests": "12s",
      "x-ratelimit-remaining-tokens": "17640",
    });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));
    const stored = await repository.get(result.slotId ?? "");

    expect(stored?.cooldownUntil).toBeNull();
    expect(stored?.limits?.remainingRequests).toBe(57);
    expect(stored?.limits?.remainingTokens).toBe(17_640);
    expect(result.trace[0].note).not.toContain("쿨다운");
  });

  it("routes around a stored exhausted snapshot without waiting for a 429", async () => {
    const repository = await seedRepository();
    await addSecondSlot(repository);
    const slots = await repository.list();
    const first = slots[0];
    const second = slots[1];
    // 첫 슬롯의 잔여 비율을 더 높게 만들어, 선제 회피가 없으면 반드시 먼저 선택되게 한다.
    await repository.update(second.id, { usedQuota: 90 });

    const firstRun = await runProxy(
      { providerId: "openai" },
      makeDeps(
        repository,
        headerTransport({
          "x-ratelimit-remaining-requests": "0",
          "x-ratelimit-reset-requests": "40s",
        }),
      ),
    );
    expect(firstRun.slotId).toBe(first.id);

    // 쿨다운만 지우고 한도 스냅샷은 남긴다 → 헤더 신호만으로 다음 키를 골라야 한다.
    await repository.update(first.id, { cooldownUntil: null });

    const secondRun = await runProxy(
      { providerId: "openai" },
      makeDeps(repository, headerTransport({}, [200])),
    );
    expect(secondRun.ok).toBe(true);
    expect(secondRun.trace).toHaveLength(1);
    expect(secondRun.slotId).toBe(second.id);
    expect(secondRun.skipped?.[0]?.reasons).toContain("upstream-exhausted");
  });

  it("ignores broken headers instead of blocking the slot", async () => {
    const repository = await seedRepository();
    const transport = headerTransport({
      "x-ratelimit-remaining-requests": "plenty",
      "retry-after": "later",
    });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));
    const stored = await repository.get(result.slotId ?? "");

    expect(result.ok).toBe(true);
    expect(stored?.cooldownUntil).toBeNull();
    expect(stored?.limits).toBeNull();
  });

  it("does not overwrite a known snapshot with a response that has no headers", async () => {
    const repository = await seedRepository();
    await runProxy(
      { providerId: "openai" },
      makeDeps(repository, headerTransport({ "retry-after": "5" })),
    );
    const [slot] = await repository.list();
    expect(slot.limits?.retryAfterMs).toBe(5_000);
    expect(slot.limits?.remainingRequests).toBeNull();
  });
});

describe("proxy — 429 reset header without remaining", () => {
  it("waits for the reset window on a 429 that only sends reset headers", async () => {
    const repository = await seedRepository();
    const transport: Transport = async () => ({
      status: 429,
      headers: { "x-ratelimit-reset-requests": "12s" },
      text: JSON.stringify({ error: { message: "slow down" } }),
    });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));
    expect(result.ok).toBe(false);
    expect(result.trace[0].cooldownUntil).toBe(NOW + 12_000);
  });

  it("keeps the exponential backoff for a 5xx that carries reset headers", async () => {
    const repository = await seedRepository();
    const transport: Transport = async () => ({
      status: 500,
      headers: { "x-ratelimit-reset-requests": "12s" },
      text: JSON.stringify({ error: { message: "boom" } }),
    });

    const result = await runProxy({ providerId: "openai" }, makeDeps(repository, transport));
    expect(result.ok).toBe(false);
    expect(result.trace[0].cooldownUntil).toBe(NOW + 1_000);
  });
});

describe("proxy — provider 하루 한도(Groq 무료)", () => {
  async function groqRepository(): Promise<InMemorySlotRepository> {
    const repository = new InMemorySlotRepository(KEK, { seed: false });
    await repository.create({
      providerId: "groq",
      label: "Groq 무료 키",
      apiKey: "gsk_test_1234567890abcdef",
      monthlyQuota: 100,
      tier: "personal",
    });
    return repository;
  }

  it("일일 한도 소진 429 는 다음 UTC 자정까지 쿨다운하고 트레이스에 알린다", async () => {
    const repository = await groqRepository();
    const transport: Transport = async () => ({
      status: 429,
      headers: {
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-reset-requests": "3h",
        "retry-after": "120",
      },
      text: JSON.stringify({ error: { message: "Daily request limit reached" } }),
    });

    const result = await runProxy({ providerId: "groq" }, makeDeps(repository, transport));
    const midnight = Date.UTC(2026, 11, 1);

    expect(result.ok).toBe(false);
    expect(result.trace[0].cooldownUntil).toBe(midnight);
    expect(result.trace[0].note).toContain("일일 한도 소진");
    const slot = await repository.get(result.trace[0].slotId);
    expect(slot?.cooldownUntil).toBe(midnight);
    expect(slot?.limits?.remainingRequests).toBe(0);
    expectNoSecretLeak(result, ["gsk_test_1234567890abcdef"]);
  });

  it("분당 한도 429(짧은 리셋)는 일일 한도로 늘리지 않는다", async () => {
    const repository = await groqRepository();
    const transport: Transport = async () => ({
      status: 429,
      headers: {
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "87",
        "x-ratelimit-reset-requests": "20s",
        "retry-after": "20",
      },
      text: JSON.stringify({ error: { message: "Rate limit exceeded" } }),
    });

    const result = await runProxy({ providerId: "groq" }, makeDeps(repository, transport));
    expect(result.trace[0].cooldownUntil).toBe(NOW + 20_000);
    expect(result.trace[0].note).not.toContain("일일 한도 소진");
  });
});
