import { appendAudit, auditActorLabel } from "@/src/lib/audit";
import { jsonError, jsonOk } from "@/src/lib/http";
import { invalidateShareStatsCache } from "@/src/lib/proxy-share-stats";
import { invalidateProxyStatsCache } from "@/src/lib/proxy-stats";
import { STATS_PRUNE_AUTOMATION_ACTOR, verifyPruneToken } from "@/src/lib/prune-automation";
import { requirePrincipal } from "@/src/lib/session-user";
import {
  STATS_RETENTION_DEFAULT_DAYS,
  STATS_RETENTION_MAX_DAYS,
  STATS_RETENTION_MIN_DAYS,
  normalizeRetentionDays,
  pruneStats,
} from "@/src/lib/stats-retention";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/proxy/stats/prune
 *
 * 일별 통계(`proxyStatsDaily`·`proxyShareStatsDaily`)에서 **보관 기간이 지난 날짜 문서**를 정리한다.
 *  - **관리자 세션 또는 자동 정리 토큰(v0.2.19 · 백로그 #30)**:
 *    · 관리자 쿠키 세션 → 실행(`via: "session"`).
 *    · 환경변수 `BYOK_STATS_PRUNE_TOKEN`(24자 이상)이 설정된 경우에만,
 *      `Authorization: Bearer <토큰>` 또는 `x-byok-prune-token` 헤더의 토큰을 받아
 *      같은 정리를 실행한다(`via: "automation"`). 미설정이면 토큰 경로는 완전히 비활성화된다.
 *      잘못된 토큰은 401 `invalid_prune_token`(아무것도 지우지 않음). 토큰 원문은 응답·감사에 없다.
 *  - **관리자 전용**: 비로그인 401, 일반 회원 403. (남의 테넌트 통계를 지울 수 있는 일은 관리자만.)
 *  - 본문(JSON, 선택): `{ "retentionDays": 30, "dryRun": true }`
 *    `retentionDays` 는 기본 30일, 7~90일로 클램프된다(값이 없거나 이상해도 400 이 아니라 기본값).
 *    `dryRun: true` 면 아무것도 지우지 않고 **후보만** 알려준다(2단계 확인의 1단계).
 *  - 무료 한도 보호: 한 번 호출당 컬렉션별 스캔 40건·삭제 20건까지만. 남으면 `more: true` 로 알리고
 *    다음 호출이 이어받는다(오래된 날짜부터).
 *  - 감사 로그에는 `stats.prune` 이벤트로 **테넌트 라벨과 건수만** 남긴다(uid·키 원문 없음).
 *    자동 토큰 실행은 별도 라벨(`STATS_PRUNE_AUTOMATION_ACTOR`)과 "자동 토큰" 표시로 구분한다.
 */
export async function POST(request: Request): Promise<Response> {
  // 자동 정리 토큰(v0.2.19) — 환경변수가 설정된 경우에만 토큰 경로를 본다.
  const automated = verifyPruneToken(request);
  let via: "session" | "automation";
  let auditActor: string;

  if (automated.ok) {
    via = "automation";
    auditActor = STATS_PRUNE_AUTOMATION_ACTOR;
  } else {
    // 토큰 경로가 켜져 있는데 틀린 토큰을 보냈다면 세션으로 내려가지 않고 바로 401.
    if (automated.configured && automated.supplied) {
      return jsonError(401, "invalid_prune_token", "자동 정리 토큰이 올바르지 않습니다.", {
        authenticated: false,
        locked: true,
      });
    }

    const guard = await requirePrincipal(request);
    if ("response" in guard) return guard.response;

    const principal = guard.principal;
    if (principal.kind !== "admin") {
      return jsonError(403, "forbidden_admin", "일별 통계 정리는 관리자만 실행할 수 있습니다.");
    }
    via = "session";
    auditActor = auditActorLabel(principal.ownerId);
  }

  // 본문은 선택 사항이다 — 없으면 기본값(30일, 미리보기 아님)으로 실행한다.
  let body: Record<string, unknown> = {};
  const raw = await request.text().catch(() => "");
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      } else if (parsed !== null) {
        return jsonError(400, "invalid_body", "본문은 JSON 객체여야 합니다.");
      }
    } catch {
      return jsonError(400, "invalid_json", "JSON 파싱에 실패했습니다.");
    }
  }

  const retentionDays = normalizeRetentionDays(body.retentionDays);
  const dryRun = body.dryRun === true;

  const result = await pruneStats({ retentionDays, dryRun });

  if (!dryRun) {
    // 지운 문서가 조회 캐시에 남아 있지 않게 한다(다음 조회는 저장소에서 다시 읽는다).
    invalidateProxyStatsCache();
    invalidateShareStatsCache();

    appendAudit({
      event: "stats.prune",
      actor: auditActor,
      note:
        (via === "automation" ? "자동 토큰 · " : "") +
        `보관 ${retentionDays}일 · 만료 후보 ${result.candidates}건 · 삭제 ${result.deleted}건` +
        (result.failed > 0 ? ` · 실패 ${result.failed}건` : "") +
        (result.more ? " · 남은 후보 있음" : ""),
    });
  }

  const response = jsonOk({
    ok: true,
    dryRun: result.dryRun,
    /** 이 실행을 인증한 경로 — 관리자 세션(`session`) 또는 자동 정리 토큰(`automation`). */
    via,
    retention: {
      days: result.retentionDays,
      defaultDays: STATS_RETENTION_DEFAULT_DAYS,
      minDays: STATS_RETENTION_MIN_DAYS,
      maxDays: STATS_RETENTION_MAX_DAYS,
      cutoffDayKey: result.cutoffDayKey,
      today: result.today,
    },
    limits: { scanCap: result.scanCap, deleteCap: result.deleteCap, perCall: true },
    collections: result.collections,
    totals: {
      candidates: result.candidates,
      selected: result.selected,
      deleted: result.deleted,
      failed: result.failed,
      more: result.more,
      available: result.available,
    },
    note: result.note,
    message: dryRun
      ? result.candidates > 0
        ? `미리보기: ${result.retentionDays}일이 지난 문서 ${result.candidates}건을 정리할 수 있습니다(이번 호출에서 아무것도 지우지 않았습니다).`
        : `미리보기: ${result.retentionDays}일이 지난 문서가 없습니다.`
      : `정리 완료: ${result.deleted}건을 지웠습니다${result.more ? " (남은 후보는 다시 실행하면 이어서 지웁니다)" : ""}.`,
  });
  // 키·통계 응답은 캐시하지 않는다(전역 no-store 정책과 같은 값을 명시).
  response.headers.set("Cache-Control", "no-store, max-age=0");
  return response;
}
