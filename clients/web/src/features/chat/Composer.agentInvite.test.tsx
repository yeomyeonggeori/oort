// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ComposerCandidate } from "./composerAutocomplete";
import { ComposerAutocompleteList } from "./ComposerAutocompleteList";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import type { AppLocale } from "@/i18n/localeStore";

// #7506 I1-d: 멘션 팝업 맨 아래 「에이전트 추가」 한 줄 입구.
// 누르면 메시지를 보내지 않고 같은 에이전트 초대 목록을 열며, mousedown에서 입력창 초점을 뺏지 않는다.

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

const SAMPLE: ComposerCandidate[] = [
  { kind: "mention", id: "m1", lead: "@member-1", hint: "팀원 1", insert: "@member-1 " },
];

describe("ComposerAutocompleteList 멘션 에이전트 추가 입구 (#7506 I1-d)", () => {
  it("mentionFooter를 주면 listbox 바깥 맨 아래 줄로 「에이전트 추가」를 세우고 클릭 시 콜백만 부른다", () => {
    const onChoose = vi.fn();
    const onPress = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root?.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(ComposerAutocompleteList, {
            id: "composer-mention-list",
            kind: "mention",
            candidates: SAMPLE,
            highlight: 0,
            onChoose,
            testId: "composer-mention-list",
            optionTestId: "composer-mention-option",
            mentionFooter: {
              label: "에이전트 추가",
              hint: "메시지로 보내지 않아요",
              onPress,
              testId: "composer-mention-add-agent",
            },
          }),
        })
      );
    });

    const listbox = document.querySelector('[role="listbox"]')!;
    const footerBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="composer-mention-add-agent"]'
    )!;
    expect(listbox).not.toBeNull();
    expect(footerBtn).not.toBeNull();
    // listbox 옵션으로 섞이지 않는다(화면 낭독기 옵션 수 보존).
    expect(listbox.contains(footerBtn)).toBe(false);
    expect(footerBtn.textContent).toContain("에이전트 추가");
    expect(footerBtn.textContent).toContain("메시지로 보내지 않아요");

    act(() => {
      footerBtn.click();
    });
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onChoose).not.toHaveBeenCalled();
  });

  it("mentionFooter가 없으면(게스트 · DM · 다른 트리거) 추가 줄이 서지 않는다", () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root?.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(ComposerAutocompleteList, {
            id: "composer-mention-list",
            kind: "mention",
            candidates: SAMPLE,
            highlight: 0,
            onChoose: vi.fn(),
            testId: "composer-mention-list",
            optionTestId: "composer-mention-option",
          }),
        })
      );
    });

    expect(document.querySelector('[data-testid="composer-mention-add-agent"]')).toBeNull();
  });
});
