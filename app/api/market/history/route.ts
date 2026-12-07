import { jsonOk } from "@/src/lib/http";
import { clearMarketCallHistory, listMarketCallHistory } from "@/src/lib/market";
import { clampCallHistoryView, MARKET_CALL_HISTORY_LIMIT } from "@/src/lib/market-history";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * GET /api/market/history?limit=10 — 내 최근 마켓 호출 기록(로그인 사용자 격리).
 *
 * 기록에는 호출 본문·쿼리·API 키가 없다. 응답은 최신순이며 `limit` 은 1~50 으로 다듬는다.
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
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

/**
 * DELETE /api/market/history — 내 최근 호출 기록 비우기(로그인 필수).
 *
 * 로그인한 본인의 기록 문서만 비우며, 호출자 격리는 조회와 같은 문서 ID(`sha256(callerId)` 앞 24자)를 쓴다.
 * 남의 기록은 건드릴 방법이 없고(문서 ID 계산에 본인 ID 만 들어간다), 이미 빈 기록을 비워도 200 이다.
 */
export async function DELETE(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const cleared = await clearMarketCallHistory(guard.principal.ownerId);

  return jsonOk({
    ok: cleared,
    cleared,
    total: 0,
    maxStored: MARKET_CALL_HISTORY_LIMIT,
    note: cleared
      ? "내 최근 호출 기록을 비웠습니다. 이후 호출은 다시 기록됩니다."
      : "기록을 비우지 못했습니다. 잠시 후 다시 시도하세요.",
  });
}
