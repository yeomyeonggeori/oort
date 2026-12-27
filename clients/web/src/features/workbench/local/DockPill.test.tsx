// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneMark } from "@momo/core/features/workbench/paneStatus";
import { setTitlebarSlot } from "@/app/titlebarSlot";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { DockPill } from "./DockPill";
import type { DockTab } from "./DockTabs";

// #8091 창 머리의 터미널 알약: 숨긴 터미널의 상태를 창에서 한 줄로 말한다. 여기서는 무엇을 말하고 언제 서지 않는지를 잰다. 눌리는지(창 끌기
// 띠 위)는 AppTitlebar.shell.test.tsx가, 고른 세션이 열리는지는 LocalTerminalDock.side.test.tsx가 본다.

const session = (id: string, mark: PaneMark | undefined, name = id): DockTab => ({
  id,
  name,
  summary: name,
  tip: name,
  folder: null,
  icon: null,
  mark,
  detail: null,
  remote: false,
  shared: null,
  shareFailed: false,
});

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root;
let slot: HTMLElement;
let locale: AppLocale;
const onPick = vi.fn();
const onNew = vi.fn();
const onSettle = vi.fn();

const pill = () => slot.querySelector<HTMLElement>('[data-testid="terminal-pill"]');
const list = () => document.querySelector<HTMLElement>('[data-testid="terminal-pill-list"]');

function show(...marks: (PaneMark | undefined)[]) {
  const tabs = marks.map((mark, i) => session(`p${i + 1}`, mark));
  act(() =>
    root.render(
      createElement(LocaleProvider, { locale, children: createElement(DockPill, { tabs, shown: [], onPick, onNew, onSettle }) })
    )
  );
}

async function openList() {
  act(() => {
    pill()!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    pill()!.click();
  });
  await vi.waitFor(() => expect(list()).not.toBeNull());
}

beforeAll(async () => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  locale = await koreanLocale();
});

beforeEach(() => {
  slot = document.createElement("div");
  const host = document.createElement("div");
  document.body.append(slot, host);
  setTitlebarSlot(slot);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  setTitlebarSlot(null);
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("알약이 하는 말", () => {
  it("답을 기다리는 세션이 몇이든 「응답 필요」에는 수가 없다. 도는 세션만 센다", () => {
    show("waiting", "waiting", "waiting", "running", "running", "done");
    expect(pill()?.textContent).toBe("응답 필요실행 중 2");
    expect(pill()?.querySelector('[data-state-word="waiting"]')?.textContent).not.toMatch(/\d/);
    expect(pill()?.getAttribute("aria-label")).toBe("내 터미널, 응답 필요, 실행 중 2");
    show("waiting", "waiting");
    expect(pill()?.textContent).toBe("응답 필요");
  });

  it("끝난 것만 있으면 「끝남」, 실패한 턴이 있으면 「실패」다. 도는 것이 있으면 둘 다 말하지 않는다", () => {
    show("done", "idle");
    expect(pill()?.textContent).toBe("끝남");
    show("done", "failed");
    expect(pill()?.textContent).toBe("실패");
    show("done", "failed", "running");
    expect(pill()?.textContent).toBe("실행 중 1");
  });

  it("세션이 없거나, 쉬거나, 아직 시작하지 않은 세션뿐이면 서지 않는다", () => {
    show();
    expect(slot.childElementCount).toBe(0);
    show("idle", undefined);
    expect(slot.childElementCount).toBe(0);
    show("running");
    expect(slot.childElementCount).toBe(1);
  });

  it("창 머리가 없는 화면(설정)에서는 서지 않는다", () => {
    show("running");
    act(() => setTitlebarSlot(null));
    expect(document.querySelector('[data-testid="terminal-pill"]')).toBeNull();
  });
});

describe("내 세션 목록", () => {
  it("누르면 세션마다 이름과 상태가 서고, 고르면 그 세션을 연다", async () => {
    show("running", "waiting", "idle");
    await openList();
    const rows = [...list()!.querySelectorAll<HTMLElement>('[data-testid="terminal-pill-row"]')];
    expect(rows.map((row) => row.textContent)).toEqual(["p1실행 중", "p2응답 필요", "p3"]);
    act(() => rows[1]!.click());
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0]![0]).toBe("p2");
    // 고른 뒤에는 캐럿이 알약이 아니라 연 터미널로 간다.
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalledTimes(1));
    expect(list()).toBeNull();
  });

  it("「새 세션」도 여기서 연다", async () => {
    show("done");
    await openList();
    act(() => list()!.querySelector<HTMLElement>('[data-testid="terminal-pill-new"]')!.click());
    expect([onNew.mock.calls.length, onPick.mock.calls.length]).toEqual([1, 0]);
  });
});
