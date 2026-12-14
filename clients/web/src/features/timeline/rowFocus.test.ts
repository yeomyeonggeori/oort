// @vitest-environment jsdom

import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createRowDialogFocusTarget,
  focusRowStation,
  focusRowStationBySeq,
  scheduleFocusRowStationBySeq,
  handoffRowFocusToPreferred,
  isKeyboardRowFocus,
  nextRovingIndex,
  normalizeRow,
  useRowRovingFocus,
} from "./rowFocus";
import { restoreDialogOpenerFocus } from "@/design/ui/dialog";

function stubFocusVisible(el: HTMLElement, visible: boolean) {
  const proto = HTMLElement.prototype.matches;
  return vi.spyOn(el, "matches").mockImplementation(function (
    this: HTMLElement,
    selectors: string
  ) {
    if (selectors === ":focus-visible") {
      return visible && document.activeElement === this;
    }
    return proto.call(this, selectors);
  });
}

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let offsetParentDescriptor: PropertyDescriptor | undefined;
let mountedRoot: Root | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom에는 layout engine이 없어 offsetParent가 항상 null이다. rowFocus가
  // display:none 구성원을 버리는 제품 분기를 유지한 채, 이 픽스처의 붙어 있는
  // 버튼만 실제로 보이는 것으로 번역한다.
  offsetParentDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "offsetParent"
  );
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() {
      return this.parentElement;
    },
  });
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  document.body.replaceChildren();
});

afterAll(() => {
  if (offsetParentDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      "offsetParent",
      offsetParentDescriptor
    );
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "offsetParent");
  }
  delete reactActEnvironment.IS_REACT_ACT_ENVIRONMENT;
});

function action(kind?: "primary"): HTMLButtonElement {
  const button = document.createElement("button");
  button.setAttribute("data-row-action", kind ?? "");
  return button;
}

function RovingRow() {
  const ref = useRef<HTMLDivElement>(null);
  return createElement(
    "div",
    { ref, onKeyDown: useRowRovingFocus(ref), "data-testid": "row" },
    createElement("button", {
      "data-row-action": "primary",
      "data-testid": "primary",
    }),
    createElement("button", {
      "data-row-action": "",
      "data-testid": "secondary",
    })
  );
}

function mountRovingRow(): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  act(() => mountedRoot?.render(createElement(RovingRow)));
  return host.querySelector<HTMLElement>('[data-testid="row"]')!;
}

// 행 하나가 키보드에 얼마를 청구하는가를 정하는 산수. 위아래는 타임라인의
// 스크롤이므로 이 함수는 좌우만 안다.
describe("nextRovingIndex", () => {
  it("→는 다음으로 가고 끝에서 처음으로 돈다", () => {
    expect(nextRovingIndex(0, 3, "ArrowRight")).toBe(1);
    expect(nextRovingIndex(2, 3, "ArrowRight")).toBe(0);
  });

  it("←는 이전으로 가고 처음에서 끝으로 돈다", () => {
    expect(nextRovingIndex(2, 3, "ArrowLeft")).toBe(1);
    expect(nextRovingIndex(0, 3, "ArrowLeft")).toBe(2);
  });

  it("위아래는 이 그룹의 키가 아니다: 타임라인이 스크롤해야 한다", () => {
    expect(nextRovingIndex(0, 3, "ArrowDown")).toBeNull();
    expect(nextRovingIndex(0, 3, "ArrowUp")).toBeNull();
  });

  it("Home·End도 넘긴다: 스크롤 컨테이너의 처음과 끝이 먼저다", () => {
    expect(nextRovingIndex(1, 3, "Home")).toBeNull();
    expect(nextRovingIndex(1, 3, "End")).toBeNull();
  });

  it("Enter·Tab·문자는 그대로 통과시킨다", () => {
    for (const key of ["Enter", " ", "Tab", "a", "Escape"]) {
      expect(nextRovingIndex(0, 2, key)).toBeNull();
    }
  });

  it("컨트롤이 하나뿐인 행에서는 제자리다", () => {
    expect(nextRovingIndex(0, 1, "ArrowRight")).toBe(0);
    expect(nextRovingIndex(0, 1, "ArrowLeft")).toBe(0);
  });

  it("빈 그룹은 아무 데도 가지 않는다", () => {
    expect(nextRovingIndex(0, 0, "ArrowRight")).toBeNull();
  });
});

