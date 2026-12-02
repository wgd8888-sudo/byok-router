import { describe, expect, it } from "vitest";
import {
  buildMarketCallCurl,
  buildMarketCallDraft,
  describeMarketUsage,
  formatMarketCallBody,
  normalizeMarketPath,
  normalizeMarketQuery,
} from "./market-call";

describe("market call draft", () => {
  it("빈 경로와 / 는 기본 경로로 본다", () => {
    expect(normalizeMarketPath("")).toBe("");
    expect(normalizeMarketPath("  /  ")).toBe("");
    expect(normalizeMarketPath("/v1/hello")).toBe("/v1/hello");
  });

  it("서버와 같은 규칙으로 위험한 경로를 막는다", () => {
    expect(normalizeMarketPath("v1/hello")).toBeNull();
    expect(normalizeMarketPath("/a/../b")).toBeNull();
    expect(normalizeMarketPath("//evil.example.com")).toBeNull();
    expect(normalizeMarketPath("https://evil.example.com")).toBeNull();
    expect(normalizeMarketPath("/a b")).toBeNull();
  });

  it("쿼리의 물음표는 떼고 # 은 막는다", () => {
    expect(normalizeMarketQuery("?q=seoul")).toBe("q=seoul");
    expect(normalizeMarketQuery("q=seoul&limit=3")).toBe("q=seoul&limit=3");
    expect(normalizeMarketQuery("q=a#frag")).toBeNull();
    expect(normalizeMarketQuery("q=a b")).toBeNull();
  });

  it("GET 목록은 본문을 보내지 않는다", () => {
    const result = buildMarketCallDraft({ path: "/v1/a", query: "?q=1", bodyText: '{"x":1}', method: "GET" });
    expect(result).toEqual({ ok: true, draft: { path: "/v1/a", query: "q=1" } });
  });

  it("POST 목록은 JSON 객체 본문을 싣는다", () => {
    const result = buildMarketCallDraft({ path: "/v1/a", bodyText: '{"text":"안녕"}', method: "POST" });
    expect(result).toEqual({ ok: true, draft: { path: "/v1/a", query: "", body: { text: "안녕" } } });
  });

  it("POST 목록의 빈 본문은 보내지 않는다", () => {
    const result = buildMarketCallDraft({ method: "POST", bodyText: "   " });
    expect(result).toEqual({ ok: true, draft: { path: "", query: "" } });
  });

  it("깨진 JSON 과 원시값 본문은 거부한다", () => {
    const broken = buildMarketCallDraft({ method: "POST", bodyText: "{oops" });
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(broken.field).toBe("body");
    const primitive = buildMarketCallDraft({ method: "POST", bodyText: '"just text"' });
    expect(primitive.ok).toBe(false);
    if (!primitive.ok) expect(primitive.field).toBe("body");
  });

  it("경로 오류는 필드와 함께 알려 준다", () => {
    const result = buildMarketCallDraft({ path: "v1/a", method: "GET" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toBe("path");
  });
});

describe("market call curl", () => {
  it("세션 쿠키 자리와 본문을 포함한 예시를 만든다", () => {
    const curl = buildMarketCallCurl({
      origin: "https://byok-router.vercel.app/",
      listingId: "lst_abcdef12",
      method: "POST",
      draft: { path: "/v1/a", query: "q=1", body: { text: "hi" } },
    });
    expect(curl).toContain("curl -X POST 'https://byok-router.vercel.app/api/v1/market/lst_abcdef12/call'");
    expect(curl).toContain("-H 'content-type: application/json'");
    expect(curl).toContain("-b cookies.txt");
    expect(curl).toContain(`-d '{"path":"/v1/a","query":"q=1","body":{"text":"hi"}}'`);
  });

  it("GET 목록 예시에는 body 키가 없다", () => {
    const curl = buildMarketCallCurl({
      origin: "https://example.test",
      listingId: "lst_abcdef12",
      method: "GET",
      draft: { path: "", query: "", body: { ignored: true } },
    });
    expect(curl).toContain(`-d '{"path":"","query":""}'`);
    expect(curl).not.toContain("body");
  });

  it("작은따옴표가 든 값도 셸에서 깨지지 않게 감싼다", () => {
    const curl = buildMarketCallCurl({
      origin: "https://example.test",
      listingId: "lst_abcdef12",
      method: "POST",
      draft: { path: "", query: "", body: { text: "it's" } },
    });
    expect(curl).toContain(`'\\''`);
  });
});

describe("market call display helpers", () => {
  it("응답 JSON 을 보기 좋게 정리하고 길면 자른다", () => {
    expect(formatMarketCallBody('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(formatMarketCallBody("")).toBe("(본문 없음)");
    expect(formatMarketCallBody("not json")).toBe("not json");
    expect(formatMarketCallBody("x".repeat(50), 10)).toContain("40자 생략");
  });

  it("무료 잔여와 크레딧을 한 줄로 보여 준다", () => {
    expect(describeMarketUsage(undefined, 20)).toBeNull();
    expect(describeMarketUsage({ callsToday: 2, freeRemaining: 18, creditsCharged: 0 }, 20)).toBe(
      "오늘 2회 호출 · 무료 잔여 18회 / 20회",
    );
    expect(describeMarketUsage({ callsToday: 21, freeRemaining: 0, creditsCharged: 2 }, 20)).toBe(
      "오늘 21회 호출 · 무료 잔여 0회 / 20회 · 이번 호출 2크레딧",
    );
  });
});
