// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WAIT_SLOW_MS } from "@momo/core/features/waiting/ladder";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { RestoringScreen } from "./RestoringScreen";
import { SHOW_MS, WaitLayer } from "./WaitLayer";

/**
 * 첫 로딩의 층이 무엇을 말하는가 (#8097). 그림이 도는지는 `design/brand/ComettoLoader.browser.test.tsx` 가 브라우저에서 잰다: 여기(jsdom)에는
 * 그림도 애니메이션도 없어서, 큰 그림이 오지 않은 느린 망과 같다.
 */

let host: HTMLElement;
let root: Root;
let locale: AppLocale;
let online = true;
let reduced = false;

const layer = () => host.querySelector<HTMLElement>("[data-testid=boot-wait]");
const face = () => host.querySelector<HTMLElement>("[data-cometto-mini]");
const said = () => [...layer()!.querySelectorAll("[role=status] > p")].map((line) => line.textContent);
/** 시계를 옮기고, 늦게 받는 부품이 풀릴 틈을 준다. */
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let turn = 0; turn < 5; turn += 1) await new Promise((done) => setImmediate(done));
  });
const show = (children: ReactNode) =>
  act(async () =>
    root.render(
      <LocaleProvider locale={locale}>
        {children}
        <WaitLayer />
      </LocaleProvider>
    )
  );
const network = async (to: boolean) => {
  online = to;
  await act(async () => void window.dispatchEvent(new Event(to ? "online" : "offline")));
};

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  locale = await koreanLocale();
  await import("./WaitScene");
  online = true;
  reduced = false;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion") && reduced,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await wait(1_000);
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("첫 로딩의 층", () => {
  it("0.3초까지는 아무것도 없고, 6.5초에 「연결이 느려요」가 선다", async () => {
    await show(<RestoringScreen />);
    await wait(SHOW_MS - 1);
    expect(layer()).toBeNull();
    await wait(1);
    expect(layer()!.dataset.act).toBe("roll");
    expect(face()).toBeNull();
    await wait(1_100);
    // 큰 그림이 오지 않았다: 작은 얼굴이 대신 서서 기운다.
    expect(face()!.dataset.motion).toBe("full");
    expect(said()).toEqual([]);
    await wait(WAIT_SLOW_MS);
    expect(layer()!.dataset.act).toBe("play");
    expect(said()).toEqual(["연결이 느려요"]);
  });

  it("움직임 줄이기에서는 놀 때가 되어도 멈춘 첫 칸 그대로다", async () => {
    reduced = true;
    await show(<RestoringScreen />);
    const still = () => layer()!.querySelector<HTMLElement>('[data-cometto-sprite] [data-shown="true"]')!.dataset.move;
    await wait(SHOW_MS + 100);
    expect(still()).toBe("roll");
    await wait(4_000);
    expect(layer()!.dataset.act).toBe("play");
    expect(still()).toBe("roll");
    // 서 있는 그림이 와 있어도, 물러날 때 자세를 바꾸지 않는다.
    await act(async () => void layer()!.querySelector(".cometto-stand")!.dispatchEvent(new Event("load")));
    await show(null);
    expect(layer()!.dataset.act).toBe("leave");
    expect(still()).toBe("roll");
  });

  it("끊기면 멈추고 그렇다고 말하고, 다시 붙으면 다시 연결됐다고 말한다", async () => {
    await show(<RestoringScreen />);
    await wait(1_500);
    await network(false);
    expect(layer()!.dataset.act).toBe("off");
    expect(face()!.dataset.motion).toBe("still");
    expect(said()).toEqual(["오프라인이에요", "연결되면 자동으로 이어져요."]);
    await network(true);
    expect(layer()!.dataset.act).toBe("roll");
    expect(said()).toEqual(["다시 연결됐어요"]);
  });

  it("준비되면 하던 말을 든 채 물러나고 0.3초 뒤에 없다", async () => {
    await show(<RestoringScreen />);
    await wait(7_500);
    await show(null);
    expect(layer()!.dataset.act).toBe("leave");
    expect(said()).toEqual(["연결이 느려요"]);
    await wait(320);
    expect(layer()).toBeNull();
  });
});
