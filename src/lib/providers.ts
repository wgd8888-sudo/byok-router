/**
 * 공식 엔드포인트 화이트리스트.
 *
 * SSRF 방어의 기준 데이터다. 사용자가 URL 을 입력하는 구조가 아니라
 * "provider + 허용된 path" 만 받고, 호스트·스킴·포트는 이 표에서 결정한다.
 */
import type { ProviderId } from "./types";

export interface ProviderDef {
  id: ProviderId;
  name: string;
  mark: string;
  baseUrl: string;
  host: string;
  /** 이 접두사로 시작하는 path 만 통과. */
  allowedPathPrefixes: string[];
  auth: "bearer" | "x-api-key" | "query";
  /** 등록 시 참고용 키 접두사(강제하지 않음). */
  keyPrefixes: string[];
  defaultModel: string;
  defaultPath: string;
  docsUrl: string;
}

export const PROVIDERS: Record<ProviderId, ProviderDef> = {
  openai: {
    id: "openai",
    name: "OpenAI",
    mark: "OA",
    baseUrl: "https://api.openai.com",
    host: "api.openai.com",
    allowedPathPrefixes: ["/v1/chat/completions", "/v1/responses", "/v1/embeddings", "/v1/models"],
    auth: "bearer",
    keyPrefixes: ["sk-"],
    defaultModel: "gpt-4o-mini",
    defaultPath: "/v1/chat/completions",
    docsUrl: "https://platform.openai.com/docs/api-reference",
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    mark: "AN",
    baseUrl: "https://api.anthropic.com",
    host: "api.anthropic.com",
    allowedPathPrefixes: ["/v1/messages", "/v1/models"],
    auth: "x-api-key",
    keyPrefixes: ["sk-ant-"],
    defaultModel: "claude-3-5-haiku-latest",
    defaultPath: "/v1/messages",
    docsUrl: "https://docs.anthropic.com/en/api",
  },
  google: {
    id: "google",
    name: "Google Gemini",
    mark: "GE",
    baseUrl: "https://generativelanguage.googleapis.com",
    host: "generativelanguage.googleapis.com",
    allowedPathPrefixes: ["/v1beta/models", "/v1/models"],
    auth: "query",
    keyPrefixes: ["AIza"],
    defaultModel: "gemini-2.0-flash",
    defaultPath: "/v1beta/models/gemini-2.0-flash:generateContent",
    docsUrl: "https://ai.google.dev/api",
  },
  groq: {
    id: "groq",
    name: "Groq",
    mark: "GQ",
    baseUrl: "https://api.groq.com",
    host: "api.groq.com",
    allowedPathPrefixes: ["/openai/v1/chat/completions", "/openai/v1/models"],
    auth: "bearer",
    keyPrefixes: ["gsk_"],
    defaultModel: "llama-3.3-70b-versatile",
    defaultPath: "/openai/v1/chat/completions",
    docsUrl: "https://console.groq.com/docs",
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    mark: "OR",
    baseUrl: "https://openrouter.ai",
    host: "openrouter.ai",
    allowedPathPrefixes: ["/api/v1/chat/completions", "/api/v1/models"],
    auth: "bearer",
    keyPrefixes: ["sk-or-"],
    defaultModel: "openai/gpt-4o-mini",
    defaultPath: "/api/v1/chat/completions",
    docsUrl: "https://openrouter.ai/docs",
  },
  kakao: {
    id: "kakao",
    name: "Kakao",
    mark: "KK",
    baseUrl: "https://kapi.kakao.com",
    host: "kapi.kakao.com",
    allowedPathPrefixes: ["/v1/api/talk", "/v2/api/talk", "/v1/user"],
    auth: "bearer",
    keyPrefixes: [],
    defaultModel: "-",
    defaultPath: "/v2/api/talk/memo/default/send",
    docsUrl: "https://developers.kakao.com/docs/latest/ko/message/rest-api",
  },
};

export const PROVIDER_LIST: ProviderDef[] = Object.values(PROVIDERS);

/** 전체 허용 호스트 집합(SSRF 가드가 참조). */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set(PROVIDER_LIST.map((p) => p.host));

export function getProvider(id: string): ProviderDef | null {
  return (PROVIDERS as Record<string, ProviderDef | undefined>)[id] ?? null;
}

export function isProviderId(id: string): id is ProviderId {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, id);
}
