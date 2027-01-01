import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Link } from "react-router-dom";
import { Inbox, ListChecks, MessageSquare, Plus, Search, Sparkles, Users } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { WORK_PATH } from "@momo/core/features/workbench/workTab";
import { AI_HUB_NAV } from "./workspaceNav";
import { AttentionDot, AttentionPill } from "./AttentionBadge";
import type { DestinationMark, DestinationMarks } from "./sidebarBadge";
import type { IdleCheckState } from "@momo/core/features/workspace/idleAccountCheck";
import { AddWorkspaceDialog } from "@/features/workspace/LazyAddWorkspaceDialog";
import { useOpenAddWorkspace } from "@/features/workspace/useAddWorkspace";
import { warmOn } from "@/lib/lazyPart";
import { avatarFillClass } from "@/features/common/avatarTone";
import { takePendingRailFocusSlot } from "@/app/workspaceSwitch";
import { useWorkspaceAvatar } from "./useWorkspaceAvatar";
import {
  buildWorkspaceRailTiles,
  roveWorkspaceRailTiles,
  workspaceRailTile,
  type WorkspaceNameState,
  type WorkspaceRailAccountInput,
} from "./workspaceRailModel";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { WorkspaceTileMenu, type WorkspaceTileMenuActions } from "./WorkspaceTileMenu";
import { isTileMenuSummonKey, summonTileMenu } from "./workspaceTileActions";

const WARM_ADD = warmOn(AddWorkspaceDialog);

// 앱 레일 (#3280 → #3334). 이 파일의 컴포넌트가 하나의 레일(56px)이다: 워크스페이스 타일과
// 「+」, 아래 프로필. 펼친 동안 레일은 **워크스페이스 전용**이다(owner 2026-10-02): 목적지
// (인박스·업무·AI·멤버)는 목록 열의 「검색과 이동」 바로 아래에 있다
// (`SidebarDestinations`). ⌘B로 목록 열이 접힌 동안에만 레일이 구분선
// 아래에 「시키기」와, 얇은 줄 아래 대화와 그 넷을 같은 차례로 이어 붙인다(#8081, #8126) — 접힘은
// 사람이 누른 동작이라 「탭을 옮겨도 왼쪽 크롬이 바뀌지 않는다」(#3275/#3280)를 깨지 않는다.
// 모든 탭·라우트에서 같은 노드·같은 자리·같은 폭이고, 탭이 바뀌어도 언마운트하거나 숨기지
// 않는다. 접힘도 목록 열만 접고 레일은 남는다(Cursor의 Activity Bar 방식).
//
// 워크스페이스 레일 (검수 #4b / ADR-0161). 32px 레일을 디스코드형 스위처가 설 만큼
// 넓혔다: 폭·타일·현재 마커가 전부 이름 토큰(--spacing-rail{,-tile,-marker})이라,
// 리듬 스케일(최대 32) 밖의 셸 기하를 tokens.css 한 자리에서 근거와 함께 진다.
// 타일은 44px(=--tap-target)라 그 크기가 곧 히트영역이다. 세로 아이콘 스택에는
// shadcn/Radix 프리미티브가 없어 손으로 그린다; 스위처 메뉴 자체는 멀티 워크스페이스
// 세션 스왑(ADR-0161 4b-3)이 랜딩할 때 DropdownMenu 로 온다.

/**
 * 스스로 구르는 묶음에서 지금 있는 칸을 보이는 자리에 둔다(#8126): 있는 곳이나 상자의 크기가 바뀔 때. 끝의 옅은 16에도 걸리지 않게 한다.
 * 키보드로 그 묶음을 걷는 중이면 초점이 있는 칸이 먼저다: 창이 낮아지거나 「업데이트」가 뜨고 질 때 초점이 가려지지 않는다.
 */
