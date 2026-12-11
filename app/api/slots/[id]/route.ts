import { appendAudit, auditActorLabel } from "@/src/lib/audit";
import { persistAuditEntry } from "@/src/lib/audit-trail";
import { requirePrincipal } from "@/src/lib/session-user";
import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { getRuntime } from "@/src/lib/runtime";
import { toPublicSlot, type SlotPatch } from "@/src/lib/repository";
import { isSafeSlotId, parseSlotPatch } from "@/src/lib/validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const { id } = await context.params;
  if (!isSafeSlotId(id)) return jsonError(400, "invalid_slot_id", "슬롯 ID 형식이 올바르지 않습니다.");

  const runtime = await getRuntime();
  const repository = runtime.repository.forOwner(guard.principal.ownerId);
  const record = await repository.get(id);
  if (!record) return jsonError(404, "slot_not_found", "슬롯을 찾을 수 없습니다.");
  return jsonOk({ slot: toPublicSlot(record) });
}

export async function PATCH(request: Request, context: RouteContext): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const { id } = await context.params;
  if (!isSafeSlotId(id)) return jsonError(400, "invalid_slot_id", "슬롯 ID 형식이 올바르지 않습니다.");

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const parsed = parseSlotPatch(body.value);
  if (!parsed.ok) {
    return jsonError(422, "validation_failed", parsed.error, { field: parsed.field });
  }

  const runtime = await getRuntime();
  const repository = runtime.repository.forOwner(guard.principal.ownerId);
  const current = await repository.get(id);
  if (!current) return jsonError(404, "slot_not_found", "슬롯을 찾을 수 없습니다.");

  const patch: SlotPatch = {};
  if (parsed.value.enabled !== undefined) patch.enabled = parsed.value.enabled;
  if (parsed.value.label !== undefined) patch.label = parsed.value.label;
  if (parsed.value.monthlyQuota !== undefined) patch.monthlyQuota = parsed.value.monthlyQuota;
  if (parsed.value.weight !== undefined) patch.weight = parsed.value.weight;
  if (parsed.value.caps) patch.caps = { ...current.caps, ...parsed.value.caps };

  const updated = await repository.update(id, patch);
  if (!updated) return jsonError(404, "slot_not_found", "슬롯을 찾을 수 없습니다.");

  if (parsed.value.enabled !== undefined && parsed.value.enabled !== current.enabled) {
    const auditEntry = appendAudit({
      event: parsed.value.enabled ? "slot.resume" : "slot.kill",
      actor: auditActorLabel(guard.principal.ownerId),
      slotId: id,
      providerId: updated.providerId,
      note: parsed.value.enabled ? "킬 스위치 해제" : "킬 스위치 발동",
    });
    await persistAuditEntry(auditEntry);
  }

  return jsonOk({ slot: toPublicSlot(updated) });
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const { id } = await context.params;
  if (!isSafeSlotId(id)) return jsonError(400, "invalid_slot_id", "슬롯 ID 형식이 올바르지 않습니다.");

  const runtime = await getRuntime();
  const repository = runtime.repository.forOwner(guard.principal.ownerId);
  const current = await repository.get(id);
  if (!current) return jsonError(404, "slot_not_found", "슬롯을 찾을 수 없습니다.");

  const removed = await repository.remove(id);
  if (!removed) return jsonError(404, "slot_not_found", "슬롯을 찾을 수 없습니다.");

  const auditEntry = appendAudit({
    event: "slot.deleted",
    actor: auditActorLabel(guard.principal.ownerId),
    slotId: id,
    providerId: current.providerId,
    note: "슬롯 삭제(암호문 함께 폐기)",
  });
  await persistAuditEntry(auditEntry);

  return jsonOk({ removed: true, slotId: id });
}
