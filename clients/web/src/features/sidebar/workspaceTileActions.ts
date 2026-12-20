import { leaveWorkspace, type LoginResponse } from "@momo/core/lib/api";
import type { DialogFocusTarget } from "@/design/ui/dialog";
import { requestWorkspaceSwitch, retireSwitchOrigin } from "@/app/workspaceSwitch";
import { absoluteApiBase } from "@/lib/serverBase";
import { forgetAccount, getAccountLedger, getCurrentSlot, leaveWorkspaceInSlot } from "@/lib/session";

// =============================================================================
// 레일 타일 메뉴의 실행 (ADR-0227 D7 · #7173). 그리는 쪽(`WorkspaceTileMenu`)과 나눈 순수한 손잡이다.
//
// 「{name}에서 로그아웃」 — 묻지 않고 바로, 기기 쪽이 먼저다(D7). 서버가 꺼져 있어도 이 함수가 돌아오기 전에
// 그 칸의 비밀 · 계정 것이 지워진다(`forgetAccount` → 코어 `logoutAccount`가 첫 await 전에 지움, 「지우는 중」
// 표시가 먼저라 도중에 꺼져도 다음 시작에 마저 지운다 — I-5). 멤버십은 건드리지 않는다.
//
//   보고 있지 않은 칸  → 그 칸만 지운다. 지금 화면은 그대로다.
//   보고 있는 칸       → 남은 칸(장부 순서로 처음 쓸 수 있는 줄)으로 먼저 전환하고, 그 순간 쉬는 칸이 된 앞 칸을
//                        같은 길로 지운다. 전환이 앞 화면을 첫 프레임에 비우므로 지운 워크스페이스의 대화 · 이름이
//                        DOM에 남지 않는다. 전환이 실패해도 돌아갈 곳(지운 칸)이 없으니 셸이 로그인 화면으로 간다.
//   남은 칸이 없음     → 셸의 로그아웃(로그인 화면).
// =============================================================================

export type TileSignOutLanding = "idle-erased" | "switched" | "signed-out";

export function signOutOfWorkspace(
  slot: number,
  shell: { session: LoginResponse; logoutCurrent: () => void }
): TileSignOutLanding {
  const current = getCurrentSlot();
  if (slot !== current) {
    void forgetAccount(slot);
    return "idle-erased";
  }
  const next = (getAccountLedger()?.rows ?? []).find(
    (row) => row.slot !== slot && !row.removing && row.state === "ok"
  );
  if (!next) {
    shell.logoutCurrent();
    return "signed-out";
  }
  retireSwitchOrigin(slot);
  const outcome = requestWorkspaceSwitch({
    targetSlot: next.slot,
    targetLabel: next.workspaceName ?? "",
    fromSlot: slot,
    fromSession: shell.session,
  });
  if (outcome !== "switching") {
    retireSwitchOrigin(null);
    shell.logoutCurrent();
    return "signed-out";
  }
  void forgetAccount(slot);
  return "switched";
}

/** 타일 메뉴의 나가기 쓰기(#7188): 보내는 순간 보고 있는 칸이면 지금 자격, 아니면 그 칸의 자격 · 그 칸의 워크스페이스로만. */
export function leaveFromTile(slot: number, currentWorkspaceId: string): Promise<unknown> {
  return slot === getCurrentSlot() ? leaveWorkspace(currentWorkspaceId) : leaveWorkspaceInSlot(slot);
}

/** 그 칸의 토큰이 가는 서버(장부의 `base`, 없으면 고정된 origin). 지금 칸은 설정의 「서버 주소」와 같은 값이다. */
export function tileServerAddress(slot: number): string | null {
  if (slot === getCurrentSlot()) return absoluteApiBase();
  const row = (getAccountLedger()?.rows ?? []).find((line) => line.slot === slot);
  return row ? (row.base ?? row.origin) : null;
}

export async function copyTileServerAddress(slot: number): Promise<boolean> {
  const address = tileServerAddress(slot);
  if (!address) return false;
  try {
    await navigator.clipboard.writeText(address);
    return true;
  } catch {
    return false;
  }
}

/** 메뉴 키 · Shift+F10 (WAI-ARIA 컨텍스트 메뉴 관용). */
export function isTileMenuSummonKey(event: { key: string; shiftKey: boolean }): boolean {
  return event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
}

/** 타일의 왼쪽 아래에 `contextmenu` 하나를 쏜다: 키보드로 연 메뉴가 오른쪽 누르기와 같은 길로 선다. */
export function summonTileMenu(tile: HTMLElement): void {
  const rect = tile.getBoundingClientRect();
  tile.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.bottom),
    })
  );
}

/**
 * 메뉴에서 연 확인 창(나가기)이 닫힐 때 초점이 돌아갈 자리: 그 칸의 타일(#7173 r1 M4). 닫히는 순간에 DOM을 다시 읽어
 * 타일이 사라졌으면(나간 뒤) 돌려주지 않는다. 하나뿐인 타일(span)은 메뉴가 있을 때만 초점을 받고 `data-workspace-slot`을 단다(#7188).
 */
export function tileFocusTarget(slot: number): DialogFocusTarget {
  const find = () => document.querySelector<HTMLElement>(`[data-workspace-slot="${slot}"]`);
  return {
    get isConnected() {
      return find()?.isConnected ?? false;
    },
    focus(options?: FocusOptions) {
      find()?.focus(options);
    },
  };
}
