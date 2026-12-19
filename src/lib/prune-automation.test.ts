import { describe, expect, it } from "vitest";
import { auditActorLabel, isAuditActorLabel } from "./audit";
import {
  STATS_PRUNE_AUTOMATION_ACTOR,
  STATS_PRUNE_AUTOMATION_NOTE,
  STATS_PRUNE_TOKEN_ENV,
  STATS_PRUNE_TOKEN_HEADER,
  STATS_PRUNE_TOKEN_MIN_LENGTH,
  configuredPruneToken,
  extractPruneToken,
  pruneAutomationConfigured,
  verifyPruneToken,
} from "./prune-automation";

const TOKEN = "smoke-prune-token-0123456789abcdef"; // 35자

function req(headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/v1/proxy/stats/prune", { method: "POST", headers });
}

function envWith(value?: string): NodeJS.ProcessEnv {
  return value === undefined ? { NODE_ENV: "test" } : { NODE_ENV: "test", [STATS_PRUNE_TOKEN_ENV]: value };
}

describe("prune-automation — 자동 정리 토큰(v0.2.19)", () => {
  it("환경변수가 없거나 짧으면 비활성화한다", () => {
    expect(configuredPruneToken(envWith())).toBeNull();
    expect(pruneAutomationConfigured(envWith())).toBe(false);
    expect(configuredPruneToken(envWith(""))).toBeNull();
    expect(configuredPruneToken(envWith("   "))).toBeNull();
    expect(configuredPruneToken(envWith("x".repeat(STATS_PRUNE_TOKEN_MIN_LENGTH - 1)))).toBeNull();
    expect(pruneAutomationConfigured(envWith("x".repeat(STATS_PRUNE_TOKEN_MIN_LENGTH - 1)))).toBe(false);
    expect(pruneAutomationConfigured(envWith("x".repeat(STATS_PRUNE_TOKEN_MIN_LENGTH)))).toBe(true);
  });

  it("앞뒤 공백을 정리하고 24자 이상이면 설정으로 본다", () => {
    expect(configuredPruneToken(envWith(`  ${TOKEN}  `))).toBe(TOKEN);
    expect(pruneAutomationConfigured(envWith(`  ${TOKEN}  `))).toBe(true);
  });

  it("비활성화면 토큰을 보내도 ok 가 아니다(reason disabled)", () => {
    const verdict = verifyPruneToken(req({ authorization: `Bearer ${TOKEN}` }), envWith());
    expect(verdict).toEqual({ ok: false, configured: false, supplied: true, reason: "disabled" });
  });

  it("설정됐는데 토큰이 없으면 reason missing", () => {
    const verdict = verifyPruneToken(req(), envWith(TOKEN));
    expect(verdict).toEqual({ ok: false, configured: true, supplied: false, reason: "missing" });
    // 무관한 Authorization(Basic 등)은 supplied 로만 보고 토큰 후보가 없으면 invalid.
    const basic = verifyPruneToken(req({ authorization: "Basic abc" }), envWith(TOKEN));
    expect(basic).toEqual({ ok: false, configured: true, supplied: true, reason: "invalid" });
  });

  it("Authorization: Bearer 로 맞는 토큰을 받는다(대소문자 무시)", () => {
    expect(verifyPruneToken(req({ authorization: `Bearer ${TOKEN}` }), envWith(TOKEN))).toMatchObject({
      ok: true,
      configured: true,
      supplied: true,
      reason: "ok",
    });
    expect(verifyPruneToken(req({ authorization: `bearer   ${TOKEN}  ` }), envWith(TOKEN)).ok).toBe(true);
  });

  it("x-byok-prune-token 대체 헤더로도 받는다", () => {
    expect(verifyPruneToken(req({ [STATS_PRUNE_TOKEN_HEADER]: TOKEN }), envWith(TOKEN)).ok).toBe(true);
  });

  it("틀린 토큰은 길이가 같든 다르든 invalid (throw 없음)", () => {
    const wrongSameLength = "t".repeat(TOKEN.length);
    expect(verifyPruneToken(req({ authorization: `Bearer ${wrongSameLength}` }), envWith(TOKEN))).toEqual({
      ok: false,
      configured: true,
      supplied: true,
      reason: "invalid",
    });
    expect(verifyPruneToken(req({ authorization: "Bearer short" }), envWith(TOKEN))).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(verifyPruneToken(req({ [STATS_PRUNE_TOKEN_HEADER]: `${TOKEN}x` }), envWith(TOKEN)).ok).toBe(false);
  });

  it("후보를 함께 보내면 맞는 쪽이 하나라도 있으면 통과한다", () => {
    const both = req({ authorization: `Bearer wrong-but-long-enough-000000`, [STATS_PRUNE_TOKEN_HEADER]: TOKEN });
    expect(verifyPruneToken(both, envWith(TOKEN)).ok).toBe(true);
  });

  it("토큰 원문은 검증 결과·추출 결과에 담지 않는다", () => {
    const verdict = verifyPruneToken(req({ authorization: `Bearer ${TOKEN}` }), envWith(TOKEN));
    expect(JSON.stringify(verdict)).not.toContain(TOKEN);
    const extracted = extractPruneToken(req({ [STATS_PRUNE_TOKEN_HEADER]: TOKEN }));
    expect(extracted.supplied).toBe(true);
    expect(extracted.candidates).toContain(TOKEN); // 내부 비교용으로만 꺼낸다.
    // 헤더가 전혀 없으면 후보 0 · supplied false.
    expect(extractPruneToken(req())).toEqual({ supplied: false, candidates: [] });
  });

  it("감사 라벨은 유효한 테넌트 라벨이고 관리자 라벨과 다르다", () => {
    expect(isAuditActorLabel(STATS_PRUNE_AUTOMATION_ACTOR)).toBe(true);
    expect(STATS_PRUNE_AUTOMATION_ACTOR).not.toBe(auditActorLabel("admin"));
    expect(STATS_PRUNE_AUTOMATION_ACTOR).not.toContain("automation");
    expect(STATS_PRUNE_AUTOMATION_NOTE).toContain(STATS_PRUNE_TOKEN_ENV);
    expect(STATS_PRUNE_AUTOMATION_NOTE).toContain("Bearer");
    expect(STATS_PRUNE_AUTOMATION_NOTE).toContain(STATS_PRUNE_TOKEN_HEADER);
  });
});
