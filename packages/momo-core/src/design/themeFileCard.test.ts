import { describe, expect, it } from "vitest";
import refused from "./__fixtures__/themeFileColors.json";
import { THEME_FILE_CARDS_PER_MESSAGE, themeFileCardIds } from "./themeFileCard";
import { judgeThemeFileText } from "./themeFileVerdict";

// 대화 안 세팅 카드가 설 첨부(#6244, ADR-0186 C10-6 4 · C10-22 2 · C10-24): 사람이 쓴 글의 `.oort-theme.json`, 메타데이터 8,192바이트
// 이하, 처음 넷만. 에이전트 · 쓴 이를 모르는 글은 카드 0(바이트를 받지도 않는다).

const file = (id: string, name = `${id}.oort-theme.json`, sizeBytes = 600) => ({ id, name, sizeBytes });

describe("세팅 카드 후보", () => {
  it.each([
    ["사람", "human", ["a"]],
    ["에이전트", "agent", []],
    ["쓴 이의 종류를 모름", null, []],
    ["모르는 종류", "bot", []],
  ] as const)("%s가 쓴 글", (_label, kind, ids) => {
    expect([...themeFileCardIds([file("a")], kind)]).toEqual(ids);
  });

  it("이름 · 메타데이터 크기 · 처음 넷", () => {
    const attachments = [
      file("big", "big.oort-theme.json", 8193),
      file("edge", "edge.oort-theme.json", 8192),
      file("plain", "plain.json"),
      file("upper", "UPPER.OORT-THEME.JSON"),
      file("c"),
      file("d"),
      file("fifth"),
    ];
    expect([...themeFileCardIds(attachments, "human")]).toEqual(["edge", "upper", "c", "d"]);
    expect(THEME_FILE_CARDS_PER_MESSAGE).toBe(4);
  });
});

describe("세팅 파일 한 장의 판정", () => {
  const receiver = { signal: null, wallpaper: undefined, overrides: undefined };
  const sea = { format: "oort-theme", version: 1, id: "look", name: "바다 안개", extends: "oort:dawnsky", text: { fontSize: "larger", density: "spacious" } };

  it("남이 건넨 카드는 내 글자 크기를 지키고 나머지 칸은 입힌다", () => {
    const shared = judgeThemeFileText(JSON.stringify(sea), receiver, { keepFontSize: true });
    const mine = judgeThemeFileText(JSON.stringify(sea), receiver);
    if (!shared.ok || !mine.ok) throw new Error("verdict");
    expect(shared.plan.patch).toEqual({ density: "spacious" });
    expect(mine.plan.patch).toEqual({ fontSize: "larger", density: "spacious" });
  });

  it("상한 · 깨진 글 · 맞출 수 없는 강조색은 거절한다", () => {
    expect(judgeThemeFileText(" ".repeat(8193), receiver)).toEqual({ ok: false, reason: "size" });
    expect(judgeThemeFileText("{", receiver)).toEqual({ ok: false, reason: "unreadable" });
    // 가져오기 창의 거절 표와 같은 줄: 강조색 하나 · 면 하나.
    expect(refused.map((fields) => judgeThemeFileText(JSON.stringify({ ...sea, ...fields }), receiver))).toEqual([
      { ok: false, reason: "signal" },
      { ok: false, reason: "unreadable" },
    ]);
  });
});
