/**
 * 공식 API 공유 마켓.
 *
 * 원칙
 *  - 올릴 수 있는 것은 **본인이 소유·개발한 합법적인 API 엔드포인트**뿐이다. 타사 유료 키 풀링·재판매는 다루지 않는다.
 *  - 호출당 크레딧과 일일 무료 한도를 정해 공개하고, 사용량·예상 수익을 지표로 보여 준다.
 *  - 결제는 직접 붙이지 않는다(무료 인프라 원칙). 후원·어필리에이트 링크 슬롯만 관리한다.
 */
import { createHash, randomBytes } from "node:crypto";
import { sealSecret, openSecret, type MasterKey } from "./crypto";
import { assertCustomBaseUrl } from "./ssrf-guard";
import type { ApiCategory, CustomTarget } from "./types";
import { getDocStore, type AtomicDecision, type DocStore } from "./doc-store";
import {
  isCallHistoryEntry,
  MARKET_CALL_HISTORY_LIMIT,
  MARKET_CALL_HISTORY_MAX_VIEW,
  normalizeCallHistoryEntry,
  type MarketCallHistoryEntry,
} from "./market-history";

export const MARKET_LISTINGS = "marketListings";
export const MARKET_USAGE = "marketUsage";
export const MARKET_CALL_HISTORY = "marketCallHistory";

export type ListingAuthMode = "none" | "bearer" | "x-api-key" | "query";

export interface MarketListing {
  id: string;
  ownerId: string;
  ownerLabel: string;
  name: string;
  description: string;
  category: ApiCategory;
  endpointUrl: string;
  method: "GET" | "POST";
  authMode: ListingAuthMode;
  headerName: string | null;
  queryParam: string | null;
  /** 호출 1건당 크레딧. */
  creditsPerCall: number;
  /** 1크레딧을 원화로 환산할 때의 기준값(표시용 추정). */
  creditValueKrw: number;
  /** 하루 무료 호출 수. 넘으면 크레딧 사용으로 집계한다(결제 연동은 하지 않는다). */
  freeDailyLimit: number;
  /** 지금까지 기록된 호출 수(공개 목록의 '인기' 정렬 기준). */
  callCount: number;
  docsUrl: string | null;
  supportUrl: string | null;
  /** 후원·어필리에이트 링크 슬롯(무료 원칙: 외부 링크만). */
  payoutUrl: string | null;
  status: "active" | "paused";
  createdAt: number;
  updatedAt: number;
}

export interface CreateListingInput {
  ownerId: string;
  ownerLabel?: string;
  name: string;
  description: string;
  category: ApiCategory;
  endpointUrl: string;
  method?: "GET" | "POST";
  authMode?: ListingAuthMode;
  headerName?: string;
  queryParam?: string;
  creditsPerCall?: number;
  creditValueKrw?: number;
  freeDailyLimit?: number;
  docsUrl?: string | null;
  supportUrl?: string | null;
  payoutUrl?: string | null;
  /** 엔드포인트가 요구하는 키(선택). 서버에서 봉인해 저장하고 응답에 싣지 않는다. */
  apiKey?: string | null;
}

const MAX_NAME = 60;
const MAX_DESCRIPTION = 300;

function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim());
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function toListing(id: string, data: Record<string, unknown>): MarketListing | null {
  if (typeof data.ownerId !== "string" || typeof data.endpointUrl !== "string") return null;
  return {
    id,
    ownerId: data.ownerId,
    ownerLabel: typeof data.ownerLabel === "string" ? data.ownerLabel : "",
    name: typeof data.name === "string" ? data.name : "(이름 없음)",
    description: typeof data.description === "string" ? data.description : "",
    category: (typeof data.category === "string" ? data.category : "custom") as ApiCategory,
    endpointUrl: data.endpointUrl,
    method: data.method === "POST" ? "POST" : "GET",
    authMode:
      data.authMode === "bearer" || data.authMode === "x-api-key" || data.authMode === "query"
        ? data.authMode
        : "none",
    headerName: typeof data.headerName === "string" ? data.headerName : null,
    queryParam: typeof data.queryParam === "string" ? data.queryParam : null,
    creditsPerCall: typeof data.creditsPerCall === "number" ? data.creditsPerCall : 1,
    creditValueKrw: typeof data.creditValueKrw === "number" ? data.creditValueKrw : 10,
    freeDailyLimit: typeof data.freeDailyLimit === "number" ? data.freeDailyLimit : 20,
    callCount: typeof data.callCount === "number" ? data.callCount : 0,
    docsUrl: typeof data.docsUrl === "string" ? data.docsUrl : null,
    supportUrl: typeof data.supportUrl === "string" ? data.supportUrl : null,
    payoutUrl: typeof data.payoutUrl === "string" ? data.payoutUrl : null,
    status: data.status === "paused" ? "paused" : "active",
    createdAt: typeof data.createdAt === "number" ? data.createdAt : 0,
    updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : 0,
  };
}

