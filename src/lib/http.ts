import { NextResponse } from "next/server";

const NO_STORE = {
  "Cache-Control": "no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
} as const;

export function jsonOk<T>(data: T, status = 200): NextResponse {
  return NextResponse.json(data as Record<string, unknown>, { status, headers: NO_STORE });
}

export function jsonError(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): NextResponse {
  return NextResponse.json({ error: { code, message }, ...extra }, { status, headers: NO_STORE });
}

export async function readJsonBody(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: NextResponse }> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return { ok: false, response: jsonError(415, "unsupported_media_type", "application/json 본문이 필요합니다.") };
  }
  try {
    const value = (await request.json()) as unknown;
    return { ok: true, value };
  } catch {
    return { ok: false, response: jsonError(400, "invalid_json", "JSON 파싱에 실패했습니다.") };
  }
}
