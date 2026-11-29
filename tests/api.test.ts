import { beforeEach, describe, expect, it } from "vitest";
import { GET as auditGet } from "@/app/api/v1/audit/route";
import { POST as proxyPost } from "@/app/api/v1/proxy/route";
import { GET as healthGet } from "@/app/api/health/route";
import { GET as slotsGet, POST as slotsPost } from "@/app/api/slots/route";
import { DELETE as slotDelete, PATCH as slotPatch } from "@/app/api/slots/[id]/route";
import { DELETE as cooldownDelete } from "@/app/api/slots/[id]/cooldown/route";
import { resetAudit } from "@/src/lib/audit";
import { getRuntime } from "@/src/lib/runtime";
import { resetRepositoryForTests } from "@/src/lib/repository";

interface SlotJson {
  id: string;
  maskedKey: string;
  enabled: boolean;
  cooldownUntil: number | null;
  usedQuota: number;
  health: string;
}
interface SlotsResponse {
  slots: SlotJson[];
}
interface HealthResponse {
  mode: string;
  slots: { total: number; paused: number };
  kek: { algorithm: string; source: string };
  storage: { kind: string };
}
interface ProxyJson {
  ok: boolean;
  trace: Array<{ slotId: string; status?: number }>;
  error?: { code: string };
  slotId?: string;
}

