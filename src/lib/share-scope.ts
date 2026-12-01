/**
 * 공유 범위(슬롯) 선택 — 화면과 API 사이의 작은 규칙 모음.
 *
 * API 는 `slotIds: string[] | "all"` 을 받는다. 화면에서 "모든 키"와 "키 선택"을
 * 오가며 고른 값이 그대로 나가지 않도록, 존재하는 내 슬롯만 남기고 중복을 없앤다.
 */

export type ShareScopeMode = "all" | "selected";

/** 고른 범위를 API 본문 값으로 바꾼다. 키를 하나도 고르지 않았으면 null(요청 보내지 않음). */
export function resolveShareSlotIds(
  mode: ShareScopeMode,
  selected: readonly string[],
  available: readonly string[],
): string[] | "all" | null {
  if (mode === "all") return "all";
  const owned = new Set(available);
  const seen = new Set<string>();
  const picked: string[] = [];
  for (const id of selected) {
    if (!owned.has(id) || seen.has(id)) continue;
    seen.add(id);
    picked.push(id);
  }
  return picked.length > 0 ? picked : null;
}

/** 목록에 보여 줄 짧은 설명. API 목록은 슬롯 개수(number)를, 생성 응답은 배열/"all" 을 준다. */
export function summarizeShareScope(slotIds: string[] | "all" | number | null | undefined): string {
  if (slotIds === "all" || slotIds === undefined || slotIds === null) return "모든 키";
  if (typeof slotIds === "number") {
    return slotIds <= 0 ? "키 없음" : slotIds === 1 ? "키 1개" : `키 ${slotIds}개`;
  }
  return slotIds.length === 1 ? "키 1개" : `키 ${slotIds.length}개`;
}

/** "키 선택" 모드에서 하나를 켜고 끈다. */
export function toggleSelected(selected: readonly string[], id: string, on: boolean): string[] {
  if (on) return selected.includes(id) ? [...selected] : [...selected, id];
  return selected.filter((value) => value !== id);
}
