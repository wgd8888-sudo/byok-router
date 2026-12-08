/**
 * Google 서비스 계정 인증 — 외부 SDK 없이 Node 기본 `crypto` 만 사용한다.
 *
 *   서비스 계정 JSON ──RS256 JWT──▶ Google OAuth2 ──access_token──▶ Firestore REST
 *
 * - 액세스 토큰은 만료 60초 전까지 메모리에 캐시하고, 만료가 가까우면 자동 갱신한다.
 * - 동시에 여러 요청이 들어와도 토큰 발급은 한 번만 일어나도록 진행 중 프로미스를 공유한다.
 * - 서비스 계정 키는 서버 전용 환경변수로만 받고 로그·응답에 남기지 않는다.
 */
import { createSign } from "node:crypto";

export const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";
export const FIRESTORE_SCOPE = "https://www.googleapis.com/auth/datastore";
/**
 * Firebase Auth(Identity Toolkit) 관리 호출용 최소 권한 스코프.
 * `accounts:update`(refresh token 폐기) 만 필요하고 Firestore 스코프로는 403 이 난다.
 * (`cloud-platform` 도 동작하지만 훨씬 넓은 권한이라 쓰지 않는다.)
 */
export const IDENTITY_TOOLKIT_SCOPE = "https://www.googleapis.com/auth/identitytoolkit";
const JWT_LIFETIME_SECONDS = 3600;
const REFRESH_MARGIN_MS = 60_000;

/** Firestore REST 자격증명 방식. */
export type FirestoreAuthMode = "service_account" | "access_token" | "api_key" | "emulator";

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  project_id?: string;
  token_uri?: string;
  type?: string;
}

export function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function decodeBase64Json(raw: string): unknown {
  const normalized = raw.replace(/\s+/g, "");
  const text = Buffer.from(normalized, "base64").toString("utf8");
  return JSON.parse(text);
}

export class ServiceAccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceAccountError";
  }
}

/**
 * 서비스 계정 JSON 문자열(또는 그 JSON 을 base64 로 감싼 문자열)을 파싱한다.
 * 환경변수에 넣을 때 흔한 `\n` 이스케이프도 실제 개행으로 되돌린다.
 */
export function parseServiceAccount(raw: string | null | undefined): ServiceAccount | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  let parsed: unknown;
  if (trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ServiceAccountError("FIREBASE_SERVICE_ACCOUNT_JSON 이 올바른 JSON 이 아닙니다.");
    }
  } else {
    try {
      parsed = decodeBase64Json(trimmed);
    } catch {
      throw new ServiceAccountError(
        "FIREBASE_SERVICE_ACCOUNT_JSON 은 JSON 또는 base64(JSON) 형식이어야 합니다.",
      );
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ServiceAccountError("서비스 계정 JSON 은 객체여야 합니다.");
  }
  const record = parsed as Record<string, unknown>;
  const clientEmail = typeof record.client_email === "string" ? record.client_email.trim() : "";
  const privateKeyRaw = typeof record.private_key === "string" ? record.private_key : "";
  if (!clientEmail || !privateKeyRaw) {
    throw new ServiceAccountError("서비스 계정에 client_email 과 private_key 가 필요합니다.");
  }

  return {
    client_email: clientEmail,
    // Vercel 등에서 한 줄로 붙여 넣을 때 `\\n` 이 그대로 들어오는 경우를 되돌린다.
    private_key: privateKeyRaw.includes("\\n") ? privateKeyRaw.replace(/\\n/g, "\n") : privateKeyRaw,
    private_key_id: typeof record.private_key_id === "string" ? record.private_key_id : undefined,
    project_id: typeof record.project_id === "string" ? record.project_id : undefined,
    token_uri: typeof record.token_uri === "string" && record.token_uri.startsWith("https://")
      ? record.token_uri
      : undefined,
    type: typeof record.type === "string" ? record.type : undefined,
  };
}

/** 환경변수에서 서비스 계정을 조립한다(여러 입력 형식 지원). */
export function serviceAccountFromEnv(env: NodeJS.ProcessEnv = process.env): ServiceAccount | null {
  const single = parseServiceAccount(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (single) return single;

  const encoded = env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64?.trim();
  if (encoded) return parseServiceAccount(encoded);

  const email = env.FIREBASE_CLIENT_EMAIL?.trim();
  const key = env.FIREBASE_PRIVATE_KEY;
  if (email && key && key.trim().length > 0) {
    return {
      client_email: email,
      private_key: key.includes("\\n") ? key.replace(/\\n/g, "\n") : key,
      private_key_id: env.FIREBASE_PRIVATE_KEY_ID?.trim() || undefined,
      project_id: env.FIREBASE_PROJECT_ID?.trim() || undefined,
    };
  }

  return null;
}

/** 어떤 자격증명으로 Firestore 를 호출할지 결정한다(우선순위: 서비스 계정 > 고정 토큰 > API 키). */
export function firestoreAuthMode(env: NodeJS.ProcessEnv = process.env): FirestoreAuthMode | null {
  if (env.FIRESTORE_EMULATOR_HOST?.trim() && env.FIREBASE_PROJECT_ID?.trim()) return "emulator";
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() || env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64?.trim()) {
    return "service_account";
  }
  if (env.FIREBASE_CLIENT_EMAIL?.trim() && env.FIREBASE_PRIVATE_KEY?.trim()) return "service_account";
  if (env.FIREBASE_ACCESS_TOKEN?.trim()) return "access_token";
  if (env.FIREBASE_API_KEY?.trim()) return "api_key";
  return null;
}

