// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { IdleCheckState, IdleForegroundPort } from "@momo/core/features/workspace/idleAccountCheck";
import { koreanFormatMessage } from "@/testing/koLocale";
import { WorkspaceRail } from "./WorkspaceRail";
import { BADGE_TONE_CLASS, DOT_TONE_CLASS, idleWorkspaceMark } from "./sidebarBadge";
import { buildWorkspaceRailTiles, idleTileLabel, type WorkspaceRailAccountInput } from "./workspaceRailModel";
import { documentForegroundPort } from "./useIdleWorkspaceStates";

// =============================================================================
// #7200 (시안 5 K1 · ADR-0227 D10 · I-13) — 쉬는 워크스페이스 타일의 표지와 낭독 이름.
// 모름 · 불러오는 중 · 오류는 그리지 않고 그 상태를 말한다. 준비됨: 나를 부른 글 = 잉크 알약(수), 안 읽은 글만 = 호박 점.
// =============================================================================

vi.mock("@/features/workspace/useAddWorkspace", () => ({
  useOpenAddWorkspace: () => () => undefined,
}));
vi.mock("./useWorkspaceAvatar", () => ({
  useWorkspaceAvatar: () => undefined,
}));

const HERE = dirname(fileURLToPath(import.meta.url));
const RAIL_SOURCE = readFileSync(join(HERE, "./WorkspaceRail.tsx"), "utf8");

afterEach(() => {
  cleanup();
});

const NAMES = ["Design", "Product", "Platform", "Security"];
function accounts(count: number, current: number, reauth: readonly number[] = []): WorkspaceRailAccountInput[] {
  return Array.from({ length: count }, (_, idx) => {
    const slot = idx + 1;
    return {
      slot,
      workspaceId: `00000000-0000-7000-8000-00000000000${slot}`,
      workspaceName: NAMES[idx]!,
      state: reauth.includes(slot) ? ("reauth" as const) : ("ok" as const),
      current: slot === current,
    };
  });
}

const ready = (needsMe: number, hasUnread: boolean): IdleCheckState => ({
  kind: "ready",
  counts: { needsMe, hasUnread, inboxUnread: 0 },
  checkedAtMs: 1,
});
const UNKNOWN: IdleCheckState = { kind: "unknown" };
const LOADING: IdleCheckState = { kind: "loading" };
const ERROR: IdleCheckState = { kind: "error", reason: "server" };

function renderRail(props: {
  count?: number;
  current?: number;
  reauth?: readonly number[];
  idle?: (slot: number) => IdleCheckState;
  switchingSlot?: number | null;
}) {
  const current = props.current ?? 1;
  const rows = accounts(props.count ?? 4, current, props.reauth);
  const ui = (currentSlot: number, idle = props.idle) => (
    <MemoryRouter>
      <WorkspaceRail
        workspace={{ name: NAMES[currentSlot - 1], isPending: false, isError: false }}
        workspaceId={rows[currentSlot - 1]?.workspaceId ?? rows[0]!.workspaceId}
        accounts={rows}
        currentSlot={currentSlot}
        switchingSlot={props.switchingSlot ?? null}
        active={null}
        idleStateOf={idle}
      />
    </MemoryRouter>
  );
  const view = render(ui(current));
  return { ...view, rerenderAt: (slot: number, idle?: (slot: number) => IdleCheckState) => view.rerender(ui(slot, idle)) };
}

function tile(view: ReturnType<typeof render>, slot: number): HTMLElement {
  return view.container.querySelector<HTMLElement>(`[data-workspace-slot="${slot}"]`)!;
}
function marks(view: ReturnType<typeof render>, slot: number) {
  return {
    pill: view.queryByTestId(`workspace-tile-${slot}-badge`),
    dot: view.queryByTestId(`workspace-tile-${slot}-dot`),
  };
}

describe("표지 문법 — 사이드바와 같은 함수 (idleWorkspaceMark)", () => {
  it("확인하지 못한 세 상태는 아무것도 그리지 않는다", () => {
    for (const state of [UNKNOWN, LOADING, ERROR]) {
      expect(idleWorkspaceMark(state)).toEqual({ pill: null, dot: null });
    }
  });
  it("나를 부른 글은 잉크 알약(수), 겹치면 알약 하나만, 안 읽은 글만이면 수 없는 호박 점", () => {
    expect(idleWorkspaceMark(ready(3, true))).toEqual({ pill: { tone: "ink", count: 3 }, dot: null });
    expect(idleWorkspaceMark(ready(2, false))).toEqual({ pill: { tone: "ink", count: 2 }, dot: null });
    expect(idleWorkspaceMark(ready(0, true))).toEqual({ pill: null, dot: "amber" });
    expect(idleWorkspaceMark(ready(0, false))).toEqual({ pill: null, dot: null });
  });
});

