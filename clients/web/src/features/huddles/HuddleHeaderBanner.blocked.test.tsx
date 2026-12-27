// @vitest-environment jsdom

import { act, createElement, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConnectionContext } from "@/features/common/connectionContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { connectionScene, type ConnectionScene } from "@/testing/connectionViews";
import { koreanLocale } from "@/testing/koLocale";
import { HuddleHeaderBanner, HuddleHeaderControl } from "./HuddleHeaderControl";
import type { HuddleController } from "./useHuddle";

// =============================================================================
// #5260: 허들은 **막은 원인**을 말한다. 진짜 머리 단추와 띠를 코어 모델이 돌린 모습(`connectionScene`) 위에
// 그리고, 부모(`ChatShell`)가 하는 대로 막았는지는 모델의 게이트(`canSend`)에서 읽는다.
//
// 허들에 들어가 있지 않으면 띠는 서지 않고, 머리의 단추가 흐려져 그 까닭을 이름으로 말한다(#8126).
//
//   기기 오프라인       「오프라인이라 …」
//   서버에 닿지 못함    「서버에 닿지 못해 …」 — 오프라인이라고 말하지 않는다(이 칸이 고친 거짓말)
//   알 수 없음          모델이 막지 않는다(모르면 막지 않는다): 단추 그대로
//   실시간만 끊김       단추 그대로 (#5201 결정 ③)
//
// 문장은 손으로 적는다(사전의 값을 되풀이하면 코드와 시험이 함께 틀려도 초록이다).
// =============================================================================

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;

beforeAll(async () => {
  ko = await koreanLocale();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => mountedRoot?.unmount());
  host?.remove();
  mountedRoot = null;
  host = null;
});

const startOrJoin = vi.fn(async () => undefined);

/** 부모가 하는 일: 모델의 게이트가 막았을 때만 단추와 띠에 `offline`을 준다. */
function Parent({ joined }: { joined: boolean }) {
  const offline = !(useContext(ConnectionContext)?.view.canSend ?? true);
  const huddle = {
    notice: null, joined, status: "ready", active: joined ? { id: "h", participants: [{ displayName: "x" }] } : null, busy: null, startOrJoin,
  } as unknown as HuddleController;
  return createElement(
    "div",
    null,
    createElement("header", null, createElement(HuddleHeaderControl, { huddle, offline })),
    createElement("section", null, createElement(HuddleHeaderBanner, { huddle, offline }))
  );
}

function mount(scene: ConnectionScene, joined: boolean): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(ConnectionContext.Provider, {
          value: connectionScene(scene),
          children: createElement(Parent, { joined }),
        }),
      })
    );
  });
  return host;
}

const line = (root: HTMLElement, testId: string) => root.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;

describe("허들에 들어가기 전", () => {
  it.each([
    ["deviceOffline", "오프라인이라 지금은 허들을 사용할 수 없어요."],
    ["serverUnreachable", "서버에 닿지 못해 지금은 허들을 사용할 수 없어요."],
  ] as const)("%s: 띠는 없고, 머리의 단추가 흐려져 막은 까닭을 말한다. 눌러도 시작하지 않는다", (scene, why) => {
    startOrJoin.mockClear();
    const root = mount(scene, false);
    expect(root.querySelector("section")!.innerHTML).toBe("");
    const button = root.querySelector<HTMLButtonElement>('[data-testid="huddle-start"]')!;
    expect(button.getAttribute("aria-label")).toBe(why);
    // `disabled`가 아니다: 키보드로도 닿아 까닭을 들을 수 있다.
    expect([button.disabled, button.getAttribute("aria-disabled"), button.classList.contains("opacity-50")]).toEqual([false, "true", true]);
    act(() => button.click());
    expect(startOrJoin).not.toHaveBeenCalled();
  });

  it.each(["unknown", "realtimeDown", "ok"] as const)("%s: 모델이 막지 않으므로 단추가 그대로고 띠도 없다", (scene) => {
    startOrJoin.mockClear();
    const root = mount(scene, false);
    expect(root.querySelector("section")!.innerHTML).toBe("");
    const button = root.querySelector<HTMLButtonElement>('[data-testid="huddle-start"]')!;
    expect([button.getAttribute("aria-disabled"), button.classList.contains("opacity-50")]).toEqual([null, false]);
    act(() => button.click());
    expect(startOrJoin).toHaveBeenCalledTimes(1);
  });
});

describe("허들 띠: 허들에 들어간 뒤", () => {
  it("기기 오프라인: 오프라인이라 메시지를 주고받지 못하지만 나가기는 된다고 말한다", () => {
    expect(line(mount("deviceOffline", true), "huddle-joined-offline")).toBe(
      "오프라인이에요. 메시지를 주고받을 수 없지만, 오디오는 계속될 수 있고 허들 나가기는 사용할 수 있어요."
    );
  });

  it("서버에 닿지 못함: 서버에 닿지 못했다고 말한다", () => {
    const text = line(mount("serverUnreachable", true), "huddle-joined-offline");
    expect(text).toBe("서버에 닿지 못했어요. 메시지를 주고받을 수 없지만, 오디오는 계속될 수 있고 허들 나가기는 사용할 수 있어요.");
    expect(text).not.toContain("오프라인");
  });

  it.each(["unknown", "realtimeDown"] as const)("%s: 띠가 서지 않는다", (scene) => {
    expect(mount(scene, true).querySelector('[data-testid="huddle-joined-offline"]')).toBeNull();
  });
});
