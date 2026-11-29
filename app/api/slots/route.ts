import { appendAudit } from "@/src/lib/audit";
import { requireAdminSession } from "@/src/lib/auth";
import { fingerprintSecret, maskSecret } from "@/src/lib/crypto";
import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { getRuntime } from "@/src/lib/runtime";
import { toPublicSlot } from "@/src/lib/repository";
import { MAX_SLOTS, parseCreateSlot } from "@/src/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const denied = requireAdminSession(request);
  if (denied) return denied;

  const runtime = await getRuntime();
  const records = await runtime.repository.list();
  const now = Date.now();

  return jsonOk({
    slots: records.map((record) => toPublicSlot(record, now)),
    mode: runtime.mode,
    storage: runtime.repository.kind,
    serverTime: new Date(now).toISOString(),
  });
}

export async function POST(request: Request): Promise<Response> {
  const denied = requireAdminSession(request);
  if (denied) return denied;

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const parsed = parseCreateSlot(body.value);
  if (!parsed.ok) {
    return jsonError(422, "validation_failed", parsed.error, { field: parsed.field });
  }

  const runtime = await getRuntime();
  const existing = await runtime.repository.list();
  if (existing.length >= MAX_SLOTS) {
    return jsonError(409, "slot_limit", `슬롯은 최대 ${MAX_SLOTS}개까지 등록할 수 있습니다.`);
  }

  const fingerprint = fingerprintSecret(parsed.value.apiKey, runtime.kek);
  const duplicate = await runtime.repository.findByFingerprint(fingerprint);
  if (duplicate) {
    return jsonError(409, "duplicate_key", "이미 등록된 키입니다.", {
      existingSlotId: duplicate.id,
      maskedKey: maskSecret(parsed.value.apiKey),
    });
  }

  const record = await runtime.repository.create(parsed.value);
  appendAudit({
    event: "slot.created",
    slotId: record.id,
    providerId: record.providerId,
    note: `${record.tier} · 월 ${record.monthlyQuota}회`,
  });

  // 원문·봉투·지문은 응답에 싣지 않는다.
  return jsonOk({ slot: toPublicSlot(record) }, 201);
}