/**
 * 공개 응답에 실어도 되는 필드만 담은 형태.
 *
 * `ownerId`(Firebase uid)·`authMode`·`headerName`·`queryParam` 같은 호출 구성 메타는
 * 소유자 전용 응답(`/api/market/listings/mine`)에만 두고, 공개 목록에는 싣지 않는다.
 * 필드를 지우는 방식이 아니라 **허용 목록을 적는 방식**이라 나중에 필드가 늘어도 자동으로 새지 않는다.
 */
export type PublicListing = Omit<MarketListing, "ownerId" | "authMode" | "headerName" | "queryParam">;

export function publicListing(listing: MarketListing): PublicListing {
  return {
    id: listing.id,
    ownerLabel: listing.ownerLabel,
    name: listing.name,
    description: listing.description,
    category: listing.category,
    endpointUrl: listing.endpointUrl,
    method: listing.method,
    creditsPerCall: listing.creditsPerCall,
    creditValueKrw: listing.creditValueKrw,
    freeDailyLimit: listing.freeDailyLimit,
    callCount: listing.callCount,
    docsUrl: listing.docsUrl,
    supportUrl: listing.supportUrl,
    payoutUrl: listing.payoutUrl,
    status: listing.status,
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt,
  };
}

export async function createListing(
  input: CreateListingInput,
  options: { store?: DocStore; kek?: MasterKey; now?: number } = {},
): Promise<{ ok: true; listing: MarketListing } | { ok: false; error: string; field?: string }> {
  const store = options.store ?? getDocStore();
  const now = options.now ?? Date.now();

  const name = (input.name ?? "").trim();
  if (name.length < 2 || name.length > MAX_NAME) {
    return { ok: false, error: `이름은 2~${MAX_NAME}자여야 합니다.`, field: "name" };
  }
  const description = (input.description ?? "").trim().slice(0, MAX_DESCRIPTION);
  if (!isHttpUrl(input.endpointUrl)) {
    return { ok: false, error: "엔드포인트 주소는 https:// 로 시작해야 합니다.", field: "endpointUrl" };
  }
  let endpointUrl: string;
  try {
    endpointUrl = assertCustomBaseUrl(input.endpointUrl.trim()).toString();
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "엔드포인트 주소가 올바르지 않습니다.",
      field: "endpointUrl",
    };
  }
  if (endpointUrl.startsWith("http://")) {
    return { ok: false, error: "https 주소만 등록할 수 있습니다.", field: "endpointUrl" };
  }
  for (const [field, value] of [
    ["docsUrl", input.docsUrl],
    ["supportUrl", input.supportUrl],
    ["payoutUrl", input.payoutUrl],
  ] as const) {
    if (value && !isHttpUrl(value)) {
      return { ok: false, error: `${field} 는 http(s) 주소여야 합니다.`, field };
    }
  }

  const id = `lst_${randomBytes(9).toString("hex")}`;
  const data: Record<string, unknown> = {
    ownerId: input.ownerId,
    ownerLabel: (input.ownerLabel ?? "").slice(0, 60),
    name,
    description,
    category: input.category,
    endpointUrl,
    method: input.method === "POST" ? "POST" : "GET",
    authMode: input.authMode ?? "none",
    headerName: input.headerName?.trim() || (input.authMode === "x-api-key" ? "x-api-key" : null),
    queryParam: input.queryParam?.trim() || (input.authMode === "query" ? "key" : null),
    creditsPerCall: clampInt(input.creditsPerCall, 0, 1_000, 1),
    creditValueKrw: clampInt(input.creditValueKrw, 0, 10_000, 10),
    freeDailyLimit: clampInt(input.freeDailyLimit, 0, 10_000, 20),
    callCount: 0,
    docsUrl: input.docsUrl ?? null,
    supportUrl: input.supportUrl ?? null,
    payoutUrl: input.payoutUrl ?? null,
    status: "active",
    createdAt: now,
    updatedAt: now,
  };

  if (input.apiKey && input.apiKey.trim().length >= 8) {
    if (!options.kek) {
      return { ok: false, error: "키를 보관할 서버 키(KEK)가 없습니다.", field: "apiKey" };
    }
    // 봉투는 listing 문서에만 저장하고, 응답에는 절대 싣지 않는다.
    data.keyEnvelope = sealSecret(input.apiKey.trim(), options.kek);
  }

  await store.put(MARKET_LISTINGS, id, data);
  invalidatePublicListings();
  const listing = toListing(id, data);
  if (!listing) return { ok: false, error: "목록을 만들지 못했습니다." };
  return { ok: true, listing };
}

