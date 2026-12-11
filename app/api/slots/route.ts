import { appendAudit, auditActorLabel } from "@/src/lib/audit";
import { persistAuditEntry } from "@/src/lib/audit-trail";
import { fingerprintSecret, maskSecret } from "@/src/lib/crypto";
import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { getRuntime } from "@/src/lib/runtime";
import { toPublicSlot } from "@/src/lib/repository";
import { requirePrincipal } from "@/src/lib/session-user";
import { MAX_SLOTS, parseCreateSlot } from "@/src/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const runtime = await getRuntime();
  const repository = runtime.repository.forOwner(guard.principal.ownerId);
  const records = await repository.list();
  const now = Date.now();

  return jsonOk({
    slots: records.map((record) => toPublicSlot(record, now)),
    mode: runtime.mode,
    storage: repository.kind,
    serverTime: new Date(now).toISOString(),
    principal: {
      kind: guard.principal.kind,
      ownerId: guard.principal.ownerId,
      email: guard.principal.kind === "user" ? guard.principal.email : null,
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const parsed = parseCreateSlot(body.value);
  if (!parsed.ok) {
    return jsonError(422, "validation_failed", parsed.error, { field: parsed.field });
  }

  const runtime = await getRuntime();
  const repository = runtime.repository.forOwner(guard.principal.ownerId);
  const existing = await repository.list();
  if (existing.length >= MAX_SLOTS) {
    return jsonError(409, "slot_limit", `슬롯은 최대 ${MAX_SLOTS}개까지 등록할 수 있습니다.`);
  }

  const fingerprint = fingerprintSecret(parsed.value.apiKey || "public-endpoint", runtime.kek);
  const duplicate = await repository.findByFingerprint(fingerprint);
  if (duplicate) {
    return jsonError(409, "duplicate_key", "이미 등록된 키입니다.", {
      existingSlotId: duplicate.id,
      maskedKey: maskSecret(parsed.value.apiKey || "public-endpoint"),
    });
  }

  const record = await repository.create(parsed.value);
  const auditEntry = appendAudit({
    event: "slot.created",
    actor: auditActorLabel(guard.principal.ownerId),
    slotId: record.id,
    providerId: record.providerId,
    note: `${record.category} · 월 ${record.monthlyQuota}회`,
  });
  // 보안 이벤트만 테넌트별 문서에 남긴다(best-effort — 실패해도 등록은 성공).
  await persistAuditEntry(auditEntry);

  // 원문·봉투·지문은 응답에 싣지 않는다.
  return jsonOk({ slot: toPublicSlot(record) }, 201);
}