function useCurrentInView(ref: RefObject<HTMLElement | null>, current: unknown) {
  useEffect(() => {
    const box = ref.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const focused = document.activeElement;
      const cell = (box.contains(focused) ? focused : box.querySelector("[aria-current]"))?.getBoundingClientRect();
      if (!cell) return;
      const { top, bottom } = box.getBoundingClientRect();
      box.scrollTop += Math.min(0, cell.top - top - 16) + Math.max(0, cell.bottom - bottom + 16);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [ref, current]);
}

export function WorkspaceRail({
  workspace,
  workspaceId,
  avatarUrl,
  accounts,
  currentSlot = 1,
  switchingSlot = null,
  onSelectSlot,
  active,
  collapsed = false,
  onFindOrAsk,
  askFace,
  marks,
  footer,
  tileMenu,
  idleStateOf,
}: {
  // The tile draws the WORKSPACE (검수 피드백 #4a-1). It is a name-query object,
  // NOT a bare string, on purpose: a bare string is exactly what let the shell
  // wire in `selfName` (the reader's own display name), and this type makes that
  // regression a compile error rather than a screenshot someone has to catch.
  workspace: WorkspaceNameState;
  /** Bound workspace id, used only for the honest error fallback (never a name). */
  workspaceId: string;
  /**
   * The workspace avatar content path (ADR-0161 D5), or undefined for the
   * initial fallback. The bytes are fetched with the bearer and rendered as a
   * `data:` URL — an `<img src>` to the proxy cannot authenticate.
   */
  avatarUrl?: string;
  /** 이 기기 장부의 계정 묶음(최대 9개, 시안 5 K1 · #6657). 1개 이하이면 기존 단일 타일 그대로다(ADR-0227 I-6). */
  accounts?: readonly WorkspaceRailAccountInput[];
  /** 이 탭의 지금 칸 번호. */
  currentSlot?: number;
  /** 전환 진행 중인 목적지 칸 번호(있으면 그 타일이 지금·불러오는 중 상태). */
  switchingSlot?: number | null;
  /** 다중 타일에서 다른 워크스페이스 타일을 클릭하거나 Enter로 골랐을 때 호출한다. */
  onSelectSlot?: (slot: number, label: string, viaKeyboard: boolean) => void;
  /** 지금 있는 목적지(`aria-current`). 다섯 밖의 화면(활동·설정 등)이면 null. */
  active: RailDestination | null;
  /** 목록 열이 접혀 있다(⌘B). 접힌 동안에만 목적지 아이콘 다섯이 레일에 선다. */
  collapsed?: boolean;
  /** 접힌 동안의 「찾거나 시키기」 문(#8125). 펼친 동안에는 목록 열 머리의 단추가 같은 칸을 연다. */
  onFindOrAsk?: () => void;
  /** 그 문이 그리는 얼굴(28): 지금 시킬 상대. 없으면 돋보기와 「찾기」다. */
  askFace?: ReactNode;
  /**
   * 목적지별 표지(`destinationMarks`): 펼친 목록 열의 줄과 **같은 함수의 결과**다. 접힌 레일의
   * 그림 오른쪽 위에 알약(잉크=나에게 필요) 또는 수를 못 그리는 점이 선다.
   */
  marks?: DestinationMarks;
  /** 아래 칸: 연결 상태 막대, 그리고 ⌘B 접힘일 때만 프로필 아바타(#3574). 펼친 동안 프로필은 목록 끝 줄이다. */
  footer?: ReactNode;
  /** 타일 메뉴의 실행(#7173). 없으면 메뉴가 없다(전환 뼈대 화면). */
  tileMenu?: WorkspaceTileMenuActions;
  /** 쉬는 칸의 확인 상태(ADR-0227 D10 · #7200). 없으면 쉬는 타일에 표지 · 상태 문장이 없다(예전 그대로). */
  idleStateOf?: (slot: number) => IdleCheckState;
}) {
  const formatMessage = useFormatMessage();
  const tile = workspaceRailTile(formatMessage, workspace, workspaceId);
  const avatarDataUrl = useWorkspaceAvatar(avatarUrl);
  const openAddWorkspace = useOpenAddWorkspace();
  const addWorkspaceRef = useRef<HTMLButtonElement>(null);
  const spacesRef = useRef<HTMLElement>(null);
  const placesRef = useRef<HTMLDivElement>(null);
  const tileListRef = useRef<HTMLUListElement>(null);
  const singleTileRef = useRef<HTMLSpanElement>(null);

  const tiles =
    accounts && accounts.length > 1
      ? buildWorkspaceRailTiles(formatMessage, {
          accounts,
          currentSlot,
          currentWorkspace: workspace,
          currentWorkspaceId: workspaceId,
          switchingSlot,
          idleStateOf,
        })
      : [];
  const isMultiTile = tiles.length > 1;
  const activeTileSlot =
    tiles.find((item) => item.current)?.slot ?? currentSlot;
  const [focusedSlot, setFocusedSlot] = useState<number>(activeTileSlot);

  // 현재 타일이 바뀌면 로빙 초점의 기본 자리도 새 현재 타일에 맞춘다.
  useEffect(() => {
    setFocusedSlot(activeTileSlot);
  }, [activeTileSlot]);

  // 타일이 많고 창이 낮으면 타일 묶음도 구른다(#8126).
  useCurrentInView(spacesRef, activeTileSlot);
  useCurrentInView(placesRef, collapsed ? active : null);

  // 키보드(Enter · Space 등 비포인터 활성화)로 전환이 끝난 뒤 새로 열린 워크스페이스의 현재 타일에 초점을 돌려준다.
  useEffect(() => {
    if (!isMultiTile || switchingSlot !== null) return;
    const focusTarget = takePendingRailFocusSlot(currentSlot);
    if (focusTarget === null) return;
    const button = tileListRef.current?.querySelector<HTMLButtonElement>(
      `[data-workspace-slot="${focusTarget}"]`
    );
    button?.focus();
  }, [isMultiTile, currentSlot, switchingSlot]);

  const roveSlot = tiles.some((item) => item.slot === focusedSlot)
    ? focusedSlot
    : activeTileSlot;

  const onTileListKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    const movedSlot = roveWorkspaceRailTiles(tileListRef.current, event);
    if (movedSlot !== null) setFocusedSlot(movedSlot);
  };

  // 메뉴가 말하는 결과(「…의 서버 주소를 복사했어요」). 화면 밖 한 줄이라 레일의 자리를 바꾸지 않는다.
  const [menuNotice, setMenuNotice] = useState("");
  // 메뉴가 닫힌 뒤 초점: 그 타일, 로그아웃으로 사라졌으면 남은 로빙 타일(#7173).
  const focusTileAfterMenu = (slot: number) => () => {
    const pick = (late: boolean) => {
      const list = tileListRef.current;
      if (!list?.isConnected) return;
      if (late && document.activeElement && document.activeElement !== document.body) return;
      const target =
        list.querySelector<HTMLElement>(`[data-workspace-slot="${slot}"]`) ??
        list.querySelector<HTMLElement>('[data-workspace-tile][tabindex="0"]');
      target?.focus({ preventScroll: true });
    };
    pick(false);
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => pick(true));
  };

  return (
    // 56px 레일 열 (`--spacing-rail`). 폭을 재는 시험은 이 래퍼(`workspace-rail`)를 본다.
    <div
      data-testid="workspace-rail"
      // DS2-6 (#2718): 레일은 창 바닥 위에 녹는다(시안 A에는 레일이 없다, ADR-0161
      // 표면이라 남긴다). 바탕도 경계선도 없다.
      // 레일 자신은 구르지 않는다(#8126): 위(워크스페이스)와 아래(업데이트 · 내 얼굴)는 늘 서 있고 가운데 메뉴만 구른다(`rail-places`).
      className="flex h-full w-rail shrink-0 flex-col items-center gap-2 overflow-hidden py-2"
    >
      <nav
        ref={spacesRef}
        aria-label={formatMessage("workspace.menu.fallbackTitle")}
        className="rail-scroll rail-spaces"
      >
      {isMultiTile ? (
        /* 다중 워크스페이스 타일 (시안 5 K1 · #6657): 타일 44×44 · 모서리 10 · 사이 8 · 17/24 600.
         * 바탕은 워크스페이스마다 아바타 색 짝, 지금 표시는 왼쪽 바깥 3×24 막대 + 안쪽 1px 선,
         * 호버는 안쪽 1px 진한 선, 초점은 안쪽 2px 신호색 고리. 화살표 · Enter로 이동한다. */
        <ul
          ref={tileListRef}
          onKeyDown={onTileListKeyDown}
          data-testid="workspace-tile-list"
          className="flex flex-col items-center gap-2"
        >
          {tiles.map((item) => {
            const isCurrent = item.current;
            const showAvatar = isCurrent && !item.switching && avatarDataUrl;
            const toneClass = avatarFillClass(item.workspaceId);
            const tileButton = (
                  <button
                    type="button"
                    tabIndex={item.slot === roveSlot ? 0 : -1}
                    aria-current={isCurrent ? "true" : undefined}
                    aria-busy={item.loading || undefined}
                    aria-label={item.label}
                    data-workspace-tile=""
                    data-workspace-slot={item.slot}
                    data-account-state={item.state}
                    data-testid={
                      isCurrent
                        ? "workspace-current"
                        : `workspace-tile-${item.slot}`
                    }
                    onFocus={() => setFocusedSlot(item.slot)}
                    onClick={(event) => {
                      // 길게 눌러 메뉴를 연 손가락을 뗄 때의 클릭은 전환이 아니다(#7173 r1 M3): 그 순간 이 타일의 메뉴가 열려 있다.
                      if (event.currentTarget.getAttribute("data-state") === "open") return;
                      onSelectSlot?.(item.slot, item.name, event.detail === 0);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        onSelectSlot?.(item.slot, item.name, true);
                      } else if (tileMenu && isTileMenuSummonKey(event)) {
                        event.preventDefault();
                        summonTileMenu(event.currentTarget);
                      }
                    }}
                    className={cn(
                      "relative isolate flex size-rail-tile shrink-0 items-center justify-center rounded-md text-title font-semibold press rail-tile-multi focus-visible:focus-ring",
                      toneClass,
                      item.state === "reauth" &&
                        "border border-dashed border-line-strong"
                    )}
                  >
                    {isCurrent && (
                      <span
                        aria-hidden="true"
                        data-testid="workspace-current-marker"
                        className="rail-marker-multi absolute -left-1 z-10"
                      />
                    )}
                    {showAvatar ? (
                      <img
                        src={avatarDataUrl}
                        alt=""
                        className="size-full rounded-md border border-avatar-edge object-cover"
                        data-testid="workspace-avatar-image"
                      />
                    ) : (
                      item.initial
                    )}
                    {/* 쉬는 타일의 표지(#7200, 시안 5 K1): 표시 문법의 부품 그대로, 타일 모서리에 떠서(absolute) 서고 질 때
                        타일과 이웃이 움직이지 않는다. 56px 레일 안 44px 타일의 인셋이 6px이라 −4px는 레일 안쪽이다.
                        뜻은 단추의 낭독 이름이 말하므로 표지는 읽지 않는다. */}
                    {item.mark?.pill ? (
                      <span aria-hidden="true" className="absolute -right-1 -top-1 z-10">
                        <AttentionPill spec={item.mark.pill} testId={`workspace-tile-${item.slot}-badge`} max={99} />
                      </span>
                    ) : item.mark?.dot ? (
                      <AttentionDot
                        tone={item.mark.dot}
                        testId={`workspace-tile-${item.slot}-dot`}
                        className="absolute -right-1 -top-1 z-10 ring-2 ring-surface"
                      />
                    ) : null}
                  </button>
            );
            return (
              <li key={item.slot}>
                <Tooltip label={item.label} side="right" portal>
                  {tileMenu ? (
                    <WorkspaceTileMenu
                      slot={item.slot}
                      name={item.name}
                      reauth={item.state === "reauth"}
                      actions={tileMenu}
                      onAnnounce={setMenuNotice}
                      focusTile={focusTileAfterMenu(item.slot)}
                    >
                      {tileButton}
                    </WorkspaceTileMenu>
                  ) : (
                    tileButton
                  )}
                </Tooltip>
              </li>
            );
          })}
        </ul>
      ) : (
      /* 현재 워크스페이스 (R-1 §1 · ADR-0227 I-6: 타일이 하나일 때는 기존과 픽셀째 같다).
          Discord's grammar: the active tile wears the long left accent bar AND the
          lit (selected) surface, so it cannot be mistaken for a tile that merely
          happens to be under the cursor. The [+] below rests on a quiet fill; this
          one is lifted on the white surface with the rest shadow, the same
          "selected" grammar as the sidebar row (DS2-6, owner 2026-09-26: never
          amber), and it carries `aria-current` so a screen reader knows which one
          is current without seeing the bar. */
      <Tooltip label={tile.label} side="right" portal>
        <WorkspaceTileMenu
          slot={currentSlot}
          name={workspace.name?.trim() || tile.label}
          reauth={false}
          actions={tileMenu}
          onAnnounce={setMenuNotice}
          focusTile={() => singleTileRef.current?.focus({ preventScroll: true })}
        >
        <span
          ref={singleTileRef}
          data-workspace-slot={tileMenu ? currentSlot : undefined}
          // 메뉴가 있을 때만 Tab · 메뉴 키 · Shift+F10(#7188). 초점을 못 받는 타일엔 고리가 안 그려져 픽셀째 같다(I-6).
          tabIndex={tileMenu ? 0 : undefined}
          onKeyDown={(event) => {
            if (!tileMenu || !isTileMenuSummonKey(event)) return;
            event.preventDefault();
            summonTileMenu(event.currentTarget);
          }}
          aria-current="true"
          aria-busy={tile.loading || undefined}
          // 현재 타일은 흰 면 + rest 그림자로 뜬다(DS2-6, 사이드바 선택 행과 같은
          // 문법 — owner 결정 2026-09-26: 선택을 호박색으로 칠하지 않는다). 띠
          // 위에서도 흰 면이라 원래 글자 역할을 쓴다.
          className="band-surface relative isolate flex size-rail-tile items-center justify-center rounded-md bg-surface text-title font-semibold text-ink rail-tile-current focus-visible:focus-ring"
          aria-label={tile.label}
          data-testid="workspace-current"
        >
          {/* 마커는 타일 상자 **밖**(-left-1 → x −4..−2px)에 선다. 그래서 이 상자는
              자르면 안 된다 — 3R design-review 실측: 아바타 모서리를 자르려 타일에
              overflow-hidden 을 얹었더니 마커가 전량 클리핑돼(가시 폭 0px, 두 스킴)
              아바타가 걸린 워크스페이스에서 「현재」 신호가 사라졌다. 앞 판 주석이
              말한 "온전히 선다"의 기준은 뷰포트였는데, 클리핑 상자가 부모로 바뀌면서
              그 문장이 거짓이 된 것이다.
              자르는 일은 이미지가 자기 border-radius 로 한다(아래 img 의 rounded-md).
              부모가 자를 이유는 처음부터 없었다.
              56px 레일 안 44px 타일은 좌우 인셋이 6px이라 −4px 는 레일 **안쪽**
              (x 2..4px)에 떨어진다. 높이는 타일보다 짧은 pill
              (--spacing-rail-marker 24px)이라 「선택됨」을 말하되 타일을 다 덮지
              않는다 — R-1 §1 현재 WS 액센트 바. z 순서는 아바타 위. */}
          <span
            aria-hidden="true"
            className="rail-marker absolute -left-1 z-10 h-rail-marker w-marker rounded-sm"
          />
          {avatarDataUrl ? (
            // 아바타가 있으면 이미지가 타일을 채운다(object-cover). 모서리는 이미지
            // 자신의 rounded-md 가 자른다(부모는 자르지 않는다 — 위 마커 주석).
            // 없거나 아직 받는 중이면 아래 이니셜이 designed empty state 다
            // (D5 "없으면 이니셜").
            <img
              src={avatarDataUrl}
              alt=""
              // #4162: 거의 흰 사진이 흰 현재 타일에 녹지 않게 윤곽(--avatar-edge)을 두른다. 사람과 에이전트의 얼굴 그림에는 두르지 않는다(#8126).
              className="size-full rounded-md border border-avatar-edge object-cover"
              data-testid="workspace-avatar-image"
            />
          ) : (
            // 이름이 오기 전에는 글자를 그리지 않는다 (#4a-1): 근처의 아무 문자열이나
            // 첫 글자로 세우던 것이 이 결함의 시작이었다. 이름이 없으면 빈 타일이지
            // 대체 글자가 아니다.
            tile.initial
          )}
        </span>
        </WorkspaceTileMenu>
      </Tooltip>
      )}

      {/* [+] 는 워크스페이스를 추가한다 (#4a-2). 셸이 소유한 다이얼로그를 액션
          자리에서 연다. 윤곽선은 컨트롤 윤곽선이라 --line 이 아니라 --line-strong(3:1)
          을 쓰고, 현재 타일과 같은 44px 사각형이되 액센트 바도 채운 표면도 없어
          "현재"로 오인되지 않는다. 패널 접기는 타이틀바에 한 자리만 산다 (#1864). */}
      <Tooltip label={formatMessage("workspace.add.title")} side="right" portal>
        <button
          ref={addWorkspaceRef}
          type="button"
          disabled={switchingSlot !== null}
          onClick={() => openAddWorkspace(addWorkspaceRef.current)}
          {...WARM_ADD}
          aria-label={formatMessage("workspace.add.title")}
          data-testid="add-workspace"
          // DS2-6: 손으로 그린 3:1 테두리 대신 채움 문법(ADR-0189 D6 「버튼은 채움,
          // 테두리는 입력 그릇에만」). 쉴 때는 옅은 채움, 호버에서 한 단 짙다.
          className="flex size-rail-tile shrink-0 items-center justify-center rounded-md bg-surface-hover text-ink-muted press hover:bg-surface-pressed focus-visible:focus-ring disabled:opacity-50"
        >
          <Plus className="size-6" aria-hidden="true" />
        </button>
      </Tooltip>

      {/* 연결 상태 점은 하단 프로필 패널로 옮겨졌다(검수 #6 / 프레즌스 6a).
          "내가 붙어 있는가"는 "내가 누구인가"의 자리 옆이 더 맞는 집이고,
          끊김이라는 무거운 상태는 사이드바 아래 연결 카드(접히면 셸의 위쪽 띠)가 별도로 덮는다.
          이 점은 사용자 프레즌스(가용성/away/dnd, ADR-0160 6b)가 아니다. */}
    </nav>
      {tileMenu && (
        <span role="status" aria-live="polite" className="sr-only" data-testid="workspace-tile-menu-notice">
          {menuNotice}
        </span>
      )}

      {/* 접힘(⌘B)에서만: 위는 「어느 워크스페이스」, 아래는 「어디로」. 펼친 동안 목적지는
          목록 열에 있어 레일에는 구분선도 목적지도 없다(같은 줄을 두 곳에 두면 한 목적지가 두
          기능처럼 읽힌다, #1146 N4). 「시키기」는 가는 곳이 아니라 하는 일이라 얇은 줄로 따로 선다. */}
      {collapsed ? (
        <>
          <span aria-hidden="true" className="h-px w-6 shrink-0 bg-line" data-testid="rail-divider" />
          <div ref={placesRef} className="rail-scroll rail-places" data-testid="rail-destinations">
            {onFindOrAsk && (
              <>
                <Tooltip label={formatMessage(askFace ? "quickAsk.door.ask" : "quickAsk.door.find")} side="right" portal>
                  <button
                    type="button"
                    data-testid="rail-find-or-ask"
                    onClick={onFindOrAsk}
                    aria-label={formatMessage(askFace ? "quickAsk.box.label" : "sidebar.action.searchAndNavigate")}
                    className="rail-item hover:bg-surface-hover hover:text-ink press-instant-fill focus-visible:focus-ring"
                  >
                    {askFace ?? <span aria-hidden="true" className="rail-icon"><Search /></span>}
                  </button>
                </Tooltip>
                <span aria-hidden="true" className="h-px w-6 shrink-0 bg-line" data-testid="rail-ask-divider" />
              </>
            )}
            <nav aria-label={formatMessage("sidebar.rail.navigationLabel")}>
              <ul className="flex flex-col items-center gap-1">
                <RailLink to="/" icon={<MessageSquare />} label={formatMessage("sidebar.rail.conversations")} testId="rail-chat" current={active === "chat"} mark={marks?.chat} dotLabel={formatMessage("sidebar.rail.unreadChannels")} />
                <RailLink
                  to="/inbox"
                  icon={<Inbox />}
                  label={formatMessage("sidebar.destinations.inbox")}
                  testId="rail-inbox"
                  current={active === "inbox"}
                  mark={marks?.inbox}
                  pillLabel={formatMessage("sidebar.rail.needsMe")}
                />
                <RailLink
                  to={WORK_PATH}
                  icon={<ListChecks />}
                  label={formatMessage("workItems.nav.title")}
                  testId="rail-work"
                  current={active === "work"}
                  mark={marks?.work}
                  dotLabel={formatMessage("sidebar.destinations.workAsk")}
                />
                <RailLink to={AI_HUB_NAV.to} icon={<Sparkles />} label={AI_HUB_NAV.label} testId="rail-ai" current={active === "ai"} />
                <RailLink to="/directory" icon={<Users />} label={formatMessage("sidebar.destinations.members")} testId="rail-directory" current={active === "directory"} />
              </ul>
            </nav>
          </div>
        </>
      ) : (
        <span className="min-h-0 flex-1" />
      )}
      {footer}
    </div>
  );
}

