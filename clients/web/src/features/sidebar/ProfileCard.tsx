import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useNavigate } from "react-router-dom";
import {
  ChevronRight,
  DoorOpen,
  LogOut,
  Plus,
  Settings,
  SlidersHorizontal,
  Smile,
  TriangleAlert,
} from "lucide-react";
import { effectivePresence, type RosterMember } from "@momo/core/lib/api";
import {
  effectivePresenceLabelKey,
  PRESENCE_MENU_LABEL_KEY,
  presenceTriggerLabel,
} from "@momo/core/features/presence/model";
import { useSession } from "@/app/session";
import { Keycaps } from "@/app/ShortcutHelpDialog";
import { OPEN_SETTINGS_SHORTCUT } from "@/app/keyboardShortcuts";
import { useShortcutBindingsVersion } from "@/app/shortcutBindings";
import { useOpenAddWorkspace } from "@/features/workspace/useAddWorkspace";
import { rememberSettingsOpener } from "@/features/settings/settingsFocus";
import { useRecheckWhenElapsed } from "@/features/settings/useRecheckWhenElapsed";
import { LeaveWorkspaceDialog } from "@/features/settings/LeaveWorkspaceDialog";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/design/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { OPEN_OVERLAY_SELECTOR, useEscapeLayer } from "@/design/ui/escapeLayer";
import { CustomStatusMark } from "./CustomStatusMark";
import {
  PresenceBadge,
  PresenceOptionDot,
  PresenceStatusItems,
} from "./PresenceControl";
import { PresenceDndDialog } from "./PresenceDndDialog";
import { SetStatusDialog } from "./SetStatusDialog";
import { useCustomStatusView } from "./useCustomStatusView";
import { useSelfPresenceChoice } from "./useSelfPresenceChoice";
import { Tooltip } from "@/design/ui/tooltip";

// =============================================================================
// Bottom identity card (UX-D4 #1756, buzz 36; #3574 Buzz-style foot). The trigger is
// the identity cluster (avatar + name + status line). `tap-target` grows that button
// to the row under 600px; the help button sits outside it. #3574: the card is the
// natural last row of the list column (same `sidebar-row` inset, no band, no rule),
// and only while the list column is folded (⌘B) does it shrink to the avatar alone
// in the rail. The card rewires verbs that already exist (settings, the rail's [+],
// AccountSection's logout); it does not invent a second session path.
//
// The panel is portaled and anchored to THIS trigger. It opens upward from the
// identity row, which sits *below* the channel-list scroller, so the collision
// boundary is the viewport (Radix default) rather than that list — flipping
// against the list would pin the card inside a box the trigger is not in.
//
// #6082 (2026-11-30 시안 3 S1, owner 확정 · 규격은 docs/design-system/README.md 「프로필 메뉴」): 줄 10여 개를 같은
// 무게로 늘어놓던 판을 「나」를 머리에 세운 묶음 셋으로 바꿨다. 폭 240(`w-menu-wide`) · 줄 32 · 줄마다 앞에 16px 표지.
//   머리 카드   사진 32 · 이름 · 「@핸들 · 워크스페이스」 · ›. 누르면 설정 › 프로필로 간다.
//   ① 상태      「상태 ›」 하위 메뉴(온라인 · 자리 비움 · 방해 금지, 지금 상태는 줄 끝 낱말) · 「상태 메시지 설정」
//   ② 설정      「설정」(끝에 지금 단축키 키캡) · 「워크스페이스 설정」 · 「워크스페이스 추가」
//   ③ 위험      「워크스페이스 나가기」 · 「로그아웃」 — 맨 아래, 그 아래 줄 0개. 둘 다 확인 창을 먼저 연다(§6).
// 「서버 주소 복사」는 이 메뉴에서 빠져 설정 › 워크스페이스의 한 줄이 됐다.
//
// 하위 메뉴에는 잠기는 줄을 두지 않는다(README 「메뉴」 2번). 상태 쓰기가 나가는 동안 세 줄을 잠그던 예전 방식이 이 규칙과
// 부딪혀서, 줄은 잠그지 않고 고르면 메뉴를 닫는다. 칠하기 · 마지막에 고른 것이 이기는 차례 · 실패는
// `useSelfPresenceChoice`(워크스페이스 · 본인 · 세션마다 한 줄의 쓰기 큐)가 지고, 못 바꾸면 이 카드가 한 줄(「다시 시도」)을
// 띄운다(`PresenceFailedLine`). 그 한 줄은 `position: fixed`로 떠 있어서 사이드바의 어떤 줄도 밀지 않는다.
//
// Invented surfaces stay off this card: workspace session swap (ADR-0161 4b-3) has not
// landed — the [+] row rewires the rail's own opener, it is not a switcher; product
// feedback (buzz Send-feedback class) has no surface.
//
// 아이콘은 README §2.8의 정본 낱말을 따른다. 나가기는 `DoorOpen`이다: 바로 아래 「로그아웃」이 `LogOut`이라, 두 다른
// 행동이 같은 글리프를 쓰지 않게 한다.
// =============================================================================

