import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { Channel, MembershipRole, ReadState } from "@momo/core/lib/api";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/design/ui/context-menu";
import { type DialogFocusTarget } from "@/design/ui/dialog";
import { ROUTE_REGION_DOM_ID } from "@/app/shellNav";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { useHoverNone } from "@/features/emoji/useHoverNone";
import {
  ChannelActionMenuItems,
  ChannelLeaveConfirmDialog,
  useChannelActions,
} from "@/features/chat/channelActions";
import {
  channelActionMenuRef,
  type ChannelActionKey,
  type ChannelSectionChoice,
} from "@momo/core/features/channels/actionModel";
import { holdDmLeaveReceipts } from "./dmLeaveStore";
import {
  focusSidebarChannelRow,
  neighborSidebarChannelRowId,
  scheduleSidebarChannelRowFocus,
} from "./sidebarRowFocus";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 사이드바 행의 우클릭 메뉴 (BT-1 / #1929).
//
// oort 에는 「채널을 열지 않고 조작한다」는 문법이 아예 없었다: 알림도 나가기도
// 그 채널을 **열어서** 헤더 ⋮ 를 눌러야 했고, 목록을 훑다가 하나를 음소거하려면
// 읽고 있던 대화를 떠나야 했다. 이 표면이 그 문이다.
//
// 항목·낱말·실행은 헤더 ⋮ 와 한 정본을 쓴다(`features/chat/channelActions`).
// 여기 있는 것은 **행이 행인 부분**뿐이다: 어떤 입력이 이 메뉴를 부르는가.
//
// ## 그릇
//
// `design/ui/context-menu` — 이미 있는 것이다(메시지 행이 쓴다). 새 라이브러리도
// 새 시각 언어도 들이지 않는다: 패널·행·포커스 링·구분선이 드롭다운 메뉴의
// 클래스를 그대로 입고, 자리잡기·화살표 순회·Esc·포커스 복귀는 Radix 것이다.
//
// ## 무엇이 이 메뉴를 부르는가
//
//   * **우클릭** — 포인터의 모국어다. Radix 트리거가 `contextmenu` 를 듣는다.
//   * **메뉴 키 / Shift+F10** — 키보드에도 같은 문이 있어야 한다. 브라우저는 이
//     둘에 네이티브 `contextmenu` 를 쏘지만 그 매핑은 플랫폼마다 다르고 jsdom 에는
//     아예 없다. 그래서 이 파일이 **직접** 듣고, 행의 사각형 위에 `contextmenu`
//     하나를 합성해 쏜다 — 경로가 하나로 합쳐지므로 키보드로 연 메뉴와 우클릭으로
//     연 메뉴가 같은 자리에 같은 상태로 선다. keydown 을 preventDefault 해서
//     브라우저가 자기 것을 한 번 더 열지 않게 한다.
//   * **터치 롱프레스 — 이번에는 없다.** Radix 트리거는 700ms 롱프레스를 공짜로
//     주지만, 폰에서 이 사이드바는 **서랍**이고 그 서랍의 세로 스크롤은 손가락이
//     행을 누른 채 시작한다. 스크롤하려던 손이 메뉴를 여는 것은 회귀다. 메시지
//     행이 같은 축에서 이미 판정한 것도 같다(`MessageActions`: 손가락에는 컨텍스트
//     메뉴 대신 바텀 시트). 시트는 자기 표면이라 이 티켓 몫이 아니고, 그동안 폰의
//     문은 채널을 연 뒤의 헤더 ⋮ 로 그대로 있다. 그래서 `(hover: none)` 에서는
//     트리거를 아예 `disabled` 로 둔다 — 반쯤 열리는 문을 만들지 않는다.
//
// ## 행을 옮기는 항목은 캐럿을 데리고 간다 (design-review #1933 H-1)
//
// 이 메뉴의 세 항목은 그 행을 **다른 섹션으로 옮긴다** — 「별표 붙이기」·「별표
// 떼기」·「섹션으로 이동」. 그런데 트리거가 행 안에 살아서 행이 옮겨 가면 함께
// 언마운트되고, Radix 의 닫힘 복귀는 돌려줄 트리거를 잃는다. 실측: 키보드로 고른
// 뒤 `activeElement === BODY`, 사이드바로 돌아오는 데 18탭.
//
// 셋이 한 파일을 지나가므로 수리도 한 자리다: 아래 `handOffFocus` 가 세 손잡이를
// 감싸고, 규칙과 그 근거는 `sidebarRowFocus.ts` 가 갖는다. 「알림」처럼 행을
// 옮기지 않는 항목은 감싸지 않는다 — 그것들은 메뉴가 열린 채로 남고 캐럿도
// 제자리다(대조군).
//
// ## 로빙 tabindex 와 ⌥↑↓
//
// 트리거는 링크를 감싸는 `block` 상자이고, **탭 정거장이 아니다**(span). 링크는
// 그대로 하나뿐인 정거장이라 Sidebar 의 `[data-sidebar-row]` 순회와 ⌥↑↓ 안 읽음
// 항법은 손대지 않은 그대로다. 메뉴가 열려 있는 동안 그 상자가 배경을 입어,
// 포털로 떠 있는 패널이 어느 행의 것인지 행 자리에서 말한다.
// =============================================================================

/**
 * 키보드로 이 행의 메뉴를 부르는 키인가.
 *
 * `ContextMenu` 는 전용 메뉴 키(윈도·리눅스 키보드), Shift+F10 은 그 키가 없는
 * 자판의 표준 대체다. 둘 다 WAI-ARIA 의 컨텍스트 메뉴 관용이다.
 */
function isContextMenuSummonKey(event: {
  key: string;
  shiftKey: boolean;
}): boolean {
  return event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
}

/**
 * 트리거 상자 위에 `contextmenu` 하나를 합성한다. 좌표는 그 상자의 왼쪽 아래 —
 * 브라우저가 키보드 소환에서 쓰는 자리와 같고, 메뉴가 그 행에 붙어 선다.
 */
function summonAt(row: HTMLElement): void {
  const rect = row.getBoundingClientRect();
  row.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: Math.round(rect.left + 16),
      clientY: Math.round(rect.bottom),
    })
  );
}

