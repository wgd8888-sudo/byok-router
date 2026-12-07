import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { requirePrincipal } from "@/src/lib/session-user";
import { peekShareUsage, redeemShareInvite } from "@/src/lib/sharing";

export const dynamic = "force-dynamic";

/**
 * POST /api/share/redeem
 * body: { code }
 *
 * 초대 코드를 내 계정에 등록한다. 등록하면 `POST /api/v1/share/{code}` 로 소유자의 슬롯을
 * 한도 안에서 쓸 수 있다. 코드는 로그인한 사람만 쓸 수 있다(익명 호출 차단).
 */
export async function POST(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const payload = (body.value ?? {}) as Record<string, unknown>;
  const code = typeof payload.code === "string" ? payload.code.trim() : "";
  if (!code) return jsonError(422, "validation_failed", "초대 코드가 필요합니다.", { field: "code" });

  const result = await redeemShareInvite(code, guard.principal.ownerId);
  if (!result.ok) {
    return jsonError(result.reason === "expired" || result.reason === "revoked" ? 410 : 404, result.reason, result.message);
  }

  const usage = await peekShareUsage(result.invite.id, guard.principal.ownerId, result.invite.perDayCalls);
  return jsonOk({
    joined: true,
    invite: {
      id: result.invite.id,
      label: result.invite.label,
      categories: result.invite.categories,
      perDayCalls: result.invite.perDayCalls,
      expiresAt: new Date(result.invite.expiresAt).toISOString(),
      slotIds: result.invite.slotIds === "all" ? "all" : result.invite.slotIds.length,
    },
    usage,
    endpoint: `/api/v1/share/${code}`,
  });
}
