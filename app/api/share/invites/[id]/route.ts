import { jsonError, jsonOk } from "@/src/lib/http";
import { requirePrincipal } from "@/src/lib/session-user";
import { revokeShareInvite } from "@/src/lib/sharing";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

/** DELETE /api/share/invites/[id] — 내가 만든 초대를 폐기한다. */
export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const { id } = await context.params;
  if (!/^inv_[a-f0-9]{16,40}$/.test(id)) {
    return jsonError(400, "invalid_invite_id", "초대 ID 형식이 올바르지 않습니다.");
  }
  const revoked = await revokeShareInvite(guard.principal.ownerId, id);
  if (!revoked) return jsonError(404, "invite_not_found", "초대를 찾을 수 없습니다.");
  return jsonOk({ revoked: true, id });
}
