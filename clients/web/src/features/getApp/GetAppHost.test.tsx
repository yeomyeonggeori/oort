// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeQr, qrModulePath } from "@momo/core/lib/qr";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { GetAppHost } from "./GetAppHost";
import { closeGetApp, getAppAddress, openGetApp } from "./getAppStore";

// 창이 실제로 서는 모양 · 두 엔진 · 글쇠 · 로그인 앞뒤는 `getApp.browser.test.ts`가 본다. 여기서는 갈래와 주소만 본다.

const shell = vi.hoisted(() => ({ tauri: false }));
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  get IS_TAURI() {
    return shell.tauri;
  },
}));

let korean: AppLocale;
let root: Root | null = null;
let narrow = false;
const fetched = vi.fn();
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (id: string) => act(async () => q(id)!.click());

beforeAll(async () => {
  korean = await koreanLocaleForTest();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // 바깥 주소와 앱 주소는 적기만 한다. jsdom은 어디로도 가지 않는다.
  document.addEventListener("click", (event) => (event.target as Element).closest("a") && event.preventDefault());
});

beforeEach(() => {
  shell.tauri = false;
  narrow = false;
  fetched.mockReset();
  vi.stubGlobal("fetch", fetched);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(width < 600px)" && narrow,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});

afterEach(async () => {
  await act(async () => closeGetApp());
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

async function mount() {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<LocaleContext.Provider value={korean}><GetAppHost /></LocaleContext.Provider>));
}
const shown = () => vi.waitFor(() => expect(q("get-app-window")).not.toBeNull());
const gone = () => vi.waitFor(() => expect(q("get-app-window")).toBeNull());
const goTo = (hash: string) =>
  act(async () => {
    window.location.hash = hash;
    await new Promise((done) => setTimeout(done, 20));
  });

describe("「앱 받기」 창 (#8092)", () => {
  it("컴퓨터: 받기를 누르면 두 걸음이 되고, 닫았다 열면 처음부터다. 저절로 나가는 요청은 없다", async () => {
    await mount();
    expect(q("get-app-window")).toBeNull();
    await act(async () => openGetApp(null));
    await shown();
    expect(q("get-app-window")!.dataset.on).toBe("computer");
    const mac = q("get-app-mac")!;
    expect([mac.getAttribute("href"), mac.getAttribute("target"), mac.getAttribute("rel")]).toEqual(["https://app.oor7.com/", "_blank", "noopener noreferrer"]);
    expect(q("get-app-open")!.getAttribute("href")).toBe("oort://open");
    expect(q("get-app-steps")).toBeNull();

    await press("get-app-mac");
    expect(q("get-app-steps")!.querySelectorAll("li")).toHaveLength(2);
    expect(q("get-app-mac")).toBeNull();
    expect(q("get-app-qr")).toBeNull();
    expect(q("get-app-open")!.getAttribute("href")).toBe("oort://open");
    expect(document.activeElement?.textContent).toBe("oort 앱");

    await act(async () => closeGetApp());
    await gone();
    await act(async () => openGetApp(null));
    await shown();
    expect(q("get-app-steps")).toBeNull();
    expect(q("get-app-mac")).not.toBeNull();
    expect(fetched).not.toHaveBeenCalled();
  });

  it("QR은 이 웹의 주소와 길만 담는다. 보던 대화도 사람도 싣지 않는다", async () => {
    window.history.replaceState(null, "", "/?from=mail#/c/0199eeee?msg=secret");
    expect(getAppAddress()).toBe(`${window.location.origin}/#/get-app`);
    await mount();
    await act(async () => openGetApp(null));
    await shown();
    expect(q("get-app-qr")!.querySelector("path")!.getAttribute("d")).toBe(qrModulePath(encodeQr(`${window.location.origin}/#/get-app`).modules).d);
  });

  it("폰 폭: 받는 법을 글로 말하고, 「맥에서」가 주소를 건넨다", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    narrow = true;
    await mount();
    await act(async () => openGetApp(null));
    await shown();
    expect(q("get-app-window")!.dataset.on).toBe("phone");
    expect(q("get-app-how")!.textContent).toBe("지금은 팀에서 보낸 TestFlight 초대로 받아요.메일의 초대를 열면 애플의 시험판 앱에서 받아요.");
    expect(q("get-app-mac")).toBeNull();
    expect(q("get-app-qr")).toBeNull();
    expect(q("get-app-copy")).toBeNull();
    await press("get-app-on-mac");
    expect(document.activeElement?.textContent).toBe("맥에서 이 주소를 열어 주세요.");
    await press("get-app-copy");
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/#/get-app`);
    expect(q("get-app-copy")!.textContent).toBe("복사했어요");
  });

  it("가로로 눕힌 폰은 폭이 넓어도 폰이다", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148");
    await mount();
    await act(async () => openGetApp(null));
    await shown();
    expect(q("get-app-window")!.dataset.on).toBe("phone");
    vi.restoreAllMocks();
  });

  it("주소로 열고, 닫으면 있던 곳으로 돌아간다. 주소는 창이 떠 있는 동안 남는다", async () => {
    window.history.replaceState(null, "", "#/get-app");
    await mount();
    await shown();
    expect(window.location.hash).toBe("#/get-app");
    await act(async () => closeGetApp());
    await gone();
    expect(window.location.hash).toBe("#/");

    await goTo("#/c/0199eeee");
    expect(q("get-app-window")).toBeNull();
    await goTo("#/get-app");
    await shown();
    await act(async () => closeGetApp());
    await gone();
    expect(window.location.hash).toBe("#/c/0199eeee");
  });

  it("다른 주소는 가로채지 않는다", async () => {
    await mount();
    for (const hash of ["#/", "#/join?code=abc", "#join?code=abc", "#/get-apple", "#/c/get-app", "#/settings?section=get-app"]) {
      await goTo(hash);
      expect(q("get-app-window"), hash).toBeNull();
      expect(window.location.hash).toBe(hash);
    }
  });

  it("맥 앱에는 이 창이 없다", async () => {
    shell.tauri = true;
    window.history.replaceState(null, "", "#/get-app");
    await mount();
    await act(async () => openGetApp(null));
    await act(async () => new Promise((done) => setTimeout(done, 50)));
    expect(q("get-app-window")).toBeNull();
  });
});
