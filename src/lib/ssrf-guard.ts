/**
 * SSRF 방어 가드.
 *
 * 이 서비스는 "사용자가 넣은 URL 로 프록시"하는 제품이 아니다. 요청은
 * `providerId + path` 만 받고, 호스트는 providers.ts 의 공식 엔드포인트로 고정한다.
 * 그 위에 스킴/포트/사설 IP/리다이렉트/문자열 우회를 겹겹이 막는다.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ALLOWED_HOSTS, getProvider } from "./providers";
import type { ProviderId } from "./types";

export type SsrfErrorCode =
  | "invalid_url"
  | "scheme_not_allowed"
  | "port_not_allowed"
  | "credentials_in_url"
  | "host_not_allowlisted"
  | "private_address"
  | "path_not_allowed"
  | "method_not_allowed";

export class SsrfError extends Error {
  readonly code: SsrfErrorCode;

  constructor(code: SsrfErrorCode, message: string) {
    super(message);
    this.name = "SsrfError";
    this.code = code;
  }
}

const MAX_URL_LENGTH = 2048;
const ALLOWED_PORTS = new Set(["", "443"]);
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "instance-data",
  "kubernetes.default",
]);
const BLOCKED_HOST_SUFFIXES = [".local", ".internal", ".localhost", ".lan", ".home.arpa"];
const FORBIDDEN_QUERY_KEYS = new Set(["key", "api_key", "api-key", "access_token", "token", "url", "redirect", "redirect_uri"]);

export function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;

  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / 메타데이터
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 198 && (b === 18 || b === 19)) return true; // 벤치마크 198.18/15
  if (a >= 224) return true; // 멀티캐스트·예약·브로드캐스트
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateIPv4(ip);
  if (version !== 6) return false;

  const normalized = ip.toLowerCase().split("%")[0];

  // IPv4-mapped (::ffff:127.0.0.1) 는 내부 IPv4 검사로 위임한다.
  const mapped = normalized.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return isPrivateIPv4(mapped[1]);

  if (normalized === "::1" || normalized === "::") return true;
  if (/^f[cd]/.test(normalized)) return true; // fc00::/7 unique local
  if (/^fe[89ab]/.test(normalized)) return true; // fe80::/10 link-local
  if (normalized.startsWith("64:ff9b::")) return true; // NAT64 는 내부 매핑 위험
  return false;
}

/** 호스트 문자열 자체가 사설/내부 대상인지 검사한다. IP 리터럴 포함. */
export function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host.length === 0) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (isIP(host) !== 0) return isPrivateIp(host);
  return false;
}

/**
 * 완성된 URL 을 검사한다. 허용 호스트 집합 밖이면 전부 거부.
 * `allowedHosts` 를 넘기면 그 집합을 쓴다(테스트·확장용).
 */
export function assertSafeOutboundUrl(
  raw: string,
  options: { allowedHosts?: ReadonlySet<string>; allowAnyHost?: boolean } = {},
): URL {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    throw new SsrfError("invalid_url", "URL 이 비었거나 너무 깁니다.");
  }
  // 제어문자·공백·역슬래시는 파서 우회의 단골이다. 파싱 전에 거부한다.
  if (/[\u0000-\u001f\u007f\s\\]/.test(raw)) {
    throw new SsrfError("invalid_url", "URL 에 허용되지 않는 문자가 있습니다.");
  }
  // WHATWG URL 은 파싱 단계에서 `..` 를 정규화해 흔적을 지운다. 원문에서 먼저 막는다.
  if (/(^|\/)\.\.(\/|$)/.test(raw) || /%2e%2e/i.test(raw)) {
    throw new SsrfError("path_not_allowed", "경로에 상위 이동 문자열이 있습니다.");
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError("invalid_url", "URL 형식이 올바르지 않습니다.");
  }

  if (url.protocol !== "https:") {
    throw new SsrfError("scheme_not_allowed", "https 만 허용됩니다.");
  }
  if (!ALLOWED_PORTS.has(url.port)) {
    throw new SsrfError("port_not_allowed", "443 외 포트는 허용되지 않습니다.");
  }
  if (url.username || url.password) {
    throw new SsrfError("credentials_in_url", "URL 에 인증정보를 넣을 수 없습니다.");
  }
  if (url.hostname.endsWith(".") || isBlockedHostname(url.hostname)) {
    throw new SsrfError("private_address", "사설망·내부 호스트로는 나갈 수 없습니다.");
  }

  if (!options.allowAnyHost) {
    const allowed = options.allowedHosts ?? ALLOWED_HOSTS;
    if (!allowed.has(url.hostname.toLowerCase())) {
      throw new SsrfError("host_not_allowlisted", "등록된 공식 엔드포인트가 아닙니다.");
    }
  }

  const decodedPath = safeDecode(url.pathname);
  if (decodedPath.includes("..") || url.pathname.includes("//")) {
    throw new SsrfError("path_not_allowed", "경로에 상위 이동 문자열이 있습니다.");
  }

  return url;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new SsrfError("path_not_allowed", "경로 인코딩이 올바르지 않습니다.");
  }
}

