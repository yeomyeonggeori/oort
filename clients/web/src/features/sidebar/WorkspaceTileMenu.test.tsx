// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { LoginResponse } from "@momo/core/lib/api";
import { WorkspaceRail } from "./WorkspaceRail";
import type { WorkspaceTileMenuActions } from "./WorkspaceTileMenu";
import type { WorkspaceRailAccountInput } from "./workspaceRailModel";

// =============================================================================
// #7173 (ADR-0227 D7 · 시안 5 K1 ~ K3) — 레일 타일 메뉴: 항목 · 부르는 길 · 초점, 그리고 「{name}에서 로그아웃」의
// 착지(보고 있지 않은 칸 / 보고 있는 칸 / 마지막 칸).
// =============================================================================

const session = vi.hoisted(() => ({
  current: 1,
  rows: [] as Array<{ slot: number; state: "ok" | "reauth"; removing?: true; workspaceName?: string; origin: string; base?: string }>,
  calls: [] as string[],
  switchOutcome: "switching" as string,
}));

vi.mock("@/features/workspace/useAddWorkspace", () => ({ useOpenAddWorkspace: () => () => undefined }));
vi.mock("./useWorkspaceAvatar", () => ({ useWorkspaceAvatar: () => undefined }));
const leaveCurrent = vi.hoisted(() => vi.fn(async () => ({ memberId: "m", status: "left" })));
const leaveInSlot = vi.hoisted(() => vi.fn(async () => ({ memberId: "m", status: "left" })));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  leaveWorkspace: leaveCurrent,
}));
vi.mock("@/lib/session", () => ({
  leaveWorkspaceInSlot: leaveInSlot,
  getCurrentSlot: () => session.current,
  getAccountLedger: () => ({ version: 1, rows: session.rows, lastSlot: session.current }),
  forgetAccount: (slot: number) => {
    session.calls.push(`forget:${slot}:current=${session.current}`);
    return Promise.resolve("nothing");
  },
}));
vi.mock("@/lib/serverBase", () => ({ absoluteApiBase: () => "https://chat.example.test" }));
vi.mock("@/app/workspaceSwitch", () => ({
  takePendingRailFocusSlot: () => null,
  retireSwitchOrigin: (slot: number | null) => session.calls.push(`retire:${slot}`),
  requestWorkspaceSwitch: (input: { targetSlot: number; fromSlot: number }) => {
    session.calls.push(`switch:${input.fromSlot}->${input.targetSlot}`);
    if (session.switchOutcome === "switching") session.current = input.targetSlot;
    return session.switchOutcome;
  },
}));

const { leaveFromTile, signOutOfWorkspace, tileServerAddress } = await import("./workspaceTileActions");

const FROM = { member: { id: "m1" } } as unknown as LoginResponse;

function accounts(current: number, reauthSlot?: number): WorkspaceRailAccountInput[] {
  return [
    { slot: 1, workspaceId: "00000000-0000-7000-8000-000000000001", workspaceName: "디자인팀", state: "ok", current: current === 1 },
    { slot: 2, workspaceId: "00000000-0000-7000-8000-000000000002", workspaceName: "제품본부", state: reauthSlot === 2 ? "reauth" : "ok", current: current === 2 },
    { slot: 3, workspaceId: "00000000-0000-7000-8000-000000000003", workspaceName: "플랫폼실", state: "ok", current: current === 3 },
  ];
}

function actions(): WorkspaceTileMenuActions & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    copyAddress: async (slot) => {
      log.push(`copy:${slot}`);
      return true;
    },
    openSettings: (slot) => log.push(`settings:${slot}`),
    signOut: (slot) => log.push(`signOut:${slot}`),
    leave: (slot, name) => log.push(`leave:${slot}:${name}`),
    reauth: (slot, name) => log.push(`reauth:${slot}:${name}`),
  };
}

