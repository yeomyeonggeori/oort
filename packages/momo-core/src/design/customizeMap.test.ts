import { describe, expect, it } from "vitest";
import {
  APPEARANCE_LAYOUT,
  CUSTOMIZE_ITEM_IDS,
  CUSTOMIZE_MAP,
  acceptsCustomizeValue,
  appearancePlace,
  customizeItem,
  type CustomizeShape,
} from "./customizeMap";
import { DEFAULT_APPEARANCE } from "./appearance";
import { exportWebThemeFile, readThemeFile, themeFileItems } from "./themeFile";

// 꾸미기 지도(#6085)의 두 계약: ① 값 모양은 모두 닫혀 있다(자유 글 · 주소 · CSS를 받는 항목 0) ② 모양 페이지의
// 자리 표(`APPEARANCE_LAYOUT`)와 항목 표가 서로를 빠짐없이 가리킨다. 화면의 줄과 자리 표가 같다는 것은 웹
// `customizeMapBinding.test.tsx`가 실제로 그려서 잰다.

/** 바깥(테마 파일 · 에이전트 제안)에서 들어올 수 있는 나쁜 값. 어느 모양도 받으면 안 된다. */
const HOSTILE: readonly unknown[] = [
  "url(https://evil.example/x.png)",
  "https://evil.example/theme",
  "javascript:alert(1)",
  "data:image/svg+xml,<svg onload=alert(1)>",
  "red; background: url(x)",
  "var(--signal)",
  "expression(alert(1))",
  "</style><script>alert(1)</script>",
  "@import 'x.css'",
  { kind: "image", url: "https://evil.example/x.png" },
  { kind: "preset", id: "saebyeok", css: "background:red" },
  { code: "KeyK", shift: false, alt: false, script: "x" },
  undefined,
  {},
  [],
];

/** 모양마다 받아야 하는 값(판정이 「전부 거절」로 통과하지 못하게). */
function goodValues(shape: CustomizeShape): unknown[] {
  switch (shape.kind) {
    case "choice":
      return [...shape.options];
    case "toggle":
      return [true, false];
    case "percent":
      return [shape.min, shape.max];
    case "themeRef":
      return ["dawnsky", "catalog:nord"];
    case "wallpaper":
      return [null, { kind: "solid", id: shape.solids[0] }, { kind: "preset", id: shape.presets[0] }, { kind: "image", width: 2560, height: 1600, rev: 3 }];
    case "fontName":
      return ["Pretendard", "D2Coding", "Noto Sans KR"];
    case "keyCombo":
      return [{ code: "KeyK", shift: false, alt: false }, { code: "F12", shift: true, alt: true }];
    case "hexColor":
      return ["#3b5bdb"];
    case "userTheme":
      return [
        { id: "mine-1", name: "밤바다", base: "dawnsky", signal: null, overrides: { dark: { band: "#141B2B" } } },
        // 키 순서는 판정을 바꾸지 않는다(정규화 순서와 다른 차례의 모드 안 열쇠 · 바깥 열쇠).
        { name: "새벽", id: "mine-2", base: "dawnsky", signal: null, overrides: { light: { band: "#141B2B", ink: "#16171B" } } },
      ];
  }
}

const SHAPED = CUSTOMIZE_ITEM_IDS.flatMap((id) => {
  const shape = customizeItem(id).shape;
  return shape ? [{ id, shape }] : [];
});

