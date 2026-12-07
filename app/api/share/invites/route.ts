import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { getRuntime } from "@/src/lib/runtime";
import { requirePrincipal } from "@/src/lib/session-user";
import { createShareInvite, listShareInvites, shareUsageToday, type CreateInviteInput } from "@/src/lib/sharing";
import type { ApiCategory } from "@/src/lib/types";

export const dynamic = "force-dynamic";

const CATEGORIES: ApiCategory[] = ["ai", "maps", "public-data", "search", "custom"];

/** GET /api/share/invites — 내가 만든 초대 목록(코드 원문은 만들 때 한 번만 보인다). */
export async function GET(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const invites = await listShareInvites(guard.principal.ownerId);
  const usage = await shareUsageToday(invites);
  return jsonOk({
    invites: invites.map((invite) => {
      const today = usage.get(invite.id);
      return {
        id: invite.id,
        label: invite.label,
        slotIds: invite.slotIds === "all" ? "all" : invite.slotIds.length,
        categories: invite.categories,
        perDayCalls: invite.perDayCalls,
        expiresAt: new Date(invite.expiresAt).toISOString(),
        createdAt: new Date(invite.createdAt).toISOString(),
        revokedAt: invite.revokedAt ? new Date(invite.revokedAt).toISOString() : null,
        active: invite.revokedAt === null && invite.expiresAt > Date.now(),
        /** 초대 하나의 오늘 합계(읽기 전용). 한도 판정은 호출 시점에 따로 한다. */
        todayUsage: {
          used: today?.used ?? 0,
          limit: today?.limit ?? invite.perDayCalls,
          remaining: today?.remaining ?? invite.perDayCalls,
          callers: today?.callers ?? 0,
          dayKey: today?.dayKey ?? new Date().toISOString().slice(0, 10),
        },
      };
    }),
  });
}

/**
 * POST /api/share/invites
 * body: { label, slotIds: string[]|"all", categories: ApiCategory[], perDayCalls, ttlDays }
 */
export async function POST(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const payload = (body.value ?? {}) as Record<string, unknown>;

  const label = typeof payload.label === "string" ? payload.label.trim() : "";
  if (label.length < 1 || label.length > 60) {
    return jsonError(422, "validation_failed", "초대 이름은 1~60자여야 합니다.", { field: "label" });
  }

  const runtime = await getRuntime();
  const repository = runtime.repository.forOwner(guard.principal.ownerId);
  const ownSlots = await repository.list();

  let slotIds: string[] | "all" = "all";
  if (payload.slotIds !== undefined && payload.slotIds !== "all") {
    if (!Array.isArray(payload.slotIds) || payload.slotIds.length === 0) {
      return jsonError(422, "validation_failed", "공유할 슬롯을 하나 이상 고르세요.", { field: "slotIds" });
    }
    const ownIds = new Set(ownSlots.map((slot) => slot.id));
    const requested = payload.slotIds.filter((value): value is string => typeof value === "string");
    if (requested.some((id) => !ownIds.has(id))) {
      return jsonError(403, "not_your_slot", "내 슬롯만 공유할 수 있습니다.", { field: "slotIds" });
    }
    slotIds = requested;
  }

  const categories = Array.isArray(payload.categories)
    ? (payload.categories.filter(
        (value): value is ApiCategory => typeof value === "string" && CATEGORIES.includes(value as ApiCategory),
      ) as ApiCategory[])
    : [];

  const perDayCalls = Number(payload.perDayCalls ?? 50);
  if (!Number.isFinite(perDayCalls) || perDayCalls < 1 || perDayCalls > 10_000) {
    return jsonError(422, "validation_failed", "일일 호출 한도는 1~10,000 입니다.", { field: "perDayCalls" });
  }
  const ttlDays = Number(payload.ttlDays ?? 7);
  if (!Number.isFinite(ttlDays) || ttlDays < 1 || ttlDays > 90) {
    return jsonError(422, "validation_failed", "유효 기간은 1~90일입니다.", { field: "ttlDays" });
  }

  const input: CreateInviteInput = {
    ownerId: guard.principal.ownerId,
    label,
    slotIds,
    categories,
    perDayCalls,
    ttlDays,
  };
  const { invite, code } = await createShareInvite(input);

  return jsonOk(
    {
      invite: {
        id: invite.id,
        label: invite.label,
        perDayCalls: invite.perDayCalls,
        categories: invite.categories,
        expiresAt: new Date(invite.expiresAt).toISOString(),
        slotIds: invite.slotIds === "all" ? "all" : invite.slotIds.length,
      },
      /** 코드는 이 응답에서만 보인다(저장하지 않음). */
      code,
      joinPath: `/join/${code}`,
      notice: "이 코드는 다시 보여 줄 수 없습니다. 지금 팀원에게 전달하세요.",
    },
    201,
  );
}