function rail(props: { accounts?: WorkspaceRailAccountInput[]; tileMenu?: WorkspaceTileMenuActions; current?: number }) {
  return render(
    <MemoryRouter>
      <WorkspaceRail
        workspace={{ name: "디자인팀", isPending: false, isError: false }}
        workspaceId="00000000-0000-7000-8000-000000000001"
        accounts={props.accounts}
        currentSlot={props.current ?? 1}
        active={null}
        tileMenu={props.tileMenu}
      />
    </MemoryRouter>
  );
}

function menuItems(slot: number): string[] {
  const menu = document.querySelector(`[data-testid="workspace-tile-menu-${slot}"]`);
  if (!menu) return [];
  return Array.from(menu.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent ?? "");
}

beforeEach(() => {
  session.current = 1;
  session.rows = [];
  session.calls = [];
  session.switchOutcome = "switching";
});
afterEach(() => cleanup());

describe("타일 메뉴의 항목 (시안 5 K2 · ADR-0227 D7)", () => {
  it("지금 타일은 넷: 서버 주소 복사 · 워크스페이스 설정 · 「{name}에서 로그아웃」 · 워크스페이스 나가기", () => {
    const view = rail({ accounts: accounts(1), tileMenu: actions() });
    fireEvent.contextMenu(view.getByTestId("workspace-current"));
    expect(menuItems(1)).toEqual(["Copy server address", "Workspace settings", "Sign out of 디자인팀", "Leave workspace"]);
  });

  it("다시 로그인이 필요한 타일은 「다시 로그인」과 「{name}에서 로그아웃」 둘만", () => {
    const view = rail({ accounts: accounts(1, 2), tileMenu: actions() });
    fireEvent.contextMenu(view.getByTestId("workspace-tile-2"));
    expect(menuItems(2)).toEqual(["Sign in again", "Sign out of 제품본부"]);
  });

  it("보고 있지 않은 타일도 넷이고(#7188), 설정 · 나가기는 그 칸 번호로 넘긴다", () => {
    const a = actions();
    const view = rail({ accounts: accounts(1), tileMenu: a });
    fireEvent.contextMenu(view.getByTestId("workspace-tile-3"));
    expect(menuItems(3)).toEqual(["Copy server address", "Workspace settings", "Sign out of 플랫폼실", "Leave workspace"]);
    fireEvent.click(within(document.body).getByText("Workspace settings"));
    fireEvent.contextMenu(view.getByTestId("workspace-tile-3"));
    fireEvent.click(within(document.body).getByText("Leave workspace"));
    expect(a.log).toEqual(["settings:3", "leave:3:플랫폼실"]);
  });

  it("나가기 쓰기: 쉬는 칸은 그 칸의 자격으로만(지금 칸의 leaveWorkspace 0), 지금 칸은 지금 자격으로만(대조)", async () => {
    leaveCurrent.mockClear();
    leaveInSlot.mockClear();
    await leaveFromTile(3, "ws-current");
    expect(leaveInSlot.mock.calls).toEqual([[3]]);
    expect(leaveCurrent).not.toHaveBeenCalled();
    await leaveFromTile(1, "ws-current");
    expect(leaveCurrent.mock.calls).toEqual([["ws-current"]]);
    expect(leaveInSlot).toHaveBeenCalledTimes(1);
  });

  it("로그아웃은 확인 창 없이 바로 그 칸을 넘기고, 나가기는 이름과 함께 확인으로 넘긴다", () => {
    const a = actions();
    const view = rail({ accounts: accounts(1), tileMenu: a });
    fireEvent.contextMenu(view.getByTestId("workspace-tile-3"));
    fireEvent.click(within(document.body).getByText("Sign out of 플랫폼실"));
    fireEvent.contextMenu(view.getByTestId("workspace-current"));
    fireEvent.click(within(document.body).getByText("Leave workspace"));
    expect(a.log).toEqual(["signOut:3", "leave:1:디자인팀"]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("메뉴 실행이 없으면(전환 뼈대) 오른쪽 누르기가 메뉴를 열지 않는다", () => {
    const view = rail({ accounts: accounts(1) });
    fireEvent.contextMenu(view.getByTestId("workspace-tile-2"));
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});

describe("부르는 길과 초점", () => {
  it("Shift+F10 · 메뉴 키로 열리고, Esc로 닫히면 초점이 그 타일로 돌아온다", async () => {
    const view = rail({ accounts: accounts(1), tileMenu: actions() });
    for (const key of [{ key: "F10", shiftKey: true }, { key: "ContextMenu", shiftKey: false }]) {
      const tile = view.getByTestId("workspace-tile-2");
      tile.focus();
      fireEvent.keyDown(tile, key);
      const menu = document.querySelector('[data-testid="workspace-tile-menu-2"]') as HTMLElement | null;
      expect(menu).not.toBeNull();
      await act(async () => {
        fireEvent.keyDown(menu!, { key: "Escape" });
        // Radix가 닫힘 초점을 한 박자 뒤(setTimeout 0)에 돌린다.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(document.querySelector('[role="menu"]')).toBeNull();
      // Radix가 닫힘 초점을 늦게(FocusScope 언마운트 뒤 타이머) 돌린다: 끝 상태를 기다리고, 그 뒤 빼앗기지 않는지 한 번 더 본다.
      await waitFor(() => expect(document.activeElement).toBe(view.getByTestId("workspace-tile-2")));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(document.activeElement).toBe(view.getByTestId("workspace-tile-2"));
    }
  });

  it("타일이 하나일 때도 오른쪽 누르기로 같은 넷이 서고, 열기 전 타일 마크업은 메뉴가 없을 때와 같다", () => {
    const plain = rail({ accounts: [accounts(1)[0]!] });
    const plainTile = plain.getByTestId("workspace-current");
    const plainShape = { tag: plainTile.tagName, cls: plainTile.className, html: plainTile.innerHTML };
    plain.unmount();
    const view = rail({ accounts: [accounts(1)[0]!], tileMenu: actions() });
    const tile = view.getByTestId("workspace-current");
    expect({ tag: tile.tagName, cls: tile.className, html: tile.innerHTML }).toEqual(plainShape);
    fireEvent.contextMenu(tile);
    expect(menuItems(1)).toEqual(["Copy server address", "Workspace settings", "Sign out of 디자인팀", "Leave workspace"]);
  });

  it("타일이 하나일 때도 Tab이 닿고 Shift+F10으로 열리며 Esc 뒤 초점이 돌아온다 — 더해지는 것은 초점뿐(#7188)", async () => {
    const plain = rail({ accounts: [accounts(1)[0]!] });
    // 대조: 메뉴가 없으면 초점을 받지 않는다(그리는 모양은 위 시험이 같다고 본다).
    expect(plain.getByTestId("workspace-current").getAttribute("tabindex")).toBeNull();
    plain.unmount();
    const view = rail({ accounts: [accounts(1)[0]!], tileMenu: actions() });
    const tile = view.getByTestId("workspace-current");
    expect(tile.tabIndex).toBe(0);
    expect(tile.className.split(" ")).toContain("focus-visible:focus-ring");
    tile.focus();
    fireEvent.keyDown(tile, { key: "F10", shiftKey: true });
    const menu = document.querySelector('[data-testid="workspace-tile-menu-1"]') as HTMLElement | null;
    expect(menu).not.toBeNull();
    await act(async () => {
      fireEvent.keyDown(menu!, { key: "Escape" });
    });
    await waitFor(() => expect(document.activeElement).toBe(view.getByTestId("workspace-current")));
  });
});

describe("길게 누르기 (#7173 r1 M3)", () => {
  it("터치로 길게 누르면 메뉴가 열리고, 손을 뗄 때의 클릭은 전환을 부르지 않는다(대조: 짧게 누르면 전환)", async () => {
    vi.useFakeTimers();
    try {
      const onSelectSlot = vi.fn();
      const view = render(
        <MemoryRouter>
          <WorkspaceRail
            workspace={{ name: "디자인팀", isPending: false, isError: false }}
            workspaceId="00000000-0000-7000-8000-000000000001"
            accounts={accounts(1)}
            currentSlot={1}
            active={null}
            onSelectSlot={onSelectSlot}
            tileMenu={actions()}
          />
        </MemoryRouter>
      );
      const tile = view.getByTestId("workspace-tile-2");
      fireEvent.pointerDown(tile, { pointerType: "touch", button: 0, clientX: 10, clientY: 10 });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      expect(document.querySelector('[data-testid="workspace-tile-menu-2"]')).not.toBeNull();
      fireEvent.pointerUp(tile, { pointerType: "touch", button: 0 });
      fireEvent.click(tile, { detail: 1 });
      expect(onSelectSlot).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.keyDown(document.querySelector('[data-testid="workspace-tile-menu-2"]')!, { key: "Escape" });
        vi.advanceTimersByTime(50);
      });
      expect(document.querySelector('[role="menu"]')).toBeNull();
      fireEvent.click(view.getByTestId("workspace-tile-3"), { detail: 1 });
      expect(onSelectSlot).toHaveBeenCalledWith(3, "플랫폼실", false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("「{name}에서 로그아웃」의 착지 (ADR-0227 D7 「남은 계정으로 · 마지막이면 로그인 화면」)", () => {
  it("보고 있지 않은 칸: 그 칸만 지우고 전환 · 셸 로그아웃은 없다", () => {
    session.rows = [
      { slot: 1, state: "ok", origin: "https://chat.example.test" },
      { slot: 2, state: "ok", origin: "https://chat.example.test" },
    ];
    const logout = vi.fn();
    expect(signOutOfWorkspace(2, { session: FROM, logoutCurrent: logout })).toBe("idle-erased");
    expect(session.calls).toEqual(["forget:2:current=1"]);
    expect(logout).not.toHaveBeenCalled();
  });

  it("보고 있는 칸: 남은 칸으로 먼저 전환하고, 쉬는 칸이 된 앞 칸을 지운다", () => {
    session.rows = [
      { slot: 1, state: "ok", origin: "https://chat.example.test" },
      { slot: 2, state: "reauth", origin: "https://chat.example.test" },
      { slot: 3, state: "ok", removing: true, origin: "https://chat.example.test" },
      { slot: 4, state: "ok", workspaceName: "플랫폼실", origin: "https://chat.example.test" },
    ];
    const logout = vi.fn();
    expect(signOutOfWorkspace(1, { session: FROM, logoutCurrent: logout })).toBe("switched");
    expect(session.calls).toEqual(["retire:1", "switch:1->4", "forget:1:current=4"]);
    expect(logout).not.toHaveBeenCalled();
  });

  it("남은 칸이 없으면(다시 로그인 필요 줄뿐) 셸의 로그아웃 — 로그인 화면", () => {
    session.rows = [
      { slot: 1, state: "ok", origin: "https://chat.example.test" },
      { slot: 2, state: "reauth", origin: "https://chat.example.test" },
    ];
    const logout = vi.fn();
    expect(signOutOfWorkspace(1, { session: FROM, logoutCurrent: logout })).toBe("signed-out");
    expect(logout).toHaveBeenCalledTimes(1);
    expect(session.calls).toEqual([]);
  });

  it("전환을 시작하지 못하면 지우지 않고 셸의 로그아웃으로 간다(지금 칸을 쉬는 칸 길로 지우지 않는다)", () => {
    session.rows = [
      { slot: 1, state: "ok", origin: "https://chat.example.test" },
      { slot: 2, state: "ok", origin: "https://chat.example.test" },
    ];
    session.switchOutcome = "noop";
    const logout = vi.fn();
    expect(signOutOfWorkspace(1, { session: FROM, logoutCurrent: logout })).toBe("signed-out");
    expect(session.calls).toEqual(["retire:1", "switch:1->2", "retire:null"]);
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("서버 주소: 지금 칸은 설정과 같은 값, 쉬는 칸은 그 칸의 장부 주소", () => {
    session.rows = [
      { slot: 1, state: "ok", origin: "https://chat.example.test" },
      { slot: 2, state: "ok", origin: "https://chat.example.test", base: "https://chat.example.test/api" },
    ];
    expect(tileServerAddress(1)).toBe("https://chat.example.test");
    expect(tileServerAddress(2)).toBe("https://chat.example.test/api");
    expect(tileServerAddress(5)).toBeNull();
  });
});
