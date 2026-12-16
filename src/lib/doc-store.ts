/**
 * 작은 문서 저장소 — 공유 초대·마켓 목록처럼 슬롯 이외의 데이터를 담는다.
 *
 * 기본은 인메모리(개발·테스트), `FIREBASE_PROJECT_ID` + 자격증명이 있으면 Firestore REST 를 쓴다.
 * 슬롯 저장소(firestore-repo.ts)와 같은 인증 방식을 재사용하되, 임의 컬렉션을 다룰 수 있게 일반화했다.
 */
import { firestoreAuthMode, getAccessToken, serviceAccountFromEnv, type ServiceAccount } from "./firebase-auth";
import { redactSecrets } from "./crypto";
import { decodeDocument, encodeDocument, type FsDocument } from "./firestore-repo";

export interface DocRecord {
  id: string;
  data: Record<string, unknown>;
}

/** 원자적 갱신 판단. `decide` 는 동기 함수여야 한다(읽은 값과 적용 사이에 끼어들지 않도록). */
export interface AtomicDecision {
  /** false 면 아무것도 쓰지 않는다(한도 초과 등). */
  commit: boolean;
  /** 더할 필드. 정수/실수 모두 가능하며 없는 필드는 0 에서 시작한다. */
  increment?: Record<string, number>;
  /** 같은 쓰기에 함께 넣을 필드(있으면 덮어쓴다). */
  set?: Record<string, unknown>;
}

export interface AtomicResult {
  /** 조건을 만족해 실제로 반영됐는지. */
  committed: boolean;
  /** 반영 후(또는 거부 시 현재) 문서. 문서가 없고 거부했으면 null. */
  data: Record<string, unknown> | null;
  /** 충돌 재시도를 포함한 시도 횟수. */
  attempts: number;
}

export type AtomicDecider = (current: Record<string, unknown> | null) => AtomicDecision;

export interface AtomicOptions {
  /** 낙관적 잠금 충돌 시 최대 시도(기본 12). */
  maxAttempts?: number;
}

export interface DocStoreListOptions {
  /**
   * 이 필드 값 오름차순으로 정렬해 돌려준다(보관 정리처럼 "오래된 것부터" 볼 때).
   * 값이 없는 문서는 뒤로 보낸다. 저장소가 정렬을 지원하지 않으면 구현이 던질 수 있고,
   * 호출자는 정렬 없는 조회로 폴백해야 한다.
   */
  orderBy?: string;
}

export interface DocStore {
  readonly kind: "memory" | "firestore";
  get(collection: string, id: string): Promise<Record<string, unknown> | null>;
  put(collection: string, id: string, data: Record<string, unknown>): Promise<void>;
  patch(collection: string, id: string, partial: Record<string, unknown>): Promise<Record<string, unknown>>;
  delete(collection: string, id: string): Promise<boolean>;
  list(collection: string, limit?: number, options?: DocStoreListOptions): Promise<DocRecord[]>;
  /**
   * 읽고-판단하고-더하기를 한 번에 처리한다(동시 호출 안전).
   * 인메모리는 끼어들기 없는 한 구간에서, Firestore 는 `commit` 트랜잭션 + `increment` 변환 +
   * `updateTime` 낙관적 잠금으로 처리한다. 한도 검사처럼 "현재 값에 따라 쓸지 말지"가 갈리는
   * 카운터는 반드시 이 메서드를 쓴다.
   */
  atomicIncrement(
    collection: string,
    id: string,
    decide: AtomicDecider,
    options?: AtomicOptions,
  ): Promise<AtomicResult>;
}

interface GlobalWithDocStore {
  ___byokMemoryDocs?: Map<string, Map<string, Record<string, unknown>>>;
  ___byokDocStore?: DocStore;
}

function memoryRoot(): Map<string, Map<string, Record<string, unknown>>> {
  const holder = globalThis as unknown as GlobalWithDocStore;
  if (!holder.___byokMemoryDocs) holder.___byokMemoryDocs = new Map();
  return holder.___byokMemoryDocs;
}

export class MemoryDocStore implements DocStore {
  readonly kind = "memory" as const;
  private readonly root: Map<string, Map<string, Record<string, unknown>>>;

  /** 기본은 인스턴스 전용 저장소(테스트 격리). 공용 싱글턴은 `{ shared: true }`. */
  constructor(options: { shared?: boolean } = {}) {
    this.root = options.shared ? memoryRoot() : new Map();
  }

