import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { createListing, listPublicListings } from "@/src/lib/market";
import { getRuntime } from "@/src/lib/runtime";
import { requirePrincipal } from "@/src/lib/session-user";
import type { ApiCategory } from "@/src/lib/types";

export const dynamic = "force-dynamic";

const CATEGORIES: ApiCategory[] = ["ai", "maps", "public-data", "search", "custom"];

/** GET /api/market/listings?category=ai — 공개 마켓 목록(키·봉투 제외). */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const category = url.searchParams.get("category");
  // 30초 메모리 캐시(등록·중지·삭제 시 즉시 무효화). 목록 전체를 한 번만 읽고 범주는 그 위에서 거른다.
  // 글을 쓴 직후 클라이언트는 ?fresh=1 로 자기 변경을 바로 확인한다(다른 인스턴스에 캐시가 있어도).
  const fresh = url.searchParams.get("fresh") === "1";
  const { listings, cached, ageMs } = await listPublicListings(fresh ? { ttlMs: 0 } : undefined);
  const filtered = category && CATEGORIES.includes(category as ApiCategory)
    ? listings.filter((listing) => listing.category === category)
    : listings;

  const response = jsonOk({
    listings: filtered,
    total: filtered.length,
    note: "본인이 소유·개발한 합법적인 API 만 올릴 수 있습니다. 호출은 무료 한도 뒤 크레딧으로 집계됩니다.",
  });
  // 키가 없는 공개 목록이지만 next.config 의 /api no-store 정책은 그대로 두고, 캐시 적중 여부만 알린다.
  response.headers.set("X-Market-Listings", cached ? `hit; age=${Math.round(ageMs / 1000)}` : "miss");
  return response;
}

/**
 * POST /api/market/listings
 * body: { name, description, category, endpointUrl, authMode?, creditsPerCall?, freeDailyLimit?, payoutUrl?, ... }
 */
export async function POST(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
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
