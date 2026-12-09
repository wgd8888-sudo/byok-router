import { describe, expect, it } from "vitest";
import type { FsValue } from "./firestore-repo";
import { FirestoreDocStore, MemoryDocStore } from "./doc-store";

const NOW = Date.UTC(2026, 11, 1, 1, 0, 0);

describe("MemoryDocStore.atomicIncrement", () => {
  it("없는 문서는 0 에서 시작해 만든다", async () => {
    const store = new MemoryDocStore();
    const result = await store.atomicIncrement("usage", "a", () => ({
      commit: true,
      increment: { calls: 1 },
      set: { kind: "share" },
    }));
    expect(result.committed).toBe(true);
    expect(result.data).toMatchObject({ calls: 1, kind: "share" });
    expect(result.attempts).toBe(1);
    expect(await store.get("usage", "a")).toMatchObject({ calls: 1 });
  });

  it("판단이 거부하면 아무것도 쓰지 않는다", async () => {
    const store = new MemoryDocStore();
    await store.put("usage", "a", { calls: 5 });
    const result = await store.atomicIncrement("usage", "a", (current) =>
      typeof current?.calls === "number" && current.calls >= 5 ? { commit: false } : { commit: true, increment: { calls: 1 } },
    );
    expect(result.committed).toBe(false);
    expect(result.data).toMatchObject({ calls: 5 });
    expect(await store.get("usage", "a")).toMatchObject({ calls: 5 });
  });

  it("동시에 몰려도 한도를 넘지 않는다", async () => {
    const store = new MemoryDocStore();
    const results = await Promise.all(
      Array.from({ length: 40 }, () =>
        store.atomicIncrement("usage", "hot", (current) => {
          const used = typeof current?.calls === "number" ? current.calls : 0;
          if (used >= 7) return { commit: false };
          return { commit: true, increment: { calls: 1 } };
        }),
      ),
    );
    expect(results.filter((result) => result.committed)).toHaveLength(7);
    expect(await store.get("usage", "hot")).toMatchObject({ calls: 7 });
    const committedValues = results
      .filter((result) => result.committed)
      .map((result) => result.data?.calls)
      .sort((a, b) => Number(a) - Number(b));
    expect(committedValues).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

/** Firestore REST 의 commit 선행조건·increment 변환을 흉내 내는 최소 서버. */
function fakeFirestore() {
  const docs = new Map<string, { fields: Record<string, FsValue>; updateTime: string }>();
  const commits: Array<Record<string, unknown>> = [];
  let version = 0;
  let conflicts = 0;

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  const pause = () => new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 3)));

  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    const method = (init.method ?? "GET").toUpperCase();
    const segments = url.pathname.split("/");

    if (method === "POST" && url.pathname.endsWith("/documents:commit")) {
      await pause();
      const body = JSON.parse(String(init.body)) as { writes: Array<Record<string, unknown>> };
      const write = body.writes[0];
      const update = write.update as { name: string; fields: Record<string, FsValue> } | undefined;
      const transformOnly = write.transform as
        | { document: string; fieldTransforms: Array<Record<string, unknown>> }
        | undefined;
      const name = update?.name ?? transformOnly?.document ?? "";
      const id = name.split("/").pop() ?? "";
      const existing = docs.get(id);
      const precondition = (write.currentDocument ?? {}) as { exists?: boolean; updateTime?: string };
      const conflict = () => {
        conflicts += 1;
        return json({ error: { code: 409, status: "ABORTED", message: "conflict" } }, 409);
      };
      if (precondition.exists === false && existing) return conflict();
      if (precondition.exists === true && !existing) return conflict();
      if (typeof precondition.updateTime === "string" && existing?.updateTime !== precondition.updateTime) {
        return conflict();
      }
      // 실제 서버처럼 "선행조건 확인 → 적용" 을 한 구간에서 끝낸다(중간에 기다리지 않는다).
      // update 는 문서를 통째로 바꾸고(updateMask 가 있으면 그 필드만), 변환은 updateMask 와 함께
      // 오거나 변환 단독 쓰기일 때만 적용된다 — 실제 Firestore REST 의 동작을 그대로 흉내 낸다.
      const fields: Record<string, FsValue> = update ? { ...update.fields } : { ...(existing?.fields ?? {}) };
      const transforms = (write.updateTransforms ?? transformOnly?.fieldTransforms ?? []) as Array<{
        fieldPath: string;
        increment: { integerValue?: string; doubleValue?: number };
      }>;
      const transformsApply = transformOnly !== undefined || (write.updateTransforms !== undefined && write.updateMask !== undefined);
      if (transformsApply) {
        for (const transform of transforms) {
          const stored = existing?.fields?.[transform.fieldPath];
          const base = stored && "integerValue" in stored ? Number(stored.integerValue) : 0;
          const delta = transform.increment.integerValue !== undefined ? Number(transform.increment.integerValue) : 0;
          fields[transform.fieldPath] = { integerValue: String(base + delta) };
        }
      }
      if (existing && write.updateMask) {
        // 마스크 밖 필드는 손대지 않는다.
        for (const [key, value] of Object.entries(existing.fields)) {
          if (!(key in fields)) fields[key] = value;
        }
      }
      version += 1;
      const updateTime = `2026-12-01T00:00:${String(version).padStart(2, "0")}.000000Z`;
      docs.set(id, { fields, updateTime });
      commits.push(write);
      return json({ writeResults: [{ updateTime }] });
    }

    const id = decodeURIComponent(segments[segments.length - 1] ?? "");
    const document = docs.get(id);
    if (!document) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
    return json({
      name: `projects/demo/databases/(default)/documents/${segments[segments.length - 2]}/${id}`,
      fields: document.fields,
      updateTime: document.updateTime,
    });
  }) as typeof fetch;

  return { fetchImpl, docs, commits, conflicts: () => conflicts };
}