export function SidebarRowContextMenu({
  children,
  workspaceId,
  channel,
  title,
  selfMemberId,
  selfRole,
  readState,
  sections,
  currentSectionId = null,
  onMoveToSection,
  starred = false,
  onToggleStar,
  onCloseDm,
  onLeaveDm,
}: {
  /** 이 행의 링크. 트리거 상자가 이것을 감싼다. */
  children: ReactElement;
  workspaceId: string;
  channel: Channel;
  /** 화면에 보이는 행 이름(`channelLabelParts.text`). DM 이면 사람 이름이다. */
  title: string;
  selfMemberId: string;
  selfRole: MembershipRole | undefined;
  /** 서버 read-state 투영의 이 채널 항목. 없으면 「읽음 처리」가 서지 않는다. */
  readState: ReadState | null;
  /**
   * 이 사람의 커스텀 섹션들과 이 채널이 지금 속한 곳 (ADR-0177 / BT-4 #1932).
   * 「섹션으로 이동」은 이 셋이 다 있을 때만 선다 - 목적지가 없거나 옮길 손이
   * 없으면 눌러도 아무 일이 없는 라디오가 된다.
   */
  sections?: ChannelSectionChoice[];
  currentSectionId?: string | null;
  onMoveToSection?: (sectionId: string | null) => void;
  /**
   * 별표 (ADR-0177 / BT-5 #1933). 배치와 같은 규율: 손이 없으면 항목도 없다.
   * 실행은 `channelActions` 가 갖는다 - 이 파일은 그릇과 입력만 정한다.
   */
  starred?: boolean;
  onToggleStar?: () => void;
  /**
   * DM 행의 「목록에서 숨기기」 (#3963). 손이 없으면(채널 행·터치) 항목이 서지 않는다.
   * 닫는 일의 실행(원장 · 착지 · 이웃 행 캐럿)은 사이드바가 지고, 이 파일은 그릇과 입력만 정한다.
   */
  onCloseDm?: () => void;
  /**
   * 사람끼리의 1:1 DM 줄의 「대화 나가기」 (ADR-0177 증보 2026-11-14 D21, #5825). 손이 없으면(채널·에이전트 DM·그룹 DM·옛 서버·터치)
   * 항목이 서지 않는다. 받는 쪽(사이드바)이 확인 창을 세운다 - 이 메뉴는 닫히고 요청만 넘긴다.
   */
  onLeaveDm?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const menuRef = channelActionMenuRef(title, channel);
  const [open, setOpen] = useState(false);
  // 이 메뉴를 **누가** 열었는가 (#3963, design-review R1 N1). 열림 윤곽(`tokens.css` 「포인터로 연
  // 행 메뉴」)은 키보드로 연 메뉴만의 표식이고, 그 갈림은 전역 모달리티 스탬프가 아니라 **열린 순간의
  // 길**이 정한다: 키보드 소환 경로(`onKeyDown`)가 아는 사실이다. 스탬프를 읽으면 포인터로 연 메뉴 안의
  // 첫 방향키가 윤곽을 되살리고, 마우스로 행을 누른 뒤 Shift+F10 으로 연 메뉴는 표식을 잃는다.
  const [openVia, setOpenVia] = useState<"pointer" | "keyboard">("pointer");
  const summoning = useRef(false);
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const pendingHandOffRef = useRef<ChannelActionKey | null>(null);
  const neighborChannelIdRef = useRef<string | null>(null);
  const sidebarScopeRef = useRef<HTMLElement | null>(null);
  const touchSurface = useHoverNone();
  const enabled = !touchSurface;
  // 확인 창을 닫을 때(취소·Esc) 초점이 돌아갈 자리: 이 행의 링크(`[data-sidebar-row]`, #5913).
  // 닫히는 순간에 최신 DOM 을 읽어 행이 살아 있으면 거기로 돌아가고, 나가며 사라졌으면 아래 이웃 행·본문으로 넘긴다.
  const rowOpener = useMemo<DialogFocusTarget>(
    () => ({
      get isConnected() {
        return triggerRef.current?.querySelector<HTMLElement>("[data-sidebar-row]")?.isConnected ?? false;
      },
      focus(options?: FocusOptions) {
        triggerRef.current?.querySelector<HTMLElement>("[data-sidebar-row]")?.focus(options);
      },
    }),
    []
  );
  const captureNeighbor = useCallback(() => {
    const scope =
      triggerRef.current?.closest<HTMLElement>("#sidebar-drawer") ??
      triggerRef.current?.closest<HTMLElement>("nav") ??
      triggerRef.current?.closest<HTMLElement>("ul") ??
      null;
    sidebarScopeRef.current = scope;
    neighborChannelIdRef.current = neighborSidebarChannelRowId(scope ?? document, channel.id);
  }, [channel.id]);
  const focusAfterOtherLeave = useCallback((): boolean => {
    const scope = sidebarScopeRef.current;
    const neighborId = neighborChannelIdRef.current;
    const tryFocus = (): boolean => {
      // 사용자가 이미 다른 메뉴·창 등으로 초점을 옮겼으면 늦은 복귀가 빼앗지 않는다(#5913).
      if (
        document.activeElement !== null &&
        document.activeElement !== document.body &&
        document.activeElement.isConnected
      ) {
        return true;
      }
      // 같은 사이드바 트리가 이미 내려갔으면 다른 트리의 행을 건드리지 않는다.
      if (scope !== null && !scope.isConnected) return false;
      const root: ParentNode = scope ?? document;
      if (
        neighborId !== null &&
        focusSidebarChannelRow(root, neighborId) &&
        document.activeElement !== document.body
      ) {
        return true;
      }
      // 이웃 채널이 없으면(마지막 채널 등) 같은 서랍·사이드바 안에 남은 행이나 서랍 닫기 단추로 보낸다(#5913).
      const fallback =
        root.querySelector<HTMLElement>('[data-sidebar-row], [data-testid="sidebar-drawer-close"]');
      if (fallback !== null) {
        fallback.focus({ preventScroll: true });
        if (document.activeElement === fallback) return true;
      }
      return false;
    };
    if (tryFocus()) return true;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (tryFocus()) return;
        document.getElementById(ROUTE_REGION_DOM_ID)?.focus({ preventScroll: true });
      });
      return true;
    }
    return false;
  }, []);
  // H-1 의 수리가 사는 한 자리. 손잡이를 감싸는 쪽을 고른 이유는 그것이 **행을
  // 옮기는 액션**의 집합과 정확히 같기 때문이다 - 열쇠 목록을 따로 두면 다음에
  // 옮기는 항목이 늘 때 그 목록을 갱신하는 것을 잊는다.
  const handOffFocus = useCallback(() => {
    scheduleSidebarChannelRowFocus(channel.id);
  }, [channel.id]);
  const actions = useChannelActions({
    workspaceId,
    channel,
    title,
    selfMemberId,
    selfRole,
    readState,
    onActionSucceeded: () => setOpen(false),
    sections,
    currentSectionId,
    onMoveToSection: onMoveToSection
      ? (sectionId) => {
          onMoveToSection(sectionId);
          handOffFocus();
        }
      : undefined,
    starred,
    onToggleStar: onToggleStar
      ? () => {
          onToggleStar();
          handOffFocus();
        }
      : undefined,
    // 닫으면 이 행이 사라지므로 캐럿은 **이웃 행**으로 가야 한다. 이웃은 지우기 전에 잡아야 해서
    // `handOffFocus`(옮겨간 그 행으로)와 다른 규칙이고, 그 계산은 사이드바의 `closeDmRow` 가 한다.
    onCloseDm,
    onLeaveDm,
  });
  // 층을 세우지만, **이 층의 handle 은 결코 불리지 않는다** (design-review
  // #1937 N-2). 아래 층(폰 서랍·작업 패널)을 실제로 지키는 것은 이 줄이 아니라
  // `escapeLayer.ts` 의 `overlayOwnsEscape()` 술어다: 그것이
  // `[role="menu"][data-state="open"]` 를 「가장 위」로 판정하고, 그
  // 키다운을 표시해 같은 이벤트가 Presence 닫힘 뒤에 아래 층으로 새지
  // 않게 한다. 닫힘 동안의 *다음* Escape는 새 이벤트다.
  //
  // 그런데도 세우는 이유는 하나다. `escapeIsClaimed()` — 층을 열지 **않는**
  // 표면(설정 라우트의 뒤로 가기)이 「지금 화면에 층이 있나」를 묻는 그 술어 —
  // 는 스택 길이도 함께 읽는다. 이 줄은 그 원장의 한 항목이고, 앞 문단이 그
  // 사실을 적어 두는 자리다. `MessageActions.tsx` 가 같은 줄을 갖고 있다.
  useEscapeLayer(open, () => setOpen(false));
  // 메뉴가 열려 있는 동안 영수증은 걷히지 않는다(메뉴 판은 포털이라 포인터가 목록을 나간 것으로 치기 때문 - #5825 검수 r1 M4).
  useEffect(() => (open ? holdDmLeaveReceipts() : undefined), [open]);

  return (
    <>
      <ContextMenu
        open={open}
        onOpenChange={(next) => {
          // 열리는 순간에만 적는다. 닫혀 있는 동안은 속성이 없다(트리거의 `data-open-via` 줄).
          if (next) {
            setOpenVia(summoning.current ? "keyboard" : "pointer");
            pendingHandOffRef.current = null;
          }
          setOpen(next);
          // 닫히면 이전 실패는 다음 열기까지 따라오지 않는다.
          if (!next) actions.clearError();
        }}
        modal={false}
      >
        {/* `asChild` 를 쓰지 않는다 — 실측 결함이다. Radix 의 Slot 은 자식과
            프롭을 합치면서 `className` 을 문자열로 이어 붙이는데, 이 행의
            링크는 `NavLink` 라 className 이 **함수**다(`({isActive}) => …`).
            합쳐지는 순간 그 함수가 문자열이 되어 클래스 목록 자리에 함수 소스가
            꽂히고, 행은 flex 도 패딩도 잘림도 전부 잃는다(캡처 실측: 아이콘과
            이름이 두 줄로 흩어졌다). 그래서 트리거는 자기 요소를 갖되 `block`
            으로 행과 같은 상자를 쓴다 — 링크의 클래스에는 아무도 손대지 않고,
            우클릭·키다운은 링크에서 여기로 버블링해 온다. */}
        <ContextMenuTrigger
          ref={triggerRef}
          disabled={!enabled}
          data-row-menu-trigger=""
          // 열림 표식이 **두 겹**이다 (design-review #1937 N-4). 배경만으로는
          // 활성 행에서 사라진다: 링크의 `bg-accent-soft` 는 알파가 없어 이
          // 상자의 배경을 통째로 덮고, 하필 그때가 **키보드로 연 메뉴가 어느
          // 행의 것인지 말하는 유일한 표식**이 필요한 순간이다(포인터는 hover
          // 가 대신 말해 준다). 그래서 배경 위에 인셋 아웃라인을 함께 세운다 —
          // 아웃라인은 자식의 배경 위에 그려진다.
          //
          // ## 선 색이 `--ink-muted` 인 이유 (design-review R2 M-1)
          //
          // 처음에는 `--line-strong` 이었고, 그 자리에 「어느 표면 위에서도 3:1
          // 을 지킨다」고 적었다. **거짓이었다.** 이 레포가 그 반례를 이미 이름
          // 대어 적어 두고 있다 — `tokens.contrast.test.ts` 의 `CONTROL_SURFACES`
          // 산문: *"`--line-strong` lands at 2.90:1 on `--accent-soft` … under
          // the 3:1 non-text minimum"*. 그 문장이 `--accent-soft` 를 컨트롤 경계
          // 표에서 뺀 이유이고, 이 표식은 하필 **그 표면 위에** 서는 것이 존재
          // 이유다. 다크 실측 2.90:1(라이트 3.18:1)로, 자를 못 넘긴 상태 표시였다.
          //
          // 세 갈래(①3:1 넘는 선 ②헤어라인 아닌 표식 ③분류표 편입) 중 ①이다.
          // 값이 옆 파일에 이미 있었기 때문이다: `--ink-muted` 는 **모든**
          // `SURFACES` 위에서 4.5:1 을 넘어야 한다는 단정을 이미 지고 있고
          // (`accent-soft` 도 그 목록에 있다), 실측은 accent-soft 위 라이트
          // 4.74 · 다크 5.17 이다. ②는 새 시각 언어를 하나 만들고, ③은 이 표식
          // 하나 때문에 컨트롤 경계 분류표의 뜻을 바꾼다 — 둘 다 값이 크다.
          //
          // 포커스 링(--accent · 2px)과는 색도 두께도 달라 「캐럿이 여기 있다」와
          // 「이 행의 메뉴가 열려 있다」가 섞이지 않는다. 이 선택은 주석이 아니라
          // `tokens.contrast.test.ts` 의 `describe("행 메뉴 열림 표식")` 이 이
          // 파일의 클래스에서 토큰을 읽어 잰다.
          //
          // ## 이 윤곽은 키보드로 연 메뉴만의 것이다 (#3963, owner 2026-10-16)
          //
          // 「우클릭하면 보더가 표시된다」- 이 윤곽이 그 보더였다. 실측(Chromium·WebKit,
          // `scripts/capture-3963.mjs`): 우클릭 직후 열린 트리거의 outline 이 `solid 1px`,
          // 캐럿 요소(메뉴)에는 링이 없다. 위 N-4 가 이 윤곽을 세운 이유는 「포인터는 hover 가
          // 대신 말해 준다」의 반대편 - **키보드로 연 메뉴가 어느 행의 것인지 말하는 유일한 표식**
          // 이었다. 포인터로 연 메뉴에는 그 이유가 없다(사람이 방금 그 행을 눌렀다).
          //
          // 그래서 클래스는 그대로 두고(위 대비 시험이 이 문자열에서 토큰을 읽는다) **포인터로 연**
          // 메뉴(`data-open-via="pointer"`)에서만 윤곽을 걷는다: `tokens.css` 의 「포인터로 연 행
          // 메뉴」. 레이어 밖 규칙이다. 키보드 포커스 링(`focus-visible:focus-ring`)과 키보드로 연
          // 메뉴의 윤곽은 그대로다.
          data-open-via={open ? openVia : undefined}
          // 열린 행의 틴트는 호버 채움과 **같은 반경**이다(행 `sidebar-row` 의 `--radius-md`). 예전의
          // `rounded-sm`(6px)은 1px 윤곽이 가리고 있던 4px 차이를 윤곽이 걷히자 드러냈다(design-review
          // R1 M3: 열린 행의 모서리가 호버보다 좁았다).
          className="block rounded-md data-[state=open]:bg-surface-hover data-[state=open]:outline data-[state=open]:outline-1 data-[state=open]:-outline-offset-1 data-[state=open]:outline-ink-muted"
          onKeyDown={(event) => {
            if (!enabled || !isContextMenuSummonKey(event)) return;
            // 브라우저의 네이티브 소환을 막고 같은 문으로 들어간다. 막지 않으면
            // 같은 한 번의 키가 메뉴를 두 번 연다.
            event.preventDefault();
            // 열리는 길을 적는다: 소환 동안만 `keyboard` 이고(디스패치는 동기다), 끝나면 우클릭의
            // 기본값(`pointer`)으로 돌아간다.
            summoning.current = true;
            try {
              summonAt(event.currentTarget);
            } finally {
              summoning.current = false;
            }
          }}
        >
          {children}
        </ContextMenuTrigger>
        <ContextMenuContent
          data-testid="channel-row-menu"
          aria-label={formatMessage(menuRef.key, menuRef.values as never)}
          onCloseAutoFocus={(event) => {
            if (pendingHandOffRef.current === null) return;
            pendingHandOffRef.current = null;
            // 확인 창으로 넘기는 동안 메뉴의 닫힘 복귀가 확인 창의 취소 초점과 싸우지 않게 막는다(#5913).
            event.preventDefault();
          }}
        >
          <ChannelActionMenuItems
            surface="row"
            prefix="channel-row"
            actions={actions}
            onHandOff={(key) => {
              if (key === "leave" || key === "leave-dm") pendingHandOffRef.current = key;
              setOpen(false);
              if (key === "leave") {
                captureNeighbor();
                actions.leave.open();
              }
              if (key === "leave-dm") onLeaveDm?.();
            }}
          />
        </ContextMenuContent>
      </ContextMenu>

      <ChannelLeaveConfirmDialog
        actions={{
          ...actions,
          leave: {
            ...actions.leave,
            confirm: () => {
              captureNeighbor();
              actions.leave.confirm();
            },
          },
        }}
        title={title}
        testId="channel-row-leave-confirm"
        opener={rowOpener}
        onLeftOtherFocus={focusAfterOtherLeave}
      />
    </>
  );
}