describe("normalizeRow", () => {
  it("구성원이 없으면 행 자신만 탭 정거장으로 만든다", () => {
    const row = document.createElement("div");

    normalizeRow(row);

    expect(row.tabIndex).toBe(0);
  });

  it("구성원이 생기면 행 정거장을 내리고 primary 하나를 우선한다", () => {
    const row = document.createElement("div");
    const secondary = action();
    const primary = action("primary");
    row.tabIndex = 0;
    row.append(secondary, primary);

    normalizeRow(row);

    expect(row.hasAttribute("tabindex")).toBe(false);
    expect(secondary.tabIndex).toBe(-1);
    expect(primary.tabIndex).toBe(0);
  });

  it("행 안에서 이미 focused인 구성원을 로빙 정거장으로 보존한다", () => {
    const row = document.createElement("div");
    const primary = action("primary");
    const focused = action();
    row.append(primary, focused);
    document.body.append(row);
    focused.focus();

    normalizeRow(row);

    expect(document.activeElement).toBe(focused);
    expect(primary.tabIndex).toBe(-1);
    expect(focused.tabIndex).toBe(0);
  });

  it("actionable 행은 rest에서 행이 정거장이고 아바타를 승격하지 않는다", () => {
    const row = document.createElement("div");
    row.dataset.actionable = "true";
    const avatar = action();
    row.append(avatar);

    normalizeRow(row);

    expect(row.tabIndex).toBe(0);
    expect(avatar.tabIndex).toBe(-1);
  });

  it("행이 포커스를 들고 있으면 구성원이 생겨도 tabindex를 떼지 않는다", () => {
    const row = document.createElement("div");
    row.dataset.actionable = "true";
    row.tabIndex = 0;
    document.body.append(row);
    row.focus();
    const primary = action("primary");
    row.append(primary);

    normalizeRow(row);

    expect(document.activeElement).toBe(row);
    expect(row.tabIndex).toBe(0);
    expect(primary.tabIndex).toBe(-1);
  });

  it("핸드오프 후 포커스된 primary만 정거장이다", () => {
    const row = document.createElement("div");
    row.dataset.actionable = "true";
    row.tabIndex = 0;
    const avatar = action();
    const primary = action("primary");
    row.append(avatar, primary);
    document.body.append(row);
    stubFocusVisible(row, true);
    row.focus();
    expect(isKeyboardRowFocus(row)).toBe(true);

    handoffRowFocusToPreferred(row);

    expect(document.activeElement).toBe(primary);
    expect(row.hasAttribute("tabindex")).toBe(false);
    expect(avatar.tabIndex).toBe(-1);
    expect(primary.tabIndex).toBe(0);
  });

  it("⋯(primary)가 없는 도구 막대(#5192: 메뉴가 빌 행)에서도 첫 행 단추로 핸드오프한다: 던지지도, 행에 남지도 않는다", () => {
    // 반응·답글만 가능한 행은 ⋯ 단추를 그리지 않는다. 핸드오프가 `primary`만 찾으면 초점이 행에 남아 도구 막대에 닿는 길이 없다.
    const row = document.createElement("div");
    row.dataset.actionable = "true";
    row.tabIndex = 0;
    const react = action();
    const reply = action();
    row.append(react, reply);
    document.body.append(row);
    stubFocusVisible(row, true);
    row.focus();
    expect(isKeyboardRowFocus(row)).toBe(true);

    expect(() => handoffRowFocusToPreferred(row)).not.toThrow();

    expect(document.activeElement).toBe(react);
    expect(react.tabIndex).toBe(0);
    expect(reply.tabIndex).toBe(-1);
  });

  it("비-focus-visible 포커스 진입 시 핸드오프 미발동", () => {
    const row = document.createElement("div");
    row.dataset.actionable = "true";
    const primary = action("primary");
    row.append(primary);
    document.body.append(row);
    normalizeRow(row);
    stubFocusVisible(row, false);
    row.focus();
    expect(isKeyboardRowFocus(row)).toBe(false);

    handoffRowFocusToPreferred(row);

    expect(document.activeElement).toBe(row);
    expect(row.tabIndex).toBe(0);
    expect(primary.tabIndex).toBe(-1);
  });

  it("비구성원 포커스 중 normalize를 다시 돌려도 아바타를 0으로 남기지 않는다", () => {
    const row = document.createElement("div");
    row.dataset.actionable = "true";
    const avatar = action();
    const card = document.createElement("button");
    const primary = action("primary");
    row.append(avatar, card, primary);
    document.body.append(row);
    card.focus();

    normalizeRow(row);
    normalizeRow(row);

    expect(avatar.tabIndex).toBe(-1);
    expect(primary.tabIndex).toBe(0);
    expect(row.hasAttribute("tabindex")).toBe(false);
    const memberStops = [avatar, primary].filter((el) => el.tabIndex >= 0);
    expect(memberStops).toHaveLength(1);
  });
});

