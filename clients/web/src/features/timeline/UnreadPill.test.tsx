// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  UNREAD_PILL_BADGE_CLASS,
  UNREAD_PILL_CLASS,
  UnreadPill,
  jumpLatestAriaLabel,
  jumpLatestLabel,
  jumpUnreadAriaLabel,
  jumpUnreadLabel,
} from "./UnreadPill";
import { koreanFormatMessage } from "@/testing/koLocale";

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  host?.remove();
  host = null;
});

function mount(node: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(node);
  });
  return host;
}

describe("UnreadPill", () => {
  it("위 화살표와 문장형 aria-label로 한 탭 스톱이다", () => {
    const clicks: number[] = [];
    const root = mount(
      createElement(UnreadPill, {
        direction: "up",
        testId: "jump-unread",
        count: 3,
        label: jumpUnreadLabel(koreanFormatMessage, 3),
        accessibleLabel: jumpUnreadAriaLabel(koreanFormatMessage, 3),
        onClick: () => clicks.push(1),
      })
    );
    const button = root.querySelector<HTMLButtonElement>(
      "[data-testid='jump-unread']"
    );
    expect(button).not.toBeNull();
    if (!button) throw new Error("missing pill");
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("data-direction")).toBe("up");
    expect(button.getAttribute("data-state")).toBe("open");
    expect(button.getAttribute("aria-label")).toBe("위쪽의 새 메시지 3개 보기");
    expect(button.querySelector("span")?.textContent).toBe("새 메시지");
    const badge = button.querySelector<HTMLElement>("[data-unread-pill-badge]");
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("3");
    expect(badge?.hasAttribute("data-numeric")).toBe(true);
    expect(badge?.className).toBe(UNREAD_PILL_BADGE_CLASS);
    expect(badge?.className).toContain("bg-primary");
    expect(badge?.className).toContain("text-on-primary");
    expect(button.hasAttribute("data-unread-pill")).toBe(true);
    expect(button.className).toContain("h-control");
    expect(button.className).toContain("rounded-full");
    expect(button.className).toContain("toolbar-float");
    expect(button.className).toContain("font-semibold");
    expect(button.className).not.toContain("border-line-strong");
    expect(button.className).not.toContain("shadow-lg");
    expect(button.className).toContain("tap-target");
    expect(button.querySelector("[data-numeric]")?.textContent).toBe("3");
    expect(button.tabIndex).toBe(0);
    expect(button.className).toBe(UNREAD_PILL_CLASS);

    act(() => {
      button.click();
    });
    expect(clicks).toEqual([1]);

    act(() => {
      button.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
    });
    // Native buttons activate on Enter. jsdom does not synthesize click from
    // keydown, so the contract we can lock is: one real button, one tab stop.
    expect(button.tagName).toBe("BUTTON");
  });

  it("아래 필은 같은 옷을 입고 최신으로 간다", () => {
    const root = mount(
      createElement(UnreadPill, {
        direction: "down",
        testId: "jump-latest",
        count: 2,
        label: jumpLatestLabel(koreanFormatMessage, 2),
        accessibleLabel: jumpLatestAriaLabel(koreanFormatMessage, 2),
        onClick: () => undefined,
      })
    );
    const button = root.querySelector("[data-testid='jump-latest']");
    expect(button?.getAttribute("data-direction")).toBe("down");
    expect(button?.getAttribute("aria-label")).toBe("새 메시지 2개 보기");
    expect(button?.querySelector("span")?.textContent).toBe("새 메시지");
    expect(button?.querySelector("[data-unread-pill-badge]")?.textContent).toBe("2");
    expect(button?.className).toBe(UNREAD_PILL_CLASS);
  });

  it("쌓인 것이 없으면 최신 이동 문장이고 수 배지가 없다", () => {
    expect(jumpLatestAriaLabel(koreanFormatMessage, 0)).toBe("최신 메시지로 이동");
    expect(jumpLatestLabel(koreanFormatMessage, 0)).toBe("최신 메시지로 이동");
    const root = mount(
      createElement(UnreadPill, {
        direction: "down",
        testId: "jump-latest",
        count: 0,
        label: jumpLatestLabel(koreanFormatMessage, 0),
        accessibleLabel: jumpLatestAriaLabel(koreanFormatMessage, 0),
        onClick: () => undefined,
      })
    );
    const button = root.querySelector("[data-testid='jump-latest']");
    expect(button?.textContent).toBe("최신 메시지로 이동");
    expect(button?.querySelector("[data-unread-pill-badge]")).toBeNull();
  });

  it("상단 접근명만 「위쪽의」를 붙인다", () => {
    expect(jumpUnreadAriaLabel(koreanFormatMessage, 5)).toBe("위쪽의 새 메시지 5개 보기");
    expect(jumpLatestAriaLabel(koreanFormatMessage, 5)).toBe("새 메시지 5개 보기");
  });

  it("99를 넘으면 보이는 배지는 「99+」이고 낭독 이름은 정확한 수를 지킨다", () => {
    const root105 = mount(
      createElement(UnreadPill, {
        direction: "down",
        testId: "jump-latest",
        count: 105,
        label: jumpLatestLabel(koreanFormatMessage, 105),
        accessibleLabel: jumpLatestAriaLabel(koreanFormatMessage, 105),
        onClick: () => undefined,
      })
    );
    const button105 = root105.querySelector("[data-testid='jump-latest']");
    expect(button105?.querySelector("[data-unread-pill-badge]")?.textContent).toBe("99+");
    expect(button105?.getAttribute("aria-label")).toBe("새 메시지 105개 보기");
    expect(button105?.getAttribute("data-new-count")).toBe("105");

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();

    const rootUp = mount(
      createElement(UnreadPill, {
        direction: "up",
        testId: "jump-unread",
        count: 105,
        label: jumpUnreadLabel(koreanFormatMessage, 105),
        accessibleLabel: jumpUnreadAriaLabel(koreanFormatMessage, 105),
        onClick: () => undefined,
      })
    );
    const buttonUp = rootUp.querySelector("[data-testid='jump-unread']");
    expect(buttonUp?.querySelector("[data-unread-pill-badge]")?.textContent).toBe("99+");
    expect(buttonUp?.getAttribute("aria-label")).toBe("위쪽의 새 메시지 105개 보기");

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();

    const root99 = mount(
      createElement(UnreadPill, {
        direction: "down",
        testId: "jump-latest",
        count: 99,
        label: jumpLatestLabel(koreanFormatMessage, 99),
        accessibleLabel: jumpLatestAriaLabel(koreanFormatMessage, 99),
        onClick: () => undefined,
      })
    );
    expect(root99.querySelector("[data-unread-pill-badge]")?.textContent).toBe("99");
  });

  it("사라짐 중(leaving)에는 포인터·탭·테스트 표지를 내려놓고 animationend 뒤 정리한다", () => {
    const clicks: number[] = [];
    const exited: number[] = [];
    const root = mount(
      createElement(UnreadPill, {
        direction: "down",
        testId: "jump-latest",
        count: 2,
        label: jumpLatestLabel(koreanFormatMessage, 2),
        accessibleLabel: jumpLatestAriaLabel(koreanFormatMessage, 2),
        leaving: true,
        onExited: () => exited.push(1),
        onClick: () => clicks.push(1),
      })
    );
    expect(root.querySelector("[data-testid='jump-latest']")).toBeNull();
    const leaving = root.querySelector<HTMLButtonElement>("[data-pill-leaving='jump-latest']");
    expect(leaving).not.toBeNull();
    expect(leaving?.getAttribute("data-state")).toBe("closed");
    expect(leaving?.getAttribute("aria-hidden")).toBe("true");
    expect(leaving?.tabIndex).toBe(-1);
    act(() => {
      leaving?.click();
    });
    expect(clicks).toEqual([]);
    act(() => {
      leaving?.dispatchEvent(new Event("animationend", { bubbles: true }));
    });
    expect(exited).toEqual([1]);
  });
});

const timelineSource = readFileSync(
  join(process.cwd(), "src/features/timeline/Timeline.tsx"),
  "utf8"
);

describe("하단 필 회귀", () => {
  it("Timeline이 lucide-react를 직접 import하지 않는다", () => {
    expect(timelineSource).not.toContain("from \"lucide-react\"");
  });
});
