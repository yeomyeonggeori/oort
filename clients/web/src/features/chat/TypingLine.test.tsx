// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createMessageService,
  loadMessageCatalog,
  type LocaleService,
} from "@momo/core/i18n";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { TypingLine } from "./TypingLine";
import { typingLeadCells, typingLineParts } from "./typingLineParts";

let ko: LocaleService["formatMessage"];
let en: LocaleService["formatMessage"];
let korean: AppLocale;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
  en = createMessageService({ messageLocale: "en-US", catalog: await loadMessageCatalog("en-US") }).formatMessage;
  korean = await koreanLocaleForTest();
});

afterEach(() => cleanup());

const joined = (parts: ReturnType<typeof typingLineParts>) =>
  parts === null ? null : `${parts.lead.map((piece) => piece.text).join("")}${parts.tail}`;
const boldNames = (parts: ReturnType<typeof typingLineParts>) =>
  parts?.lead.filter((piece) => piece.name).map((piece) => piece.text) ?? [];

describe("typingLineParts — 사전 문장을 이름(조사째) | 서술어로 나눈다", () => {
  it("한 사람: 「○○ 님이 작성 중…」, 「 님이」는 이름 편에 남고 꼬리는 빈칸으로 시작하는 서술어다", () => {
    const parts = typingLineParts(ko, ["한지후"]);
    expect(joined(parts)).toBe("한지후 님이 작성 중…");
    expect(parts?.lead).toEqual([
      { text: "한지후", name: true },
      { text: " 님이", name: false },
    ]);
    expect(parts?.tail).toBe(" 작성 중…");
    // 보조기술 문장은 온전하고 말줄임표가 없다.
    expect(parts?.label).toBe("한지후 님이 작성 중");
  });

  it("둘: 두 이름을 다 부른다 「○○ 님, △△ 님이 작성 중…」 — 두 이름과 마지막 조사는 줄어드는 쪽, 서술어만 꼬리다", () => {
    const two = typingLineParts(ko, ["한지후", "오민재"]);
    expect(joined(two)).toBe("한지후 님, 오민재 님이 작성 중…");
    expect(two?.lead).toEqual([
      { text: "한지후", name: true },
      { text: " 님, ", name: false },
      { text: "오민재", name: true },
      { text: " 님이", name: false },
    ]);
    expect(two?.tail).toBe(" 작성 중…");
    expect(two?.label).toBe("한지후 님, 오민재 님이 작성 중");
  });

  it("셋부터: 「○○ 님 외 N명이 작성 중…」, 숫자는 꼬리에 있고 뒤 사람들의 이름은 보이는 줄에 서지 않는다", () => {
    const three = typingLineParts(ko, ["한지후", "오민재", "서하윤"]);
    expect(joined(three)).toBe("한지후 님 외 2명이 작성 중…");
    expect(boldNames(three)).toEqual(["한지후"]);
    expect(three?.tail).toBe(" 외 2명이 작성 중…");
    expect(three?.label).toBe("한지후 님 외 2명이 작성 중");
    expect(joined(three)).not.toContain("오민재");
  });

  it("영어 사전도 같은 규칙이다: 하나 · 둘(두 이름) · 셋부터 「and N others」, 꼬리는 「 is/are typing…」", () => {
    const one = typingLineParts(en, ["Jihu"]);
    expect(one?.lead).toEqual([{ text: "Jihu", name: true }]);
    expect(one?.tail).toBe(" is typing…");
    const two = typingLineParts(en, ["Jihu", "Minjae"]);
    expect(joined(two)).toBe("Jihu and Minjae are typing…");
    expect(boldNames(two)).toEqual(["Jihu", "Minjae"]);
    expect(two?.tail).toBe(" are typing…");
    expect(joined(typingLineParts(en, ["Jihu", "Minjae", "Hayun"]))).toBe("Jihu and 2 others are typing…");
    expect(joined(typingLineParts(en, ["Jihu", "Minjae", "Hayun", "Doyun"]))).toBe("Jihu and 3 others are typing…");
  });

  it("아무도 없으면 문장이 없다", () => {
    expect(typingLineParts(ko, [])).toBeNull();
  });

  it("번역에 이름 자리가 없으면 문장 하나가 통째로 줄어드는 쪽에 선다(꼬리가 넘치지 않는다)", () => {
    const noSlot = (() => "누군가 작성 중…") as unknown as LocaleService["formatMessage"];
    expect(typingLineParts(noSlot, ["한지후"])).toMatchObject({
      lead: [{ text: "누군가 작성 중…", name: false }],
      tail: "",
    });
  });
});

