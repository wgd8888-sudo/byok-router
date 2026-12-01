import { describe, expect, it } from "vitest";
import { resolveShareSlotIds, summarizeShareScope, toggleSelected } from "./share-scope";

describe("share slot scope", () => {
  it("'모든 키'는 all 을 그대로 보낸다", () => {
    expect(resolveShareSlotIds("all", ["slot_a"], ["slot_a", "slot_b"])).toBe("all");
    expect(resolveShareSlotIds("all", [], [])).toBe("all");
  });

  it("고른 슬롯만, 내 슬롯 조건으로 걸러 순서를 지킨다", () => {
    expect(
      resolveShareSlotIds("selected", ["slot_b", "slot_not_mine", "slot_a", "slot_b"], ["slot_a", "slot_b"]),
    ).toEqual(["slot_b", "slot_a"]);
  });

  it("아무것도 고르지 않았으면 요청 값이 없다(null)", () => {
    expect(resolveShareSlotIds("selected", [], ["slot_a"])).toBeNull();
    expect(resolveShareSlotIds("selected", ["slot_not_mine"], ["slot_a"])).toBeNull();
  });

  it("목록용 설명은 개수·전체를 구분한다", () => {
    expect(summarizeShareScope("all")).toBe("모든 키");
    expect(summarizeShareScope(0)).toBe("키 없음");
    expect(summarizeShareScope(1)).toBe("키 1개");
    expect(summarizeShareScope(3)).toBe("키 3개");
    expect(summarizeShareScope(["slot_a"])).toBe("키 1개");
    expect(summarizeShareScope(["slot_a", "slot_b"])).toBe("키 2개");
    expect(summarizeShareScope(null)).toBe("모든 키");
  });

  it("체크는 중복 없이 켜고 끈다", () => {
    expect(toggleSelected([], "slot_a", true)).toEqual(["slot_a"]);
    expect(toggleSelected(["slot_a"], "slot_a", true)).toEqual(["slot_a"]);
    expect(toggleSelected(["slot_a", "slot_b"], "slot_a", false)).toEqual(["slot_b"]);
  });
});
