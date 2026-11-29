/** 아웃바운드 전송 계층. 테스트에서는 이 타입을 구현한 가짜 전송을 주입한다. */
export interface TransportRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

export type Transport = (request: TransportRequest) => Promise<TransportResponse>;

/** 운영용: 리다이렉트 금지(SSRF 우회 방지), 쿠키 미전송, 타임아웃 고정. */
export const fetchTransport: Transport = async (request) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    const text = await response.text();
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      // 업스트림의 set-cookie·인증 관련 헤더는 클라이언트로 전달하지 않는다.
      if (["set-cookie", "www-authenticate", "authorization"].includes(key.toLowerCase())) return;
      headers[key] = value;
    });
    return { status: response.status, headers, text };
  } finally {
    clearTimeout(timer);
  }
};
