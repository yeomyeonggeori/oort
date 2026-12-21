// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { LocalePreference, LocalePreferencePort } from "@momo/core/i18n";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { LocaleContext } from "./localeContext";
import { LocaleProvider } from "./LocaleProvider";
import { createAppLocale, type AppLocale } from "./localeStore";
import { useChannelNameLocale } from "./useChannelNameLocale";

// =============================================================================
// 웹 채널 이름 정렬 자가 화면 언어를 읽는 배선 (#5911 · ADR-0225 D12).
//
// `useChannelNameLocale` 은 공급자 안에서는 현재 `messageLocale` 을 구독해 돌려주고,
// 공급자 바깥이나 `context` 가 없는 가짜 언어 맥락에서는 던지지 않고 `undefined` 를
// 돌려준다. 배선이 끊어지면 작성창 `#` 과 ⌘K 가 화면 언어 변경에 반응하지 못한다.
// =============================================================================

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
});

function Probe() {
  const locale = useChannelNameLocale();
  return createElement("span", { "data-testid": "locale" }, locale ?? "(none)");
}

function readLocale(): string {
  return host?.querySelector("[data-testid='locale']")?.textContent ?? "";
}

async function makeSwitchableLocale(initial: LocalePreference): Promise<AppLocale> {
  let stored: LocalePreference = initial;
  const port: LocalePreferencePort = {
    readPreference: () => stored,
    writePreference: (next) => {
      stored = next;
    },
    readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
  };
  return createAppLocale(port, {
    loadCatalog: async () => koCatalog,
    applyLang: () => undefined,
  });
}

describe("useChannelNameLocale (#5911 · ADR-0225 D12)", () => {
  it("LocaleProvider 안에서 현재 messageLocale 을 읽고 언어 변경을 구독해 바로 바꾼다", async () => {
    const locale = await makeSwitchableLocale("ko-KR");
    act(() => {
      root?.render(createElement(LocaleProvider, { locale, children: createElement(Probe) }));
    });
    expect(readLocale()).toBe("ko-KR");

    await act(async () => {
      await locale.setPreference("en-US");
    });
    expect(readLocale()).toBe("en-US");

    await act(async () => {
      await locale.setPreference("ko-KR");
    });
    expect(readLocale()).toBe("ko-KR");
  });

  it("LocaleProvider 바깥에서는 undefined 를 돌려준다", () => {
    act(() => {
      root?.render(createElement(Probe));
    });
    expect(readLocale()).toBe("(none)");
  });

  it("context 가 없는 가짜 언어 스냅샷에서도 던지지 않고 undefined 를 돌려준다", () => {
    const emptySnapshot = {} as ReturnType<AppLocale["getSnapshot"]>;
    const stubLocale = {
      subscribe: () => () => undefined,
      getSnapshot: () => emptySnapshot,
    } as unknown as AppLocale;
    act(() => {
      root?.render(
        createElement(LocaleContext.Provider, { value: stubLocale }, createElement(Probe))
      );
    });
    expect(readLocale()).toBe("(none)");
  });
});
