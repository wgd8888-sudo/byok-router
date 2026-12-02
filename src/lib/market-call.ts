/**
 * 마켓 호출 패널용 순수 함수.
 *
 * 서버(`buildMarketUrl`)가 최종 검증을 하지만, 화면에서도 같은 규칙으로 미리 걸러
 * 왕복 없이 오류를 보여 주고, 같은 입력에서 복사할 curl 예시를 만든다.
 */

export type MarketMethod = "GET" | "POST";

export interface MarketCallDraft {
  path: string;
  query: string;
  body?: unknown;
}

export type MarketCallDraftResult =
  | { ok: true; draft: MarketCallDraft }
  | { ok: false; field: "path" | "query" | "body"; message: string };

export interface MarketCallUsage {
  allowed?: boolean;
  callsToday?: number;
  freeRemaining?: number;
  creditsCharged?: number;
  dayKey?: string;
}

export interface MarketCallResponseView {
  ok: boolean;
  status: number;
  listingId?: string;
  creditsPerCall?: number;
  usage?: MarketCallUsage;
  response?: unknown;
  error?: { code?: string; message?: string };
}

const MAX_PATH = 512;
const MAX_QUERY = 512;

/** 빈 값·"/" 는 기본 경로로 본다. 규칙에 어긋나면 null. */
export function normalizeMarketPath(raw: string): string | null {
  const path = raw.trim();
  if (path === "" || path === "/") return "";
  if (path.length > MAX_PATH) return null;
  if (!path.startsWith("/")) return null;
  if (path.includes("..") || path.includes("//")) return null;
  // 제어문자·공백은 경로에 그대로 실리면 요청이 깨진다.
  if (/[\s\u0000-\u001f]/.test(path)) return null;
  return path;
}

/** 앞의 물음표는 떼고, 한 줄 쿼리만 받는다. */
export function normalizeMarketQuery(raw: string): string | null {
  let query = raw.trim();
  if (query.startsWith("?")) query = query.slice(1);
  if (query.length > MAX_QUERY) return null;
  // "#" 은 서버로 전송되지 않아 조용히 사라지므로 미리 막는다.
  if (/[\s\u0000-\u001f#]/.test(query)) return null;
  return query;
}

/**
 * 화면 입력을 `POST /api/v1/market/{id}/call` 본문으로 바꾼다.
 * 목록이 GET 이면 본문은 보내지 않는다(서버도 GET 목록에는 본문을 붙이지 않는다).
 */
export function buildMarketCallDraft(input: {
  path?: string;
  query?: string;
  bodyText?: string;
  method: MarketMethod;
}): MarketCallDraftResult {
  const path = normalizeMarketPath(input.path ?? "");
  if (path === null) {
    return {
      ok: false,
      field: "path",
      message: "경로는 / 로 시작하고 .. 이나 // 를 포함하지 않는 한 줄이어야 합니다.",
    };
  }
  const query = normalizeMarketQuery(input.query ?? "");
  if (query === null) {
    return { ok: false, field: "query", message: "쿼리는 공백·# 없이 한 줄로 적어 주세요(예: q=seoul)." };
  }
  const draft: MarketCallDraft = { path, query };
  if (input.method === "POST") {
    const text = (input.bodyText ?? "").trim();
    if (text) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        return { ok: false, field: "body", message: "본문이 올바른 JSON 이 아닙니다." };
      }
      if (typeof parsed !== "object" || parsed === null) {
        return { ok: false, field: "body", message: "본문은 JSON 객체 또는 배열이어야 합니다." };
      }
      draft.body = parsed;
    }
  }
  return { ok: true, draft };
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * 같은 입력으로 터미널에서 바로 실행할 수 있는 curl 예시를 만든다.
 * 라우터 API 는 세션 쿠키를 요구하므로 `cookies.txt`(-b) 자리를 남겨 둔다.
 */
export function buildMarketCallCurl(input: {
  origin: string;
  listingId: string;
  method: MarketMethod;
  draft: MarketCallDraft;
}): string {
  const origin = input.origin.replace(/\/+$/, "");
  const endpoint = `${origin}/api/v1/market/${input.listingId}/call`;
  const payload: MarketCallDraft = { path: input.draft.path, query: input.draft.query };
  if (input.method === "POST" && input.draft.body !== undefined) payload.body = input.draft.body;
  return [
    `curl -X POST ${shellSingleQuote(endpoint)} \\`,
    "  -H 'content-type: application/json' \\",
    "  -b cookies.txt \\",
    `  -d ${shellSingleQuote(JSON.stringify(payload))}`,
  ].join("\n");
}

/** 응답 본문을 화면에 보여 줄 문자열로 정리한다(너무 길면 자른다). */
export function formatMarketCallBody(text: string, maxChars = 4_000): string {
  const trimmed = text.trim();
  if (!trimmed) return "(본문 없음)";
  let formatted = trimmed;
  try {
    formatted = JSON.stringify(JSON.parse(trimmed) as unknown, null, 2);
  } catch {
    // JSON 이 아니면 원문 그대로 보여 준다.
  }
  if (formatted.length <= maxChars) return formatted;
  return `${formatted.slice(0, maxChars)}\n… (${formatted.length - maxChars}자 생략)`;
}

/** 호출 결과에서 보여 줄 무료 한도 문구. */
export function describeMarketUsage(usage: MarketCallUsage | undefined, freeDailyLimit: number): string | null {
  if (!usage || typeof usage.callsToday !== "number") return null;
  const remaining = typeof usage.freeRemaining === "number" ? usage.freeRemaining : Math.max(0, freeDailyLimit - usage.callsToday);
  const charged = typeof usage.creditsCharged === "number" ? usage.creditsCharged : 0;
  const base = `오늘 ${usage.callsToday}회 호출 · 무료 잔여 ${remaining}회 / ${freeDailyLimit}회`;
  return charged > 0 ? `${base} · 이번 호출 ${charged}크레딧` : base;
}
