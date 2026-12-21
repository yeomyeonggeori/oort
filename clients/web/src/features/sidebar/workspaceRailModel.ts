// =============================================================================
import type { LocaleService } from "@momo/core/i18n";
import { ACCOUNT_SLOT_MAX, type AccountState } from "@momo/core/lib/accountSet";
import type { IdleCheckState } from "@momo/core/features/workspace/idleAccountCheck";
import { idleWorkspaceMark, type DestinationMark } from "./sidebarBadge";
// 워크스페이스 레일 타일의 표시 규칙 (검수 피드백 #4a-1 · 시안 5 K1 · #6657).
//
// The rail draws the WORKSPACE, not the person. The bug this repairs was a
// prop the shell wired to `selfName` (the signed-in member's display name), so
// the current-workspace tile showed the reader's own initial. The fix reads
// the real name from the workspace the session is bound to (GET
// /v1/workspaces/{ws}, already fetched by 설정 > 워크스페이스), and this module
// is the pure half of that: given the workspace name query, decide the single
// glyph and the accessible name of the tile.
//
// It is a separate module for the same reason `openChannel` is: the decision is
// a data-in / string-out function this bundle can unit test without a DOM, and
// keeping it here means the "never draw a person in the workspace tile" rule is
// a checked-in test rather than a habit. The name is never a parameter here —
// the only inputs are the workspace query and the workspace id — so the old
// regression cannot be re-expressed through this function.
// =============================================================================

/** The one-letter fallback when neither the name nor the id yields a glyph. */
const FALLBACK_INITIAL = "W";

/**
 * The slice of the workspace-name query the rail actually reads. Deliberately
 * NOT a bare `string`: a bare string is exactly what let a person's name be
 * passed in, so the tile is fed the query result and its loading/error facts
 * instead.
 */
export interface WorkspaceNameState {
  /** The resolved workspace name, or undefined until it arrives. */
  name?: string;
  /** The name is still being fetched (first load, no cached answer). */
  isPending: boolean;
  /** The fetch failed; render an honest id-derived fallback, never a person. */
  isError: boolean;
}

export interface WorkspaceRailTile {
  /**
   * The single glyph in the tile, or null while the name is still loading. Null
   * is the point: a letter drawn before the name resolves would be guessed from
   * whatever string was nearest, which is the mistake that started as a
   * person's initial. No name yet means no letter, not a stand-in letter.
   */
  initial: string | null;
  /** Accessible name and tooltip for the tile. Always workspace-scoped. */
  label: string;
  /** The name is still resolving: the tile shows a placeholder, aria-busy. */
  loading: boolean;
}

/** First non-empty grapheme of a human string, upper-cased when Latin. */
function firstGlyph(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const [first] = Array.from(trimmed);
  return first ?? null;
}

/**
 * Decide the current-workspace tile from the name query and the id the session
 * is bound to.
 *
 *   - resolved to a name  -> that name's first glyph, name as the label
 *   - still loading       -> no glyph (placeholder), a workspace-scoped label
 *   - resolved empty/error-> the id's first glyph, a generic workspace label
 *
 * The error/empty fallback is derived from the workspace id, never from any
 * person: an id-derived letter is honest about being a stand-in, where a name
 * borrowed from the member row reads as a real (and wrong) workspace name.
 */
export function workspaceRailTile(
  formatMessage: LocaleService["formatMessage"],
  query: WorkspaceNameState,
  workspaceId: string
): WorkspaceRailTile {
  const nameGlyph = query.name ? firstGlyph(query.name) : null;
  if (nameGlyph !== null && query.name) {
    return { initial: nameGlyph, label: query.name.trim(), loading: false };
  }
  if (query.isPending) {
    return { initial: null, label: formatMessage("sidebar.workspace.loading"), loading: true };
  }
  const idGlyph = firstGlyph(workspaceId);
  return {
    initial: (idGlyph ?? FALLBACK_INITIAL).toUpperCase(),
    label: formatMessage("workspace.menu.fallbackTitle"),
    loading: false,
  };
}

