import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { resolveMasterKey } from "@/src/lib/crypto";
import { resetAccessTokenCacheForTests } from "@/src/lib/firebase-auth";
import {
  FirestoreError,
  FirestoreSlotRepository,
  decodeDocument,
  encodeDocument,
} from "@/src/lib/firestore-repo";
import type { SlotRecord } from "@/src/lib/types";

const kek = resolveMasterKey({} as unknown as NodeJS.ProcessEnv);
const NOW = 1_700_000_000_000;

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { ...overrides } as NodeJS.ProcessEnv;
}

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sampleRecord(id = "slot_abc"): SlotRecord {
  return {
    id,
    ownerId: "admin",
    category: "ai",
    target: null,
    providerId: "openai",
    label: "내 키",
    tier: "personal",
    maskedKey: "sk-...7890",
    enabled: true,
    monthlyQuota: 1200,
    usedQuota: 0,
    cooldownUntil: null,
    consecutiveFailures: 0,
    weight: 1,
    caps: { perMinute: 30, perDay: 1000 },
    usage: { minuteWindowStart: NOW, minuteCalls: 0, dayKey: "2026-11-30", dayCalls: 0 },
    lastStatus: null,
    lastUsedAt: null,
    createdAt: "2026-11-30T00:00:00.000Z",
    limits: null,
    envelope: {
      v: 1,
      kekId: "kek",
      wrappedDek: { iv: "a", tag: "b", ciphertext: "c" },
      data: { iv: "d", tag: "e", ciphertext: "f" },
      fingerprint: "0123456789abcdef",
      createdAt: "2026-11-30T00:00:00.000Z",
    },
  };
}

function documentFor(record: SlotRecord) {
  return {
    name: `projects/demo-project/databases/(default)/documents/slots/${record.id}`,
    fields: encodeDocument({ ...record }),
  };
}

function repoFor(envOverrides: Record<string, string | undefined>, handler: Parameters<typeof fakeFetch>[0]) {
  const { fetchImpl, calls } = fakeFetch(handler);
  const repo = new FirestoreSlotRepository(kek, env(envOverrides), { fetchImpl, now: () => NOW });
  return { repo, calls };
}

beforeEach(() => {
  resetAccessTokenCacheForTests();
});

describe("Firestore REST encoding", () => {
  it("round-trips the nested slot record shape", () => {
    const record = sampleRecord();
    const decoded = decodeDocument(documentFor(record));
    expect(decoded).toEqual({ ...record });
  });

  it("encodes numbers, booleans, nulls and arrays distinctly", () => {
    const fields = encodeDocument({ a: 1, b: 1.5, c: true, d: null, e: ["x", 2] });
    expect(fields.a).toEqual({ integerValue: "1" });
    expect(fields.b).toEqual({ doubleValue: 1.5 });
    expect(fields.c).toEqual({ booleanValue: true });
    expect(fields.d).toEqual({ nullValue: null });
    expect(fields.e).toHaveProperty("arrayValue");
  });
});

