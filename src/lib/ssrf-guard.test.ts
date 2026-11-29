import { describe, expect, it } from "vitest";
import {
  SsrfError,
  assertMethodAllowed,
  assertProviderPath,
  assertPublicResolution,
  assertSafeOutboundUrl,
  buildProviderUrl,
  isBlockedHostname,
  isPrivateIp,
} from "@/src/lib/ssrf-guard";

describe("private address detection", () => {
  it.each([
    "10.0.0.1",
    "127.0.0.1",
    "172.16.5.4",
    "192.168.0.10",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
  ])("blocks private IPv4 %s", (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "104.18.1.1", "1.1.1.1"])("allows public IPv4 %s", (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });

  it("blocks private and mapped IPv6", () => {
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("fd00::1")).toBe(true);
    expect(isPrivateIp("fe80::1")).toBe(true);
    expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIp("2606:4700:4700::1111")).toBe(false);
  });

  it("blocks localhost style names", () => {
    expect(isBlockedHostname("localhost")).toBe(true);
    expect(isBlockedHostname("metadata.google.internal")).toBe(true);
    expect(isBlockedHostname("printer.local")).toBe(true);
    expect(isBlockedHostname("api.openai.com")).toBe(false);
  });
});

describe("outbound URL guard", () => {
  it("allows only official provider hosts over https", () => {
    expect(assertSafeOutboundUrl("https://api.openai.com/v1/models").host).toBe("api.openai.com");
    expect(assertSafeOutboundUrl("https://generativelanguage.googleapis.com/v1beta/models").host).toBe(
      "generativelanguage.googleapis.com",
    );
  });

  it("rejects unknown hosts", () => {
    expect(() => assertSafeOutboundUrl("https://evil.example.com/v1")).toThrowError(SsrfError);
    expect(() => assertSafeOutboundUrl("https://api.openai.com.evil.example/v1")).toThrowError(
      /공식 엔드포인트/,
    );
  });

  it("rejects plain http, odd ports and embedded credentials", () => {
    expect(() => assertSafeOutboundUrl("http://api.openai.com/v1")).toThrowError(/https/);
    expect(() => assertSafeOutboundUrl("https://api.openai.com:8443/v1")).toThrowError(/포트/);
    expect(() => assertSafeOutboundUrl("https://user:pass@api.openai.com/v1")).toThrowError(/인증정보/);
  });

  it("rejects private IP literals even if allowlisted", () => {
    const allowed = new Set(["127.0.0.1", "169.254.169.254"]);
    expect(() => assertSafeOutboundUrl("https://127.0.0.1/v1", { allowedHosts: allowed })).toThrowError(
      /사설망/,
    );
    expect(() =>
      assertSafeOutboundUrl("https://169.254.169.254/latest/meta-data", { allowedHosts: allowed }),
    ).toThrowError(/사설망/);
  });

  it("rejects control characters and backslash tricks", () => {
    expect(() => assertSafeOutboundUrl("https://api.openai.com/v1\\@evil.com")).toThrowError(
      /허용되지 않는 문자/,
    );
    expect(() => assertSafeOutboundUrl("https://api.openai.com/v1\nHost: evil")).toThrowError(SsrfError);
  });

  it("rejects traversal in the URL path", () => {
    expect(() => assertSafeOutboundUrl("https://api.openai.com/v1/../admin")).toThrowError(/상위 이동/);
  });
});

describe("provider path allowlist", () => {
  it("accepts official paths", () => {
    expect(assertProviderPath("openai", "/v1/chat/completions")).toBe("/v1/chat/completions");
    expect(assertProviderPath("google", "/v1beta/models/gemini-2.0-flash:generateContent")).toContain(
      "generateContent",
    );
  });

  it("rejects traversal, absolute URLs and encoded dots", () => {
    expect(() => assertProviderPath("openai", "/v1/chat/completions/../../admin")).toThrowError(/상위 이동/);
    expect(() => assertProviderPath("openai", "//evil.com/v1")).toThrowError(/단일/);
    expect(() => assertProviderPath("openai", "/v1/%2e%2e/admin")).toThrowError(/상위 이동/);
    expect(() => assertProviderPath("openai", "https://evil.com/v1/models")).toThrowError(/단일/);
  });

  it("rejects paths outside the provider's list", () => {
    expect(() => assertProviderPath("openai", "/v1/files")).toThrowError(/허용되지 않은 path/);
    expect(() => assertProviderPath("anthropic", "/v1/chat/completions")).toThrowError(/허용되지 않은 path/);
  });

  it("blocks caller-controlled auth query params", () => {
    expect(() => assertProviderPath("google", "/v1beta/models?key=attacker")).toThrowError(/직접 관리/);
    expect(() => assertProviderPath("google", "/v1beta/models?redirect=https://evil.com")).toThrowError(
      /직접 관리/,
    );
  });

  it("builds the final URL from the provider base, never from caller input", () => {
    const url = buildProviderUrl("anthropic", "/v1/messages");
    expect(url.host).toBe("api.anthropic.com");
    expect(url.pathname).toBe("/v1/messages");
    expect(() => buildProviderUrl("openai", "//evil.com")).toThrowError(SsrfError);
  });

  it("allows only GET and POST", () => {
    expect(assertMethodAllowed("post")).toBe("POST");
    expect(assertMethodAllowed("GET")).toBe("GET");
    expect(() => assertMethodAllowed("DELETE")).toThrowError(/GET·POST/);
  });
});

describe("DNS rebinding guard", () => {
  it("rejects hostnames resolving to private addresses", async () => {
    await expect(assertPublicResolution("api.openai.com", async () => [{ address: "10.0.0.5" }])).rejects.toThrow(
      /사설 IP/,
    );
  });

  it("accepts public resolution", async () => {
    await expect(
      assertPublicResolution("api.openai.com", async () => [{ address: "104.18.1.1" }]),
    ).resolves.toBeUndefined();
  });

  it("rejects private IP literals without DNS", async () => {
    await expect(assertPublicResolution("127.0.0.1", async () => [{ address: "1.1.1.1" }])).rejects.toThrow(
      /사설 IP/,
    );
  });
});