export function ProfileCard({
  workspaceId,
  selfMemberId,
  selfMember,
  selfName,
  connected,
  workspaceName,
  compact = false,
}: {
  workspaceId: string;
  selfMemberId: string;
  selfMember: RosterMember | null | undefined;
  selfName: string;
  connected: boolean;
  /**
   * 둘째 줄의 기본값(#3574). 상태 메시지가 없을 때 이 워크스페이스 이름이 선다. 이름이 아직
   * 오지 않았으면(없음) 줄을 그리지 않는다: 근처의 아무 글자로 대신하지 않는다.
   */
  workspaceName?: string;
  /**
   * 작업 탭 레일(#2854, 시안 ① `.rail`의 아바타)에서는 이름 없이 아바타만 선다.
   * 메뉴는 같다. 이름은 단추의 접근 이름과 툴팁이 말한다.
   */
  compact?: boolean;
}) {
  const navigate = useNavigate();
  const formatMessage = useFormatMessage();
  const { session, logout } = useSession();
  const openAddWorkspace = useOpenAddWorkspace();
  // 「설정」 줄의 키캡은 지금 유효한 조합에서 그린다(설정 › 단축키에서 바꾸면 이 줄도 바뀐다, #3281).
  useShortcutBindingsVersion();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openingWorkspaceRef = useRef(false);
  const failedLineRef = useRef<HTMLDivElement>(null);
  /** 메뉴가 닫히는 중이다(닫힘 초점을 아직 돌려주지 않았다). 그사이 온 실패는 「프로필 줄에 초점이 있다」로 읽는다:
   *  같은 클릭에서 바로 거절되면 실패가 메뉴의 닫힘 초점보다 먼저 온다(#6082 r1 H3). */
  const menuClosingRef = useRef(false);
  const failedDescriptionId = useId();
  const [open, setOpen] = useState(false);
  /** 접힌 사이드바에서 입력창에 글을 쓰기 시작하면 한 줄은 걷히고(실패는 남아 트리거의 설명이 말한다) 다음 실패 때 다시 선다. */
  const [lineHidden, setLineHidden] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [setStatusOpen, setSetStatusOpen] = useState(false);
  const [dndOpen, setDndOpen] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const presence = useSelfPresenceChoice(workspaceId, selfMemberId);
  useEffect(() => {
    if (!presence.failed) setLineHidden(false);
  }, [presence.failed]);
  /** 실패가 왔을 때 사람이 프로필 줄(트리거 · 메뉴 · 하위 판)에 있었는가. 그때만 초점을 「다시 시도」로 옮긴다. */
  const focusIsOnProfileRow = () => {
    const active = document.activeElement;
    if (active === triggerRef.current || menuClosingRef.current) return true;
    return (
      active instanceof Element &&
      active.closest('[data-testid="profile-card-menu"], [data-testid="profile-status-menu"]') !== null
    );
  };
  // 방해 금지의 기한이 지나면 서버에 다시 묻는다(아바타 점·메뉴가 서버의 새 답을 그린다, #2899 H3).
  useRecheckWhenElapsed(workspaceId, selfMember?.dndUntilMs);
  const effective = effectivePresence(selfMember?.presenceStatus, connected);
  const { visible: custom, accessible: customName } =
    useCustomStatusView(selfMember);
  const triggerName = customName
    ? formatMessage("presence.menu.cardLabelCustom", {
        name: selfName,
        trigger: presenceTriggerLabel(formatMessage, effective),
        custom: customName,
      })
    : formatMessage("presence.menu.cardLabel", {
        name: selfName,
        trigger: presenceTriggerLabel(formatMessage, effective),
      });
  const handle = selfMember?.handle ?? session.member.handle;
  const headLine = workspaceName
    ? formatMessage("sidebar.profile.headLine", { handle, workspace: workspaceName })
    : formatMessage("sidebar.profile.headHandle", { handle });
  const openSettings = (path: string) => {
    rememberSettingsOpener(
      triggerRef.current ??
        document.querySelector<HTMLElement>('[data-testid="profile-card"]')
    );
    navigate(path);
  };

  return (
    <>
      {/* 상태를 못 바꿨을 때의 한 줄(#6082, 시안 3 S1 「안 가 · 못 바꿨을 때」). 문서에서는 트리거 **바로 앞**에 서서 탭 차례가
          프로필 줄 바로 앞이다(Shift+Tab 한 번). 자리 · 닫히는 길 · 초점은 `PresenceFailedLine`. */}
      {presence.failed && !lineHidden && (
        <PresenceFailedLine
          lineRef={failedLineRef}
          triggerRef={triggerRef}
          compact={compact}
          retrying={presence.retrying}
          takeFocus={focusIsOnProfileRow}
          onRetry={presence.retry}
          onDismiss={presence.dismiss}
          onHide={() => setLineHidden(true)}
        />
      )}
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          // 메뉴를 다시 열면 앞의 「못 바꿨어요」 한 줄은 걷힌다(그 자리에서 다시 고를 수 있다).
          if (next) presence.dismiss();
          menuClosingRef.current = !next;
          setOpen(next);
        }}
      >
        <Tooltip
          label={compact ? triggerName : undefined}
          side={compact ? "right" : "top"}
          className={compact ? "shrink-0" : "min-w-0 flex-1"}
        >
          <DropdownMenuTrigger asChild>
            {/* #3276: no `press` here. `.press:active` is `scale(0.98)`, and on a
                row that holds an avatar, a name and a status emoji it shrank the
                whole identity cluster by up to 4px on every click (measured with
                scripts/capture-profile-jitter.mjs: hover, focus ring, menu open
                and close are all 0px; the press is the only mover). The pressed
                state is a fill (`press-instant-fill`), never geometry.
                `tap-target` (44px under 600px) is the whole row now: the old
                24×24 avatar-only hit sat next to a 44px gear (6b H2). The avatar
                is 32px in the list-end row (24px in the rail); the badge stays on that span. */}
            <button
              ref={triggerRef}
              type="button"
              data-testid="profile-card"
              aria-label={triggerName}
              // 실패가 서 있는 동안(한 줄이 입력에 걷혔어도) 트리거도 그것을 말한다.
              aria-describedby={presence.failed ? failedDescriptionId : undefined}
                className={
                compact
                  ? "flex size-rail-tile shrink-0 items-center justify-center rounded-md press-instant-fill hover:bg-surface-hover focus-visible:focus-ring"
                  : "sidebar-row tap-target min-w-0 flex-1 py-2 text-left press-instant-fill hover:bg-surface-hover data-[state=open]:bg-surface-hover focus-visible:focus-ring"
              }
            >
              <PresenceBadge
                selfName={selfName}
                effective={effective}
                avatarUrl={selfMember?.avatarUrl}
                memberId={selfMember?.id}
                size={compact ? "sm" : "md"}
              />
              <span className={compact ? "hidden" : "flex min-w-0 flex-1 flex-col"}>
                <span className="truncate font-semibold" data-testid="self-name">
                  {selfName}
                </span>
                {/* 둘째 줄: 상태 메시지(이모지+글)가 있으면 그것, 없으면 워크스페이스 이름. */}
                {custom ? (
                  <CustomStatusMark
                    status={custom}
                    className="text-meta text-ink-muted"
                  />
                ) : workspaceName ? (
                  <span
                    className="truncate text-meta text-ink-muted"
                    data-testid="self-subline"
                  >
                    {workspaceName}
                  </span>
                ) : null}
              </span>
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent
          align="start"
          side="top"
          sideOffset={8}
          data-testid="profile-card-menu"
          // 폭은 메뉴의 것(`w-menu-wide` 240, #6082)이지 이름 · 핸들 길이의 것이 아니다. 창이 그보다 좁으면 가용 폭에서
          // 멈춘다(`max-w-menu-available`). 낮은 창(200% 확대 640×400)에서는 판 안에서 스크롤한다(컨텍스트 메뉴와 같은 유틸, #3963).
          className="w-menu-wide max-w-menu-available max-h-menu-available overscroll-contain scrollbar-visible"
          onCloseAutoFocus={(event) => {
            menuClosingRef.current = false;
            // The add-workspace item hands the next layer a dialog. If this
            // menu yanks focus back to the card, Esc lands on the trigger and
            // the form stays up (H-2).
            if (openingWorkspaceRef.current) {
              event.preventDefault();
              openingWorkspaceRef.current = false;
            }
            // 같은 클릭에서 바로 거절된 실패가 먼저 와서 초점이 「다시 시도」에 섰으면 그대로 둔다(#6082 r1 H3).
            if (failedLineRef.current?.contains(document.activeElement)) event.preventDefault();
          }}
        >
          {/* 머리 카드: 「나」. 사진의 점은 트리거의 점과 같은 값(`effective`)이라 상태를 바꾸면 둘이 함께 바뀐다. 줄 높이는
              내용이 정한다(사진 32 · 두 줄 + 위아래 8, `layout="stack"`의 바닥 32 위). */}
          <DropdownMenuItem
            layout="stack"
            data-testid="profile-head"
            aria-label={formatMessage("sidebar.profile.headLabel", { name: selfName })}
            className="flex-row items-center gap-2 py-2"
            onSelect={() => openSettings("/settings?section=profile")}
          >
            <span className="flex shrink-0" data-testid="profile-head-avatar">
              <PresenceBadge
                selfName={selfName}
                effective={effective}
                avatarUrl={selfMember?.avatarUrl}
                memberId={selfMember?.id}
                size="md"
              />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-semibold" data-testid="profile-head-name">
                {selfName}
              </span>
              <span
                className="truncate text-meta text-ink-muted"
                data-testid="profile-head-line"
              >
                {headLine}
              </span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid="profile-status">
              <PresenceOptionDot status={effective} testId="profile-status-dot" />
              <span className="flex-1">{formatMessage("presence.menu.statusRow")}</span>
              <span
                className="shrink-0 text-meta text-ink-muted"
                data-testid="profile-status-word"
              >
                {formatMessage(effectivePresenceLabelKey(effective))}
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent data-testid="profile-status-menu">
              <PresenceStatusItems
                selfMember={selfMember}
                onChoose={presence.choose}
                onChooseDnd={() => {
                  // 방해 금지는 기한을 고르고 나서야 켜진다(ADR-0204 D2): 메뉴를 닫고
                  // 기한 다이얼로그에 넘긴다. 쓰기는 거기서 한 번 난다.
                  setOpen(false);
                  setDndOpen(true);
                }}
              />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem
            data-testid="profile-set-status"
            onSelect={() => setSetStatusOpen(true)}
          >
            <Smile className="size-4" aria-hidden="true" />
            {formatMessage("presence.menu.setStatusMessage")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-testid="nav-settings"
            onSelect={() => openSettings("/settings")}
          >
            <Settings className="size-4" aria-hidden="true" />
            <span className="flex-1">{formatMessage("sidebar.profile.settings")}</span>
            {/* 키캡은 늘 보인다(시안 3 S1). 지금 유효한 조합이라 다시 지정하면 따라 바뀐다 — 낭독도 같은 키캡을 읽는다
                (예전의 고정 `title` 「설정 (⌘,)」은 다시 지정한 뒤 틀린 키를 말해서 뺐다). */}
            <span
              className="flex shrink-0 items-center gap-1"
              data-testid="nav-settings-keycap"
            >
              <Keycaps keycaps={OPEN_SETTINGS_SHORTCUT.keycaps} variant="inline" />
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="profile-workspace-settings"
            onSelect={() => openSettings("/settings?section=workspace")}
          >
            <SlidersHorizontal className="size-4" aria-hidden="true" />
            {formatMessage("workspace.menu.settings")}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="profile-add-workspace"
            onSelect={() => {
              openingWorkspaceRef.current = true;
              const trigger =
                triggerRef.current ??
                document.querySelector<HTMLElement>('[data-testid="profile-card"]');
              openAddWorkspace(trigger);
            }}
          >
            <Plus className="size-4" aria-hidden="true" />
            {formatMessage("workspace.add.title")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {/* 위험 묶음은 맨 아래, 그 아래 줄은 없다. 파괴적 액션은 한 번의 무방비 클릭으로 발화하지 않는다(§6):
              둘 다 메뉴를 닫고 확인 창으로 넘긴다. */}
          <DropdownMenuItem
            tone="danger"
            data-testid="profile-leave-workspace"
            onSelect={(event) => {
              event.preventDefault();
              setOpen(false);
              setLeaveOpen(true);
            }}
          >
            <DoorOpen className="size-4" aria-hidden="true" />
            {formatMessage("workspace.menu.leave")}
          </DropdownMenuItem>
          <DropdownMenuItem
            tone="danger"
            data-testid="profile-logout"
            onSelect={(event) => {
              event.preventDefault();
              setOpen(false);
              setConfirmLogout(true);
            }}
          >
            <LogOut className="size-4" aria-hidden="true" />
            {formatMessage("sidebar.profile.logout")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {presence.failed && (
        <span id={failedDescriptionId} hidden>
          {formatMessage("presence.write.failedLine")}
        </span>
      )}

      <PresenceDndDialog
        open={dndOpen}
        onOpenChange={setDndOpen}
        workspaceId={workspaceId}
        selfMemberId={selfMemberId}
        selfMember={selfMember}
        opener={triggerRef.current}
      />

      <LeaveWorkspaceDialog
        open={leaveOpen}
        onOpenChange={setLeaveOpen}
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        opener={triggerRef.current}
      />

      <SetStatusDialog
        open={setStatusOpen}
        onOpenChange={setSetStatusOpen}
        workspaceId={workspaceId}
        selfMemberId={selfMemberId}
        selfMember={selfMember}
        opener={triggerRef.current}
      />

      <Dialog open={confirmLogout} onOpenChange={setConfirmLogout}>
        <DialogContent
          opener={triggerRef.current}
          className="gap-4 p-4"
          data-testid="profile-logout-confirm"
        >
            <div className="flex flex-col gap-1">
              <DialogTitle>{formatMessage("sidebar.profile.logoutTitle")}</DialogTitle>
              <DialogDescription>
                {formatMessage("sidebar.profile.logoutDetail")}
              </DialogDescription>
            </div>
            {/* 표준 테두리 버튼, 후행 정렬, 기본(파괴) 액션이 마지막(§8). */}
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setConfirmLogout(false)}
                data-testid="profile-logout-cancel"
              >
                {formatMessage("common.action.cancel")}
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => logout()}
                data-testid="profile-logout-confirm-action"
              >
                {formatMessage("sidebar.profile.logout")}
              </Button>
            </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** 실패 한 줄과 그것이 기대는 자리 사이 틈(메뉴의 `sideOffset`과 같다). */
const FAILED_LINE_GAP = 8;
/** 창 가장자리에서 띄우는 여백(팝오버의 `collisionPadding`과 같다). */
const FAILED_LINE_EDGE = 8;

/** 접힌 사이드바에서 한 줄이 기대는 입력창: 대화 영역의 입력창 가운데 가장 왼쪽(스레드 판의 입력창이 아니라 본 대화의 것). */
function composerAnchor(): DOMRect | null {
  let best: DOMRect | null = null;
  for (const node of document.querySelectorAll("[data-composer-shell]")) {
    const box = node.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    if (best === null || box.left < best.left) best = box;
  }
  return best;
}

/**
 * 상태를 못 바꿨을 때의 한 줄(#6082 수리 1회차, r1 코드 H3 · 화면 H1 · H2). 규격은 README 「프로필 메뉴」.
 *
 * - **자리.** 펼친 사이드바에서는 프로필 줄 위(줄의 왼쪽 끝에 맞춤). 접힌 사이드바(레일 아바타)에서는 레일 오른쪽 대화
 *   영역 안, 입력창 위(타임라인 아래 가장자리)에 서서 입력창의 단추 줄 · 입력 칸 · 레일의 업데이트 알약을 덮지 않는다.
 *   입력창이 없는 화면에서는 레일 아바타 오른쪽에 아래 끝을 맞춘다. `position: fixed`라 어떤 줄도 밀지 않는다.
 * - **닫히는 길은 넷뿐.** 「다시 시도」 성공 · 메뉴를 다시 열 때 · 포인터로 바깥을 누를 때 · 이 줄에 초점이 있을 때의 Esc.
 *   초점이 밖으로 나갔다고 닫지 않는다 — 실패는 몇 초 뒤에 올 수 있고 그때 사람은 다른 곳에 있다. 다른 창(⌘K 등) 안을
 *   누르는 것은 바깥 누름으로 세지 않는다: 그 창이 닫히며 초점을 돌려줄 자리가 사라지지 않게.
 * - **초점.** 실패가 왔을 때 초점이 프로필 줄에 있으면 「다시 시도」로 옮긴다. 다른 곳이면 훔치지 않고, 문서 차례(=탭
 *   차례)가 프로필 줄 바로 앞이라 Shift+Tab 한 번으로 닿는다. 초점이 이 줄 안에 있는 채 걷히면 프로필 줄로 돌려준다.
 * - **Esc는 초점이 이 줄 안에 있을 때만 이 줄의 것이다**(`useEscapeLayer`): 입력창의 Esc는 입력창의 것이다.
 * - 접힌 사이드바에서 입력창에 글을 쓰기 시작하면 한 줄은 걷힌다(`onHide`). 실패는 남아서 레일 아바타의 설명이 계속 말한다.
 */
function PresenceFailedLine({
  lineRef: ref,
  triggerRef,
  compact,
  retrying,
  takeFocus,
  onRetry,
  onDismiss,
  onHide,
}: {
  lineRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  compact: boolean;
  retrying: boolean;
  takeFocus: () => boolean;
  onRetry: () => void;
  onDismiss: () => void;
  onHide: () => void;
}) {
  const formatMessage = useFormatMessage();
  const [focusInside, setFocusInside] = useState(false);

  useEscapeLayer(focusInside, () => {
    triggerRef.current?.focus();
    onDismiss();
  });

  // 자리: 칠하기 전에 잰다(한 프레임도 다른 자리에 보이지 않게).
  useLayoutEffect(() => {
    const line = ref.current;
    if (line === null) return;
    const place = () => {
      const trigger = triggerRef.current?.getBoundingClientRect();
      if (!trigger) return;
      const composer = compact ? composerAnchor() : null;
      const width = line.offsetWidth;
      const height = line.offsetHeight;
      let left: number;
      let top: number;
      if (!compact) {
        left = trigger.left;
        top = trigger.top - FAILED_LINE_GAP - height;
      } else if (composer !== null) {
        left = composer.left;
        top = composer.top - FAILED_LINE_GAP - height;
      } else {
        left = trigger.right + FAILED_LINE_GAP;
        top = trigger.bottom - height;
      }
      left = Math.min(Math.max(FAILED_LINE_EDGE, left), Math.max(FAILED_LINE_EDGE, window.innerWidth - width - FAILED_LINE_EDGE));
      top = Math.min(Math.max(FAILED_LINE_EDGE, top), Math.max(FAILED_LINE_EDGE, window.innerHeight - height - FAILED_LINE_EDGE));
      // fixed 의 기준 상자가 창이 아닐 수 있다(변형된 조상). 0,0 에 놓아 기준을 재고 그만큼 뺀다.
      line.style.left = "0px";
      line.style.top = "0px";
      const origin = line.getBoundingClientRect();
      line.style.left = `${Math.round(left - origin.left)}px`;
      line.style.top = `${Math.round(top - origin.top)}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    if (triggerRef.current) observer.observe(triggerRef.current);
    for (const node of document.querySelectorAll("[data-composer-shell]")) observer.observe(node);
    observer.observe(line);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [compact, ref, triggerRef]);

  // 처음 설 때: 사람이 프로필 줄에 있었으면 「다시 시도」로 옮긴다. 메뉴의 닫힘 정리(초점 덫 풀기)가 끝난 뒤에 옮긴다.
  useEffect(() => {
    if (takeFocus()) ref.current?.querySelector<HTMLElement>("button")?.focus();
    // 처음 설 때만 묻는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 초점이 이 줄 안에 있는 채 걷히면(「다시 시도」 성공) 프로필 줄로 돌려준다: 초점이 문서 맨 앞으로 떨어지지 않게.
  useLayoutEffect(() => {
    const line = ref.current;
    const trigger = triggerRef.current;
    return () => {
      if (line?.contains(document.activeElement)) trigger?.focus();
    };
  }, [ref, triggerRef]);

  // 포인터로 바깥을 누르면 걷는다. 다른 창 · 메뉴 안의 누름은 바깥으로 세지 않는다.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (ref.current?.contains(target)) return;
      if (target.closest(OPEN_OVERLAY_SELECTOR) !== null) return;
      onDismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [onDismiss, ref]);

  // 접힌 사이드바: 입력창에 글을 쓰기 시작하면 한 줄을 걷는다(입력창 위에 계속 서 있지 않게).
  useEffect(() => {
    if (!compact) return;
    const onInput = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("[data-composer-shell]") !== null) onHide();
    };
    document.addEventListener("input", onInput, true);
    return () => document.removeEventListener("input", onInput, true);
  }, [compact, onHide]);

  return (
    <div
      ref={ref}
      // 대화 상자가 아니라 떠 있는 안내 한 줄이다: `role="dialog"`로 서 있으면 「다른 대화 상자가 열려 있다」는 판정
      // (`OPEN_DIALOG_SELECTOR` — ? 단축키 도움말 등)이 이 줄이 걷힐 때까지 막혔다. 이름은 트리거와 같은 「내 상태」다.
      role="group"
      aria-label={formatMessage(PRESENCE_MENU_LABEL_KEY)}
      data-testid="presence-failed"
      data-placement={compact ? "composer" : "profile"}
      className="fixed top-0 left-0 layer-overlay-surface w-menu-wide rounded-lg border border-line bg-surface-raised text-ink shadow-lg motion-enter motion-reduce:animate-none"
      onFocus={() => setFocusInside(true)}
      onBlur={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setFocusInside(false);
        }
      }}
    >
      <InlineBanner
        quiet
        separator={false}
        icon={<TriangleAlert className="size-4 text-danger" />}
        message={formatMessage("presence.write.failedLine")}
        actionLabel={formatMessage("common.action.retry")}
        onAction={onRetry}
        actionBusy={retrying}
        actionClassName="tap-target"
        className="items-center gap-2 py-2 pr-2 pl-3 text-meta"
        testId="presence-failed-line"
      />
    </div>
  );
}
