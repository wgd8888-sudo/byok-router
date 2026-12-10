import { authConfig } from "@/src/lib/auth";
import { COUNTER_CHECK_WRITES, maybeRunCounterSelfCheck } from "@/src/lib/counter-check";
import { getDocStore } from "@/src/lib/doc-store";
import { jsonError, jsonOk } from "@/src/lib/http";
import { requirePrincipal } from "@/src/lib/session-user";
import { SITE_VERSION } from "@/src/lib/site";

export const dynamic = "force-dynamic";

/**
 * GET /api/health/counters?run=1 — Firestore 카운터(`increment` + `updateMask`) 자기 점검.
 *
 * v0.2.9 에서 고친 회귀(마스크 없는 변환은 조용히 무시됨)가 다시 생기지 않았는지 **배포된 코드와
 * 실제 저장소**에서 확인한다. 테스트 문서 1건을 만들어 증가·갱신·다시 읽기·삭제를 수행한다.
 *
 * 실행 조건(무료 쓰기 한도 보호)
 *  - 관리자 세션 필요(`BYOK_ADMIN_PASSWORD` 가 설정된 배포에서만 동작 — 데모 모드에서는 403).
 *  - `?run=1` 을 명시해야 실행한다(실수로 부르는 GET 은 안내만 돌려준다).
 *  - 60초 간격·시간당 20회(프로세스당). 실행 1회당 문서 쓰기 3회.
 *
 * 응답: `{ ok, version, ran, store, steps[], writes, durationMs, note }` — `ok:false` 면 HTTP 503.
 * 모든 단계가 끝나면 테스트 문서는 삭제된다(실패해도 삭제를 시도한다).
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  if (!authConfig().locked) {
    return jsonError(
      403,
      "check_disabled",
      "카운터 자기 점검은 관리자 비밀번호(BYOK_ADMIN_PASSWORD)가 설정된 배포에서만 실행합니다.",
      { version: SITE_VERSION, ran: false },
    );
  }

  const url = new URL(request.url);
  if (url.searchParams.get("run") !== "1") {
    return jsonError(
      400,
      "confirmation_required",
      "저장소 쓰기(테스트 문서 1건)를 동반하는 점검입니다. 실행하려면 ?run=1 을 붙이세요.",
      {
        version: SITE_VERSION,
        ran: false,
        how: "GET /api/health/counters?run=1",
        maxWrites: COUNTER_CHECK_WRITES,
      },
    );
  }

  const outcome = await maybeRunCounterSelfCheck({ store: getDocStore() });
  return jsonOk({ version: SITE_VERSION, ...outcome }, outcome.ok ? 200 : 503);
}
