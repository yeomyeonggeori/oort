// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { OpenInApp } from "./OpenInApp";

const shell = vi.hoisted(() => ({ tauri: false }));
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  get IS_TAURI() {
    return shell.tauri;
  },
}));
const openGetApp = vi.hoisted(() => vi.fn());
vi.mock("./getAppStore", () => ({ openGetApp }));

const WS = "00000000-0000-7000-8000-000000000001";
const CHANNEL = "00000000-0000-7000-8000-000000000201";
let korean: AppLocale;
let root: Root | null = null;
let focused = true;
const button = () => document.querySelector<HTMLAnchorElement>('[data-testid="open-in-app"]');

beforeAll(async () => {
  korean = await koreanLocaleForTest();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // 시험하는 맥의 앱을 건드리지 않는다.
  document.addEventListener("click", (event) => event.preventDefault());
});
beforeEach(() => {
  shell.tauri = false;
  focused = true;
  openGetApp.mockClear();
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mount(props: Partial<Parameters<typeof OpenInApp>[0]> = {}) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root!.render(
      <LocaleContext.Provider value={korean}>
        <OpenInApp placement="row" workspaceId={WS} channelId={CHANNEL} {...props} />
      </LocaleContext.Provider>
    )
  );
}

describe("「앱에서 열기」 (#8092)", () => {
  it("주소에는 워크스페이스와 채널의 id만 있다", () => {
    mount();
    expect(button()!.getAttribute("href")).toBe(`oort://open?ws=${WS}&channel=${CHANNEL}`);
    expect(button()!.textContent).toBe("앱에서 열기");
  });

  it("대화가 아닌 화면에서는 워크스페이스만 싣고, 접힌 옆줄에서는 로고가 이름을 말한다", () => {
    mount({ placement: "rail", channelId: null });
    expect(button()!.getAttribute("href")).toBe(`oort://open?ws=${WS}`);
    expect(button()!.getAttribute("aria-label")).toBe("앱에서 열기");
    expect(button()!.textContent).toBe("");
  });

  it("창이 그대로 앞에 있으면 1.5초 뒤에 「앱 받기」가 열린다", () => {
    mount();
    act(() => button()!.click());
    vi.advanceTimersByTime(1_499);
    expect(openGetApp).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(openGetApp.mock.calls).toEqual([[button()]]);
  });

  it("앱이 떠서 창이 가려지거나 초점을 잃으면 열지 않는다", () => {
    mount();
    for (const leave of [
      () => window.dispatchEvent(new Event("blur")),
      () => window.dispatchEvent(new Event("pagehide")),
      () => document.dispatchEvent(new Event("visibilitychange")),
      () => (focused = false),
    ]) {
      act(() => button()!.click());
      leave();
      vi.advanceTimersByTime(5_000);
      expect(openGetApp).not.toHaveBeenCalled();
    }
  });

  it("서랍에서는 서랍을 닫고 연다", () => {
    const leaveDrawer = vi.fn();
    mount({ leaveDrawer });
    act(() => button()!.click());
    vi.advanceTimersByTime(1_500);
    expect(leaveDrawer).toHaveBeenCalledTimes(1);
    expect(openGetApp.mock.calls).toEqual([[null]]);
  });

  it("맥 앱 안에는 없다", () => {
    shell.tauri = true;
    mount();
    expect(button()).toBeNull();
  });
});
