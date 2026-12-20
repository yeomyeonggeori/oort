// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUTTON_SHAPE_RADIUS,
  BUTTON_SHAPES as CORE_BUTTON_SHAPES,
  DEFAULT_BUTTON_SHAPE as CORE_DEFAULT_BUTTON_SHAPE,
  normalizeButtonShape as coreNormalizeButtonShape,
} from "@momo/core/design/buttonShape";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { cn } from "@/design/lib/cn";
import { buttonVariants } from "@/design/ui/button";
import * as shape from "./buttonShape";
import { APPEARANCE_STORAGE_KEY, reloadAppearanceForTest, setAccent, setTheme, setThemeRef } from "./theme";

// 단추 모양 첫 조각 (ADR-0186 증보 v10 C10-16, 시안 8 C15): 저장 값 셋 · 테마와 따로 · 컴파일된 모서리 값 · 부품 클래스.
// 계산된 반경 · 크기 · 전후 캡처는 `buttonShape.browser.test.ts`가 엔진에서 잰다.

const KEY = shape.BUTTON_SHAPE_STORAGE_KEY;
const attr = () => document.documentElement.getAttribute(shape.BUTTON_SHAPE_ATTRIBUTE);

afterEach(() => {
  shape.resetButtonShape();
  localStorage.clear();
  reloadAppearanceForTest();
});

describe("단추 모양 저장 (이 기기)", () => {
  it("목록 · 기본값 · 정규화는 코어 정본을 그대로 읽는다", () => {
    expect(shape.BUTTON_SHAPES).toBe(CORE_BUTTON_SHAPES);
    expect(shape.DEFAULT_BUTTON_SHAPE).toBe(CORE_DEFAULT_BUTTON_SHAPE);
    expect(shape.normalizeButtonShape).toBe(coreNormalizeButtonShape);
  });

  it("셋 밖의 값은 알약으로 읽고, 알약은 루트 속성을 남기지 않는다", () => {
    for (const s of ["pill", "rounded", "square"]) expect(shape.normalizeButtonShape(s)).toBe(s);
    for (const raw of ["circle", "PILL", "", null, undefined, 10, "rounded "]) expect(shape.normalizeButtonShape(raw)).toBe("pill");
    localStorage.setItem(KEY, "circle");
    shape.initButtonShape();
    expect([shape.readButtonShape(), attr()]).toEqual(["pill", null]);
    expect(shape.setButtonShape("rounded")).toBe("rounded");
    expect([localStorage.getItem(KEY), attr()]).toEqual(["rounded", "rounded"]);
    expect(shape.setButtonShape("0; border-radius: 0")).toBe("pill");
    expect([localStorage.getItem(KEY), attr()]).toEqual(["pill", null]);
    shape.setButtonShape("square");
    shape.resetButtonShape();
    expect([localStorage.getItem(KEY), attr()]).toEqual([null, null]);
    // 저장소 접근이 막힌 브라우저(SecurityError)에서도 앱 시작이 멈추지 않는다.
    const blocked = vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    expect(() => shape.initButtonShape()).not.toThrow();
    expect(shape.readButtonShape()).toBe("pill");
    blocked.mockRestore();
  });

  it("테마 · 강조색 · 색 모드를 바꿔도 남고, 외양 레코드(워크스페이스 기본 테마의 원본)에는 들어가지 않는다", () => {
    shape.setButtonShape("square");
    setThemeRef("graphite");
    setAccent("gamram");
    setTheme("dark");
    expect([localStorage.getItem(KEY), attr()]).toEqual(["square", "square"]);
    const record = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    expect(record, "테마를 바꾼 기록이 저장돼야 대조가 뜻이 있다").not.toBeNull();
    expect(record).not.toMatch(/square|button/i);
  });
});

/** 컴파일 결과에서 그 선택자의 선언 묶음. */
function block(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`);
  return at < 0 ? "" : css.slice(at, css.indexOf("}", at)).replace(/\s+/g, " ");
}

describe("단추 모서리 CSS (tokens.css)", () => {
  it("폴백은 rounded-full과 같은 값이고, 둥근 네모 10 · 작게 8, 각진 4이며, 온보딩 틀이 있으면 값이 서지 않는다", async () => {
    const css = await compileTokensCss(["rounded-button", "rounded-button-sm", "rounded-full"]);
    const pill = /border-radius: ([^;]+);/.exec(block(css, ".rounded-full"))?.[1];
    expect(pill).toBe("calc(infinity * 1px)");
    expect(block(css, ".rounded-button")).toContain(`border-radius: var(--button-radius, ${pill});`);
    expect(block(css, ".rounded-button-sm")).toContain(`border-radius: var(--button-radius-sm, ${pill});`);
    const guard = ":not(:has(.onboarding-frame, .onboarding-landing))";
    const rounded = block(css, `:root[data-button-shape="rounded"]${guard}`);
    const square = block(css, `:root[data-button-shape="square"]${guard}`);
    // 웹 tokens.css의 두 반경 변수는 코어 정본 표(`BUTTON_SHAPE_RADIUS`)와 1:1로 일치해야 한다(어느 한쪽을 바꾸면 빨개진다).
    const readVar = (decl: string, name: "--button-radius" | "--button-radius-sm") => {
      const m = new RegExp(`${name}:\\s*(\\d+)px;`).exec(decl);
      return m ? Number(m[1]) : null;
    };
    expect(readVar(rounded, "--button-radius")).toBe(BUTTON_SHAPE_RADIUS.rounded.regular);
    expect(readVar(rounded, "--button-radius-sm")).toBe(BUTTON_SHAPE_RADIUS.rounded.small);
    expect(readVar(square, "--button-radius")).toBe(BUTTON_SHAPE_RADIUS.square.regular);
    expect(readVar(square, "--button-radius-sm")).toBe(BUTTON_SHAPE_RADIUS.square.small);
    // 값은 루트의 그 두 규칙에서만 선다(다른 자리에서 세우면 온보딩 가드를 비켜 간다).
    expect([...css.matchAll(/--button-radius(-sm)?:/g)]).toHaveLength(4);
  });
});

describe("공용 단추 부품이 모서리 유틸 하나를 읽고, 호출처의 rounded-*가 이긴다", () => {
  it.each(["default", "sm", "lg", "icon"] as const)("%s", (size) => {
    const own = size === "sm" ? "rounded-button-sm" : "rounded-button";
    const classes = cn(buttonVariants({ size })).split(" ");
    expect(classes.filter((c) => c.startsWith("rounded-"))).toEqual([own]);
    expect(cn(buttonVariants({ size }), "rounded-md").split(" ").filter((c) => c.startsWith("rounded-"))).toEqual(["rounded-md"]);
  });
});
