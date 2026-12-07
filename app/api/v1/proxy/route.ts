import { jsonError, jsonOk, readJsonBody } from "@/src/lib/http";
import { proxyWithRuntime } from "@/src/lib/runtime";
import { requirePrincipal } from "@/src/lib/session-user";
import { parseProxyRequest } from "@/src/lib/validation";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/proxy
 * body: { providerId, slotId?, path?, method?, body?, model?, prompt?, maxTokens?, simulate? }
 *
 * 로그인한 사용자의 슬롯 안에서만 라우팅한다. 응답에는 라우팅 트레이스가 포함되며,
 * 키 원문·암호문·지문은 절대 포함되지 않는다.
 */
export async function POST(request: Request): Promise<Response> {
  const guard = await requirePrincipal(request);
  if ("response" in guard) return guard.response;

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const parsed = parseProxyRequest(body.value);
  if (!parsed.ok) {
    return jsonError(422, "validation_failed", parsed.error, { field: parsed.field });
  }

  try {
    const result = await proxyWithRuntime(parsed.value, { ownerId: guard.principal.ownerId });
    return jsonOk(result, result.ok ? 200 : result.httpStatus);
  } catch (error) {
    const message = error instanceof Error ? error.message : "프록시 처리 중 오류";
    return jsonError(500, "proxy_internal_error", message.slice(0, 200));
  }
}
