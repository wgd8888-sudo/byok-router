import { auditTotal, listAudit, verifyAuditChain } from "@/src/lib/audit";
import { requireAdminSession } from "@/src/lib/auth";
import { jsonOk } from "@/src/lib/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const denied = requireAdminSession(request);
  if (denied) return denied;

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