/** JSON 문자열을 base64url 로 인코딩하고 RS256 으로 서명한다. */
export function signJwtRs256(
  claims: Record<string, unknown>,
  privateKeyPem: string,
  keyId?: string,
): string {
  const header: Record<string, string> = { alg: "RS256", typ: "JWT" };
  if (keyId) header.kid = keyId;

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedClaims = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${encodedHeader}.${encodedClaims}`;

  const signer = createSign("RSA-SHA256");
  signer.update(signingInput, "utf8");
  signer.end();
  const signature = signer.sign(privateKeyPem);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * Google OAuth 스코프 문자열인지 검사한다(환경변수로 받은 값을 그대로 서명에 넣지 않도록).
 * `openid`·`email` 처럼 짧은 별칭도 받아들인다.
 */
export function isValidGoogleScope(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const scope = value.trim();
  if (scope.length === 0 || scope.length > 200 || /\s/.test(scope)) return false;
  return /^(https:\/\/www\.googleapis\.com\/auth\/[A-Za-z0-9._-]+|openid|email|profile)$/.test(scope);
}

/** OAuth2 JWT 베어러 흐름의 assertion 을 만든다. `scope` 로 Firestore 외 API 도 호출할 수 있다. */
export function serviceAccountAssertion(
  account: ServiceAccount,
  nowSeconds = Math.floor(Date.now() / 1000),
  scope: string = FIRESTORE_SCOPE,
): string {
  return signJwtRs256(
    {
      iss: account.client_email,
      scope: isValidGoogleScope(scope) ? scope : FIRESTORE_SCOPE,
      aud: account.token_uri ?? GOOGLE_TOKEN_URI,
      iat: nowSeconds,
      exp: nowSeconds + JWT_LIFETIME_SECONDS,
    },
    account.private_key,
    account.private_key_id,
  );
}

export interface AccessTokenResult {
  accessToken: string;
  /** epoch ms */
  expiresAt: number;
  cached: boolean;
}

interface TokenCacheEntry {
  accessToken: string;
  expiresAt: number;
}

interface GlobalWithTokenCache {
  ___byokGoogleTokenCache?: Map<string, TokenCacheEntry>;
  ___byokGoogleTokenInflight?: Map<string, Promise<AccessTokenResult>>;
}

function tokenCache(): Map<string, TokenCacheEntry> {
  const holder = globalThis as unknown as GlobalWithTokenCache;
  if (!holder.___byokGoogleTokenCache) holder.___byokGoogleTokenCache = new Map();
  return holder.___byokGoogleTokenCache;
}

function inflightTokens(): Map<string, Promise<AccessTokenResult>> {
  const holder = globalThis as unknown as GlobalWithTokenCache;
  if (!holder.___byokGoogleTokenInflight) holder.___byokGoogleTokenInflight = new Map();
  return holder.___byokGoogleTokenInflight;
}

export interface AccessTokenOptions {
  fetchImpl?: typeof fetch;
  now?: number;
  /** 요청할 OAuth 스코프(기본 datastore). 스코프가 다르면 캐시도 따로 둔다. */
  scope?: string;
}

/**
 * 서비스 계정 JWT → OAuth2 액세스 토큰. 캐시가 유효하면 네트워크를 타지 않는다.
 * 실패 시 캐시를 비우고 에러를 올린다(다음 요청에서 다시 시도).
 */
export async function getAccessToken(
  account: ServiceAccount,
  options: AccessTokenOptions = {},
): Promise<AccessTokenResult> {
  const now = options.now ?? Date.now();
  const scope = isValidGoogleScope(options.scope) ? options.scope.trim() : FIRESTORE_SCOPE;
  // 스코프마다 토큰이 다르다 — 같은 이메일이라도 캐시 키를 분리한다.
  const cacheKey = `${account.client_email}|${scope}`;
  const cached = tokenCache().get(cacheKey);
  if (cached && cached.expiresAt - REFRESH_MARGIN_MS > now) {
    return { accessToken: cached.accessToken, expiresAt: cached.expiresAt, cached: true };
  }

  const pending = inflightTokens().get(cacheKey);
  if (pending) return pending;

  const task = (async (): Promise<AccessTokenResult> => {
    const fetchImpl = options.fetchImpl ?? fetch;
    const assertion = serviceAccountAssertion(account, Math.floor(now / 1000), scope);
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });

    const response = await fetchImpl(account.token_uri ?? GOOGLE_TOKEN_URI, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      cache: "no-store",
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      tokenCache().delete(cacheKey);
      throw new ServiceAccountError(
        `Google OAuth 토큰 발급 실패(${response.status}): ${text.slice(0, 200)}`,
      );
    }

    const payload = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
    if (!accessToken) {
      throw new ServiceAccountError("Google OAuth 응답에 access_token 이 없습니다.");
    }
    const expiresIn = Number(payload.expires_in);
    const lifetimeMs = (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000;
    const entry: TokenCacheEntry = { accessToken, expiresAt: now + lifetimeMs };
    tokenCache().set(cacheKey, entry);
    return { accessToken, expiresAt: entry.expiresAt, cached: false };
  })();

  inflightTokens().set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightTokens().delete(cacheKey);
  }
}

export function resetAccessTokenCacheForTests(): void {
  tokenCache().clear();
  inflightTokens().clear();
}
