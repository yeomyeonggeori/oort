// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HuddleHotkeys } from "./HuddleHotkeys";
import type { HuddleToggle } from "./useHuddleToggle";

// #2766 — 허들 단축키 동작 규율:
//   · 단축키 입력 칸([data-testid="shortcut-capture"]) 안에서는 시작 · 참가 · 나가기 · 마이크 모두 건너뛴다.
//   · 열린 모달([role="dialog"] · [role="alertdialog"] · [aria-modal="true"]) 위에서는 시작 · 참가를 막고,
//     통화 중 조작(나가기 · 마이크)은 모달 위에서도 동작한다.

const toggleMock = vi.hoisted(() => ({
  value: {
    action: "start" as HuddleToggle["action"],
    run: vi.fn(),
    canMute: false,
    toggleMute: vi.fn(),
  },
}));

vi.mock("./useHuddleToggle", () => ({
  useHuddleToggle: () => toggleMock.value,
}));
vi.mock("@/features/channels/useCreateChannel", () => ({ useCreateChannelOpen: () => false }));
vi.mock("@/features/channels/useAddChannelMember", () => ({ useAddChannelMemberOpen: () => false }));
vi.mock("@/features/routing/useAgentProfile", () => ({ useAgentProfileOpen: () => false }));
vi.mock("@/features/workspace/useAddWorkspace", () => ({ useAddWorkspaceOpen: () => false }));

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
beforeAll(() => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(HuddleHotkeys)));
}

function fireKey(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

const CMD_SHIFT_H: KeyboardEventInit = { key: "H", code: "KeyH", metaKey: true, shiftKey: true };
const CMD_SHIFT_SPACE: KeyboardEventInit = { key: " ", code: "Space", metaKey: true, shiftKey: true };

beforeEach(() => {
  toggleMock.value = {
    action: "start",
    run: vi.fn(),
    canMute: false,
    toggleMute: vi.fn(),
  };
  document.body.innerHTML = "";
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

describe("HuddleHotkeys: 모달 · 단축키 입력 칸 가드 (#2766)", () => {
  it("열린 모달(dialog · alertdialog · aria-modal) 위에서는 시작 · 참가가 0번이다", () => {
    mount();
    const cases: Array<() => HTMLElement> = [
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "dialog");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "alertdialog");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("aria-modal", "true");
        return el;
      },
    ];

    for (const action of ["start", "join"] as const) {
      for (const build of cases) {
        toggleMock.value.action = action;
        const modal = build();
        document.body.append(modal);
        const event = fireKey(modal, CMD_SHIFT_H);
        expect(event.defaultPrevented).toBe(false);
        expect(toggleMock.value.run).not.toHaveBeenCalled();
        modal.remove();
      }
    }
  });

  it("모달이 없으면 시작 · 참가가 동작하고 기본 동작을 막는다", () => {
    mount();
    const event = fireKey(document.body, CMD_SHIFT_H);
    expect(event.defaultPrevented).toBe(true);
    expect(toggleMock.value.run).toHaveBeenCalledTimes(1);
  });

  it("단축키 입력 칸([data-testid='shortcut-capture']) 안에서는 시작 · 나가기 · 마이크 모두 0번이다", () => {
    toggleMock.value = {
      action: "leave",
      run: vi.fn(),
      canMute: true,
      toggleMute: vi.fn(),
    };
    mount();

    const capture = document.createElement("button");
    capture.setAttribute("data-testid", "shortcut-capture");
    document.body.append(capture);

    const leaveEvent = fireKey(capture, CMD_SHIFT_H);
    const muteEvent = fireKey(capture, CMD_SHIFT_SPACE);
    expect(leaveEvent.defaultPrevented).toBe(false);
    expect(muteEvent.defaultPrevented).toBe(false);
    expect(toggleMock.value.run).not.toHaveBeenCalled();
    expect(toggleMock.value.toggleMute).not.toHaveBeenCalled();

    toggleMock.value.action = "start";
    const startEvent = fireKey(capture, CMD_SHIFT_H);
    expect(startEvent.defaultPrevented).toBe(false);
    expect(toggleMock.value.run).not.toHaveBeenCalled();
  });

  it("통화 중에는 열린 모달 위에서도 나가기(⌘⇧H)와 마이크(⌘⇧Space)가 동작한다", () => {
    toggleMock.value = {
      action: "leave",
      run: vi.fn(),
      canMute: true,
      toggleMute: vi.fn(),
    };
    mount();

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);

    const muteEvent = fireKey(modal, CMD_SHIFT_SPACE);
    expect(muteEvent.defaultPrevented).toBe(true);
    expect(toggleMock.value.toggleMute).toHaveBeenCalledTimes(1);

    const leaveEvent = fireKey(modal, CMD_SHIFT_H);
    expect(leaveEvent.defaultPrevented).toBe(true);
    expect(toggleMock.value.run).toHaveBeenCalledTimes(1);
  });
});
