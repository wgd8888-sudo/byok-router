import { auditActorLabel, queryAudit } from "@/src/lib/audit";
import {
  AUDIT_TRAIL_CROSS_MAX_TENANTS,
  AUDIT_TRAIL_CROSS_NOTE,
  AUDIT_TRAIL_NOTE,
  readPersistedAudit,
  readPersistedAuditAll,
  type PersistedAuditAllView,
  type PersistedAuditView,
} from "@/src/lib/audit-trail";
import { jsonError, jsonOk } from "@/src/lib/http";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/audit?limit=50&owner=me|t_…|all&persisted=1
 *
 * 감사 체인 조회. 주체별 격리:
 *  - 사용자(회원): 언제나 **본인 테넌트 항목만**. `owner=me`/생략 허용, 다른 라벨은 403.
 *  - 관리자: 전체(기본) 또는 `owner=` 로 특정 테넌트만.
 * 체인 검증(`chain.scope: "global"`)은 필터와 무관하게 보관된 전체 체인을 대상으로 한다.
 *
 * `persisted=1` 이면 v0.2.11 의 **영속 감사 기록**(보안 이벤트 최근 40건, 테넌트 문서 1건)도 함께 읽는다.
 *  - 테넌트를 지정했으면(`owner=me|t_…`) 그 문서 하나를 `persisted` 로 준다(읽기 1회).
 *  - v0.2.12: 관리자가 `owner=all`(또는 생략)로 부르면 **전 테넌트 요약**을 `persistedAll` 로 준다.
 *    문서 읽기는 최대 20건(`AUDIT_TRAIL_CROSS_MAX_TENANTS`)으로 제한하고 결과를 30초 담아 둔다.
 *    회원에게는 전 테넌트 뷰를 주지 않는다(본인 테넌트만).
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const principal = guard.principal;
  const selfActor = auditActorLabel(principal.ownerId);
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit") ?? "50");
  const wantsPersisted = url.searchParams.get("persisted") === "1";
  const ownerParam = (url.searchParams.get("owner") ?? "").trim();
  const wantsAllTenants = ownerParam === "" || ownerParam === "all";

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
  let persistedAll: PersistedAuditAllView | null = null;
  if (wantsPersisted) {
    if (principal.kind === "admin" && wantsAllTenants) {
      persistedAll = await readPersistedAuditAll({
        maxTenants: AUDIT_TRAIL_CROSS_MAX_TENANTS,
        fresh: url.searchParams.get("fresh") === "1",
      });
    } else if (result.actor) {
      persisted = await readPersistedAudit(result.actor, {
        limit: Number.isFinite(limit) ? Math.min(limit, 40) : 40,
      });
    }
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
    persistedAll,
    persistedHow: !wantsPersisted
      ? "GET /api/v1/audit?persisted=1 로 보안 이벤트 영속 기록(최근 40건)을 함께 읽을 수 있습니다. 관리자는 owner=all 로 전 테넌트 요약을 받습니다."
      : persistedAll
        ? "관리자 전체 뷰입니다. 테넌트를 고르면 그 테넌트의 최근 40건을 자세히 봅니다."
        : principal.kind === "admin"
          ? "선택한 테넌트의 영속 기록입니다. owner=all 로 전 테넌트 요약을 볼 수 있습니다."
          : "영속 기록은 테넌트 문서 1건(auditTrail/{테넌트 라벨})이라 본인 테넌트 것만 보입니다.",
    persistedNote: AUDIT_TRAIL_NOTE,
    persistedAllNote: AUDIT_TRAIL_CROSS_NOTE,
    note:
      "요청 본문은 저장하지 않습니다. bodyHash·길이만 기록하며, 주체는 uid 대신 테넌트 라벨(t_…)로 남깁니다. " +
      "체인 검증은 필터와 무관하게 전체 체인 기준입니다.",
  });
}