function firestoreStore(server: ReturnType<typeof fakeFirestore>) {
  const env = {
    FIREBASE_PROJECT_ID: "demo",
    FIREBASE_ACCESS_TOKEN: "test-token",
  } as unknown as NodeJS.ProcessEnv;
  return new FirestoreDocStore(env, { fetchImpl: server.fetchImpl, now: () => NOW });
}

describe("FirestoreDocStore.atomicIncrement", () => {
  it("commit 의 increment 변환으로 더하고 본문에 계산된 값을 싣지 않는다", async () => {
    const server = fakeFirestore();
    const store = firestoreStore(server);
    const result = await store.atomicIncrement("shareUsage", "inv_1", () => ({
      commit: true,
      increment: { calls: 1 },
      set: { inviteId: "inv_1" },
    }));

    expect(result).toMatchObject({ committed: true, attempts: 1 });
    expect(result.data).toMatchObject({ calls: 1, inviteId: "inv_1" });
    expect(server.commits).toHaveLength(1);
    const write = server.commits[0] as {
      updateTransforms?: Array<{ fieldPath: string; increment: { integerValue: string } }>;
      update: { fields: Record<string, unknown>; name: string };
      currentDocument: { exists?: boolean };
    };
    expect(write.currentDocument).toEqual({ exists: false });
    expect(write.update.fields.calls).toBeUndefined();
    expect(write.updateTransforms).toEqual([{ fieldPath: "calls", increment: { integerValue: "1" } }]);
    // updateMask 가 없으면 실제 Firestore 는 변환을 조용히 무시한다 — 반드시 함께 보낸다.
    expect((write as { updateMask?: { fieldPaths?: string[] } }).updateMask).toEqual({ fieldPaths: ["inviteId"] });
    expect(write.update.name).toBe("projects/demo/databases/(default)/documents/shareUsage/inv_1");
  });

  it("더할 값만 있으면 변환 단독 쓰기로 보낸다(빈 update 로 문서를 지우지 않는다)", async () => {
    const server = fakeFirestore();
    const store = firestoreStore(server);
    await store.atomicIncrement("usage", "doc_1", () => ({ commit: true, increment: { calls: 1 } }));
    await store.atomicIncrement("usage", "doc_1", () => ({ commit: true, increment: { calls: 2 } }));

    const write = server.commits[1] as {
      update?: unknown;
      updateMask?: unknown;
      transform?: { document: string; fieldTransforms: Array<{ fieldPath: string }> };
    };
    expect(write.update).toBeUndefined();
    expect(write.updateMask).toBeUndefined();
    expect(write.transform?.fieldTransforms).toEqual([{ fieldPath: "calls", increment: { integerValue: "2" } }]);
    expect(server.docs.get("doc_1")?.fields.calls).toEqual({ integerValue: "3" });
  });

  it("이미 있는 문서는 updateTime 잠금으로 덮어쓰기를 막는다", async () => {
    const server = fakeFirestore();
    const store = firestoreStore(server);
    await store.atomicIncrement("usage", "doc_1", () => ({ commit: true, increment: { calls: 1 } }));
    await store.atomicIncrement("usage", "doc_1", () => ({ commit: true, increment: { calls: 1 } }));

    const second = server.commits[1] as { currentDocument: { updateTime?: string } };
    expect(second.currentDocument.updateTime).toBeTruthy();
    expect(server.docs.get("doc_1")?.fields.calls).toEqual({ integerValue: "2" });
  });

  it("한도에 걸리면 쓰지 않고 현재 값을 돌려준다", async () => {
    const server = fakeFirestore();
    const store = firestoreStore(server);
    await store.atomicIncrement("usage", "doc_1", () => ({ commit: true, increment: { calls: 3 } }));
    const result = await store.atomicIncrement("usage", "doc_1", (current) =>
      Number(current?.calls ?? 0) >= 3 ? { commit: false } : { commit: true, increment: { calls: 1 } },
    );
    expect(result.committed).toBe(false);
    expect(result.data).toMatchObject({ calls: 3 });
    expect(server.commits).toHaveLength(1);
  });

  it("동시 호출이 겹쳐도 재시도로 정확히 한도까지만 허용한다", async () => {
    const server = fakeFirestore();
    const store = firestoreStore(server);

    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        store.atomicIncrement("shareUsage", "inv_hot", (current) => {
          const used = typeof current?.calls === "number" ? current.calls : 0;
          if (used >= 5) return { commit: false };
          return { commit: true, increment: { calls: 1 } };
        }),
      ),
    );

    expect(results.filter((result) => result.committed)).toHaveLength(5);
    expect(server.docs.get("inv_hot")?.fields.calls).toEqual({ integerValue: "5" });
    const committed = results.filter((result) => result.committed).map((result) => Number(result.data?.calls));
    expect([...committed].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    // 동시성 때문에 최소 한 번은 선행조건 충돌이 나고, 그때 다시 읽어 판단했어야 한다.
    expect(server.conflicts()).toBeGreaterThan(0);
    expect(Math.max(...results.map((result) => result.attempts))).toBeGreaterThan(1);
  });

  it("선행조건이 아닌 오류는 재시도 없이 실패한다", async () => {
    const env = { FIREBASE_PROJECT_ID: "demo", FIREBASE_ACCESS_TOKEN: "t" } as unknown as NodeJS.ProcessEnv;
    const store = new FirestoreDocStore(env, {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED" } }), { status: 403 })) as typeof fetch,
    });
    await expect(
      store.atomicIncrement("usage", "doc", () => ({ commit: true, increment: { calls: 1 } })),
    ).rejects.toThrow(/Firestore 403/);
  });
});