describe("낭독 이름 — 「이름 + 상태」 한 문장 (idleTileLabel)", () => {
  it("한국어: 여섯 상태가 서로 다른 문장이고, 「없음」은 확인이 끝나 0일 때만이다", () => {
    const f = koreanFormatMessage;
    expect(idleTileLabel(f, "디자인팀", UNKNOWN)).toBe("디자인팀, 안 읽은 글 확인 전");
    expect(idleTileLabel(f, "디자인팀", LOADING)).toBe("디자인팀, 안 읽은 글 확인 중");
    expect(idleTileLabel(f, "디자인팀", ERROR)).toBe("디자인팀, 안 읽은 글을 확인하지 못함");
    expect(idleTileLabel(f, "디자인팀", ready(3, true))).toBe("디자인팀, 나를 부른 글 3개");
    expect(idleTileLabel(f, "디자인팀", ready(0, true))).toBe("디자인팀, 안 읽은 글 있음");
    expect(idleTileLabel(f, "디자인팀", ready(0, false))).toBe("디자인팀, 안 읽은 글 없음");
    for (const state of [UNKNOWN, LOADING, ERROR]) {
      expect(idleTileLabel(f, "디자인팀", state)).not.toContain("없음");
    }
  });
});

describe("레일 타일 — 네 상태 (영어 화면)", () => {
  it("모름 · 불러오는 중 · 오류: 표지 0, 낭독 이름이 그 상태를 말하고 「no unread」로 읽히지 않는다", () => {
    for (const state of [UNKNOWN, LOADING, ERROR]) {
      const view = renderRail({ idle: () => state });
      for (const slot of [2, 3, 4]) {
        expect(marks(view, slot)).toEqual({ pill: null, dot: null });
        const label = tile(view, slot).getAttribute("aria-label") ?? "";
        expect(label.startsWith(`${NAMES[slot - 1]}, `)).toBe(true);
        expect(label).not.toMatch(/no unread/i);
        expect(label).not.toMatch(/[\u3131-\uD79D]/);
      }
      expect(view.container.querySelector(".sidebar-badge, .sidebar-dot")).toBeNull();
      view.unmount();
    }
  });

  it("준비됨: 필요한 일 = 잉크 알약 하나(점 없음) · 안 읽은 글만 = 호박 점(수 없음) · 없음 = 표지 0", () => {
    const states: Record<number, IdleCheckState> = { 2: ready(4, true), 3: ready(0, true), 4: ready(0, false) };
    const view = renderRail({ idle: (slot) => states[slot] ?? UNKNOWN });

    const two = marks(view, 2);
    expect(two.dot).toBeNull();
    expect(two.pill?.textContent).toBe("4");
    expect(two.pill?.getAttribute("data-tone")).toBe("ink");
    expect(two.pill?.className).toContain(BADGE_TONE_CLASS.ink);
    expect(tile(view, 2).getAttribute("aria-label")).toBe("Product, 4 mentions");

    const three = marks(view, 3);
    expect(three.pill).toBeNull();
    expect(three.dot?.getAttribute("data-tone")).toBe("amber");
    expect(three.dot?.className).toContain(DOT_TONE_CLASS.amber);
    expect(three.dot?.textContent).toBe("");

    expect(marks(view, 4)).toEqual({ pill: null, dot: null });
    const clear = tile(view, 4).getAttribute("aria-label");
    expect(clear).not.toBe(tile(view, 3).getAttribute("aria-label"));
    expect(clear).not.toBe("Security");
    // 표지는 장식이다: 뜻은 단추의 이름이 말한다.
    expect(two.pill?.closest("[aria-hidden='true']")).not.toBeNull();
    expect(three.dot?.getAttribute("aria-hidden")).toBe("true");
  });

  it("표지는 타일 모서리에 떠 있다(absolute) — 서고 질 때 흐름에 끼지 않는다", () => {
    const view = renderRail({ idle: (slot) => (slot === 2 ? ready(120, true) : ready(0, true)) });
    const pillBox = marks(view, 2).pill!.parentElement!;
    expect(pillBox.className.split(" ")).toEqual(expect.arrayContaining(["absolute", "-right-1", "-top-1"]));
    expect(marks(view, 2).pill?.textContent).toBe("99+");
    expect(marks(view, 3).dot!.className.split(" ")).toEqual(expect.arrayContaining(["absolute", "-right-1", "-top-1"]));
  });
});