function jsonRequest(url: string, method: string, body: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const slotsRequest = () => new Request("http://localhost/api/slots");

beforeEach(() => {
  resetRepositoryForTests();
  resetAudit();
});

describe("GET /api/health", () => {
  it("reports demo mode, envelope crypto and seeded slots", async () => {
    const response = await healthGet();
    expect(response.status).toBe(200);
    const data = (await response.json()) as HealthResponse;
    expect(data.mode).toBe("demo");
    expect(data.kek.algorithm).toContain("AES-256-GCM");
    expect(data.kek.source).toBe("dev");
    expect(data.storage.kind).toBe("memory");
    expect(data.slots.total).toBe(4);
  });
});

describe("/api/slots", () => {
  it("lists slots with masked keys only", async () => {
    const response = await slotsGet(slotsRequest());
    const data = (await response.json()) as SlotsResponse;
    expect(data.slots).toHaveLength(4);
    for (const slot of data.slots) {
      expect(slot.maskedKey).toContain("...");
      expect(Object.keys(slot)).not.toContain("envelope");
      expect(Object.keys(slot)).not.toContain("apiKey");
      expect(Object.keys(slot)).not.toContain("fingerprint");
    }
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("sk-demo-openai");
  });

  it("registers a slot, encrypts the key and rejects duplicates", async () => {
    const payload = {
      providerId: "openrouter",
      label: "내 OpenRouter",
      apiKey: "sk-or-test-abcdef1234567890",
      monthlyQuota: 2000,
      tier: "personal",
      caps: { perMinute: 10, perDay: 500 },
    };

    const created = await slotsPost(jsonRequest("http://localhost/api/slots", "POST", payload));
    expect(created.status).toBe(201);
    const createdData = (await created.json()) as { slot: SlotJson };
    expect(createdData.slot.maskedKey).toBe("sk-...7890");
    expect(createdData.slot.usedQuota).toBe(0);
    expect(JSON.stringify(createdData)).not.toContain(payload.apiKey);

    const runtime = await getRuntime();
    const stored = await runtime.repository.get(createdData.slot.id);
    expect(stored?.envelope.wrappedDek.ciphertext.length).toBeGreaterThan(0);

    const duplicate = await slotsPost(jsonRequest("http://localhost/api/slots", "POST", payload));
    expect(duplicate.status).toBe(409);
    const duplicateData = (await duplicate.json()) as { error: { code: string } };
    expect(duplicateData.error.code).toBe("duplicate_key");
  });

  it("validates input", async () => {
    const response = await slotsPost(
      jsonRequest("http://localhost/api/slots", "POST", { providerId: "nope", label: "", apiKey: "x" }),
    );
    expect(response.status).toBe(422);
    const data = (await response.json()) as { error: { code: string } };
    expect(data.error.code).toBe("validation_failed");
  });
});

describe("slot controls", () => {
  it("toggles the kill switch and reflects it in health", async () => {
    const list = (await (await slotsGet(slotsRequest())).json()) as SlotsResponse;
    const target = list.slots[0];

    const paused = await slotPatch(
      jsonRequest(`http://localhost/api/slots/${target.id}`, "PATCH", { enabled: false }),
      ctx(target.id),
    );
    expect(paused.status).toBe(200);
    const pausedData = (await paused.json()) as { slot: SlotJson };
    expect(pausedData.slot.enabled).toBe(false);
    expect(pausedData.slot.health).toBe("paused");

    const health = (await (await healthGet()).json()) as HealthResponse;
    expect(health.slots.paused).toBe(1);

    const resumed = await slotPatch(
      jsonRequest(`http://localhost/api/slots/${target.id}`, "PATCH", { enabled: true }),
      ctx(target.id),
    );
    const resumedData = (await resumed.json()) as { slot: SlotJson };
    expect(resumedData.slot.enabled).toBe(true);
  });

  it("clears a cooldown manually", async () => {
    const runtime = await getRuntime();
    const list = await runtime.repository.list();
    await runtime.repository.update(list[0].id, { cooldownUntil: Date.now() + 60_000, consecutiveFailures: 2 });

    const response = await cooldownDelete(
      new Request(`http://localhost/api/slots/${list[0].id}/cooldown`, { method: "DELETE" }),
      ctx(list[0].id),
    );
    expect(response.status).toBe(200);
    const data = (await response.json()) as { slot: SlotJson };
    expect(data.slot.cooldownUntil).toBeNull();
    expect(data.slot.health).toBe("healthy");
  });

  it("deletes a slot and its ciphertext", async () => {
    const list = (await (await slotsGet(slotsRequest())).json()) as SlotsResponse;
    const target = list.slots[list.slots.length - 1];

    const response = await slotDelete(
      new Request(`http://localhost/api/slots/${target.id}`, { method: "DELETE" }),
      ctx(target.id),
    );
    expect(response.status).toBe(200);

    const after = (await (await slotsGet(slotsRequest())).json()) as SlotsResponse;
    expect(after.slots).toHaveLength(list.slots.length - 1);

    const runtime = await getRuntime();
    expect(await runtime.repository.get(target.id)).toBeNull();
  });

  it("404s unknown slot ids", async () => {
    const response = await slotPatch(
      jsonRequest("http://localhost/api/slots/slot_missing", "PATCH", { enabled: false }),
      ctx("slot_missing"),
    );
    expect(response.status).toBe(404);
  });
});

describe("POST /api/v1/proxy", () => {
  it("returns a routing trace with a demo response", async () => {
    const response = await proxyPost(
      jsonRequest("http://localhost/api/v1/proxy", "POST", {
        providerId: "openai",
        prompt: "라우터 확인",
      }),
    );
    expect(response.status).toBe(200);
    const data = (await response.json()) as ProxyJson;
    expect(data.ok).toBe(true);
    expect(data.trace).toHaveLength(1);
    expect(JSON.stringify(data)).not.toContain("sk-demo-openai");
  });

  it("falls back to a second slot when the first is injected with 429", async () => {
    await slotsPost(
      jsonRequest("http://localhost/api/slots", "POST", {
        providerId: "openai",
        label: "백업 OpenAI",
        apiKey: "sk-backup-openai-5555666677778888",
        monthlyQuota: 500,
      }),
    );

    const response = await proxyPost(
      jsonRequest("http://localhost/api/v1/proxy", "POST", {
        providerId: "openai",
        prompt: "폴백 데모",
        simulate: { failures: [429] },
      }),
    );
    expect(response.status).toBe(200);
    const data = (await response.json()) as ProxyJson;
    expect(data.ok).toBe(true);
    expect(data.trace.map((step) => step.status)).toEqual([429, 200]);
  });

  it("rejects a disallowed path without calling upstream", async () => {
    const response = await proxyPost(
      jsonRequest("http://localhost/api/v1/proxy", "POST", {
        providerId: "openai",
        path: "/v1/../../etc/passwd",
      }),
    );
    expect(response.status).toBe(400);
    const data = (await response.json()) as { error: { code: string } };
    expect(data.error.code).toBe("ssrf_blocked");
  });

  it("validates the provider and simulation values", async () => {
    const badProvider = await proxyPost(
      jsonRequest("http://localhost/api/v1/proxy", "POST", { providerId: "unknown" }),
    );
    expect(badProvider.status).toBe(422);

    const badSimulation = await proxyPost(
      jsonRequest("http://localhost/api/v1/proxy", "POST", {
        providerId: "openai",
        simulate: { failures: [418] },
      }),
    );
    expect(badSimulation.status).toBe(422);
  });
});

describe("GET /api/v1/audit", () => {
  it("returns a valid hash chain", async () => {
    await proxyPost(
      jsonRequest("http://localhost/api/v1/proxy", "POST", { providerId: "groq", prompt: "감사" }),
    );
    const response = await auditGet(new Request("http://localhost/api/v1/audit?limit=20"));
    const data = (await response.json()) as {
      entries: Array<{ event: string; bodyHash?: string; hash: string }>;
      chain: { valid: boolean };
    };
    expect(response.status).toBe(200);
    expect(data.chain.valid).toBe(true);
    expect(data.entries.length).toBeGreaterThan(0);
    expect(data.entries[0].hash).toHaveLength(64);
  });
});
