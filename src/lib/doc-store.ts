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

export interface DocStore {
  readonly kind: "memory" | "firestore";
  get(collection: string, id: string): Promise<Record<string, unknown> | null>;
  put(collection: string, id: string, data: Record<string, unknown>): Promise<void>;
  patch(collection: string, id: string, partial: Record<string, unknown>): Promise<Record<string, unknown>>;
  delete(collection: string, id: string): Promise<boolean>;
  list(collection: string, limit?: number): Promise<DocRecord[]>;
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

  async list(collection: string, limit = 200): Promise<DocRecord[]> {
    return [...this.collection(collection).entries()]
      .slice(0, limit)
      .map(([id, data]) => ({ id, data: { ...data } }));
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

  async list(collection: string, limit = 200): Promise<DocRecord[]> {
    const url = new URL(this.endpoint(collection));
    url.searchParams.set("pageSize", String(Math.min(Math.max(limit, 1), 500)));
    const response = await this.call(url.toString());
    if (!response.ok) await this.fail(response);
    const payload = (await response.json()) as { documents?: FsDocument[] };
    return (payload.documents ?? []).map((document) => ({
      id: (document.name ?? "").split("/").pop() ?? "",
      data: decodeDocument(document),
    }));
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
