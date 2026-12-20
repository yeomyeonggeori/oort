import { describe, expect, it } from "vitest";
import { HUDDLE_MUTE_SHORTCUT, HUDDLE_TOGGLE_SHORTCUT } from "./keyboardShortcuts";

// #2766 — ⌘/Ctrl+Shift+H, ⌘/Ctrl+Shift+Space. 물리 키(code)로 맞춘다: 한글 2벌식에서 key는 「ㅗ」다.

describe("허들 단축키 모양", () => {
  it("H: ⌘ 또는 Ctrl + Shift + 물리 H. 한글 2벌식(key ㅗ)에서도 선다", () => {
    expect(HUDDLE_TOGGLE_SHORTCUT.matches({ key: "H", code: "KeyH", metaKey: true, shiftKey: true })).toBe(true);
    expect(HUDDLE_TOGGLE_SHORTCUT.matches({ key: "H", code: "KeyH", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(HUDDLE_TOGGLE_SHORTCUT.matches({ key: "ㅗ", code: "KeyH", metaKey: true, shiftKey: true })).toBe(true);
  });

  it("Shift 없음 · Alt 붙음 · 수식 키 없음 · 다른 키는 아니다(⌘H는 macOS 숨기기, 글자 H는 글자)", () => {
    expect(HUDDLE_TOGGLE_SHORTCUT.matches({ key: "h", code: "KeyH", metaKey: true })).toBe(false);
    expect(HUDDLE_TOGGLE_SHORTCUT.matches({ key: "H", code: "KeyH", metaKey: true, shiftKey: true, altKey: true })).toBe(false);
    expect(HUDDLE_TOGGLE_SHORTCUT.matches({ key: "H", code: "KeyH", shiftKey: true })).toBe(false);
    expect(HUDDLE_TOGGLE_SHORTCUT.matches({ key: "J", code: "KeyJ", metaKey: true, shiftKey: true })).toBe(false);
  });

  it("Space: ⌘ 또는 Ctrl + Shift + Space만 마이크 단축키다", () => {
    expect(HUDDLE_MUTE_SHORTCUT.matches({ key: " ", code: "Space", metaKey: true, shiftKey: true })).toBe(true);
    expect(HUDDLE_MUTE_SHORTCUT.matches({ key: " ", code: "Space", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(HUDDLE_MUTE_SHORTCUT.matches({ key: " ", code: "Space", shiftKey: true })).toBe(false);
    expect(HUDDLE_MUTE_SHORTCUT.matches({ key: " ", code: "Space", metaKey: true })).toBe(false);
    expect(HUDDLE_MUTE_SHORTCUT.matches({ key: " ", code: "Space" })).toBe(false);
  });

  it("두 조합이 서로를 먹지 않는다", () => {
    const h = { key: "H", code: "KeyH", metaKey: true, shiftKey: true };
    const space = { key: " ", code: "Space", metaKey: true, shiftKey: true };
    expect(HUDDLE_MUTE_SHORTCUT.matches(h)).toBe(false);
    expect(HUDDLE_TOGGLE_SHORTCUT.matches(space)).toBe(false);
  });
});
