/**
 * 공식 엔드포인트 화이트리스트.
 *
 * SSRF 방어의 기준 데이터다. 프리셋 슬롯은 \"provider + 허용된 path\" 만 받고,
 * 호스트·스킴·포트는 이 표에서 결정한다. `custom` 만 사용자가 baseUrl 을 넣으며,
 * 그때도 `assertCustomBaseUrl` 이 https·공인 호스트·금지 경로를 먼저 검사한다.
 */
import type { ApiCategory, AuthMode, ProviderId } from "./types";

export interface ProviderDef {
  id: ProviderId;
  name: string;
  mark: string;
  category: ApiCategory;
  baseUrl: string;
  host: string;
  /** 이 접두사로 시작하는 path 만 통과. `\"/\"` 는 해당 호스트 전체를 허용한다. */
  allowedPathPrefixes: string[];
  auth: AuthMode;
  /** query 방식에서 키를 담을 파라미터 이름(기본 `key`). */
  queryParam?: string;
  /** header-pair 방식에서 (아이디, 시크릿) 을 담을 헤더 이름. */
  headerPair?: { id: string; secret: string };
  /** 등록 시 참고용 키 접두사(강제하지 않음). */
  keyPrefixes: string[];
  defaultModel: string;
  defaultPath: string;
  docsUrl: string;
  /** 화면에 보여 줄 한 줄 설명. */
  summary: string;
}