describe("typingLeadCells — 이름마다 한 칸, 조사는 자기 이름 칸 안 (#5582 R2-M1 · W-3)", () => {
  const cellTexts = (parts: ReturnType<typeof typingLineParts>) =>
    typingLeadCells(parts?.lead ?? []).map((cell) => ({ text: cell.pieces.map((piece) => piece.text).join(""), name: cell.name }));

  it("둘: 「○○ 님,」 · 「 」 · 「△△ 님이」 — 첫 이름의 「님,」도 그 이름과 함께 잘린다(고아 조사가 없다)", () => {
    expect(cellTexts(typingLineParts(ko, ["한지후", "오민재"]))).toEqual([
      { text: "한지후 님,", name: true },
      { text: " ", name: false },
      { text: "오민재 님이", name: true },
    ]);
    // 칸 안에서도 이름만 굵다.
    expect(typingLeadCells(typingLineParts(ko, ["한지후", "오민재"])?.lead ?? [])[0]?.pieces).toEqual([
      { text: "한지후", name: true },
      { text: " 님,", name: false },
    ]);
  });

  it("하나 · 셋부터: 이름 칸 하나(「○○ 님이」 · 「○○ 님」), 영어 둘: 「A」 · 「 and 」 · 「B」", () => {
    expect(cellTexts(typingLineParts(ko, ["한지후"]))).toEqual([{ text: "한지후 님이", name: true }]);
    expect(cellTexts(typingLineParts(ko, ["한지후", "오민재", "서하윤"]))).toEqual([{ text: "한지후 님", name: true }]);
    expect(cellTexts(typingLineParts(en, ["Jihu", "Minjae"]))).toEqual([
      { text: "Jihu", name: true },
      { text: " and ", name: false },
      { text: "Minjae", name: true },
    ]);
  });

  it("칸을 이어 붙이면 줄어드는 쪽과 한 글자도 다르지 않다", () => {
    for (const parts of [typingLineParts(ko, ["한지후", "오민재"]), typingLineParts(en, ["Jihu", "Minjae", "Hayun"])]) {
      expect(cellTexts(parts).map((cell) => cell.text).join("")).toBe(parts?.lead.map((piece) => piece.text).join(""));
    }
  });
});

describe("카드 아래 안내", () => {
  it("오프라인 동안만 원문을 한 번 알리고, 연결되면 말만 걷고 칸은 남는다", () => {
    const line = "오프라인이라 지금은 보낼 수 없어요. 쓰던 글은 그대로 있고, 다시 연결되면 여기서 보낼 수 있어요.";
    const view = render(
      createElement(LocaleProvider, {
        locale: korean,
        children: createElement(TypingLine, { blocked: line }),
      })
    );
    const box = view.getByTestId("typing-line");
    expect(box.className).toBe("typing-line");
    expect(box.dataset.state).toBe("blocked");
    const blocked = view.getByTestId("composer-offline");
    expect(blocked.getAttribute("role")).toBe("status");
    expect(blocked.textContent).toBe(line);
    expect(blocked.getAttribute("title")).toBe(line);
    // 넘치면 문장을 통째로 버린다: 문장마다 줄바꿈 안 되는 한 덩어리, 첫 문장만 말줄임(마지막 방어선).
    const pieces = [...blocked.children].map((piece) => [piece.textContent, piece.className]);
    expect(pieces).toEqual([
      ["오프라인이라 지금은 보낼 수 없어요. ", "min-w-0 truncate"],
      ["쓰던 글은 그대로 있고, 다시 연결되면 여기서 보낼 수 있어요.", "whitespace-nowrap"],
    ]);
    expect(blocked.className).toContain("flex-wrap");
    expect(blocked.className).toContain("overflow-hidden");
    expect(view.queryByTestId("composer-typing")).toBeNull();

    act(() =>
      view.rerender(
        createElement(LocaleProvider, {
          locale: korean,
          children: createElement(TypingLine, { blocked: null }),
        })
      )
    );
    expect(view.queryByTestId("composer-offline")).toBeNull();
    // 칸까지 걷으면 연결이 흔들릴 때마다 대화의 바닥이 그만큼 움직인다(#5575 H1).
    expect(view.getByTestId("typing-line")).toBe(box);
    expect(box.dataset.state).toBe("off");
    expect(box.childElementCount).toBe(0);
  });
});
