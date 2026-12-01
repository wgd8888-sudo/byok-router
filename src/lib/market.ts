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

export const MARKET_LISTINGS = "marketListings";
export const MARKET_USAGE = "marketUsage";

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
    docsUrl: typeof data.docsUrl === "string" ? data.docsUrl : null,
    supportUrl: typeof data.supportUrl === "string" ? data.supportUrl : null,
    payoutUrl: typeof data.payoutUrl === "string" ? data.payoutUrl : null,
    status: data.status === "paused" ? "paused" : "active",
    createdAt: typeof data.createdAt === "number" ? data.createdAt : 0,
    updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : 0,
  };
}

/** 응답·화면에 내보내는 형태(소유자 키 봉투 제외). */
export function publicListing(listing: MarketListing): MarketListing {
  return { ...listing };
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
  return toListing(id, next);
}

export async function deleteListing(
  ownerId: string,
  id: string,
  store: DocStore = getDocStore(),
): Promise<boolean> {
  const data = await store.get(MARKET_LISTINGS, id);
  if (!data || data.ownerId !== ownerId) return false;
  return store.delete(MARKET_LISTINGS, id);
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
  return {
    allowed: true,
    callsToday,
    freeRemaining: Math.max(0, listing.freeDailyLimit - callsToday),
    creditsCharged,
    dayKey: day,
  };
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