export const PROVIDERS: Record<ProviderId, ProviderDef> = {
  openai: {
    id: "openai",
    name: "OpenAI",
    mark: "OA",
    category: "ai",
    baseUrl: "https://api.openai.com",
    host: "api.openai.com",
    allowedPathPrefixes: ["/v1/chat/completions", "/v1/responses", "/v1/embeddings", "/v1/models"],
    auth: "bearer",
    keyPrefixes: ["sk-"],
    defaultModel: "gpt-4o-mini",
    defaultPath: "/v1/chat/completions",
    docsUrl: "https://platform.openai.com/docs/api-reference",
    summary: "GPT 모델 · 채팅·임베딩",
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    mark: "AN",
    category: "ai",
    baseUrl: "https://api.anthropic.com",
    host: "api.anthropic.com",
    allowedPathPrefixes: ["/v1/messages", "/v1/models"],
    auth: "x-api-key",
    keyPrefixes: ["sk-ant-"],
    defaultModel: "claude-3-5-haiku-latest",
    defaultPath: "/v1/messages",
    docsUrl: "https://docs.anthropic.com/en/api",
    summary: "Claude 모델 · 메시지 API",
  },
  google: {
    id: "google",
    name: "Google Gemini",
    mark: "GE",
    category: "ai",
    baseUrl: "https://generativelanguage.googleapis.com",
    host: "generativelanguage.googleapis.com",
    allowedPathPrefixes: ["/v1beta/models", "/v1/models"],
    auth: "query",
    queryParam: "key",
    keyPrefixes: ["AIza"],
    defaultModel: "gemini-2.0-flash",
    defaultPath: "/v1beta/models/gemini-2.0-flash:generateContent",
    docsUrl: "https://ai.google.dev/api",
    summary: "Gemini 모델 · 무료 한도 큼",
  },
  groq: {
    id: "groq",
    name: "Groq",
    mark: "GQ",
    category: "ai",
    baseUrl: "https://api.groq.com",
    host: "api.groq.com",
    allowedPathPrefixes: ["/openai/v1/chat/completions", "/openai/v1/models"],
    auth: "bearer",
    keyPrefixes: ["gsk_"],
    defaultModel: "openai/gpt-oss-120b",
    defaultPath: "/openai/v1/chat/completions",
    docsUrl: "https://console.groq.com/docs",
    summary: "초고속 추론 · 무료 10 RPM·100 RPD(2026-12-14~)",
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    mark: "OR",
    category: "ai",
    baseUrl: "https://openrouter.ai",
    host: "openrouter.ai",
    allowedPathPrefixes: ["/api/v1/chat/completions", "/api/v1/models"],
    auth: "bearer",
    keyPrefixes: ["sk-or-"],
    defaultModel: "openai/gpt-4o-mini",
    defaultPath: "/api/v1/chat/completions",
    docsUrl: "https://openrouter.ai/docs",
    summary: "여러 모델을 한 키로",
  },
  kakao: {
    id: "kakao",
    name: "Kakao 메시지",
    mark: "KK",
    category: "ai",
    baseUrl: "https://kapi.kakao.com",
    host: "kapi.kakao.com",
    allowedPathPrefixes: ["/v1/api/talk", "/v2/api/talk", "/v1/user"],
    auth: "bearer",
    keyPrefixes: [],
    defaultModel: "-",
    defaultPath: "/v2/api/talk/memo/default/send",
    docsUrl: "https://developers.kakao.com/docs/latest/ko/message/rest-api",
    summary: "나에게 보내기 알림",
  },
  "kakao-map": {
    id: "kakao-map",
    name: "Kakao Local",
    mark: "KM",
    category: "maps",
    baseUrl: "https://dapi.kakao.com",
    host: "dapi.kakao.com",
    allowedPathPrefixes: [
      "/v2/local/search/keyword.json",
      "/v2/local/search/address.json",
      "/v2/local/search/category.json",
      "/v2/local/geo/coord2address.json",
      "/v2/local/geo/coord2regioncode.json",
    ],
    auth: "kakao",
    keyPrefixes: [],
    defaultModel: "-",
    defaultPath: "/v2/local/search/keyword.json",
    docsUrl: "https://developers.kakao.com/docs/latest/ko/local/dev-guide",
    summary: "주소·키워드 장소 검색",
  },
  vworld: {
    id: "vworld",
    name: "브이월드",
    mark: "VW",
    category: "maps",
    baseUrl: "https://api.vworld.kr",
    host: "api.vworld.kr",
    allowedPathPrefixes: ["/req/address", "/req/search", "/req/ltC", "/req/data"],
    auth: "query",
    queryParam: "key",
    keyPrefixes: [],
    defaultModel: "-",
    defaultPath: "/req/address",
    docsUrl: "https://www.vworld.kr/dev/v4dv_geocoderguide2_s001.do",
    summary: "지오코딩·지적도 조회",
  },
  datago: {
    id: "datago",
    name: "공공데이터포털",
    mark: "DG",
    category: "public-data",
    baseUrl: "https://apis.data.go.kr",
    host: "apis.data.go.kr",
    allowedPathPrefixes: ["/"],
    auth: "query",
    queryParam: "serviceKey",
    keyPrefixes: [],
    defaultModel: "-",
    defaultPath: "/",
    docsUrl: "https://www.data.go.kr",
    summary: "건축물대장·법정동 등 공공 API",
  },
  "naver-search": {
    id: "naver-search",
    name: "NAVER 검색",
    mark: "NV",
    category: "search",
    baseUrl: "https://openapi.naver.com",
    host: "openapi.naver.com",
    allowedPathPrefixes: ["/v1/search"],
    auth: "header-pair",
    headerPair: { id: "X-Naver-Client-Id", secret: "X-Naver-Client-Secret" },
    keyPrefixes: [],
    defaultModel: "-",
    defaultPath: "/v1/search/blog.json",
    docsUrl: "https://developers.naver.com/docs/serviceapi/search/blog/blog.md",
    summary: "블로그·뉴스·지식iN 검색",
  },
  custom: {
    id: "custom",
    name: "커스텀 REST API",
    mark: "REST",
    category: "custom",
    baseUrl: "",
    host: "",
    allowedPathPrefixes: ["/"],
    auth: "bearer",
    keyPrefixes: [],
    defaultModel: "-",
    defaultPath: "/",
    docsUrl: "",
    summary: "내가 쓰는 아무 https API",
  },
};

export const PROVIDER_LIST: ProviderDef[] = Object.values(PROVIDERS);

export const CATEGORY_META: Record<ApiCategory, { label: string; hint: string }> = {
  ai: { label: "AI 모델", hint: "OpenAI · Claude · Gemini · Groq · OpenRouter" },
  maps: { label: "지도·위치", hint: "Kakao Local · 브이월드" },
  "public-data": { label: "공공데이터", hint: "공공데이터포털 API" },
  search: { label: "번역·검색", hint: "NAVER 검색 OpenAPI" },
  custom: { label: "커스텀 REST", hint: "내 서버·사내 API" },
};

export const CATEGORY_ORDER: ApiCategory[] = ["ai", "maps", "public-data", "search", "custom"];

/** 전체 허용 호스트 집합(SSRF 가드가 참조). custom 은 여기 포함되지 않는다. */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set(
  PROVIDER_LIST.filter((p) => p.host.length > 0).map((p) => p.host),
);

export function getProvider(id: string): ProviderDef | null {
  return (PROVIDERS as Record<string, ProviderDef | undefined>)[id] ?? null;
}

export function isProviderId(id: string): id is ProviderId {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, id);
}

export function providersByCategory(category: ApiCategory): ProviderDef[] {
  return PROVIDER_LIST.filter((provider) => provider.category === category);
}
