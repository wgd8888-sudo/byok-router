import { jsonOk } from "@/src/lib/http";
import { listMarketCallHistory } from "@/src/lib/market";
import { clampCallHistoryView, MARKET_CALL_HISTORY_LIMIT } from "@/src/lib/market-history";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * GET /api/market/history?limit=10 — 내 최근 마켓 호출 기록(로그인 사용자 격리).
 *
 * 기록에는 호출 본문·쿼리·API 키가 없다. 응답은 최신순이며 `limit` 은 1~50 으로 다듬는다.
 */
export async function GET(request: Request): Promise<Response> {
  const guard = requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const url = new URL(request.url);
  const requested = url.searchParams.get("limit");
  const limit = clampCallHistoryView(requested ?? undefined);
  const entries = await listMarketCallHistory(guard.principal.ownerId, { limit });

  return jsonOk({
    entries,
    total: entries.length,
    limit,
    maxStored: MARKET_CALL_HISTORY_LIMIT,
    note: "최근 호출 기록에는 경로·상태·집계만 남고 본문·쿼리·키는 저장하지 않습니다.",
  });
}
