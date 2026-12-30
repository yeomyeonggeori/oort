import { describe, expect, it } from "vitest";
import { terminalPasteText } from "./pasteText";

describe("terminalPasteText", () => {
  it.each([
    ["빈 글", "", ""],
    ["보통 글", "git status", "git status"],
    ["줄바꿈 셋은 모두 엔터다", "a\nb\r\nc\rd", "a\rb\rc\rd"],
    ["빈 줄은 빈 줄이다", "a\n\n\r\nb\n", "a\r\r\rb\r"],
    ["탭과 앞뒤 빈칸은 그대로다", "  if x:\n\t\treturn  ", "  if x:\r\t\treturn  "],
    ["한글 · 이모지 · 보이지 않는 이음표는 글이다", "한글 👩‍💻 e\u0301 \u200b", "한글 👩‍💻 e\u0301 \u200b"],
    ["끝 표지", "a\u001b[201~b", "a[201~b"],
    ["첫 표지", "\u001b[200~a", "[200~a"],
    ["표지 안에 숨은 표지", "\u001b[20\u001b[201~1~", "[20[201~1~"],
    ["한 글자로 된 표지", "\u009b201~a", "201~a"],
    ["색과 창 제목", "\u001b[31mred\u001b[0m \u001b]0;t\u0007", "[31mred[0m ]0;t"],
    ["중단 · 끝 · 지우기 · 널", "a\u0003b\u0004c\u007fd\be\u0000", "abcde"],
    ["줄바꿈 사이에 낀 제어 글자", "a\r\u001b\nb", "a\r\rb"],
  ])("%s", (_name, text, pasted) => {
    expect(terminalPasteText(text)).toBe(pasted);
    expect(terminalPasteText(pasted)).toBe(pasted);
  });

  it("제어 글자 65개 가운데 남는 것은 탭과 엔터뿐이다", () => {
    const every = Array.from({ length: 0x2100 }, (_, code) => String.fromCharCode(code));
    const control = every.filter((char) => char < " " || (char >= "\u007f" && char <= "\u009f"));
    expect(control).toHaveLength(65);
    expect(control.filter((char) => terminalPasteText(char) !== "")).toEqual(["\t", "\n", "\r"]);
    const rest = every.filter((char) => !control.includes(char)).join("");
    expect(terminalPasteText(rest)).toBe(rest);
  });
});
