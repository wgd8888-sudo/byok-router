import { logoutAllMessage, idpReasonHint } from "@/src/lib/logout-all-message";
import { describe, expect, it } from "vitest";

const ISO = "2026-12-08T01:34:21.000Z";

describe("logoutAllMessage", () => {
  it("IDP 세션까지 끊었으면 그렇게 말한다", () => {
    const text = logoutAllMessage({ scope: "user", sessionsRevoked: true, idpRevoked: true, revokedBeforeIso: ISO });
    expect(text).toContain("이 라우터와 연결된 모든 기기의 로그인 세션까지 종료했습니다");
    expect(text).toContain("2026-12-08 01:34:21 UTC");
    expect(text).not.toContain("끊지 못했습니다");
  });

  it("IDP 를 끊지 못했으면 라우터 세션만 종료했다고 정확히 말한다", () => {
    const text = logoutAllMessage({
      scope: "user",
      sessionsRevoked: true,
      idpRevoked: false,
      idpReason: "not_configured",
      revokedBeforeIso: ISO,
    });
    expect(text).toContain("이 라우터 세션을 모두 종료했습니다");
    expect(text).not.toContain("로그인 세션까지 종료");
    expect(text).toContain("Firebase 관리 자격증명이 없어");
  });

  it("IDP 오류일 때는 다시 시도·기기 로그아웃을 안내한다", () => {
    const text = logoutAllMessage({ scope: "user", idpRevoked: false, idpReason: "idp_error" });
    expect(text).toContain("Firebase 로그인 세션은 지금 끊지 못했습니다");
    expect(text).not.toContain("기준 ");
  });

  it("관리자 세션은 서버 안내(note)를 그대로 쓴다", () => {
    const note = "관리자 세션은 서버에 저장되지 않는 12시간 토큰이라 다른 기기의 세션을 폐기할 수 없습니다.";
    expect(logoutAllMessage({ scope: "admin", sessionsRevoked: false, idpReason: "admin_session", note })).toBe(note);
    expect(logoutAllMessage(null)).toBe("이 브라우저의 세션 쿠키를 지웠습니다.");
  });

  it("이유 문구는 아는 값에만 붙는다", () => {
    expect(idpReasonHint("idp_error")).toContain("지금 끊지 못했습니다");
    expect(idpReasonHint(undefined)).toBeNull();
    expect(idpReasonHint("weird")).toBeNull();
  });
});
