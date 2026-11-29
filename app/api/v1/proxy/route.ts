import { requireAdminSession } from "@/src/lib/auth";
import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { proxyWithRuntime } from "@/src/lib/runtime";
import { parseProxyRequest } from "@/src/lib/validation";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/proxy
 * body: { providerId, path?, method?, body?, model?, prompt?, maxTokens?, simulate? }
 *
 * 응답에는 라우팅 트레이스가 포함되며, 키 원문·암호문·지문은 절대 포함되지 않는다.
 */
export async function POST(request: Request): Promise<Response> {
  const denied = requireAdminSession(request);
  if (denied) return denied;

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const parsed = parseProxyRequest(body.value);
  if (!parsed.ok) {
    return jsonError(422, "validation_failed", parsed.error, { field: parsed.field });
  }

  try {
    const result = await proxyWithRuntime(parsed.value);
    return jsonOk(result, result.ok ? 200 : result.httpStatus);
  } catch (error) {
    const message = error instanceof Error ? error.message : "프록시 처리 중 오류";
    return jsonError(500, "proxy_internal_error", message.slice(0, 200));
  }
}