/**
 * provider 의 허용 path 인지 검사하고, 정규화된 path(+query)를 돌려준다.
 * path 는 `/` 로 시작해야 하고, 화이트리스트 접두사와 세그먼트 경계에서 일치해야 한다.
 */
export function assertProviderPath(providerId: ProviderId, path: string): string {
  const provider = getProvider(providerId);
  if (!provider) {
    throw new SsrfError("host_not_allowlisted", "지원하지 않는 provider 입니다.");
  }
  if (typeof path !== "string" || path.length === 0 || path.length > 512) {
    throw new SsrfError("path_not_allowed", "path 가 비었거나 너무 깁니다.");
  }
  if (/[\u0000-\u001f\u007f\s\\]/.test(path)) {
    throw new SsrfError("path_not_allowed", "path 에 허용되지 않는 문자가 있습니다.");
  }
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new SsrfError("path_not_allowed", "path 는 단일 '/' 로 시작해야 합니다.");
  }

  const queryIndex = path.indexOf("?");
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? "" : path.slice(queryIndex + 1);
  const decodedPath = safeDecode(pathname);

  if (decodedPath.includes("..") || decodedPath.includes("%2f") || decodedPath.includes("%2e")) {
    throw new SsrfError("path_not_allowed", "경로에 상위 이동 문자열이 있습니다.");
  }

  const matches = provider.allowedPathPrefixes.some((prefix) => {
    // "/" 는 그 호스트의 모든 경로를 뜻한다(공공데이터포털처럼 서비스마다 경로가 다른 경우).
    if (prefix === "/") return true;
    if (!decodedPath.startsWith(prefix)) return false;
    const rest = decodedPath.slice(prefix.length);
    return rest === "" || rest.startsWith("/") || rest.startsWith(":");
  });
  if (!matches) {
    throw new SsrfError("path_not_allowed", `${provider.name} 에서 허용되지 않은 path 입니다.`);
  }

  if (rawQuery) {
    const params = new URLSearchParams(rawQuery);
    for (const key of params.keys()) {
      if (FORBIDDEN_QUERY_KEYS.has(key.toLowerCase())) {
        throw new SsrfError("path_not_allowed", `query 의 '${key}' 파라미터는 라우터가 직접 관리합니다.`);
      }
    }
  }

  return rawQuery ? `${pathname}?${rawQuery}` : pathname;
}

/** provider + path 로 최종 아웃바운드 URL 을 만든다. 마지막에 다시 한 번 검사한다. */
export function buildProviderUrl(providerId: ProviderId, path: string): URL {
  const provider = getProvider(providerId);
  if (!provider) {
    throw new SsrfError("host_not_allowlisted", "지원하지 않는 provider 입니다.");
  }
  const normalized = assertProviderPath(providerId, path);
  const queryIndex = normalized.indexOf("?");
  const pathname = queryIndex === -1 ? normalized : normalized.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : normalized.slice(queryIndex + 1);

  const url = new URL(provider.baseUrl);
  url.pathname = pathname;
  url.search = query;
  return assertSafeOutboundUrl(url.toString());
}

