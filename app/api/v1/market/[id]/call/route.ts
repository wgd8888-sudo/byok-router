import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import {
  buildMarketUrl,
  getListing,
  listingSecret,
  recordMarketCall,
  recordMarketCallHistory,
} from "@/src/lib/market";
import { getRuntime } from "@/src/lib/runtime";
import { requirePrincipal } from "@/src/lib/session-user";
import { assertPublicResolution, SsrfError } from "@/src/lib/ssrf-guard";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

const TIMEOUT_MS = 15_000;

/**
 * POST /api/v1/market/{id}/call
 * body: { path?, query?, body? }
 *
 * 마켓에 올라온 API 를 대신 호출한다. https·공인 호스트만, 리다이렉트 없이, 15초 제한.
 * 무료 한도 뒤에는 크레딧으로 집계되며 결제는 일어나지 않는다(표시·지표용).
 * 호출 결과는 호출자별 최근 이력에 남긴다(본문·키는 저장하지 않는다).
 */
export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const { id } = await context.params;
  if (!/^lst_[a-f0-9]{8,32}$/.test(id)) {
    return jsonError(400, "invalid_listing_id", "목록 ID 형식이 올바르지 않습니다.");
  }

  const listing = await getListing(id);
  if (!listing) return jsonError(404, "listing_not_found", "목록을 찾을 수 없습니다.");
  if (listing.status !== "active") {
    return jsonError(409, "listing_paused", "소유자가 이 API 를 일시중지했습니다.");
  }

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const payload = (body.value ?? {}) as Record<string, unknown>;

  const path = typeof payload.path === "string" ? payload.path : "";
  const historyBase = {
    listingId: listing.id,
    listingName: listing.name,
    method: listing.method,
    path,
  } as const;

  let url: URL;
  try {
    url = buildMarketUrl(listing, path, typeof payload.query === "string" ? payload.query : "");
    await assertPublicResolution(url.hostname);
  } catch (error) {
    const message = error instanceof SsrfError ? error.message : "허용되지 않은 주소입니다.";
    return jsonError(400, "ssrf_blocked", message);
  }

  const runtime = await getRuntime();
  const secret = await listingSecret(listing.id, runtime.kek).catch(() => null);
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": "byok-router-market/0.1 (+https://github.com/wgd8888-sudo/byok-router)",
  };
  let requestBody: string | undefined;
  if (listing.method === "POST") {
    headers["content-type"] = "application/json";
    requestBody = JSON.stringify(payload.body ?? {});
  }
  if (secret) {
    if (listing.authMode === "bearer") headers.authorization = `Bearer ${secret}`;
    if (listing.authMode === "x-api-key") headers[listing.headerName || "x-api-key"] = secret;
    if (listing.authMode === "query") url.searchParams.set(listing.queryParam || "key", secret);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    // 업스트림 요청만 try 로 좁힌다 — 집계·이력 저장 실패가 504 로 둔갑하지 않게.
    response = await fetch(url.toString(), {
      method: listing.method,
      headers,
      body: requestBody,
      redirect: "manual",
      signal: controller.signal,
      cache: "no-store",
    });
  } catch {
    await recordMarketCallHistory(guard.principal.ownerId, {
      ...historyBase,
      status: 0,
      usedFree: false,
      creditsCharged: 0,
      calledAt: Date.now(),
    });
    return jsonError(504, "market_upstream_failed", "대상 API 가 응답하지 않았습니다. 잠시 후 다시 시도하세요.");
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  const usage = await recordMarketCall(listing, guard.principal.ownerId);
  await recordMarketCallHistory(guard.principal.ownerId, {
    ...historyBase,
    status: response.status,
    usedFree: usage.callsToday <= listing.freeDailyLimit,
    creditsCharged: usage.creditsCharged,
    calledAt: Date.now(),
  });

  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text.slice(0, 2_000) };
  }
  return jsonOk({
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    listingId: listing.id,
    creditsPerCall: listing.creditsPerCall,
    usage,
    response: parsed,
  });
}
