import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { createListing, listListings } from "@/src/lib/market";
import { getRuntime } from "@/src/lib/runtime";
import { requirePrincipal } from "@/src/lib/session-user";
import type { ApiCategory } from "@/src/lib/types";

export const dynamic = "force-dynamic";

const CATEGORIES: ApiCategory[] = ["ai", "maps", "public-data", "search", "custom"];

/** GET /api/market/listings?category=ai — 공개 마켓 목록(키·봉투 제외). */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const category = url.searchParams.get("category");
  const listings = await listListings();
  const filtered = category && CATEGORIES.includes(category as ApiCategory)
    ? listings.filter((listing) => listing.category === category)
    : listings;

  return jsonOk({
    listings: filtered,
    total: filtered.length,
    note: "본인이 소유·개발한 합법적인 API 만 올릴 수 있습니다. 호출은 무료 한도 뒤 크레딧으로 집계됩니다.",
  });
}

/**
 * POST /api/market/listings
 * body: { name, description, category, endpointUrl, authMode?, creditsPerCall?, freeDailyLimit?, payoutUrl?, ... }
 */
export async function POST(request: Request): Promise<Response> {
  const guard = requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const payload = (body.value ?? {}) as Record<string, unknown>;

  const category = typeof payload.category === "string" ? (payload.category as ApiCategory) : null;
  if (!category || !CATEGORIES.includes(category)) {
    return jsonError(422, "validation_failed", "category 가 필요합니다.", { field: "category" });
  }

  const runtime = await getRuntime();
  const result = await createListing(
    {
      ownerId: guard.principal.ownerId,
      ownerLabel: typeof payload.ownerLabel === "string" ? payload.ownerLabel : "",
      name: typeof payload.name === "string" ? payload.name : "",
      description: typeof payload.description === "string" ? payload.description : "",
      category,
      endpointUrl: typeof payload.endpointUrl === "string" ? payload.endpointUrl : "",
      method: payload.method === "POST" ? "POST" : "GET",
      authMode:
        payload.authMode === "bearer" || payload.authMode === "x-api-key" || payload.authMode === "query"
          ? payload.authMode
          : "none",
      headerName: typeof payload.headerName === "string" ? payload.headerName : undefined,
      queryParam: typeof payload.queryParam === "string" ? payload.queryParam : undefined,
      creditsPerCall: Number(payload.creditsPerCall ?? 1),
      creditValueKrw: Number(payload.creditValueKrw ?? 10),
      freeDailyLimit: Number(payload.freeDailyLimit ?? 20),
      docsUrl: typeof payload.docsUrl === "string" ? payload.docsUrl : null,
      supportUrl: typeof payload.supportUrl === "string" ? payload.supportUrl : null,
      payoutUrl: typeof payload.payoutUrl === "string" ? payload.payoutUrl : null,
      apiKey: typeof payload.apiKey === "string" ? payload.apiKey : null,
    },
    { kek: runtime.kek },
  );

  if (!result.ok) {
    return jsonError(422, "validation_failed", result.error, { field: result.field });
  }
  return jsonOk({ listing: result.listing }, 201);
}