describe("useRowRovingFocus DOM lifecycle", () => {
  it("늦게 마운트된 구성원을 MutationObserver가 -1로 재정규화한다", async () => {
    const row = mountRovingRow();
    const late = action();
    late.dataset.testid = "late";

    row.append(late);

    await vi.waitFor(() => expect(late.tabIndex).toBe(-1));
    expect(
      Array.from(row.querySelectorAll<HTMLElement>("[data-row-action]")).filter(
        (item) => item.tabIndex === 0
      )
    ).toHaveLength(1);
  });

  it("focusout은 행 안 이동을 보존하고 행을 떠날 때만 primary를 복원한다", () => {
    const row = mountRovingRow();
    const primary = row.querySelector<HTMLElement>('[data-testid="primary"]')!;
    const secondary = row.querySelector<HTMLElement>(
      '[data-testid="secondary"]'
    )!;
    const outside = document.createElement("button");
    document.body.append(outside);
    primary.tabIndex = -1;
    secondary.tabIndex = 0;
    secondary.focus();

    secondary.dispatchEvent(
      new FocusEvent("focusout", { bubbles: true, relatedTarget: primary })
    );
    expect(primary.tabIndex).toBe(-1);
    expect(secondary.tabIndex).toBe(0);

    secondary.dispatchEvent(
      new FocusEvent("focusout", { bubbles: true, relatedTarget: outside })
    );
    expect(primary.tabIndex).toBe(0);
    expect(secondary.tabIndex).toBe(-1);
  });
});

describe("focusRowStation", () => {
  it("actionable rest 정거장인 행 자신에 포커스를 둔다", () => {
    const row = document.createElement("div");
    row.dataset.actionable = "true";
    row.dataset.testid = "timeline-message";
    row.dataset.seq = "12";
    const primary = action("primary");
    row.append(primary);
    document.body.append(row);

    focusRowStation(row);

    expect(document.activeElement).toBe(row);
    expect(row.tabIndex).toBe(0);
    expect(primary.tabIndex).toBe(-1);
  });

  it("data-seq로 착지 행을 고른다", () => {
    const row = document.createElement("div");
    row.dataset.testid = "timeline-message";
    row.dataset.seq = "41";
    document.body.append(row);

    expect(focusRowStationBySeq(41)).toBe(true);
    expect(document.activeElement).toBe(row);
    expect(focusRowStationBySeq(99)).toBe(false);
  });

  it("아직 없는 행은 기한 안에 재시도한다", () => {
    const times: number[] = [];
    let now = 0;
    scheduleFocusRowStationBySeq(7, {
      now: () => now,
      untilMs: 100,
      schedule: (fn, ms) => {
        times.push(ms);
        now += ms;
        fn();
        return 0;
      },
    });
    expect(times.length).toBeGreaterThan(0);

    const row = document.createElement("div");
    row.dataset.testid = "timeline-message";
    row.dataset.seq = "8";
    document.body.append(row);
    scheduleFocusRowStationBySeq(8);
    expect(document.activeElement).toBe(row);
  });
});

// #5747: 「최신 메시지로 이동」·「안 읽은 곳으로」는 부드러운 스크롤 도중에 착지 줄에 초점을 놓는다. 그 초점에 이어지는 ⋯ 넘겨주기가
// 스크롤을 막지 않으면 WebKit 이 진행 중인 스크롤을 끊는다(게이트 thread-hold L8 이 진짜 엔진에서 잰다). 여기서는 범위만 잠근다:
// 착지에 이어진 넘겨주기만 막고, 사람이 줄에 들어온 넘겨주기는 예전처럼 스크롤한다.
describe("착지 초점에 이어진 ⋯ 넘겨주기 (#5747)", () => {
  function landingRow(): { row: HTMLElement; primary: HTMLButtonElement } {
    const row = document.createElement("div");
    row.dataset.actionable = "true";
    const primary = action("primary");
    row.append(primary);
    document.body.append(row);
    return { row, primary };
  }

  it("착지(focusRowStation) 뒤 넘겨주기는 스크롤을 막는다", () => {
    const { row, primary } = landingRow();
    stubFocusVisible(row, true);
    const focus = vi.spyOn(primary, "focus");

    focusRowStation(row);
    handoffRowFocusToPreferred(row);

    expect(document.activeElement).toBe(primary);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("사람이 줄에 들어온 넘겨주기는 예전처럼 스크롤한다", () => {
    const { row, primary } = landingRow();
    row.tabIndex = 0;
    stubFocusVisible(row, true);
    const focus = vi.spyOn(primary, "focus");

    row.focus();
    handoffRowFocusToPreferred(row);

    expect(document.activeElement).toBe(primary);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus.mock.calls[0]?.[0]).toBeUndefined();
  });

  it("넘겨주기가 오지 않을 착지(키보드 초점 아님) 뒤에 사람이 들어오면 스크롤한다", () => {
    const { row, primary } = landingRow();
    const matches = stubFocusVisible(row, false);
    focusRowStation(row);
    row.blur();
    matches.mockRestore();
    stubFocusVisible(row, true);
    const focus = vi.spyOn(primary, "focus");

    row.focus();
    handoffRowFocusToPreferred(row);

    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus.mock.calls[0]?.[0]).toBeUndefined();
  });

  it("넘겨주기 전에 초점이 행을 떠나면 표시를 지운다: 다시 들어온 넘겨주기는 스크롤한다", () => {
    const row = mountRovingRow();
    row.dataset.actionable = "true";
    const primary = row.querySelector<HTMLButtonElement>('[data-testid="primary"]')!;
    const outside = document.createElement("button");
    document.body.append(outside);
    stubFocusVisible(row, true);
    focusRowStation(row);
    expect(document.activeElement).toBe(row);

    outside.focus();
    row.focus();
    const focus = vi.spyOn(primary, "focus");
    handoffRowFocusToPreferred(row);

    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus.mock.calls[0]?.[0]).toBeUndefined();
  });
});

