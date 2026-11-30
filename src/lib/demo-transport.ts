/**
 * 데모 업스트림 전송.
 *
 * - 외부 API 를 실제로 호출하지 않고 provider 응답 모양을 흉내 낸다.
 * - `failures` 큐에 401/429/500 을 넣으면 앞선 시도가 그 상태로 실패해
 *   라우터의 쿨다운·폴백이 실제 코드 경로로 동작하는 것을 볼 수 있다.
 * - 키 원문은 여기서도 응답에 싣지 않는다(길이만 내부 확인).
 */
import type { SimulatedFailure } from "./types";
import type { Transport, TransportResponse } from "./transport";

export interface DemoTransportOptions {
  failures?: SimulatedFailure[];
  /** 응답 지연(ms). 테스트에서는 0. */
  latencyMs?: number;
  /** 모델명을 응답에 반영하기 위해 요청 본문을 파싱한다. */
  now?: () => number;
  /**
   * 업스트림 레이트리밋 헤더(`x-ratelimit-*`, `retry-after`)를 흉내 낸다.
   * 테스트는 기본값(꺼짐)을 쓰고, 사용자가 보는 데모 런타임에서만 켜서
   * 헤더 기반 선제 회피를 보여 준다.
   */
  rateLimitHeaders?: boolean;
}

function parseJson(text: string | undefined): Record<string, unknown> {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function errorResponse(status: number, rateLimitHeaders = false): TransportResponse {
  const type =
    status === 429 ? "rate_limit_error" : status === 401 ? "authentication_error" : "server_error";
  const headers: Record<string, string> = { "content-type": "application/json", "x-byok-demo": "1" };
  if (status === 429 && rateLimitHeaders) {
    // 실제 provider 처럼 "지금은 0, 20초 뒤 리셋"을 알려준다.
    headers["retry-after"] = "20";
    headers["x-ratelimit-limit-requests"] = "60";
    headers["x-ratelimit-remaining-requests"] = "0";
    headers["x-ratelimit-reset-requests"] = "20s";
  }
  return {
    status,
    headers,
    text: JSON.stringify({
      error: {
        type,
        message:
          status === 429
            ? "[demo] 주입된 429 — 레이트 리밋"
            : status === 401
              ? "[demo] 주입된 401 — 키 오류"
              : "[demo] 주입된 500 — 업스트림 장애",
      },
    }),
  };
}

function successHeaders(rateLimitHeaders = false): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json", "x-byok-demo": "1" };
  if (!rateLimitHeaders) return headers;
  return {
    ...headers,
    "x-ratelimit-limit-requests": "60",
    "x-ratelimit-remaining-requests": "57",
    "x-ratelimit-reset-requests": "12s",
    "x-ratelimit-limit-tokens": "20000",
    "x-ratelimit-remaining-tokens": "17640",
    "x-ratelimit-reset-tokens": "12s",
  };
}

export function createDemoTransport(options: DemoTransportOptions = {}): Transport {
  const queue: SimulatedFailure[] = [...(options.failures ?? [])];
  const latency = options.latencyMs ?? 40;
  const rateLimitHeaders = options.rateLimitHeaders === true;

  return async (request) => {
    if (latency > 0) await new Promise((resolve) => setTimeout(resolve, latency));

    const injected = queue.shift();
    if (injected) return errorResponse(injected, rateLimitHeaders);

    const okHeaders = successHeaders(rateLimitHeaders);

    const requestBody = parseJson(request.body);
    const host = new URL(request.url).hostname;
    const model = typeof requestBody.model === "string" ? requestBody.model : "demo-model";
    const text =
      typeof requestBody.prompt === "string"
        ? requestBody.prompt
        : "BYOK 라우터 데모 응답입니다.";

    if (host === "api.anthropic.com") {
      return {
        status: 200,
        headers: okHeaders,
        text: JSON.stringify({
          id: "msg_demo_byok",
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: `[demo] ${text.slice(0, 120)}` }],
          usage: { input_tokens: 18, output_tokens: 32 },
          _byok: { demo: true, upstream: "anthropic" },
        }),
      };
    }

    if (host === "generativelanguage.googleapis.com") {
      return {
        status: 200,
        headers: okHeaders,
        text: JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: `[demo] ${text.slice(0, 120)}` }], role: "model" },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 18, candidatesTokenCount: 32, totalTokenCount: 50 },
          _byok: { demo: true, upstream: "google" },
        }),
      };
    }

    if (host === "kapi.kakao.com") {
      return {
        status: 200,
        headers: okHeaders,
        text: JSON.stringify({ result_code: 0, _byok: { demo: true, upstream: "kakao" } }),
      };
    }

    return {
      status: 200,
      headers: okHeaders,
      text: JSON.stringify({
        id: "chatcmpl_demo_byok",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: `[demo] ${text.slice(0, 120)}` },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 18, completion_tokens: 32, total_tokens: 50 },
        _byok: { demo: true, upstream: host },
      }),
    };
  };
}