  private collection(name: string): Map<string, Record<string, unknown>> {
    const root = this.root;
    let bucket = root.get(name);
    if (!bucket) {
      bucket = new Map();
      root.set(name, bucket);
    }
    return bucket;
  }

  async get(collection: string, id: string): Promise<Record<string, unknown> | null> {
    const value = this.collection(collection).get(id);
    return value ? { ...value } : null;
  }

  async put(collection: string, id: string, data: Record<string, unknown>): Promise<void> {
    this.collection(collection).set(id, { ...data });
  }

  async patch(
    collection: string,
    id: string,
    partial: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const current = this.collection(collection).get(id) ?? {};
    const next = { ...current, ...partial };
    this.collection(collection).set(id, next);
    return { ...next };
  }

  async delete(collection: string, id: string): Promise<boolean> {
    return this.collection(collection).delete(id);
  }

  clear(): void {
    this.root.clear();
  }

  async list(collection: string, limit = 200, options: DocStoreListOptions = {}): Promise<DocRecord[]> {
    const entries = [...this.collection(collection).entries()];
    if (options.orderBy) {
      const field = options.orderBy;
      entries.sort((a, b) => {
        const left = a[1][field];
        const right = b[1][field];
        const leftMissing = typeof left !== "string" && typeof left !== "number";
        const rightMissing = typeof right !== "string" && typeof right !== "number";
        if (leftMissing && rightMissing) return a[0].localeCompare(b[0]);
        if (leftMissing) return 1;
        if (rightMissing) return -1;
        if (left === right) return a[0].localeCompare(b[0]);
        return left < right ? -1 : 1;
      });
    }
    return entries.slice(0, limit).map(([id, data]) => ({ id, data: { ...data } }));
  }

  async atomicIncrement(
    collection: string,
    id: string,
    decide: AtomicDecider,
    _options: AtomicOptions = {},
  ): Promise<AtomicResult> {
    const bucket = this.collection(collection);
    // 이 구간에는 await 가 없으므로 Node 의 단일 스레드 실행 안에서 끼어들 수 없다.
    const current = bucket.get(id) ?? null;
    const decision = decide(current ? { ...current } : null);
    const attempts = 1;
    if (!decision.commit) {
      return { committed: false, data: current ? { ...current } : null, attempts };
    }
    const next: Record<string, unknown> = { ...(current ?? {}), ...(decision.set ?? {}) };
    for (const [field, delta] of Object.entries(decision.increment ?? {})) {
      if (!Number.isFinite(delta)) continue;
      const base = typeof next[field] === "number" ? (next[field] as number) : 0;
      next[field] = base + delta;
    }
    bucket.set(id, next);
    return { committed: true, data: { ...next }, attempts };
  }
}

