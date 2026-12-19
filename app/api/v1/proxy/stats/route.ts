import { auditActorLabel, isAuditActorLabel } from "@/src/lib/audit";
import { jsonError, jsonOk } from "@/src/lib/http";
import {
  PROXY_SHARE_STATS,
  PROXY_SHARE_STATS_ALL_NOTE,
  PROXY_SHARE_STATS_ALL_READ_CAP,
  PROXY_SHARE_STATS_NOTE,
  PROXY_SHARE_STATS_TTL_MS,
  readShareProxyStats,
  readShareProxyStatsAll,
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
  proxyStatsRates,
  readProxyStats,
} from "@/src/lib/proxy-stats";
import {
  STATS_RETENTION_DEFAULT_DAYS,
  STATS_RETENTION_MAX_DAYS,
  STATS_RETENTION_MIN_DAYS,
} from "@/src/lib/stats-retention";
import {
  STATS_PRUNE_TOKEN_ENV,
  STATS_PRUNE_TOKEN_HEADER,
  STATS_PRUNE_TOKEN_MIN_LENGTH,
  pruneAutomationConfigured,
} from "@/src/lib/prune-automation";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

const SHARED_TTL_SECONDS = Math.round(PROXY_SHARE_STATS_TTL_MS / 1000);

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
 * `shared` — **키 소유자 관점** 공유 호출 요약(`proxyShareStatsDaily`).
 *  - 회원·테넌트 지정: 최근 N일 소유자 문서만(정확히 N건).
 *  - 관리자 전체 뷰: 컬렉션을 상한(60건)까지 읽어 **소유 테넌트별 표**로 요약한다(v0.2.15).
 *    상한을 넘으면 `read.truncated: true`.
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

  // 키 소유자 관점 공유 호출 요약.
  //  - 회원·테넌트 지정: 소유자 문서 N건만 읽는다.
  //  - 관리자 전체 뷰: 컬렉션을 상한까지 읽어 테넌트별로 요약한다(v0.2.15).
  const sharedAll = all ? await readShareProxyStatsAll({ days, fresh }) : null;
  const sharedTenant = all ? null : await readShareProxyStats({ tenant, days, fresh });

  const sharedPayload = sharedAll
    ? {
        scope: "all" as const,
        available: sharedAll.available,
        tenant: null,
        collection: PROXY_SHARE_STATS,
        days: sharedAll.days,
        rows: [],
        tenants: sharedAll.tenants,
        /** 소유 테넌트별 날짜 행 — 이미 읽은 문서로 만든 값(추가 읽기 0, 테넌트별 추이용 · v0.2.18). */
        tenantRows: sharedAll.tenantRows,
        totals: sharedAll.totals,
        read: {
          scanned: sharedAll.scanned,
          truncated: sharedAll.truncated,
          readCap: sharedAll.readCap,
          cached: sharedAll.cached,
          ageMs: sharedAll.ageMs,
          ttlSeconds: SHARED_TTL_SECONDS,
        },
        note: PROXY_SHARE_STATS_ALL_NOTE,
      }
    : {
        scope: "tenant" as const,
        available: sharedTenant?.available ?? false,
        tenant: sharedTenant?.tenant ?? tenant,
        collection: PROXY_SHARE_STATS,
        days: sharedTenant?.days ?? days,
        rows: sharedTenant?.rows ?? [],
        tenants: null,
        tenantRows: null,
        totals: sharedTenant?.totals ?? { calls: 0, success: 0, failed: 0, blocked: 0, attempts: 0, fallbacks: 0, callers: 0, callersCapped: false },
        read: {
          scanned: sharedTenant?.scanned ?? 0,
          truncated: sharedTenant?.truncated ?? false,
          readCap: sharedTenant?.readCap ?? days,
          cached: sharedTenant?.cached ?? false,
          ageMs: sharedTenant?.ageMs ?? 0,
          ttlSeconds: SHARED_TTL_SECONDS,
        },
        note: PROXY_SHARE_STATS_NOTE,
      };

  return jsonOk({
    scope: all ? "all" : tenant === selfActor ? "self" : "tenant",
    tenant: all ? null : tenant,
    selfActor,
    /** 관리자 여부(화면이 정리 버튼을 보여 줄지 결정한다). 권한 판단은 서버가 한다. */
    isAdmin: principal.kind === "admin",
    days: view.days,
    daysOptions: [1, 7, 14, PROXY_STATS_MAX_DAYS],
    rates: proxyStatsRates(view.totals),
    /** 공유 호출(소유자 관점)의 같은 비율 — 전체·테넌트 모두 합계가 있다. */
    sharedRates: {
      successRate: proxyStatsRates(sharedPayload.totals).successRate,
      fallbackRate: proxyStatsRates(sharedPayload.totals).fallbackRate,
    },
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
    /** 키 소유자 관점 공유 호출. 전체 뷰에서는 테넌트별 표. */
    shared: sharedPayload,
    sharedNote: all ? PROXY_SHARE_STATS_ALL_NOTE : null,
    flush: {
      collection: PROXY_STATS,
      enabled: proxyStatsEnabled(),
      eventsPerFlush: PROXY_STATS_FLUSH_EVENTS,
      intervalSeconds: Math.round(PROXY_STATS_FLUSH_INTERVAL_MS / 1000),
      maxWritesPerHour: PROXY_STATS_MAX_WRITES_PER_HOUR,
      readCap: PROXY_STATS_READ_CAP,
      sharedReadCap: PROXY_SHARE_STATS_ALL_READ_CAP,
      maxDays: PROXY_STATS_MAX_DAYS,
    },
    /** 보관 정책(v0.2.16) — 화면의 2단계 정리 버튼이 이 값을 쓴다. */
    retention: {
      days: STATS_RETENTION_DEFAULT_DAYS,
      minDays: STATS_RETENTION_MIN_DAYS,
      maxDays: STATS_RETENTION_MAX_DAYS,
      pruneApi: "/api/v1/proxy/stats/prune",
      /** 자동 정리 토큰(v0.2.19) — 설정 여부·이름만 알리고 토큰 값은 절대 싣지 않는다. */
      automation: {
        enabled: pruneAutomationConfigured(),
        envVar: STATS_PRUNE_TOKEN_ENV,
        header: STATS_PRUNE_TOKEN_HEADER,
        minTokenLength: STATS_PRUNE_TOKEN_MIN_LENGTH,
      },
    },
    note:
      view.available
        ? PROXY_STATS_NOTE
        : "요약 저장소를 읽지 못했습니다. 쓰기는 best-effort 이므로 잠시 뒤 다시 확인해 주세요.",
  });
}