/** ADR-0227 O-1 · 시안 5 K1: 레일에 그려지는 최대 타일 수. */
export const WORKSPACE_RAIL_MAX_TILES = ACCOUNT_SLOT_MAX;

export interface WorkspaceRailAccountInput {
  readonly slot: number;
  readonly workspaceId: string;
  readonly workspaceName?: string;
  readonly state: AccountState;
  readonly current: boolean;
}

export interface WorkspaceRailTileItem {
  readonly slot: number;
  readonly workspaceId: string;
  readonly initial: string | null;
  /** 상태 꼬리 없는 워크스페이스 표시 이름(전환 안내 · 오류 문장에 사용). */
  readonly name: string;
  /** 접근 이름과 툴팁 문자열(상태 문장 포함). */
  readonly label: string;
  readonly current: boolean;
  readonly loading: boolean;
  readonly switching: boolean;
  readonly state: AccountState;
  /**
   * 쉬는 타일의 표지(ADR-0227 D10). 확인기의 상태를 넘긴 호출에서, 지금 · 전환 중이 아니고 정상인 타일에만 있다.
   * 그 밖의 타일(지금 · 전환 중 · 다시 로그인 필요)과 상태를 넘기지 않은 호출에는 이 칸이 없다.
   */
  readonly mark?: DestinationMark;
}

/**
 * 쉬는 타일의 낭독 이름: 「이름 + 상태」 한 문장(시안 5 K1 · #7166 키). 모름 · 불러오는 중 · 오류는 그 상태를
 * 말하고, 「안 읽은 글 없음」은 확인이 끝나 수가 0일 때만이다(I-13). 문장의 뜻은 표지와 같은 판정에서 나온다.
 */
export function idleTileLabel(
  formatMessage: LocaleService["formatMessage"],
  name: string,
  state: IdleCheckState
): string {
  if (state.kind === "unknown") return formatMessage("workspace.rail.idleUnknownLabel", { name });
  if (state.kind === "loading") return formatMessage("workspace.rail.idleLoadingLabel", { name });
  if (state.kind === "error") return formatMessage("workspace.rail.idleErrorLabel", { name });
  const mark = idleWorkspaceMark(state);
  if (mark.pill !== null) return formatMessage("workspace.rail.idleMentionsLabel", { name, count: mark.pill.count });
  if (mark.dot !== null) return formatMessage("workspace.rail.idleUnreadLabel", { name });
  return formatMessage("workspace.rail.idleClearLabel", { name });
}

/** 레일 표면의 네 상태 (범위 4: 빈 · 불러오는 중 · 오류 · 정상). */
export type WorkspaceRailViewState = "empty" | "loading" | "error" | "ready";

export function workspaceRailViewState(input: {
  readonly accountCount: number;
  readonly switching: boolean;
  readonly hasSwitchError: boolean;
  readonly currentWorkspace: WorkspaceNameState;
}): WorkspaceRailViewState {
  if (input.switching || input.currentWorkspace.isPending) return "loading";
  if (input.hasSwitchError || input.currentWorkspace.isError) return "error";
  if (input.accountCount <= 1) return "empty";
  return "ready";
}

/**
 * 기기 장부의 계정 목록을 시안 5 K1 레일 타일 배열로 만든다(최대 9개, 추가 순서).
 *
 *   - `current`는 전체 배열에서 정확히 하나(전환 중이면 `switchingSlot`, 아니면 `currentSlot`,
 *     어느 쪽도 목록에 없으면 첫 항목)에만 참이다.
 *   - 어떤 칸에서도 사람 이름은 쓰지 않는다: 캐시된 `workspaceName`(현재 칸은 라이브 쿼리 우선)이
 *     없으면 워크스페이스 ID 첫 글자로 정직하게 내려앉는다.
 */
