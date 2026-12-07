import { jsonOk } from "@/src/lib/http";
import { listListingsByOwner, listingStats } from "@/src/lib/market";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/** GET /api/market/listings/mine — 내가 올린 API 와 사용량·예상 수익 지표. */
export async function GET(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const listings = await listListingsByOwner(guard.principal.ownerId);
  const now = Date.now();
  const withStats = await Promise.all(
    listings.map(async (listing) => {
      const stats = await listingStats(listing.id, { now });
      return {
        ...listing,
        stats,
        estimatedRevenueKrw: Math.round(stats.credits * listing.creditValueKrw),
      };
    }),
  );

  return jsonOk({
    listings: withStats,
    total: withStats.length,
    totalEstimatedRevenueKrw: withStats.reduce((sum, listing) => sum + listing.estimatedRevenueKrw, 0),
    note: "수익은 크레딧 × 기준 단가로 계산한 표시용 추정치입니다. 실제 정산은 연결한 후원·결제 링크로만 이뤄집니다.",
  });
}
