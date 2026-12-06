import { describe, expect, it } from "vitest";
import { createSlotEraseGeneration, slotOfAccountKey } from "./slotEraseGeneration";

describe("칸별 지움 세대 공용 모듈 (#6422)", () => {
  it("한 칸의 세대를 올려도 다른 칸은 그대로이고, 올리기 전 세대는 stale로 판정된다", () => {
    const gen = createSlotEraseGeneration();
    const s1 = gen.current(1);
    const s2 = gen.current(2);
    expect(s1).toBe(0);
    expect(s2).toBe(0);

    // 칸 2만 지움 세대 증가
    expect(gen.bump(2)).toBe(1);
    // 음성 대조: 칸 2에서 지우기 전에 잡은 세대는 더 이상 현재가 아니다
    expect(gen.isCurrent(2, s2)).toBe(false);
    // 양성 대조: 칸 1의 세대는 변하지 않았고, 칸 2의 새 세대는 현재다
    expect(gen.isCurrent(1, s1)).toBe(true);
    expect(gen.isCurrent(2, gen.current(2))).toBe(true);

    // reset 뒤에는 초기 상태(0)로 돌아온다
    gen.reset();
    expect(gen.current(2)).toBe(0);
    expect(gen.isCurrent(2, 0)).toBe(true);
  });

  it("서로 다른 인스턴스의 세대는 독립적으로 센다", () => {
    const a = createSlotEraseGeneration();
    const b = createSlotEraseGeneration();
    a.bump(3);
    expect(a.current(3)).toBe(1);
    expect(b.current(3)).toBe(0);
  });

  it("slotOfAccountKey는 계정 열쇠에서 칸 번호를 꺼내고, 잘못된 형식은 1로 물러난다", () => {
    expect(slotOfAccountKey("1:gen-a")).toBe(1);
    expect(slotOfAccountKey("2:gen-b")).toBe(2);
    expect(slotOfAccountKey("9:-")).toBe(9);
    expect(slotOfAccountKey("4")).toBe(4);
    expect(slotOfAccountKey("0:bad")).toBe(1);
    expect(slotOfAccountKey("-2:bad")).toBe(1);
    expect(slotOfAccountKey("abc:bad")).toBe(1);
    expect(slotOfAccountKey("")).toBe(1);
  });
});
