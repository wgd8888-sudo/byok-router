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

function errorResponse(status: number): TransportResponse {
  const type =
    status === 429 ? "rate_limit_error" : status === 401 ? "authentication_error" : "server_error";
  return {
    status,
    headers: { "content-type": "application/json", "x-byok-demo": "1" },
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

export function createDemoTransport(options: DemoTransportOptions = {}): Transport {
  const queue: SimulatedFailure[] = [...(options.failures ?? [])];
  const latency = options.latencyMs ?? 40;

  return async (request) => {
    if (latency > 0) await new Promise((resolve) => setTimeout(resolve, latency));

    const injected = queue.shift();
    if (injected) return errorResponse(injected);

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
        headers: { "content-type": "application/json", "x-byok-demo": "1" },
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
        headers: { "content-type": "application/json", "x-byok-demo": "1" },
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
        headers: { "content-type": "application/json", "x-byok-demo": "1" },
        text: JSON.stringify({ result_code: 0, _byok: { demo: true, upstream: "kakao" } }),
      };
    }

    return {
      status: 200,
      headers: { "content-type": "application/json", "x-byok-demo": "1" },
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
