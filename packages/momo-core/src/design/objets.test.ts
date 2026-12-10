import { describe, expect, it } from "vitest";
import { OBJET_NAMES, OBJET_SIDE_PX, OBJET_TABLE, objetHasArt, type ObjetName } from "./objets";

// =============================================================================
// 오브제 이름표 (#6726).
//
// - 이름은 영어 낱말, 소문자와 붙임표뿐이다(대문자 · 밑줄 · 숫자 · 앞뒤 붙임표가 들어오면 빨강).
// - 온보딩 시안(O1 ~ O6 · P1a · P2 · P3)이 부르는 이름이 모두 표에 있다(하나를 지우면 빨강).
// - 크기 단은 세 개이고, 큰 > 중간 > 작은이다.
// - 표에 없는 이름은 타입 오류다(아래 `@ts-expect-error`가 쓸모없어지면 타입 검사가 빨강).
// =============================================================================

/** 시안의 장면이 부르는 이름(장면 표는 PR 본문). */
const SCENE_NAMES: readonly ObjetName[] = [
  "orbit",
  "palette",
  "puzzle",
  "terminal-window",
  "plug",
  "hand",
  "bell",
  "mic",
  "screen",
  "box",
  "laptop",
  "flag",
  "envelope",
  "satellite",
  "phone",
];

describe("오브제 이름표", () => {
  it("이름은 소문자 영어 낱말과 붙임표뿐이다", () => {
    expect(OBJET_NAMES.length).toBeGreaterThan(0);
    for (const name of OBJET_NAMES) {
      expect(name, name).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
    }
  });

  it("이름이 겹치지 않고, 이름 목록이 표의 열쇠 그대로다", () => {
    expect(new Set(OBJET_NAMES).size).toBe(OBJET_NAMES.length);
    expect([...OBJET_NAMES].sort()).toEqual(Object.keys(OBJET_TABLE).sort());
  });

  it("시안이 부르는 이름이 모두 표에 있다", () => {
    const missing = SCENE_NAMES.filter((name) => !OBJET_NAMES.includes(name));
    expect(missing).toEqual([]);
  });

  it("그림이 있는지는 표의 값 그대로다", () => {
    for (const name of OBJET_NAMES) {
      expect(objetHasArt(name), name).toBe(OBJET_TABLE[name]);
    }
  });

  it("크기 단은 큰 96 · 중간 56 · 작은 32 이다", () => {
    expect(OBJET_SIDE_PX).toEqual({ large: 96, medium: 56, small: 32 });
    expect(OBJET_SIDE_PX.large).toBeGreaterThan(OBJET_SIDE_PX.medium);
    expect(OBJET_SIDE_PX.medium).toBeGreaterThan(OBJET_SIDE_PX.small);
  });

  it("표에 없는 이름은 타입 오류다", () => {
    // @ts-expect-error 표에 없는 이름은 ObjetName 이 아니다.
    const unknown: ObjetName = "not-an-objet";
    // @ts-expect-error 대문자는 표의 이름이 아니다.
    const upper: ObjetName = "Orbit";
    expect(OBJET_NAMES).not.toContain(unknown);
    expect(OBJET_NAMES).not.toContain(upper);
  });
});
