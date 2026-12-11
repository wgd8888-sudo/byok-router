import { auditActorLabel, queryAudit } from "@/src/lib/audit";
import { AUDIT_TRAIL_NOTE, readPersistedAudit, type PersistedAuditView } from "@/src/lib/audit-trail";
import { jsonError, jsonOk } from "@/src/lib/http";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/audit?limit=50&owner=me|t_…&persisted=1
 *
 * 감사 체인 조회. 주체별 격리:
 *  - 사용자(회원): 언제나 **본인 테넌트 항목만**. `owner=me`/생략 허용, 다른 라벨은 403.
 *  - 관리자: 전체(기본) 또는 `owner=` 로 특정 테넌트만.
 * 체인 검증(`chain.scope: "global"`)은 필터와 무관하게 보관된 전체 체인을 대상으로 한다.
 *
 * `persisted=1` 이면 v0.2.11 의 **영속 감사 기록**(보안 이벤트 최근 40건, 테넌트 문서 1건)도 함께 읽는다.
 * 테넌트 문서는 테넌트 라벨마다 하나라서, 관리자가 `owner` 를 지정하지 않으면(null) 내려주지 않는다.
 * 읽기 1회뿐이고 쓰기는 하지 않는다.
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

  let persisted: PersistedAuditView | null = null;
  if (url.searchParams.get("persisted") === "1" && result.actor) {
    persisted = await readPersistedAudit(result.actor, {
      limit: Number.isFinite(limit) ? Math.min(limit, 40) : 40,
    });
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
    persisted,
    persistedHow:
      url.searchParams.get("persisted") === "1"
        ? "영속 기록은 테넌트 문서 1건(auditTrail/{테넌트 라벨})이라 관리자는 owner=me 또는 owner=t_… 로 테넌트를 지정해야 볼 수 있습니다."
        : "GET /api/v1/audit?persisted=1 로 보안 이벤트 영속 기록(최근 40건)을 함께 읽을 수 있습니다.",
    persistedNote: AUDIT_TRAIL_NOTE,
    note:
      "요청 본문은 저장하지 않습니다. bodyHash·길이만 기록하며, 주체는 uid 대신 테넌트 라벨(t_…)로 남깁니다. " +
      "체인 검증은 필터와 무관하게 전체 체인 기준입니다.",
  });
}