describe("지금 · 전환 · 다시 로그인 · 한 타일은 그대로", () => {
  it("지금 타일은 확인기가 무엇을 말해도 표지 · 상태 문장이 없다", () => {
    const view = renderRail({ current: 2, idle: () => ready(5, true) });
    expect(marks(view, 2)).toEqual({ pill: null, dot: null });
    expect(tile(view, 2).getAttribute("aria-label")).toBe("Product");
  });

  it("전환 직후 같은 렌더에서 새 지금 타일의 앞 수가 사라진다(한 프레임도 서지 않음)", () => {
    const stale = () => ready(5, true);
    const view = renderRail({ current: 1, idle: stale });
    expect(marks(view, 2).pill?.textContent).toBe("5");
    act(() => view.rerenderAt(2, stale));
    expect(marks(view, 2)).toEqual({ pill: null, dot: null });
    expect(tile(view, 2).getAttribute("aria-label")).not.toMatch(/5/);
  });

  it("전환 중인 목적지 타일과 앞 지금 타일에는 표지가 없다", () => {
    const view = renderRail({ current: 1, switchingSlot: 3, idle: () => ready(5, true) });
    expect(marks(view, 3)).toEqual({ pill: null, dot: null });
    expect(marks(view, 1)).toEqual({ pill: null, dot: null });
    expect(marks(view, 2).pill?.textContent).toBe("5");
  });

  it("다시 로그인이 필요한 타일은 상태를 넘겨도 예전 마크업 그대로다", () => {
    const before = renderRail({ reauth: [3] });
    const html = tile(before, 3).outerHTML;
    before.unmount();
    const after = renderRail({ reauth: [3], idle: () => ready(5, true) });
    expect(tile(after, 3).outerHTML).toBe(html);
  });

  it("타일이 하나일 때 레일 마크업은 상태를 넘겨도 같다", () => {
    const ui = (idle?: (slot: number) => IdleCheckState) => (
      <MemoryRouter>
        <WorkspaceRail
          workspace={{ name: "Design", isPending: false, isError: false }}
          workspaceId="00000000-0000-7000-8000-000000000001"
          accounts={accounts(1, 1)}
          currentSlot={1}
          active={null}
          idleStateOf={idle}
        />
      </MemoryRouter>
    );
    const before = render(ui());
    const html = before.container.innerHTML;
    before.unmount();
    const after = render(ui(() => ready(5, true)));
    expect(after.container.innerHTML).toBe(html);
  });

  it("상태를 넘기지 않은 모형은 예전과 같은 타일을 만든다", () => {
    const rows = accounts(3, 1);
    const input = {
      accounts: rows,
      currentSlot: 1,
      currentWorkspace: { name: "Design", isPending: false, isError: false },
      currentWorkspaceId: rows[0]!.workspaceId,
    };
    const plain = buildWorkspaceRailTiles(koreanFormatMessage, input);
    expect(plain.every((item) => !("mark" in item))).toBe(true);
    expect(plain.map((item) => item.label)).toEqual(["Design", "Product", "Platform"]);
  });
});

describe("타일 파일은 배지 색을 직접 적지 않는다", () => {
  it("WorkspaceRail.tsx에 표지 색 클래스 0", () => {
    const marks = [...Object.values(BADGE_TONE_CLASS), ...Object.values(DOT_TONE_CLASS)].flatMap((value) => value.split(" "));
    // 조용한 알약의 글자색은 보통 회색 글자다. 표지의 색은 그 채움(`bg-muted-soft`)이 진다.
    for (const cls of marks.filter((mark) => mark !== "text-ink-muted")) {
      expect(RAIL_SOURCE).not.toContain(cls);
    }
  });
});

describe("앞/뒤 포트 — 탭이 보이고 창에 초점이 있을 때만", () => {
  it("blur · 숨김에서 뒤, focus · 보임에서 앞으로 한 번씩만 알린다", () => {
    let visibility: DocumentVisibilityState = "visible";
    const target = new EventTarget();
    Object.defineProperty(target, "visibilityState", { get: () => visibility });
    Object.defineProperty(target, "hasFocus", { value: () => true });
    const doc = target as unknown as Document;
    const win = new EventTarget() as unknown as Window;
    const port: IdleForegroundPort = documentForegroundPort(doc, win);
    expect(port.isForeground()).toBe(true);
    const seen: boolean[] = [];
    const off = port.subscribe((value) => seen.push(value));
    win.dispatchEvent(new Event("blur"));
    expect(port.isForeground()).toBe(false);
    win.dispatchEvent(new Event("blur"));
    win.dispatchEvent(new Event("focus"));
    visibility = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(port.isForeground()).toBe(false);
    visibility = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(seen).toEqual([false, true, false, true]);
    off();
    win.dispatchEvent(new Event("blur"));
    expect(seen).toHaveLength(4);
  });
});