describe("createRowDialogFocusTarget", () => {
  it("우선 단추가 살아 있으면 그 단추로 초점을 돌려준다", () => {
    const row = document.createElement("article");
    row.tabIndex = 0;
    const trigger = document.createElement("button");
    row.append(trigger);
    document.body.append(row);

    const target = createRowDialogFocusTarget({ current: trigger }, { current: row });
    expect(target.isConnected).toBe(true);
    expect(restoreDialogOpenerFocus(target)).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it("우선 단추가 문서에서 떨어졌으면 살아 있는 메시지 줄로 초점을 돌려준다", () => {
    const row = document.createElement("article");
    row.tabIndex = 0;
    const detachedTrigger = document.createElement("button");
    document.body.append(row);

    const primaryRef: { current: HTMLButtonElement | null } = { current: detachedTrigger };
    const target = createRowDialogFocusTarget(primaryRef, { current: row });
    expect(target.isConnected).toBe(true);
    expect(restoreDialogOpenerFocus(target)).toBe(true);
    expect(document.activeElement).toBe(row);

    // ref가 null로 비워진 경우도 동일하게 줄로 돌아간다.
    row.blur();
    primaryRef.current = null;
    expect(restoreDialogOpenerFocus(target)).toBe(true);
    expect(document.activeElement).toBe(row);
  });

  it("단추와 줄이 모두 문서에서 떨어졌으면 아무것도 하지 않는다", () => {
    const detachedRow = document.createElement("article");
    detachedRow.tabIndex = 0;
    const detachedTrigger = document.createElement("button");
    const rowFocus = vi.spyOn(detachedRow, "focus");
    const triggerFocus = vi.spyOn(detachedTrigger, "focus");

    const target = createRowDialogFocusTarget(
      { current: detachedTrigger },
      { current: detachedRow }
    );
    expect(target.isConnected).toBe(false);
    expect(restoreDialogOpenerFocus(target)).toBe(false);
    expect(triggerFocus).not.toHaveBeenCalled();
    expect(rowFocus).not.toHaveBeenCalled();
  });

  it("원래 줄이 떨어졌지만 같은 seq의 줄이 다시 그려졌으면 그 새 줄로 초점을 돌려준다 (#6587)", () => {
    const list = document.createElement("div");
    list.tabIndex = -1;
    document.body.append(list);

    const oldRow = document.createElement("article");
    oldRow.tabIndex = 0;
    const oldTrigger = document.createElement("button");

    const remountedRow = document.createElement("article");
    remountedRow.dataset.testid = "timeline-message";
    remountedRow.dataset.seq = "42";
    remountedRow.tabIndex = 0;
    list.append(remountedRow);

    const target = createRowDialogFocusTarget(
      { current: oldTrigger },
      { current: oldRow },
      { seq: 42, listContainer: { current: list } }
    );
    expect(target.isConnected).toBe(true);
    expect(restoreDialogOpenerFocus(target)).toBe(true);
    expect(document.activeElement).toBe(remountedRow);
  });

  it("원래 줄이 목록에서 사라져 그려지지 않으면 대화 목록 그릇으로 초점을 돌려준다 (#6587)", () => {
    const list = document.createElement("div");
    list.tabIndex = -1;
    document.body.append(list);

    const detachedRow = document.createElement("article");
    detachedRow.tabIndex = 0;
    const detachedTrigger = document.createElement("button");

    const target = createRowDialogFocusTarget(
      { current: detachedTrigger },
      { current: detachedRow },
      { seq: 42, listContainer: { current: list } }
    );
    expect(target.isConnected).toBe(true);
    expect(restoreDialogOpenerFocus(target)).toBe(true);
    expect(document.activeElement).toBe(list);
  });
});