export type RailDestination = "chat" | "inbox" | "work" | "directory" | "ai";

/** 그림 모서리의 수는 여기까지 세고, 넘으면 「99+」다. */
const PILL_MAX = 99;

function RailLink({
  to,
  icon,
  label,
  testId,
  current,
  mark,
  pillLabel,
  dotLabel,
}: {
  to: string;
  icon: ReactNode;
  label: string;
  testId: string;
  current: boolean;
  mark?: DestinationMark;
  /** 알약이 말하는 것(「<이름>, <뜻> N개」). */
  pillLabel?: string;
  /** 점이 말하는 것. */
  dotLabel?: string;
}) {
  const formatMessage = useFormatMessage();
  const pill = mark?.pill ?? null;
  const dot = mark?.dot ?? null;
  // 글이 없는 칸이라 이름은 늘 낭독 이름이 진다. 표지가 있으면 펼친 줄의 `badgeLabel`과 같은 문장이다. 호박 알약은 이 레일에 서지
  // 않는다(안 읽음은 점으로만): 일반 안 읽음 수는 채널·DM 줄에서만 센다.
  const accessible =
    pill && pillLabel
      ? formatMessage("sidebar.rail.pillLabel", { label, meaning: pillLabel, count: pill.count })
      : dot && dotLabel
        ? formatMessage("sidebar.rail.dotLabel", { label, meaning: dotLabel })
        : label;
  return (
    <li>
      <Tooltip label={label} side="right" portal className="flex">
        {/* NavLink가 아니라 Link다: NavLink는 경로만 봐서 「팀 작업」(`/work?view=team`)도
            `/work`에서 켜지고, 넘긴 aria-current도 자기 판정이 아니면 지운다. 선택은 셸이 정한다. */}
        <Link
          to={to}
          data-testid={testId}
          aria-current={current ? "page" : undefined}
          aria-label={accessible}
          className={cn("rail-item press-instant-fill focus-visible:focus-ring", current ? "rail-item-selected" : "hover:bg-surface-hover hover:text-ink")}
        >
          <span aria-hidden="true" className="rail-icon" data-mark={pill ? (pill.count > PILL_MAX ? "wide" : "count") : dot ? "dot" : undefined}>
            {icon}
            {pill ? (
              <AttentionPill spec={pill} testId={`${testId}-badge`} max={PILL_MAX} />
            ) : dot ? (
              <AttentionDot tone={dot} testId={`${testId}-dot`} />
            ) : null}
          </span>
        </Link>
      </Tooltip>
    </li>
  );
}
