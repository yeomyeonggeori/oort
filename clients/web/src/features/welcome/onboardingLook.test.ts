import { describe, expect, it } from "vitest";
import { galleryTiles, schemeForThemePick } from "@momo/core/design/themeGallery";
import { THEME_IDS } from "@momo/core/design/themes";
import { FIRST_PARTY_NAME_KEY, LOOK_SCHEMES, lookThemeLabel, reelEdges, reelKeyTarget, revealScrollLeft } from "./onboardingLook";

describe("모양 장의 순수 규칙 (#6839)", () => {
  it("색 구성 카드는 자동 · 밝게 · 어둡게 차례이고 기본 테마 셋마다 이름 키가 있다", () => {
    expect(LOOK_SCHEMES.map((option) => option.value)).toEqual(["system", "light", "dark"]);
    expect(Object.keys(FIRST_PARTY_NAME_KEY).sort()).toEqual([...THEME_IDS].sort());
  });

  it("이름: 기본 셋은 사전의 이름, 카탈로그는 항목 라벨 그대로", () => {
    const names = { dawnsky: "Dawn Sky", graphite: "Graphite", noeul: "Sunset Band" } as const;
    expect(lookThemeLabel("graphite", "흑연", names)).toBe("Graphite");
    expect(lookThemeLabel("catalog:nord", "Nord", names)).toBe("Nord");
  });

  it("키보드: ← → (↑ ↓) · Home · End, 끝에서 돌아 나가지 않고 다른 키는 받지 않는다", () => {
    expect(reelKeyTarget("ArrowRight", 0, 5)).toBe(1);
    expect(reelKeyTarget("ArrowDown", 3, 5)).toBe(4);
    expect(reelKeyTarget("ArrowRight", 4, 5)).toBe(4);
    expect(reelKeyTarget("ArrowLeft", 0, 5)).toBe(0);
    expect(reelKeyTarget("ArrowUp", 2, 5)).toBe(1);
    expect(reelKeyTarget("Home", 3, 5)).toBe(0);
    expect(reelKeyTarget("End", 1, 5)).toBe(4);
    expect(reelKeyTarget("Enter", 1, 5)).toBeNull();
    expect(reelKeyTarget("a", 1, 5)).toBeNull();
    expect(reelKeyTarget("ArrowRight", 0, 0)).toBeNull();
    // 고른 것이 줄에 없으면(내 테마 등) 첫 칸부터.
    expect(reelKeyTarget("ArrowRight", -1, 5)).toBe(0);
    expect(reelKeyTarget("ArrowLeft", -1, 5)).toBe(0);
  });

  it("양 끝: 처음이면 앞 끝, 끝까지 넘기면 뒤 끝, 넘칠 것이 없으면 둘 다", () => {
    expect(reelEdges({ scrollLeft: 0, clientWidth: 300, scrollWidth: 1000 })).toEqual({ atStart: true, atEnd: false });
    expect(reelEdges({ scrollLeft: 350, clientWidth: 300, scrollWidth: 1000 })).toEqual({ atStart: false, atEnd: false });
    expect(reelEdges({ scrollLeft: 700, clientWidth: 300, scrollWidth: 1000 })).toEqual({ atStart: false, atEnd: true });
    expect(reelEdges({ scrollLeft: 0, clientWidth: 300, scrollWidth: 300 })).toEqual({ atStart: true, atEnd: true });
  });

  it("고른 타일 데려오기: 줄 밖이면 여백까지 옮기고, 이미 보이면 움직이지 않는다", () => {
    const view = { scrollLeft: 100, clientWidth: 300 };
    expect(revealScrollLeft(view, { start: 200, end: 300 }, 32)).toBeNull();
    expect(revealScrollLeft(view, { start: 600, end: 728 }, 32)).toBe(728 - 300 + 32);
    expect(revealScrollLeft(view, { start: 20, end: 148 }, 32)).toBe(0);
    expect(revealScrollLeft(view, { start: 110, end: 238 }, 32)).toBe(78);
  });

  it("설정의 목록 규칙에서는 줄에 선 테마가 모두 지금 색 구성을 가진다(규칙 1이 맞출 일이 없다)", () => {
    // 이 단정이 빨개지면 목록 규칙이 바뀐 것이다: 그때는 맞춤 안내(`noticeAdjusted`)가 화면에 서는 길이 생긴다.
    for (const scheme of ["system", "light", "dark"] as const) {
      for (const tile of galleryTiles(scheme)) {
        expect(schemeForThemePick(scheme, tile.ref).adjusted).toBeNull();
      }
    }
  });
});
