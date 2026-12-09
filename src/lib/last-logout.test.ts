import { describe, expect, it } from "vitest";
import { formatKstDateTime, lastLogoutIdpDetail, lastLogoutStatusText, type LastLogoutAllLike } from "./last-logout";

const base: LastLogoutAllLike = {
  revokedAt: "2026-12-09T10:12:30.000Z",
  revokedBefore: 1_796_824_350,
  version: 2,
  idpRecorded: true,
  idpRevoked: false,
  idpReason: "not_configured",
  idpCode: null,
  idpStatus: null,
};

describe("KST 시각 표기", () => {
  it("UTC ISO 를 한국 시간(UTC+9) YYYY-MM-DD HH:mm 로 바꾼다", () => {
    expect(formatKstDateTime("2026-12-09T10:12:30.000Z")).toBe("2026-12-09 19:12");
    // 자정을 넘기는 경우 날짜도 함께 넘어간다.
    expect(formatKstDateTime("2026-12-09T15:30:00.000Z")).toBe("2026-12-10 00:30");
  });

  it("값이 없거나 해석할 수 없으면 null", () => {
    expect(formatKstDateTime(null)).toBeNull();
    expect(formatKstDateTime(undefined)).toBeNull();
    expect(formatKstDateTime("")).toBeNull();
    expect(formatKstDateTime("not-a-date")).toBeNull();
  });
});

describe("마지막 전체 로그아웃 문구", () => {
  it("기록이 없으면 문구도 없다", () => {
    expect(lastLogoutStatusText(null)).toBeNull();
    expect(lastLogoutStatusText(undefined)).toBeNull();
  });

  it("IDP 까지 끊겼으면 그렇게 말한다", () => {
    const text = lastLogoutStatusText({ ...base, idpRevoked: true, idpReason: "revoked", idpStatus: 200 });
    expect(text).toBe("마지막 전체 로그아웃: 2026-12-09 19:12 KST · Firebase 로그인 세션까지 끊김");
  });

  it("자격증명이 없어 라우터만 끝났으면 이유를 밝힌다", () => {
    expect(lastLogoutStatusText(base)).toBe(
      "마지막 전체 로그아웃: 2026-12-09 19:12 KST · 라우터 세션만 종료(관리 자격증명 없음)",
    );
  });

  it("IDP 오류는 코드까지, 기록이 없으면 '기록 없음'으로 말한다", () => {
    expect(lastLogoutStatusText({ ...base, idpReason: "idp_error", idpCode: "PERMISSION_DENIED", idpStatus: 403 })).toBe(
      "마지막 전체 로그아웃: 2026-12-09 19:12 KST · 라우터 세션만 종료(IDP 일시 오류(PERMISSION_DENIED))",
    );
    expect(lastLogoutStatusText({ ...base, idpRecorded: false })).toBe(
      "마지막 전체 로그아웃: 2026-12-09 19:12 KST · 라우터 세션만 종료(IDP 결과 기록 없음)",
    );
  });

  it("모르는 이유는 군더더기 없이 '라우터 세션만 종료'로 둔다", () => {
    expect(lastLogoutStatusText({ ...base, idpReason: "something_else" })).toBe(
      "마지막 전체 로그아웃: 2026-12-09 19:12 KST · 라우터 세션만 종료",
    );
    expect(lastLogoutIdpDetail({ ...base, idpReason: null })).toBeNull();
    expect(lastLogoutIdpDetail({ ...base, idpRevoked: true })).toBeNull();
  });

  it("시각이 없으면 시각 없이 '기록이 있습니다'로 시작한다", () => {
    expect(lastLogoutStatusText({ ...base, revokedAt: null })).toBe(
      "마지막 전체 로그아웃 기록이 있습니다 · 라우터 세션만 종료(관리 자격증명 없음)",
    );
  });
});
