import { auditActorLabel, isAuditActorLabel } from "@/src/lib/audit";
import { jsonError, jsonOk } from "@/src/lib/http";
import {
  PROXY_SHARE_STATS,
  PROXY_SHARE_STATS_NOTE,
  PROXY_SHARE_STATS_TTL_MS,
  readShareProxyStats,
} from "@/src/lib/proxy-share-stats";
import {
  PROXY_STATS_FLUSH_EVENTS,
  PROXY_STATS_FLUSH_INTERVAL_MS,
  PROXY_STATS_MAX_DAYS,
  PROXY_STATS_MAX_WRITES_PER_HOUR,
  PROXY_STATS_NOTE,
  PROXY_STATS_READ_CAP,
  PROXY_STATS_TTL_MS,
  PROXY_STATS,
  proxyStatsEnabled,
  readProxyStats,
} from "@/src/lib/proxy-stats";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/proxy/stats?days=7&owner=me|all|t_…&fresh=1
 *
 * 프록시 호출의 **테넌트×날짜 요약**(`proxyStatsDaily/{t_…}_{YYYY-MM-DD}`)을 읽는다.
 *  - 회원: 언제나 본인 테넌트만. `owner` 생략·`me`·`all` 은 모두 본인으로 좁힌다.
 *    다른 테넌트 라벨은 403, 형식이 틀리면 422.
 *  - 관리자: 전체(기본) 또는 `owner=` 로 특정 테넌트.
 *  - 읽기 비용: 단일 테넌트는 최근 N일 문서 N건만, 전체는 컬렉션 상한(60건)까지만 읽는다.
 *    결과는 인스턴스에 30초 담아 둔다(`fresh=1` 로 우회).
 *
 * 저장된 값에는 uid·이메일·키·본문·경로가 없다(테넌트 라벨·건수·지연·오류 코드만).
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const principal = guard.principal;
  const selfActor = auditActorLabel(principal.ownerId);
  const url = new URL(request.url);
  const daysRaw = Number(url.searchParams.get("days") ?? String(PROXY_STATS_MAX_DAYS));
  const days = Number.isFinite(daysRaw)
    ? Math.max(1, Math.min(PROXY_STATS_MAX_DAYS, Math.round(daysRaw)))
    : PROXY_STATS_MAX_DAYS;
  const ownerParam = (url.searchParams.get("owner") ?? "").trim();
  const fresh = url.searchParams.get("fresh") === "1";

  let all = false;
  let tenant: string = selfActor;

  if (principal.kind === "admin") {
    if (ownerParam === "" || ownerParam === "all") {
      all = true;
    } else if (ownerParam === "me") {
      tenant = selfActor;
    } else if (isAuditActorLabel(ownerParam)) {
      tenant = ownerParam;
    } else {
      return jsonError(422, "invalid_owner", "owner 는 테넌트 라벨(t_… 12자), me, all 중 하나여야 합니다.");
    }
  } else if (ownerParam && ownerParam !== "me" && ownerParam !== "all") {
    if (!isAuditActorLabel(ownerParam)) {
      return jsonError(422, "invalid_owner", "owner 는 테넌트 라벨(t_… 12자), me, all 중 하나여야 합니다.");
    }
    if (ownerParam !== selfActor) {
      return jsonError(403, "forbidden_owner", "다른 테넌트의 호출 통계는 볼 수 없습니다.");
    }
  }

  const view = await readProxyStats({ tenant: all ? null : tenant, all, days, fresh });

  // 키 소유자 관점 공유 호출 요약. 전체(관리자) 뷰에서는 테넌트마다 읽어야 해서 읽지 않는다.
  const shared = all
    ? null
    : await readShareProxyStats({ tenant, days, fresh });

  return jsonOk({
    scope: all ? "all" : tenant === selfActor ? "self" : "tenant",
    tenant: all ? null : tenant,
    selfActor,
    days: view.days,
    rows: view.rows,
    tenants: view.tenants,
    totals: view.totals,
    read: {
      available: view.available,
      scanned: view.scanned,
      truncated: view.truncated,
      readCap: view.readCap,
      cached: view.cached,
      ageMs: view.ageMs,
      ttlSeconds: Math.round(PROXY_STATS_TTL_MS / 1000),
    },
    /** 내가 빌려준 키로 들어온 공유 호출(소유자 관점). 전체 뷰에서는 null. */
    shared: shared
      ? {
          available: shared.available,
          tenant: shared.tenant,
          collection: PROXY_SHARE_STATS,
          days: shared.days,
          rows: shared.rows,
          totals: shared.totals,
          read: {
            scanned: shared.scanned,
            cached: shared.cached,
            ageMs: shared.ageMs,
            ttlSeconds: Math.round(PROXY_SHARE_STATS_TTL_MS / 1000),
          },
          note: PROXY_SHARE_STATS_NOTE,
        }
      : null,
    sharedNote: all
      ? "전체 뷰는 테넌트별 공유 통계를 읽지 않습니다(읽기 절약). 테넌트를 지정하거나 본인 계정으로 보면 나옵니다."
      : null,
    flush: {
      collection: PROXY_STATS,
      enabled: proxyStatsEnabled(),
      eventsPerFlush: PROXY_STATS_FLUSH_EVENTS,
      intervalSeconds: Math.round(PROXY_STATS_FLUSH_INTERVAL_MS / 1000),
      maxWritesPerHour: PROXY_STATS_MAX_WRITES_PER_HOUR,
      readCap: PROXY_STATS_READ_CAP,
    },
    note:
      view.available
        ? PROXY_STATS_NOTE
        : "요약 저장소를 읽지 못했습니다. 쓰기는 best-effort 이므로 잠시 뒤 다시 확인해 주세요.",
  });
}