describe("꾸미기 지도: 값 모양은 모두 닫혀 있다", () => {
  it("모든 live 항목이 모양을 가진다", () => {
    const live = CUSTOMIZE_ITEM_IDS.filter((id) => CUSTOMIZE_MAP[id].status === "live");
    expect(live.length).toBeGreaterThan(0);
    for (const id of live) expect(customizeItem(id).shape, id).toBeDefined();
  });

  it.each(SHAPED)("$id: 주소 · CSS · 모르는 열쇠를 받지 않고, 제 값은 받는다", ({ shape }) => {
    for (const bad of HOSTILE) expect(acceptsCustomizeValue(shape, bad), JSON.stringify(bad)).toBe(false);
    for (const good of goodValues(shape)) expect(acceptsCustomizeValue(shape, good, "this-device"), JSON.stringify(good)).toBe(true);
  });

  it("이 기기의 사진은 기기 밖에서 온 값(파일 · 에이전트)으로는 받지 않는다", () => {
    const { shape } = CUSTOMIZE_MAP.wallpaper;
    const photo = { kind: "image", rev: 1 };
    expect(acceptsCustomizeValue(shape, photo, "this-device")).toBe(true);
    expect(acceptsCustomizeValue(shape, photo, "outside")).toBe(false);
    expect(acceptsCustomizeValue(shape, photo)).toBe(false);
    expect(acceptsCustomizeValue(shape, { kind: "preset", id: shape.presets[0] }, "outside")).toBe(true);
  });

  it("경계: 범위 밖 퍼센트 · 카탈로그에 없는 테마 · 목록 밖 배경 · 닫힌 키 밖은 받지 않는다", () => {
    const { glassOpacity, theme, wallpaper, shortcuts, fontSans } = CUSTOMIZE_MAP;
    expect(acceptsCustomizeValue(glassOpacity.shape, glassOpacity.shape.max + 1)).toBe(false);
    expect(acceptsCustomizeValue(glassOpacity.shape, 50.5)).toBe(false);
    expect(acceptsCustomizeValue(theme.shape, "catalog:not-a-theme")).toBe(false);
    expect(acceptsCustomizeValue(theme.shape, "user:mine")).toBe(false);
    expect(acceptsCustomizeValue(wallpaper.shape, { kind: "solid", id: "neon" })).toBe(false);
    expect(acceptsCustomizeValue(shortcuts.shape, { code: "Space", shift: false, alt: false })).toBe(false);
    expect(acceptsCustomizeValue(fontSans.shape, "x".repeat(fontSans.shape.max + 1))).toBe(false);
  });
});

describe("꾸미기 지도: 모양 페이지의 자리 표", () => {
  const layoutItems = APPEARANCE_LAYOUT.flatMap((card) => card.rows.flatMap((row) => ("item" in row ? [row.item] : [])));

  it("자리 표의 줄은 모두 모양 갈래의 live 항목을 가리킨다", () => {
    for (const id of layoutItems) {
      expect(CUSTOMIZE_MAP[id].status, id).toBe("live");
      expect(CUSTOMIZE_MAP[id].settings, id).toBe("appearance");
    }
  });

  it("모양 갈래의 live 항목은 모두 자리 표에 줄이 있다", () => {
    const live = CUSTOMIZE_ITEM_IDS.filter((id) => CUSTOMIZE_MAP[id].status === "live" && CUSTOMIZE_MAP[id].settings === "appearance");
    expect(new Set(layoutItems)).toEqual(new Set(live));
    for (const id of live) expect(appearancePlace(id), id).not.toBeNull();
  });

  it("anchor는 페이지 안에서 겹치지 않는다", () => {
    const anchors = APPEARANCE_LAYOUT.flatMap((card) => card.rows.map((row) => row.anchor));
    expect(new Set(anchors).size).toBe(anchors.length);
  });
});

describe("공유 칸 (#6244)", () => {
  it("공유가 live인 항목은 세팅 파일이 실제로 싣는 항목과 같다", () => {
    const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
    const out = exportWebThemeFile(
      {
        ...DEFAULT_APPEARANCE,
        marks: {},
        theme: "user:mine-1",
        scheme: "dark",
        signal: { preset: "hongyeom" },
        overrides: { dark: { band: hex(0x14, 0x1b, 0x2b) } },
        wallpaper: { kind: "preset", id: "bam", behindConversation: true },
        fontSize: "larger",
        density: "spacious",
        fontSans: "Pretendard",
        fontMono: "JetBrains Mono",
      },
      { id: "mine-1", name: "바다 안개", base: "dawnsky", signal: null, overrides: { light: { surface: hex(0xfb, 0xfc, 0xfd) } } },
      "바다 안개"
    );
    if (!out.ok) throw new Error(out.reason);
    const read = readThemeFile(out.text);
    if (!read.ok) throw new Error(read.step);
    const carried = new Set<string>(themeFileItems(read.look));
    if (read.look.wallpaper?.behindConversation) carried.add("conversationBackdrop");
    const live = CUSTOMIZE_ITEM_IDS.filter((id) => CUSTOMIZE_MAP[id].scope.share === "live");
    expect(new Set(live)).toEqual(carried);
  });
});
