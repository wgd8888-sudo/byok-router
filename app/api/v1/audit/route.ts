import { auditTotal, listAudit, verifyAuditChain } from "@/src/lib/audit";
import { jsonError, jsonOk } from "@/src/lib/http";
import { requirePrincipal } from "@/src/lib/session-user";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const guard = requirePrincipal(request);
  if ("response" in guard) return guard.response;
  if (guard.principal.kind !== "admin") {
    return jsonError(403, "admin_only", "감사 로그는 관리자만 볼 수 있습니다.");
  }

  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit") ?? "50");
  const entries = listAudit(Number.isFinite(limit) ? limit : 50);

  return jsonOk({
    entries,
    total: auditTotal(),
    chain: verifyAuditChain(entries),
    note: "요청 본문은 저장하지 않습니다. bodyHash·길이만 기록합니다.",
  });
}