export interface FirestoreDocStoreOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class FirestoreDocStore implements DocStore {
  readonly kind = "firestore" as const;
  private readonly projectId: string;
  private readonly mode: ReturnType<typeof firestoreAuthMode>;
  private readonly serviceAccount: ServiceAccount | null;
  private readonly apiKey: string | null;
  private readonly staticToken: string | null;
  private readonly emulator: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(env: NodeJS.ProcessEnv = process.env, options: FirestoreDocStoreOptions = {}) {
    this.projectId = env.FIREBASE_PROJECT_ID?.trim() ?? "";
    if (!this.projectId) throw new Error("FIREBASE_PROJECT_ID 가 없습니다.");
    this.mode = firestoreAuthMode(env);
    if (!this.mode) throw new Error("Firestore 자격증명이 없습니다.");
    this.serviceAccount = this.mode === "service_account" ? serviceAccountFromEnv(env) : null;
    this.apiKey = env.FIREBASE_API_KEY?.trim() || null;
    this.staticToken = env.FIREBASE_ACCESS_TOKEN?.trim() || null;
    this.emulator = this.mode === "emulator" ? (env.FIRESTORE_EMULATOR_HOST?.trim() ?? null) : null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private endpoint(path: string): string {
    const suffix = `/v1/projects/${this.projectId}/databases/(default)/documents/${path}`;
    const base = this.emulator ? `http://${this.emulator}${suffix}` : `https://firestore.googleapis.com${suffix}`;
    const url = new URL(base);
    if (this.mode === "api_key" && this.apiKey) url.searchParams.set("key", this.apiKey);
    return url.toString();
  }

  /** `documents:commit` — 여러 쓰기를 한 트랜잭션으로 보낸다(여기서는 1건). */
  private commitEndpoint(): string {
    const suffix = `/v1/projects/${this.projectId}/databases/(default)/documents:commit`;
    const base = this.emulator ? `http://${this.emulator}${suffix}` : `https://firestore.googleapis.com${suffix}`;
    const url = new URL(base);
    if (this.mode === "api_key" && this.apiKey) url.searchParams.set("key", this.apiKey);
    return url.toString();
  }

  private documentName(collection: string, id: string): string {
    return `projects/${this.projectId}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}`;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    if (this.mode === "emulator") return {};
    if (this.serviceAccount) {
      const { accessToken } = await getAccessToken(this.serviceAccount, {
        fetchImpl: this.fetchImpl,
        now: this.now(),
      });
      return { authorization: `Bearer ${accessToken}` };
    }
    if (this.staticToken) return { authorization: `Bearer ${this.staticToken}` };
    return {};
  }

  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    const auth = await this.authHeaders();
    return this.fetchImpl(url, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...auth,
        ...((init.headers as Record<string, string> | undefined) ?? {}),
      },
      cache: "no-store",
    });
  }

  private async fail(response: Response): Promise<never> {
    const text = await response.text().catch(() => "");
    throw new Error(`Firestore ${response.status}: ${redactSecrets(text).slice(0, 200)}`);
  }

  async get(collection: string, id: string): Promise<Record<string, unknown> | null> {
    const response = await this.call(this.endpoint(`${collection}/${encodeURIComponent(id)}`));
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return decodeDocument((await response.json()) as FsDocument);
  }

  async put(collection: string, id: string, data: Record<string, unknown>): Promise<void> {
    const response = await this.call(this.endpoint(`${collection}/${encodeURIComponent(id)}`), {
      method: "PATCH",
      body: JSON.stringify({ fields: encodeDocument(data) }),
    });
    if (!response.ok) await this.fail(response);
  }

  async patch(
    collection: string,
    id: string,
    partial: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const current = (await this.get(collection, id)) ?? {};
    const next = { ...current, ...partial };
    await this.put(collection, id, next);
    return next;
  }

  async delete(collection: string, id: string): Promise<boolean> {
    const response = await this.call(this.endpoint(`${collection}/${encodeURIComponent(id)}`), {
      method: "DELETE",
    });
    if (response.status === 404) return false;
    if (!response.ok) await this.fail(response);
    return true;
  }

  async list(collection: string, limit = 200, options: DocStoreListOptions = {}): Promise<DocRecord[]> {
    const url = new URL(this.endpoint(collection));
    url.searchParams.set("pageSize", String(Math.min(Math.max(limit, 1), 500)));
    // 필드 정렬(예: dayKey)은 REST `documents.list` 의 orderBy 로 그대로 넘긴다.
    // 지원되지 않는 환경이면 오류가 나고, 호출자가 정렬 없는 조회로 폴백한다.
    if (options.orderBy) url.searchParams.set("orderBy", options.orderBy);
    const response = await this.call(url.toString());
    if (!response.ok) await this.fail(response);
    const payload = (await response.json()) as { documents?: FsDocument[] };
    return (payload.documents ?? []).map((document) => ({
      id: (document.name ?? "").split("/").pop() ?? "",
      data: decodeDocument(document),
    }));
  }

  /** 문서와 서버 버전(updateTime)을 함께 읽는다. 낙관적 잠금의 기준값이다. */
  private async getVersioned(
    collection: string,
    id: string,
  ): Promise<{ data: Record<string, unknown>; updateTime: string | null } | null> {
    const response = await this.call(this.endpoint(`${collection}/${encodeURIComponent(id)}`));
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    const document = (await response.json()) as FsDocument;
    return { data: decodeDocument(document), updateTime: document.updateTime ?? null };
  }

  /** commit 1건. 선행조건 불일치는 재시도 가능으로 돌려준다. */
  private async commitWrite(
    write: Record<string, unknown>,
  ): Promise<{ ok: true } | { ok: false; retryable: boolean; error: string }> {
    const response = await this.call(this.commitEndpoint(), {
      method: "POST",
      body: JSON.stringify({ writes: [write] }),
    });
    if (response.ok) return { ok: true };
    const text = await response.text().catch(() => "");
    // 409(ABORTED) · 404 · FAILED_PRECONDITION 은 다른 호출이 먼저 썼다는 뜻이다.
    const retryable =
      response.status === 409 ||
      response.status === 404 ||
      /FAILED_PRECONDITION|ABORTED|conflict|Concurrent/i.test(text);
    return { ok: false, retryable, error: `Firestore ${response.status}: ${redactSecrets(text).slice(0, 200)}` };
  }

  async atomicIncrement(
    collection: string,
    id: string,
    decide: AtomicDecider,
    options: AtomicOptions = {},
  ): Promise<AtomicResult> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? 12);
    let lastError: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const snapshot = await this.getVersioned(collection, id);
      const decision = decide(snapshot ? { ...snapshot.data } : null);
      if (!decision.commit) {
        return { committed: false, data: snapshot?.data ?? null, attempts: attempt };
      }

      const increments = Object.entries(decision.increment ?? {}).filter(
        ([, value]) => Number.isFinite(value) && value !== 0,
      );
      // 증가 필드는 본문에서 빼고 변환(increment)으로만 건드린다 — 동시 호출이 서로를 덮지 않는다.
      const fields: Record<string, unknown> = { ...(snapshot?.data ?? {}), ...(decision.set ?? {}) };
      for (const [field] of increments) delete fields[field];
      const fieldNames = Object.keys(fields);
      const precondition = snapshot
        ? snapshot.updateTime
          ? { updateTime: snapshot.updateTime }
          : { exists: true }
        : { exists: false };

      const write: Record<string, unknown> = {};
      const transforms = increments.map(([fieldPath, value]) => ({
        fieldPath,
        increment: Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value },
      }));

      if (fieldNames.length > 0 || increments.length === 0) {
        write.update = { name: this.documentName(collection, id), fields: encodeDocument(fields) };
        write.currentDocument = precondition;
        if (increments.length > 0) {
          // 중요: Firestore REST 는 `update` 와 함께 `updateMask` 가 있을 때만 `updateTransforms` 를 적용한다.
          // 없으면 update 가 문서를 통째로 덮어쓰고 변환은 **조용히 무시된다**(카운터가 늘지 않는다).
          // 그래서 갱신할 필드(증가 필드 제외)를 마스크로 명시해, 다른 필드는 그대로 두고 증감만 반영한다.
          write.updateMask = { fieldPaths: fieldNames };
          write.updateTransforms = transforms;
        }
      } else {
        // 더할 값만 있는 경우(설정 필드 없음): 변환 단독 쓰기로 보낸다(빈 update 로 문서를 지우지 않는다).
        write.transform = { document: this.documentName(collection, id), fieldTransforms: transforms };
        write.currentDocument = precondition;
      }

      const result = await this.commitWrite(write);
      if (result.ok) {
        const data: Record<string, unknown> = { ...fields };
        for (const [field, value] of increments) {
          const base = typeof snapshot?.data[field] === "number" ? (snapshot.data[field] as number) : 0;
          data[field] = base + value;
        }
        return { committed: true, data, attempts: attempt };
      }
      lastError = result.error;
      if (!result.retryable) throw new Error(result.error);
      // 같은 틱에 몰리지 않도록 지터를 준 지수 백오프로 물러났다가 다시 읽는다.
      const backoff = Math.min(100, 2 ** attempt) + Math.floor(Math.random() * 8);
      await new Promise((resolve) => setTimeout(resolve, backoff));
    }

    throw new Error(`카운터 갱신이 ${maxAttempts}회 충돌했습니다. ${lastError ?? ""}`.trim());
  }
}

/** 환경에 따라 저장소를 고른다. Firestore 초기화 실패는 인메모리로 폴백한다. */
export function getDocStore(env: NodeJS.ProcessEnv = process.env): DocStore {
  const holder = globalThis as unknown as GlobalWithDocStore;
  if (holder.___byokDocStore) return holder.___byokDocStore;

  let store: DocStore;
  if (env.FIREBASE_PROJECT_ID?.trim() && firestoreAuthMode(env)) {
    try {
      store = new FirestoreDocStore(env);
    } catch {
      store = new MemoryDocStore({ shared: true });
    }
  } else {
    store = new MemoryDocStore({ shared: true });
  }
  holder.___byokDocStore = store;
  return store;
}

export function resetDocStoreForTests(): void {
  const holder = globalThis as unknown as GlobalWithDocStore;
  delete holder.___byokDocStore;
  memoryRoot().clear();
}
