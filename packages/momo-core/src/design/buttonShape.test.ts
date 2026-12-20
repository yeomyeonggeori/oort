import { describe, expect, it } from "vitest";
import {
  BUTTON_SHAPE_RADIUS,
  BUTTON_SHAPES,
  DEFAULT_BUTTON_SHAPE,
  buttonShapeRadius,
  normalizeButtonShape,
} from "./buttonShape";
import { CUSTOMIZE_MAP } from "./customizeMap";

describe("buttonShape (코어 정본 표)", () => {
  it("모양 셋은 알약 · 둥근 네모 · 각진 순서이고 기본값은 알약이다", () => {
    expect(BUTTON_SHAPES).toEqual(["pill", "rounded", "square"]);
    expect(DEFAULT_BUTTON_SHAPE).toBe("pill");
    expect(CUSTOMIZE_MAP.buttonShape.shape.options).toEqual(BUTTON_SHAPES);
  });

  it("셋 밖의 값은 알약으로 정규화한다", () => {
    for (const valid of BUTTON_SHAPES) {
      expect(normalizeButtonShape(valid)).toBe(valid);
    }
    for (const invalid of ["circle", "PILL", "", "rounded ", null, undefined, 0, 10, {}, []]) {
      expect(normalizeButtonShape(invalid)).toBe("pill");
    }
  });

  it("반경 표는 둥근 네모 10(작게 8) · 각진 4이고, 알약은 호출처의 알약 반경을 그대로 돌려준다", () => {
    expect(BUTTON_SHAPE_RADIUS).toEqual({
      rounded: { regular: 10, small: 8 },
      square: { regular: 4, small: 4 },
    });
    expect(buttonShapeRadius("pill", "regular", 999)).toBe(999);
    expect(buttonShapeRadius("pill", "small", 999)).toBe(999);
    expect(buttonShapeRadius("pill", "regular", 18)).toBe(18);
    expect(buttonShapeRadius("rounded", "regular", 999)).toBe(10);
    expect(buttonShapeRadius("rounded", "small", 999)).toBe(8);
    expect(buttonShapeRadius("square", "regular", 999)).toBe(4);
    expect(buttonShapeRadius("square", "small", 999)).toBe(4);
  });
});