/**
 * 사용자가 직접 넣은 커스텀 엔드포인트 baseUrl 검증.
 * 프리셋 화이트리스트 대신 "https + 공인 호스트 + 금지 문자 없음" 을 요구한다.
 */
export function assertCustomBaseUrl(raw: string): URL {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new SsrfError("invalid_url", "커스텀 엔드포인트 주소가 필요합니다.");
  }
  const url = assertSafeOutboundUrl(raw.trim(), { allowAnyHost: true });
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new SsrfError("invalid_url", "기본 주소에는 쿼리·프래그먼트를 넣을 수 없습니다.");
  }
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "");
  }
  return url;
}

/** 커스텀 호출 경로. 단일 `/` 시작, 상위 이동·이중 슬래시·스킴 금지. */
export function assertGenericPath(path: string): string {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) {
    throw new SsrfError("path_not_allowed", "path 가 비었거나 너무 깁니다.");
  }
  if (/[\u0000-\u001f\u007f\s\\]/.test(path)) {
    throw new SsrfError("path_not_allowed", "path 에 허용되지 않는 문자가 있습니다.");
  }
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new SsrfError("path_not_allowed", "path 는 단일 '/' 로 시작해야 합니다.");
  }
  if (/^\/[a-z][a-z0-9+.-]*:/i.test(path)) {
    throw new SsrfError("path_not_allowed", "path 에 스킴을 넣을 수 없습니다.");
  }
  const decoded = safeDecode(path);
  if (decoded.includes("..") || decoded.includes("%2f") || decoded.includes("%2e")) {
    throw new SsrfError("path_not_allowed", "경로에 상위 이동 문자열이 있습니다.");
  }
  if (path.includes("//")) {
    throw new SsrfError("path_not_allowed", "경로에 이중 슬래시가 있습니다.");
  }
  return path;
}

/** 커스텀 baseUrl + path 로 최종 URL 을 만든다. 마지막에 다시 한 번 검사한다. */
export function buildCustomUrl(baseUrl: string, path: string): URL {
  const base = assertCustomBaseUrl(baseUrl);
  const normalized = assertGenericPath(path);
  const queryIndex = normalized.indexOf("?");
  const pathname = queryIndex === -1 ? normalized : normalized.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : normalized.slice(queryIndex + 1);

  const combinedPath = `${base.pathname === "/" ? "" : base.pathname}${pathname}`;
  const url = new URL(base.origin);
  url.pathname = combinedPath;
  url.search = query;
  return assertSafeOutboundUrl(url.toString(), { allowAnyHost: true });
}

/**
 * DNS 재바인딩 방어. 실제 접속 직전에 해석된 IP 가 공인이어야 한다.
 * transport 계층에서 호출하며, 테스트에서는 resolver 를 주입한다.
 */
export async function assertPublicResolution(
  hostname: string,
  resolver: (host: string) => Promise<Array<{ address: string }>> = (host) =>
    lookup(host, { all: true, verbatim: true }),
): Promise<void> {
  if (isIP(hostname) !== 0) {
    if (isPrivateIp(hostname)) {
      throw new SsrfError("private_address", "사설 IP 로는 나갈 수 없습니다.");
    }
    return;
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await resolver(hostname);
  } catch {
    throw new SsrfError("host_not_allowlisted", "호스트를 확인할 수 없습니다.");
  }
  if (addresses.length === 0) {
    throw new SsrfError("host_not_allowlisted", "호스트 주소가 없습니다.");
  }
  for (const entry of addresses) {
    if (isPrivateIp(entry.address)) {
      throw new SsrfError("private_address", "호스트가 사설 IP 로 해석됩니다.");
    }
  }
}

export function assertMethodAllowed(method: string): "GET" | "POST" {
  const upper = method.toUpperCase();
  if (upper !== "GET" && upper !== "POST") {
    throw new SsrfError("method_not_allowed", "GET·POST 외 메서드는 허용되지 않습니다.");
  }
  return upper;
}
