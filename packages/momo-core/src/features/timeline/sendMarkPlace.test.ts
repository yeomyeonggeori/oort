import { describe, expect, it } from "vitest";
import {
  lastLineCenterFromBottom,
  SEND_ACTIONS_ROOM,
  SEND_HIT_GAP,
  SEND_MARK_PLACE,
  sendActionsPlacement,
} from "./sendMarkPlace";

// 보내기 시안 3판의 간격 표(#7051): 웹 · 폰이 이 값 하나를 읽는다.
describe("보내기 표시의 자리 — 말풍선 옆 16 · 마지막 글줄 가운데", () => {
  it("말풍선 ↔ 첫 아이콘 16 · 아이콘 사이 28 · 누르는 자리 44(넓은 웹 창 24) · 말풍선 ↔ 누르는 자리 2 · 옆에 드는 자리 90", () => {
    expect(SEND_MARK_PLACE).toEqual({ icon: 16, fromBubble: 16, iconGap: 28, hit: 44, hitWide: 24 });
    expect(SEND_HIT_GAP).toBe(2);
    expect(SEND_ACTIONS_ROOM).toBe(90);
    // 아이콘 가운데끼리 44 = 누르는 자리 한 변(맞닿음).
    expect(SEND_MARK_PLACE.icon + SEND_MARK_PLACE.iconGap).toBe(SEND_MARK_PLACE.hit);
  });

  it("넘김선: 안 여백 12에서 옆자리 76이면 옆(밀림 14), 75.9면 아래", () => {
    expect(sendActionsPlacement(76, 12)).toEqual({ below: false, shift: 14 });
    expect(sendActionsPlacement(75.9, 12).below).toBe(true);
    expect(sendActionsPlacement(90, 12)).toEqual({ below: false, shift: 0 });
    expect(sendActionsPlacement(120, 12)).toEqual({ below: false, shift: 0 });
  });

  it("마지막 글줄 가운데: 안 여백 + 줄 높이의 절반, 큰 글씨에서는 배율만큼(1 아래로는 줄지 않음)", () => {
    expect(lastLineCenterFromBottom(8, 22, 1)).toBe(19);
    expect(lastLineCenterFromBottom(8, 22, 1.5)).toBe(24.5);
    expect(lastLineCenterFromBottom(8, 22, 0.8)).toBe(19);
  });
});