export async function listListings(options: { store?: DocStore; includePaused?: boolean } = {}): Promise<MarketListing[]> {
  const store = options.store ?? getDocStore();
  const docs = await store.list(MARKET_LISTINGS, 200);
  return docs
    .map((doc) => toListing(doc.id, doc.data))
    .filter((listing): listing is MarketListing => listing !== null)
    .filter((listing) => options.includePaused || listing.status === "active")
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function listListingsByOwner(ownerId: string, store: DocStore = getDocStore()): Promise<MarketListing[]> {
  const all = await listListings({ store, includePaused: true });
  return all.filter((listing) => listing.ownerId === ownerId);
}

/** 공개 목록 캐시 유지 시간. 매 요청 Firestore REST(2초 안팎)를 읽지 않기 위한 값이다. */
export const PUBLIC_LISTINGS_TTL_MS = 30_000;

interface PublicListingsCacheEntry {
  store: DocStore;
  at: number;
  listings: PublicListing[];
}

// 프로세스(서버리스 인스턴스) 안에서만 쓰는 작은 메모. 저장소가 바뀌면(테스트 초기화 등) 자동으로 비운다.
let publicListingsCache: PublicListingsCacheEntry | null = null;

/**
 * 인스턴스 간 캐시(Next 데이터 캐시) 무효화 훅. `market-data-cache.ts` 가 등록한다.
 * 이 파일이 `next/cache` 를 직접 import 하지 않도록 훅으로 분리했다(테스트·재사용성).
 */
type PublicListingsInvalidator = () => void | Promise<void>;
let publicListingsInvalidator: PublicListingsInvalidator | null = null;

export function registerPublicListingsInvalidator(invalidator: PublicListingsInvalidator | null): void {
  publicListingsInvalidator = invalidator;
}

export function publicListingsInvalidatorRegistered(): boolean {
  return publicListingsInvalidator !== null;
}

/** 테스트에서 훅을 떼어낸다. */
export function resetPublicListingsInvalidatorForTests(): void {
  publicListingsInvalidator = null;
}

/**
 * 목록이 바뀌면(등록·중지·삭제) 다음 읽기가 저장소를 다시 읽도록 캐시를 비운다.
 * 인스턴스 간 캐시가 연결돼 있으면 그 태그도 함께 무효화한다 — 실패해도 글쓰기는 성공이다.
 */
export function invalidatePublicListings(): void {
  publicListingsCache = null;
  const invalidator = publicListingsInvalidator;
  if (!invalidator) return;
  try {
    const result = invalidator();
    if (result && typeof (result as Promise<void>).catch === "function") {
      (result as Promise<void>).catch(() => {});
    }
  } catch {
    // 요청 밖(스크립트·테스트)에서 Next 캐시 무효화가 실패해도 목록 쓰기는 그대로 둔다.
  }
}

export interface PublicListingsResult {
  listings: PublicListing[];
  /** 이번 응답이 캐시에서 나왔는지. */
  cached: boolean;
  /** 캐시된 목록의 나이(ms). 새로 읽었으면 0. */
  ageMs: number;
}

/**
 * 공개 마켓 목록(중지 제외). `ttlMs` 동안 메모리에 담아 두고, 등록·중지·삭제 시 즉시 무효화한다.
 * 캐시에도 공개 필드만 담는다 — 내부 메타가 실수로 응답에 섞일 자리를 없앤다.
 */
export async function listPublicListings(
  options: { store?: DocStore; now?: number; ttlMs?: number } = {},
): Promise<PublicListingsResult> {
  const store = options.store ?? getDocStore();
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? PUBLIC_LISTINGS_TTL_MS;

  const hit = publicListingsCache;
  const ageMs = hit ? now - hit.at : Number.NaN;
  if (hit && hit.store === store && ageMs >= 0 && ageMs < ttlMs) {
    return { listings: hit.listings, cached: true, ageMs };
  }

  const listings = (await listListings({ store })).map(publicListing);
  publicListingsCache = { store, at: now, listings };
  return { listings, cached: false, ageMs: 0 };
}

export async function getListing(id: string, store: DocStore = getDocStore()): Promise<MarketListing | null> {
  const data = await store.get(MARKET_LISTINGS, id);
  if (!data) return null;
  return toListing(id, data);
}

export async function setListingStatus(
  ownerId: string,
  id: string,
  status: "active" | "paused",
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<MarketListing | null> {
  const data = await store.get(MARKET_LISTINGS, id);
  if (!data || data.ownerId !== ownerId) return null;
  const next = await store.patch(MARKET_LISTINGS, id, { status, updatedAt: now });
  invalidatePublicListings();
  return toListing(id, next);
}

export async function deleteListing(
  ownerId: string,
  id: string,
  store: DocStore = getDocStore(),
): Promise<boolean> {
  const data = await store.get(MARKET_LISTINGS, id);
  if (!data || data.ownerId !== ownerId) return false;
  const deleted = await store.delete(MARKET_LISTINGS, id);
  if (deleted) invalidatePublicListings();
  return deleted;
}

/** 목록의 저장된 키를 꺼낸다(호출 직전에만, 응답에 싣지 않음). */
export async function listingSecret(
  id: string,
  kek: MasterKey,
  store: DocStore = getDocStore(),
): Promise<string | null> {
  const data = await store.get(MARKET_LISTINGS, id);
  const envelope = data?.keyEnvelope as Parameters<typeof openSecret>[0] | undefined;
  if (!envelope) return null;
  try {
    return openSecret(envelope, kek);
  } catch {
    return null;
  }
}

export interface MarketTarget {
  url: URL;
  authMode: ListingAuthMode;
  headerName: string | null;
  queryParam: string | null;
}

/** 사용자가 넘긴 path/쿼리를 붙여 실제 호출 URL 을 만든다(https·공인 호스트 검사 포함). */
export function buildMarketUrl(listing: MarketListing, path = "", query = ""): URL {
  const base = assertCustomBaseUrl(listing.endpointUrl);
  if (path && path !== "/") {
    if (!path.startsWith("/") || path.includes("..") || path.includes("//")) {
      throw new Error("허용되지 않은 경로입니다.");
    }
  }
  const url = new URL(base.origin);
  const combined = `${base.pathname === "/" ? "" : base.pathname}${path && path !== "/" ? path : ""}`;
  url.pathname = combined || "/";
  if (query) url.search = query;
  return url;
}

export interface MarketUsageResult {
  allowed: boolean;
  callsToday: number;
  freeRemaining: number;
  creditsCharged: number;
  dayKey: string;
}

function dayKeyOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function usageId(listingId: string, callerId: string, day: string): string {
  const caller = createHash("sha256").update(callerId, "utf8").digest("hex").slice(0, 12);
  return `${listingId}_${day}_${caller}`;
}

/** 무료 한도를 먼저 쓰고, 넘으면 크레딧으로 집계한다. 한도 자체는 막지 않는다(결제 없음). */
export async function recordMarketCall(
  listing: MarketListing,
  callerId: string,
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<MarketUsageResult> {
  const day = dayKeyOf(now);
  const id = usageId(listing.id, callerId, day);
  const decisionFor = (current: Record<string, unknown> | null): AtomicDecision => {
    const calls = typeof current?.calls === "number" ? current.calls : 0;
    const next = calls + 1;
    const creditsCharged = next > listing.freeDailyLimit ? listing.creditsPerCall : 0;
    return {
      commit: true,
      // credits 가 0 이면 굳이 transform 을 만들지 않는다.
      increment: creditsCharged > 0 ? { calls: 1, credits: creditsCharged } : { calls: 1 },
      set: { listingId: listing.id, callerId, dayKey: day, updatedAt: now },
    };
  };

  let callsToday: number;
  let credits: number;
  try {
    const result = await store.atomicIncrement(MARKET_USAGE, id, decisionFor);
    callsToday = typeof result.data?.calls === "number" ? result.data.calls : 0;
    credits = typeof result.data?.credits === "number" ? result.data.credits : 0;
  } catch {
    // 업스트림 호출은 이미 성공했다. 집계만 실패한 경우 응답을 깨지 않도록 최선의 기록으로 넘긴다.
    const current = await store.get(MARKET_USAGE, id);
    const next = (typeof current?.calls === "number" ? current.calls : 0) + 1;
    const charged = next > listing.freeDailyLimit ? listing.creditsPerCall : 0;
    await store.patch(MARKET_USAGE, id, {
      listingId: listing.id,
      callerId,
      dayKey: day,
      calls: next,
      credits: (typeof current?.credits === "number" ? current.credits : 0) + charged,
      updatedAt: now,
    });
    callsToday = next;
    credits = (typeof current?.credits === "number" ? current.credits : 0) + charged;
  }

  const creditsCharged = callsToday > listing.freeDailyLimit ? listing.creditsPerCall : 0;

  // 공개 목록의 '인기' 정렬용 누적 호출 수. 통계 집계와 별개이며, 실패해도 호출 결과는 그대로 돌려준다.
  try {
    await store.atomicIncrement(MARKET_LISTINGS, listing.id, (current) =>
      current ? { commit: true, increment: { callCount: 1 } } : { commit: false },
    );
  } catch {
    // 목록이 그새 삭제됐거나 쓰기가 막힌 경우 — 호출 자체는 성공했으므로 무시한다.
  }

  return {
    allowed: true,
    callsToday,
    freeRemaining: Math.max(0, listing.freeDailyLimit - callsToday),
    creditsCharged,
    dayKey: day,
  };
}

function historyDocId(callerId: string): string {
  // 호출자 uid 가 문서 ID 에 그대로 드러나지 않도록 해시한다(내 기록 조회는 같은 계산으로만 닿는다).
  const hashed = createHash("sha256").update(callerId, "utf8").digest("hex").slice(0, 24);
  return `hist_${hashed}`;
}

/**
 * 호출자별 최근 호출 기록을 남긴다.
 *
 * 이력에는 `listingId`·목록 이름·메서드·경로·응답 상태·무료 여부·크레딧·시각만 들어간다.
 * 호출 본문·쿼리·API 키·비밀값은 함수 인자에도, 저장 문서에도 없다. 저장이 실패해도 호출 결과는 막지 않는다.
 */
export async function recordMarketCallHistory(
  callerId: string,
  entry: MarketCallHistoryEntry,
  store: DocStore = getDocStore(),
): Promise<void> {
  const record = normalizeCallHistoryEntry(entry);
  try {
    await store.atomicIncrement(MARKET_CALL_HISTORY, historyDocId(callerId), (current) => {
      const previous = Array.isArray(current?.entries) ? current.entries.filter(isCallHistoryEntry) : [];
      return {
        commit: true,
        set: { entries: [record, ...previous].slice(0, MARKET_CALL_HISTORY_LIMIT), updatedAt: record.calledAt },
      };
    });
  } catch {
    // 이력은 부가 기능이다. 저장이 막혀도 호출 응답은 그대로 돌려준다.
  }
}

/** 내 최근 호출 기록(최신순). 호출자마다 문서 ID 가 달라 남의 기록은 읽히지 않는다. */
export async function listMarketCallHistory(
  callerId: string,
  options: { store?: DocStore; limit?: number } = {},
): Promise<MarketCallHistoryEntry[]> {
  const store = options.store ?? getDocStore();
  const requested = options.limit ?? MARKET_CALL_HISTORY_LIMIT;
  const limit = Math.max(
    1,
    Math.min(MARKET_CALL_HISTORY_MAX_VIEW, Number.isFinite(requested) ? Math.round(requested) : MARKET_CALL_HISTORY_LIMIT),
  );
  const data = await store.get(MARKET_CALL_HISTORY, historyDocId(callerId));
  const entries = Array.isArray(data?.entries)
    ? data.entries.filter(isCallHistoryEntry).map(normalizeCallHistoryEntry)
    : [];
  return entries.sort((a, b) => b.calledAt - a.calledAt).slice(0, limit);
}

/**
 * 내 최근 호출 기록을 비운다.
 *
 * 문서를 지우지 않고 `entries: []` 로 덮어쓴다.
 * 지우면 같은 문서를 노리는 동시 기록(atomic)과 문서 수명 조건이 어긋나고,
 * 다음 호출이 다시 같은 문서에 쌓이는 편이 빈 상태에서도 단순하다.
 * 호출자 격리는 문서 ID(`sha256(callerId)` 앞 24자)로 유지되므로 남의 기록에는 닿지 않는다.
 * 반환값은 실제로 비웠는지 여부다(저장소가 거부하면 false).
 */
export async function clearMarketCallHistory(
  callerId: string,
  store: DocStore = getDocStore(),
  now = Date.now(),
): Promise<boolean> {
  try {
    const result = await store.atomicIncrement(MARKET_CALL_HISTORY, historyDocId(callerId), () => ({
      commit: true,
      set: { entries: [], updatedAt: now },
    }));
    return result.committed;
  } catch {
    // 원자적 경로가 막히면(저장소 장애) 덮어쓰기로 한 번 더 시도한다.
    try {
      await store.put(MARKET_CALL_HISTORY, historyDocId(callerId), { entries: [], updatedAt: now });
      return true;
    } catch {
      return false;
    }
  }
}

export interface ListingStats {
  todayCalls: number;
  weekCalls: number;
  totalCalls: number;
  credits: number;
  /** 크레딧 × 기준 단가로 계산한 표시용 추정 수익(원). */
  estimatedRevenueKrw: number;
}

/** 사용 기록을 모아 소유자용 지표를 만든다. */
export async function listingStats(
  listingId: string,
  options: { store?: DocStore; now?: number } = {},
): Promise<ListingStats> {
  const store = options.store ?? getDocStore();
  const now = options.now ?? Date.now();
  const today = dayKeyOf(now);
  const weekAgo = dayKeyOf(now - 6 * 24 * 60 * 60 * 1000);
  const docs = await store.list(MARKET_USAGE, 500);
  const stats: ListingStats = {
    todayCalls: 0,
    weekCalls: 0,
    totalCalls: 0,
    credits: 0,
    estimatedRevenueKrw: 0,
  };
  for (const doc of docs) {
    if (doc.data.listingId !== listingId) continue;
    const calls = typeof doc.data.calls === "number" ? doc.data.calls : 0;
    const day = typeof doc.data.dayKey === "string" ? doc.data.dayKey : "";
    stats.totalCalls += calls;
    stats.credits += typeof doc.data.credits === "number" ? doc.data.credits : 0;
    if (day === today) stats.todayCalls += calls;
    if (day >= weekAgo) stats.weekCalls += calls;
  }
  return stats;
}

export function estimateRevenueKrw(credits: number, creditValueKrw: number): number {
  return Math.max(0, Math.round(credits * creditValueKrw));
}

/** 슬롯 등록 UI 에서 "마켓에 올리기" 로 넘길 때 쓰는 기본 대상 변환. */
export function listingTarget(listing: MarketListing): CustomTarget {
  return {
    baseUrl: listing.endpointUrl,
    authMode: "none",
  };
}

export function listingShortId(listing: MarketListing): string {
  return b64url(listing.id).slice(0, 10);
}
