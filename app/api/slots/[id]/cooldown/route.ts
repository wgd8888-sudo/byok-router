import { appendAudit, auditActorLabel } from "@/src/lib/audit";
import { persistAuditEntry } from "@/src/lib/audit-trail";
import { requirePrincipal } from "@/src/lib/session-user";
import { jsonError, jsonOk } from "@/src/lib/http";
import { getRuntime } from "@/src/lib/runtime";
import { toPublicSlot } from "@/src/lib/repository";
import { resetCooldown } from "@/src/lib/router-engine";
import { isSafeSlotId } from "@/src/lib/validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

/** 쿨다운 강제 해제. 자동 복구 전에 운영자가 직접 되돌릴 때 쓴다. */
export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const { id } = await context.params;
  if (!isSafeSlotId(id)) return jsonError(400, "invalid_slot_id", "슬롯 ID 형식이 올바르지 않습니다.");

  const runtime = await getRuntime();
  const repository = runtime.repository.forOwner(guard.principal.ownerId);
  const current = await repository.get(id);
  if (!current) return jsonError(404, "slot_not_found", "슬롯을 찾을 수 없습니다.");

  const next = resetCooldown(current);
  const updated = await repository.update(id, {
    cooldownUntil: next.cooldownUntil,
    consecutiveFailures: next.consecutiveFailures,
  });

  const auditEntry = appendAudit({
    event: "slot.cooldown.reset",
    actor: auditActorLabel(guard.principal.ownerId),
    slotId: id,
    providerId: current.providerId,
    note: "쿨다운 수동 해제",
  });
  await persistAuditEntry(auditEntry);

  return jsonOk({ slot: updated ? toPublicSlot(updated) : null });
}