export function buildWorkspaceRailTiles(
  formatMessage: LocaleService["formatMessage"],
  input: {
    readonly accounts: readonly WorkspaceRailAccountInput[];
    readonly currentSlot: number;
    readonly currentWorkspace: WorkspaceNameState;
    readonly currentWorkspaceId: string;
    readonly switchingSlot?: number | null;
    /** 쉬는 칸의 확인 상태(확인기 `stateOf`). 없으면 타일은 예전 그대로다(표지 · 상태 문장 없음). */
    readonly idleStateOf?: (slot: number) => IdleCheckState;
  }
): WorkspaceRailTileItem[] {
  const capped = input.accounts.slice(0, WORKSPACE_RAIL_MAX_TILES);
  if (capped.length === 0) return [];
  const activeSlot = input.switchingSlot ?? input.currentSlot;
  const hasMatch = capped.some((row) => row.slot === activeSlot);
  const resolvedCurrentSlot = hasMatch ? activeSlot : capped[0]!.slot;

  return capped.map((row) => {
    const isCurrent = row.slot === resolvedCurrentSlot;
    const isSwitching = input.switchingSlot != null && row.slot === input.switchingSlot;
    const isLiveCurrent = !isSwitching && row.slot === input.currentSlot;
    const queryState: WorkspaceNameState = isLiveCurrent
      ? {
          name: input.currentWorkspace.name ?? row.workspaceName,
          isPending: input.currentWorkspace.isPending && !row.workspaceName,
          isError: input.currentWorkspace.isError && !row.workspaceName,
        }
      : {
          name: row.workspaceName,
          isPending: false,
          isError: false,
        };
    const base = workspaceRailTile(
      formatMessage,
      queryState,
      isLiveCurrent ? input.currentWorkspaceId : row.workspaceId
    );
    // 쉬는 칸: 지금 · 전환 중 타일이 아니고 정상인 줄만. 지금이 된 칸은 같은 렌더에서 바로 빠진다(앞 수가 한 프레임도 서지 않게).
    const idleState =
      input.idleStateOf && !isCurrent && !isSwitching && row.slot !== input.currentSlot && row.state === "ok"
        ? input.idleStateOf(row.slot)
        : null;
    const label = isSwitching
      ? formatMessage("workspace.rail.switchingLabel", { name: base.label })
      : row.state === "reauth"
        ? formatMessage("workspace.rail.reauthLabel", { name: base.label })
        : idleState !== null
          ? idleTileLabel(formatMessage, base.label, idleState)
          : base.label;

    return {
      slot: row.slot,
      workspaceId: row.workspaceId,
      initial: base.initial,
      name: base.label,
      label,
      current: isCurrent,
      loading: base.loading || isSwitching,
      switching: isSwitching,
      state: row.state,
      ...(idleState !== null ? { mark: idleWorkspaceMark(idleState) } : {}),
    };
  });
}

/** 레일 타일 사이를 화살표(↑/↓) · Home · End로 순회한다(포털 이벤트는 DOM 경계로 차단). */
export function isWorkspaceRailRoveKey(key: string): boolean {
  return (
    key === "ArrowDown" ||
    key === "ArrowUp" ||
    key === "Home" ||
    key === "End"
  );
}

export function roveWorkspaceRailTiles(
  root: HTMLElement | null,
  event: {
    readonly key: string;
    readonly target: EventTarget | null;
    readonly preventDefault: () => void;
  }
): number | null {
  if (!isWorkspaceRailRoveKey(event.key)) return null;
  if (!root) return null;
  const target = event.target;
  if (!(target instanceof Node) || !root.contains(target)) return null;
  const tiles = Array.from(
    root.querySelectorAll<HTMLElement>("[data-workspace-tile]")
  );
  if (tiles.length === 0) return null;
  const active = root.ownerDocument.activeElement as HTMLElement | null;
  const currentIndex = tiles.indexOf(active as HTMLElement);
  let nextIndex = 0;
  if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = tiles.length - 1;
  } else {
    const step = event.key === "ArrowDown" ? 1 : -1;
    const base = currentIndex >= 0 ? currentIndex : 0;
    nextIndex = (base + step + tiles.length) % tiles.length;
  }
  const next = tiles[nextIndex];
  if (!next) return null;
  event.preventDefault();
  next.focus();
  const slotAttr = Number(next.getAttribute("data-workspace-slot"));
  return Number.isInteger(slotAttr) ? slotAttr : null;
}