describe("Firestore adapter with a Web API key", () => {
  it("calls REST with ?key= and no authorization header", async () => {
    const { repo, calls } = repoFor({ FIREBASE_PROJECT_ID: "demo-project", FIREBASE_API_KEY: "web-api-key" }, () =>
      json({ documents: [] }),
    );
    expect(repo.authMode).toBe("api_key");

    await repo.list();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("firestore.googleapis.com/v1/projects/demo-project/databases/(default)/documents/slots");
    expect(calls[0].url).toContain("key=web-api-key");
    expect(calls[0].url).toContain("pageSize=200");
    expect((calls[0].init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("creates, reads and deletes through the REST endpoints", async () => {
    const { repo, calls } = repoFor(
      { FIREBASE_PROJECT_ID: "demo-project", FIREBASE_API_KEY: "web-api-key" },
      (url, init) => {
        if (init.method === "POST") return json({ name: "projects/demo-project/databases/(default)/documents/slots/x" });
        if (init.method === "DELETE") return new Response(null, { status: 204 });
        return json(documentFor(sampleRecord("slot_get")));
      },
    );

    const created = await repo.create({ providerId: "openai", label: "새 키", apiKey: "sk-test-abcdefgh12345678" });
    expect(created.id).toMatch(/^slot_[0-9a-f]{16}$/);
    expect(created.maskedKey).toBe("sk-...5678");
    expect(JSON.stringify(created)).not.toContain("sk-test-abcdefgh12345678");

    const createCall = calls.find((call) => call.init.method === "POST");
    expect(createCall?.url).toContain(`documentId=${created.id}`);
    expect(String(createCall?.init.body)).toContain("wrappedDek");
    expect(String(createCall?.init.body)).not.toContain("sk-test-abcdefgh12345678");

    const loaded = await repo.get("slot_get");
    expect(loaded?.id).toBe("slot_get");
    expect(loaded?.label).toBe("내 키");

    expect(await repo.remove("slot_get")).toBe(true);
  });

  it("explains the service-account fix when rules deny an API-key call", async () => {
    const { repo } = repoFor({ FIREBASE_PROJECT_ID: "demo-project", FIREBASE_API_KEY: "web-api-key" }, () =>
      new Response("Missing or insufficient permissions.", { status: 403 }),
    );

    await expect(repo.list()).rejects.toThrowError(/FIREBASE_SERVICE_ACCOUNT_JSON/);
  });
});

describe("Firestore adapter with server credentials", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const serviceAccountJson = JSON.stringify({
    type: "service_account",
    client_email: "byok-router@demo-project.iam.gserviceaccount.com",
    private_key: privateKey,
    project_id: "demo-project",
  });

  it("exchanges a JWT for an access token once and reuses it across calls", async () => {
    const { repo, calls } = repoFor(
      { FIREBASE_PROJECT_ID: "demo-project", FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson },
      (url) => {
        if (url.startsWith("https://oauth2.googleapis.com/token")) {
          return json({ access_token: "ya29.adapter", expires_in: 3600 });
        }
        return json({ documents: [documentFor(sampleRecord())] });
      },
    );
    expect(repo.authMode).toBe("service_account");

    const first = await repo.list();
    const second = await repo.list();
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0].id).toBe("slot_abc");

    const tokenCalls = calls.filter((call) => call.url.startsWith("https://oauth2.googleapis.com/token"));
    expect(tokenCalls).toHaveLength(1);

    const firestoreCalls = calls.filter((call) => call.url.includes("firestore.googleapis.com"));
    expect(firestoreCalls).toHaveLength(2);
    for (const call of firestoreCalls) {
      expect((call.init.headers as Record<string, string>).authorization).toBe("Bearer ya29.adapter");
      expect(call.url).not.toContain("key=");
    }
  });

  it("uses a static access token when provided", async () => {
    const { repo, calls } = repoFor(
      { FIREBASE_PROJECT_ID: "demo-project", FIREBASE_ACCESS_TOKEN: "static-token" },
      () => json({ documents: [] }),
    );
    expect(repo.authMode).toBe("access_token");
    await repo.list();
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer static-token");
  });

  it("refuses to construct without a project id", () => {
    expect(() => new FirestoreSlotRepository(kek, env({ FIREBASE_API_KEY: "k" }))).toThrowError(FirestoreError);
  });
});

describe("Firestore adapter error handling", () => {
  it("returns null for a missing document and surfaces server errors", async () => {
    const missing = repoFor({ FIREBASE_PROJECT_ID: "p", FIREBASE_API_KEY: "k" }, () => new Response("not found", { status: 404 }));
    expect(await missing.repo.get("slot_none")).toBeNull();
    expect(await missing.repo.remove("slot_none")).toBe(false);

    const broken = repoFor({ FIREBASE_PROJECT_ID: "p", FIREBASE_API_KEY: "k" }, () => new Response("boom", { status: 500 }));
    await expect(broken.repo.list()).rejects.toMatchObject({ status: 500 });
  });

  it("sends an updateMask and the merged document on patch", async () => {
    const record = sampleRecord("slot_patch");
    const { repo, calls } = repoFor({ FIREBASE_PROJECT_ID: "p", FIREBASE_API_KEY: "k" }, (url, init) => {
      if (init.method === "PATCH") return json({});
      return json(documentFor(record));
    });

    const updated = await repo.update("slot_patch", { enabled: false, label: "바뀐 이름" });
    expect(updated?.enabled).toBe(false);
    expect(updated?.label).toBe("바뀐 이름");
    expect(updated?.envelope.fingerprint).toBe(record.envelope.fingerprint);

    const patchCall = calls.find((call) => call.init.method === "PATCH");
    expect(patchCall?.url).toContain("updateMask.fieldPaths=enabled");
    expect(patchCall?.url).toContain("updateMask.fieldPaths=label");
    expect(String(patchCall?.init.body)).toContain("바뀐 이름");
  });

  it("finds a duplicate by encrypted-key fingerprint", async () => {
    const record = sampleRecord();
    const { repo } = repoFor({ FIREBASE_PROJECT_ID: "p", FIREBASE_API_KEY: "k" }, () =>
      json({ documents: [documentFor(record)] }),
    );
    const found = await repo.findByFingerprint(record.envelope.fingerprint);
    expect(found?.id).toBe(record.id);
    expect(await repo.findByFingerprint("ffffffffffffffff")).toBeNull();
  });
});
