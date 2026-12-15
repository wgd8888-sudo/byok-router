import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { auditActorLabel } from "@/src/lib/audit";
import { getRuntime } from "@/src/lib/runtime";
import { proxyWithRuntime } from "@/src/lib/runtime";
import { requirePrincipal } from "@/src/lib/session-user";
import { categoryAllowed, consumeShareUsage, hasGrant, inviteUsable, loadInviteByCode } from "@/src/lib/sharing";
import { getProvider } from "@/src/lib/providers";
import { recordShareProxyOutcome } from "@/src/lib/proxy-share-stats";
import { proxyStatsEnabled } from "@/src/lib/proxy-stats";
import type { ProviderId } from "@/src/lib/types";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ code: string }> };

/**
 * POST /api/v1/share/{code}
 * body: { providerId, path?, method?, body? }
 *
 * 팀 공유 코드로 소유자의 슬롯을 쓴다. 세 가지를 모두 만족해야 한다.
 *  1) 코드가 살아 있고(만료·폐기 아님) 2) 호출자가 코드를 등록했고
 *  3) 허용 카테고리 + 일일 호출 한도 안이다.
 */
export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const { code } = await context.params;
  const invite = await loadInviteByCode(code);
  const usable = inviteUsable(invite);
  if (!invite || !usable.ok) {
    return jsonError(410, usable.reason ?? "missing", "공유 코드가 만료되었거나 폐기되었습니다.");
  }
  if (!(await hasGrant(invite.id, guard.principal.ownerId))) {
    return jsonError(403, "share_not_redeemed", "이 공유 코드를 먼저 등록해야 합니다(POST /api/share/redeem).");
  }

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const payload = (body.value ?? {}) as Record<string, unknown>;
  const providerId = typeof payload.providerId === "string" ? (payload.providerId as ProviderId) : null;
  if (!providerId) {
    return jsonError(422, "validation_failed", "providerId 가 필요합니다.", { field: "providerId" });
  }
  const provider = getProvider(providerId);
  if (!provider) return jsonError(422, "validation_failed", "지원하지 않는 provider 입니다.", { field: "providerId" });

  const categoryCheck = categoryAllowed(invite, provider.category);
  if (!categoryCheck.allowed) {
    return jsonError(403, "category_not_allowed", "이 공유는 해당 API 범주를 허용하지 않습니다.", {
      category: provider.category,
    });
  }

  const usage = await consumeShareUsage(invite.id, guard.principal.ownerId, invite.perDayCalls);
  if (!usage.allowed) {
    return jsonError(429, "share_daily_limit", `오늘 공유 한도(${invite.perDayCalls}회)를 모두 사용했습니다.`, {
      usage,
    });
  }

  // 허용 슬롯 목록을 그대로 라우터에 넘긴다.
  let allowedSlotIds: string[] | undefined;
  if (invite.slotIds !== "all") {
    allowedSlotIds = invite.slotIds;
  } else {
    const repository = (await getRuntime()).repository.forOwner(invite.ownerId);
    allowedSlotIds = (await repository.list())
      .filter((slot) => categoryAllowed(invite, slot.category).allowed)
      .map((slot) => slot.id);
  }
  if (allowedSlotIds.length === 0) {
    return jsonError(503, "no_shared_slot", "공유 범위에 맞는 슬롯이 없습니다.");
  }

  const result = await proxyWithRuntime(
    {
      providerId,
      path: typeof payload.path === "string" ? payload.path : undefined,
      method: payload.method === "GET" ? "GET" : "POST",
      body: payload.body,
    },
    { ownerId: invite.ownerId, allowedSlotIds, actor: auditActorLabel(guard.principal.ownerId) },
  );

  // 키 소유자 관점 요약(proxyShareStatsDaily)에도 남긴다 — "내 공유 키가 오늘 몇 번 쓰였나".
  // 실행자 통계(proxyStatsDaily)와 컬렉션을 나눠 관리자 합계가 두 번 세지 않는다. 던지지 않는다.
  // v0.2.15부터는 응답을 붙잡지 않도록 버퍼링한다(8건 또는 60초마다 1쓰기, 첫 호출은 즉시).
  if (proxyStatsEnabled()) {
    await recordShareProxyOutcome({
      ownerTenant: auditActorLabel(invite.ownerId),
      callerTenant: auditActorLabel(guard.principal.ownerId),
      result,
    });
  }

  return jsonOk(
    { ...result, share: { inviteId: invite.id, perDayCalls: invite.perDayCalls, usage } },
    result.ok ? 200 : result.httpStatus,
  );
}
