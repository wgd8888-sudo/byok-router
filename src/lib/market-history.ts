/**
 * 마켓 호출 이력의 공용 타입·한도·정규화 규칙.
 *
 * 서버(`market.ts`)와 `/market` 화면의 기록 패널이 함께 쓰므로 Node 전용 모듈을 import 하지 않는다.
 * 이력에는 **호출 본문·쿼리·API 키·비밀값을 저장하지 않는다** — 대상 목록·경로·응답 상태·집계만 남긴다.
 */

/** 한 호출자에게 남기는 최대 기록 수. */
export const MARKET_CALL_HISTORY_LIMIT = 25;
/** 조회 API 의 기본 개수. */
export const MARKET_CALL_HISTORY_DEFAULT_VIEW = 10;
/** 조회 API 의 최대 개수(한 번에 너무 많이 읽지 않도록). */
export const MARKET_CALL_HISTORY_MAX_VIEW = 50;
/** 저장하는 경로의 최대 길이. */
export const MARKET_CALL_HISTORY_PATH_MAX = 120;

export type MarketCallMethod = "GET" | "POST";

export interface MarketCallHistoryEntry {
  listingId: string;
  listingName: string;
  method: MarketCallMethod;
  /** 사용자가 입력한 호출 경로. 쿼리·본문은 저장하지 않는다. */
  path: string;
  /** 대상 API 의 응답 상태. 네트워크·시간초과 실패는 0. */
  status: number;
  /** 이 호출이 무료 한도 안이었는지. */
  usedFree: boolean;
  creditsCharged: number;
  calledAt: number;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/** 조회 개수 쿼리(`?limit=`)를 1~50 으로 정규화한다. 빈 값·숫자가 아닌 값은 기본값. */
export function clampCallHistoryView(value: unknown): number {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return MARKET_CALL_HISTORY_DEFAULT_VIEW;
  }
  return clampInt(value, 1, MARKET_CALL_HISTORY_MAX_VIEW, MARKET_CALL_HISTORY_DEFAULT_VIEW);
}

/** 저장 전에 길이·범위를 다듬는다(비밀값이 들어올 자리 자체를 두지 않는다). */
export function normalizeCallHistoryEntry(entry: MarketCallHistoryEntry): MarketCallHistoryEntry {
  const listingId = typeof entry.listingId === "string" ? entry.listingId.slice(0, 64) : "";
  const listingName = typeof entry.listingName === "string" ? entry.listingName.slice(0, 60) : "";
  const path = (typeof entry.path === "string" ? entry.path : "")
    // 제어문자는 저장·표시 모두에서 문제가 된다.
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .slice(0, MARKET_CALL_HISTORY_PATH_MAX);
  const status = clampInt(entry.status, 0, 599, 0);
  return {
    listingId,
    listingName,
    method: entry.method === "POST" ? "POST" : "GET",
    path,
    status,
    usedFree: entry.usedFree === true,
    creditsCharged: clampInt(entry.creditsCharged, 0, 1_000_000, 0),
    calledAt: clampInt(entry.calledAt, 0, Number.MAX_SAFE_INTEGER, 0),
  };
}

/** 저장소에서 읽은 값이 우리가 쓴 기록 형태인지 확인한다(손상된 문서 방어). */
export function isCallHistoryEntry(value: unknown): value is MarketCallHistoryEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.listingId === "string" &&
    typeof entry.listingName === "string" &&
    (entry.method === "GET" || entry.method === "POST") &&
    typeof entry.path === "string" &&
    typeof entry.status === "number" &&
    typeof entry.usedFree === "boolean" &&
    typeof entry.creditsCharged === "number" &&
    typeof entry.calledAt === "number"
  );
}
