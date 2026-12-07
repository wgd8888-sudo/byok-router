import { auditActorLabel, queryAudit } from "@/src/lib/audit";
import { jsonError, jsonOk } from "@/src/lib/http";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/audit?limit=50&owner=me|t_…
 *
 * 감사 체인 조회. 주체별 격리:
 *  - 사용자(회원): 언제나 **본인 테넌트 항목만**. `owner=me`/생략 허용, 다른 라벨은 403.
 *  - 관리자: 전체(기본) 또는 `owner=` 로 특정 테넌트만.
 * 체인 검증(`chain.scope: "global"`)은 필터와 무관하게 보관된 전체 체인을 대상으로 한다.
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const principal = guard.principal;
  const selfActor = auditActorLabel(principal.ownerId);
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit") ?? "50");

  const result = queryAudit({
    owner: url.searchParams.get("owner"),
    limit: Number.isFinite(limit) ? limit : 50,
    isAdmin: principal.kind === "admin",
    selfActor,
  });

  if (!result.ok) {
    return jsonError(result.code === "forbidden_owner" ? 403 : 422, result.code, result.message);
  }

  return jsonOk({
    entries: result.entries,
    total: result.total,
    matched: result.matched,
    scope: result.scope,
    actor: result.actor,
    selfActor,
    tenants: result.tenants,
    chain: result.chain,
    note:
      "요청 본문은 저장하지 않습니다. bodyHash·길이만 기록하며, 주체는 uid 대신 테넌트 라벨(t_…)로 남깁니다. " +
      "체인 검증은 필터와 무관하게 전체 체인 기준입니다.",
  });
}
