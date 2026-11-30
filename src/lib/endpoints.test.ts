import { describe, expect, it } from "vitest";
import { CATEGORY_META, CATEGORY_ORDER, PROVIDER_LIST, getProvider, providersByCategory } from "./providers";
import { buildCustomUrl, assertCustomBaseUrl, assertGenericPath, SsrfError } from "./ssrf-guard";
import { parseCreateSlot } from "./validation";
import { buildAuthHeaders, buildTargetAuthHeaders } from "./proxy-service";

describe("api categories", () => {
  it("모든 카테고리에 최소 한 개의 프리셋이 있다", () => {
    for (const category of CATEGORY_ORDER) {
      expect(providersByCategory(category).length).toBeGreaterThan(0);
      expect(CATEGORY_META[category].label.length).toBeGreaterThan(0);
    }
  });

  it("AI 외 범주도 프리셋을 갖는다", () => {
    expect(providersByCategory("maps").map((p) => p.id)).toEqual(expect.arrayContaining(["kakao-map", "vworld"]));
    expect(providersByCategory("public-data")[0].id).toBe("datago");
    expect(providersByCategory("search")[0].id).toBe("naver-search");
  });

  it("프리셋은 카테고리가 일관된다", () => {
    for (const provider of PROVIDER_LIST) {
      if (provider.id === "custom") continue;
      expect(provider.category).toBe(CATEGORY_META[provider.category] ? provider.category : "custom");
      expect(provider.host.length).toBeGreaterThan(0);
    }
  });

  it("커스텀 프리셋은 호스트 화이트리스트에 없다", () => {
    expect(getProvider("custom")?.host).toBe("");
  });
});

describe("custom endpoint validation", () => {
  it("https 주소를 받아들인다", () => {
    expect(assertCustomBaseUrl("https://api.example.com/v1").toString()).toBe("https://api.example.com/v1");
  });

  it("http 는 거부한다", () => {
    expect(() => assertCustomBaseUrl("http://api.example.com")).toThrow(SsrfError);
  });

  it("사설·내부 호스트는 거부한다", () => {
    for (const url of ["https://127.0.0.1/x", "https://10.0.0.5/x", "https://localhost/x", "https://metadata.google.internal/"]) {
      expect(() => assertCustomBaseUrl(url)).toThrow(SsrfError);
    }
  });

  it("인증정보가 들어간 주소는 거부한다", () => {
    expect(() => assertCustomBaseUrl("https://user:pass@api.example.com")).toThrow(SsrfError);
  });

  it("쿼리·프래그먼트가 붙은 기본 주소는 거부한다", () => {
    expect(() => assertCustomBaseUrl("https://api.example.com/v1?x=1")).toThrow(SsrfError);
  });

  it("경로는 baseUrl 아래로만 붙는다", () => {
    expect(buildCustomUrl("https://api.example.com/v1", "/users/1").toString()).toBe(
      "https://api.example.com/v1/users/1",
    );
    expect(buildCustomUrl("https://api.example.com", "/ping").toString()).toBe("https://api.example.com/ping");
  });

  it("상위 이동·이중 슬래시·스킴 경로를 거부한다", () => {
    expect(() => assertGenericPath("/../etc")).toThrow();
    expect(() => assertGenericPath("//evil.com")).toThrow();
    expect(() => assertGenericPath("/http://evil.com")).toThrow();
    expect(() => assertGenericPath("no-leading-slash")).toThrow();
  });
});

describe("create slot validation across categories", () => {
  it("프리셋 AI 슬롯은 카테고리를 자동으로 정한다", () => {
    const result = parseCreateSlot({ providerId: "openai", label: "내 키", apiKey: "sk-1234567890" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.category).toBe("ai");
  });

  it("지도 프리셋도 같은 방식으로 등록된다", () => {
    const result = parseCreateSlot({ providerId: "kakao-map", label: "카카오", apiKey: "rest-key-123456" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.category).toBe("maps");
  });

  it("카테고리를 제공자와 다르게 지정하면 거부한다", () => {
    const result = parseCreateSlot({
      providerId: "openai",
      label: "내 키",
      apiKey: "sk-1234567890",
      category: "maps",
    });
    expect(result.ok).toBe(false);
  });

  it("커스텀 슬롯은 baseUrl 이 필요하다", () => {
    const result = parseCreateSlot({ providerId: "custom", label: "내 서버", apiKey: "key-12345678" });
    expect(result).toMatchObject({ ok: false, field: "target" });
  });

  it("커스텀 슬롯을 등록한다", () => {
    const result = parseCreateSlot({
      providerId: "custom",
      label: "내 서버",
      apiKey: "key-12345678",
      category: "custom",
      target: { baseUrl: "https://api.example.com/v1", authMode: "x-api-key", headerName: "X-Api-Key" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.target).toMatchObject({
        baseUrl: "https://api.example.com/v1",
        authMode: "x-api-key",
        headerName: "X-Api-Key",
      });
    }
  });

  it("커스텀 인증 없음이면 키 없이 등록할 수 있다", () => {
    const result = parseCreateSlot({
      providerId: "custom",
      label: "공개 API",
      apiKey: "",
      target: { baseUrl: "https://api.example.com", authMode: "none" },
    });
    expect(result.ok).toBe(true);
  });

  it("헤더 이름에 금지 문자를 넣으면 거부한다", () => {
    const result = parseCreateSlot({
      providerId: "custom",
      label: "내 서버",
      apiKey: "key-12345678",
      target: { baseUrl: "https://api.example.com", authMode: "x-api-key", headerName: "bad header\r\n" },
    });
    expect(result.ok).toBe(false);
  });

  it("header-pair 제공자는 `id:secret` 형식을 요구한다", () => {
    const bad = parseCreateSlot({ providerId: "naver-search", label: "네이버", apiKey: "onlyid123" });
    expect(bad.ok).toBe(false);
    const good = parseCreateSlot({ providerId: "naver-search", label: "네이버", apiKey: "client-id:client-secret" });
    expect(good.ok).toBe(true);
  });
});

describe("auth header building", () => {
  it("provider 별 인증 방식을 지킨다", () => {
    expect(buildAuthHeaders(getProvider("openai")!, "sk-x").authorization).toBe("Bearer sk-x");
    expect(buildAuthHeaders(getProvider("anthropic")!, "sk-ant-x")["x-api-key"]).toBe("sk-ant-x");
    expect(buildAuthHeaders(getProvider("kakao-map")!, "rest").authorization).toBe("KakaoAK rest");
    const naver = buildAuthHeaders(getProvider("naver-search")!, "id:secret");
    expect(naver["X-Naver-Client-Id"]).toBe("id");
    expect(naver["X-Naver-Client-Secret"]).toBe("secret");
  });

  it("커스텀 대상의 인증 방식을 지킨다", () => {
    expect(buildTargetAuthHeaders({ baseUrl: "https://a.com", authMode: "bearer" }, "abc").authorization).toBe(
      "Bearer abc",
    );
    expect(
      buildTargetAuthHeaders({ baseUrl: "https://a.com", authMode: "x-api-key", headerName: "X-Key" }, "abc")["X-Key"],
    ).toBe("abc");
    const pair = buildTargetAuthHeaders(
      { baseUrl: "https://a.com", authMode: "header-pair", headerName: "X-Id", secretHeaderName: "X-Secret" },
      "id:sec",
    );
    expect(pair["X-Id"]).toBe("id");
    expect(pair["X-Secret"]).toBe("sec");
  });
});
