/**
 * 일별 통계 정리 **자동화 토큰** (백로그 #30 · v0.2.19).
 *
 * 왜 필요한가
 *  - v0.2.16 의 `POST /api/v1/proxy/stats/prune` 은 **관리자 세션(쿠키)** 이 있어야 돈다.
 *    외부 스케줄러(Vercel Cron·GitHub Actions·cron-job.org 등)는 그 쿠키를 안전하게 들고 다닐 수 없다.
 *  - 그래서 관리자 쿠키 대신 **전용 토큰** 하나로만 정리를 호출할 수 있는 길을 연다.
 *    토큰으로 할 수 있는 일은 정리 하나뿐이고(라우트가 prune 뿐), 지우는 범위도 기존 상한 그대로다.
 *
 * 안전 원칙
 *  - **기본 비활성화**: 환경변수 `BYOK_STATS_PRUNE_TOKEN` 이 없거나 너무 짧으면(24자 미만)
 *    토큰 경로는 아예 동작하지 않는다(요청은 종전처럼 세션 인증을 거친다).
 *  - **상수 시간 비교**: 두 값을 sha256 으로 해시한 뒤 timingSafeEqual 로 비교한다(길이 차이 누출 없음).
 *  - **노출 금지**: 토큰 원문은 응답·오류 메시지·감사 로그 어디에도 담지 않는다.
 *  - **감사 구분**: 토큰으로 실행한 정리는 `auditActorLabel("automation:stats-prune")` 라벨과
 *    "자동 토큰" 표시로 남겨, 관리자 수동 실행과 구분한다.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { auditActorLabel } from "./audit";

/** 자동 정리 토큰을 담는 환경변수 이름. */
export const STATS_PRUNE_TOKEN_ENV = "BYOK_STATS_PRUNE_TOKEN";
/** 토큰을 실어 보내는 대체 헤더(대소문자 구분 없음). */
export const STATS_PRUNE_TOKEN_HEADER = "x-byok-prune-token";
/** 이보다 짧은 값은 설정 오류로 보고 토큰 경로를 켜지 않는다. */
export const STATS_PRUNE_TOKEN_MIN_LENGTH = 24;

/** 감사 로그에서 자동 정리를 구분하는 테넌트 라벨(관리자 라벨과 다르다). */
export const STATS_PRUNE_AUTOMATION_ACTOR = auditActorLabel("automation:stats-prune");

export const STATS_PRUNE_AUTOMATION_NOTE =
  `환경변수 ${STATS_PRUNE_TOKEN_ENV}(${STATS_PRUNE_TOKEN_MIN_LENGTH}자 이상)을 설정하면 ` +
  `외부 스케줄러가 Authorization: Bearer <토큰> 또는 ${STATS_PRUNE_TOKEN_HEADER} 헤더로 ` +
  "POST /api/v1/proxy/stats/prune 을 호출할 수 있습니다. 값이 없으면 토큰 경로는 비활성화됩니다 " +
  "(관리자 세션 정리는 그대로).";

export interface PruneTokenVerdict {
  ok: boolean;
  /** 환경변수에 유효한 토큰이 설정되어 있는지. */
  configured: boolean;
  /** 요청이 토큰(Authorization·x-byok-prune-token)을 보냈는지. */
  supplied: boolean;
  reason: "ok" | "disabled" | "missing" | "invalid";
}

/** 환경변수의 자동 정리 토큰. 미설정·공백·너무 짧으면 null(비활성화). */
export function configuredPruneToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[STATS_PRUNE_TOKEN_ENV];
  if (typeof raw !== "string") return null;
  const token = raw.trim();
  if (token.length < STATS_PRUNE_TOKEN_MIN_LENGTH) return null;
  return token;
}

/** 자동 정리 토큰 경로가 살아 있는지(환경변수가 유효하게 설정됨). */
export function pruneAutomationConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return configuredPruneToken(env) !== null;
}

function sameToken(expected: string, supplied: string): boolean {
  const left = createHash("sha256").update(expected, "utf8").digest();
  const right = createHash("sha256").update(supplied, "utf8").digest();
  return timingSafeEqual(left, right);
}

/** 요청에서 토큰 후보를 꺼낸다. `Authorization: Bearer` 와 대체 헤더를 모두 받는다. */
export function extractPruneToken(request: Request): { supplied: boolean; candidates: string[] } {
  const candidates: string[] = [];
  const authorization = request.headers.get("authorization")?.trim();
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (match) {
      const token = match[1].trim();
      if (token) candidates.push(token);
    }
  }
  const headerToken = request.headers.get(STATS_PRUNE_TOKEN_HEADER)?.trim();
  if (headerToken) candidates.push(headerToken);
  const supplied = candidates.length > 0 || Boolean(authorization);
  return { supplied, candidates };
}

/** 정리 요청의 자동화 토큰을 검증한다. 토큰 원문은 결과에 담지 않는다. */
export function verifyPruneToken(request: Request, env: NodeJS.ProcessEnv = process.env): PruneTokenVerdict {
  const expected = configuredPruneToken(env);
  const { supplied, candidates } = extractPruneToken(request);
  if (!expected) return { ok: false, configured: false, supplied, reason: "disabled" };
  if (!supplied) return { ok: false, configured: true, supplied: false, reason: "missing" };
  const matched = candidates.some((candidate) => sameToken(expected, candidate));
  return matched
    ? { ok: true, configured: true, supplied: true, reason: "ok" }
    : { ok: false, configured: true, supplied: true, reason: "invalid" };
}
