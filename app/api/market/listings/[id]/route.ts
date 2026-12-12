import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
// 공유 목록 캐시 무효화 훅 등록(등록·중지·삭제가 인스턴스 간 캐시까지 비운다).
import "@/src/lib/market-data-cache";
import { deleteListing, setListingStatus } from "@/src/lib/market";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

/** PATCH /api/market/listings/[id] — 내 목록을 공개/일시중지한다. */
export async function PATCH(request: Request, context: RouteContext): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const { id } = await context.params;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const payload = (body.value ?? {}) as Record<string, unknown>;
  const status = payload.status === "paused" ? "paused" : payload.status === "active" ? "active" : null;
  if (!status) {
    return jsonError(422, "validation_failed", "status 는 active 또는 paused 입니다.", { field: "status" });
  }

  const listing = await setListingStatus(guard.principal.ownerId, id, status);
  if (!listing) return jsonError(404, "listing_not_found", "목록을 찾을 수 없습니다.");
  return jsonOk({ listing });
}

/** DELETE /api/market/listings/[id] — 내 목록을 내린다. */
export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const { id } = await context.params;
  const removed = await deleteListing(guard.principal.ownerId, id);
  if (!removed) return jsonError(404, "listing_not_found", "목록을 찾을 수 없습니다.");
  return jsonOk({ removed: true, id });
}
