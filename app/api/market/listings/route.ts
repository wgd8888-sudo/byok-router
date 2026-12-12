import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
// 이 모듈을 불러오면 공유 목록 캐시(Next 데이터 캐시)와 무효화 훅이 등록된다 — 등록·중지·삭제가
// 다른 인스턴스의 캐시까지 비울 수 있게 POST 라우트에서도 반드시 불러온다.
import { listPublicListingsCached } from "@/src/lib/market-data-cache";
import { createListing } from "@/src/lib/market";
import { getRuntime } from "@/src/lib/runtime";
import { requirePrincipal } from "@/src/lib/session-user";
import type { ApiCategory } from "@/src/lib/types";

export const dynamic = "force-dynamic";

const CATEGORIES: ApiCategory[] = ["ai", "maps", "public-data", "search", "custom"];

/** GET /api/market/listings?category=ai — 공개 마켓 목록(키·봉투 제외). */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const category = url.searchParams.get("category");
  // 공유 캐시(인스턴스 간·30초) → 프로세스 캐시 → 저장소 순으로 읽고, 범주는 그 위에서 거른다.
  // 글을 쓴 직후 클라이언트는 ?fresh=1 로 캐시를 건너뛰고 자기 변경을 바로 확인한다.
  const fresh = url.searchParams.get("fresh") === "1";
  const { listings, cached, ageMs, source } = await listPublicListingsCached({ fresh });
  const filtered = category && CATEGORIES.includes(category as ApiCategory)
    ? listings.filter((listing) => listing.category === category)
    : listings;

  const response = jsonOk({
    listings: filtered,
    total: filtered.length,
    source,
    cached,
    ageMs: Math.round(ageMs),
    note: "본인이 소유·개발한 합법적인 API 만 올릴 수 있습니다. 호출은 무료 한도 뒤 크레딧으로 집계됩니다.",
  });
  // 키가 없는 공개 목록이지만 next.config 의 /api no-store 정책은 그대로 두고, 어느 캐시에서 왔는지만 알린다.
  const ageSeconds = Math.round(ageMs / 1000);
  response.headers.set(
    "X-Market-Listings",
    source === "shared" ? `shared; age=${ageSeconds}` : cached ? `process; hit; age=${ageSeconds}` : "process; miss",
  );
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
