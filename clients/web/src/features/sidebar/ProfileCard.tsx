import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  ChevronRight,
  DoorOpen,
  Download,
  LogOut,
  Plus,
  Settings,
  SlidersHorizontal,
  Smile,
} from "lucide-react";
import { effectivePresence, type RosterMember } from "@momo/core/lib/api";
import {
  effectivePresenceLabelKey,
  presenceTriggerLabel,
} from "@momo/core/features/presence/model";
import { useSession } from "@/app/session";
import { Keycaps } from "@/app/ShortcutHelpDialog";
import { OPEN_SETTINGS_SHORTCUT } from "@/app/keyboardShortcuts";
import { useShortcutBindingsVersion } from "@/app/shortcutBindings";
import { useOpenAddWorkspace } from "@/features/workspace/useAddWorkspace";
import { openGetApp } from "@/features/getApp/getAppStore";
import { rememberSettingsOpener } from "@/features/settings/settingsFocus";
import { useRecheckWhenElapsed } from "@/features/settings/useRecheckWhenElapsed";
import { LeaveWorkspaceDialog } from "@/features/settings/LazyLeaveWorkspaceDialog";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { IS_TAURI } from "@/lib/env";
import { warm } from "@/lib/lazyPart";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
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
import { CustomStatusMark } from "./CustomStatusMark";
import {
  PresenceBadge,
  PresenceOptionDot,
  PresenceStatusItems,
} from "./PresenceControl";
import { PresenceDndDialog } from "./LazyPresenceDndDialog";
import { SetStatusDialog } from "./LazySetStatusDialog";
import { PresenceFailedLine } from "./PresenceFailedLine";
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
// 무게로 늘어놓던 판을 「나」를 머리에 세운 묶음으로 바꿨다. 폭 240(`w-menu-wide`) · 줄 32 · 줄마다 앞에 16px 표지.
//   머리 카드   사진 32 · 이름 · 「@핸들 · 워크스페이스」 · ›. 누르면 설정 › 프로필로 간다.
//   ① 상태      「상태 ›」 하위 메뉴(온라인 · 자리 비움 · 방해 금지, 지금 상태는 줄 끝 낱말) · 「상태 메시지 설정」
//   ② 설정      「설정」(끝에 지금 단축키 키캡) · 「워크스페이스 설정」 · 「워크스페이스 추가」
//   ③ 앱        「앱 받기」 — 브라우저에서만 선다(#8092). 맥 앱 안에는 줄도 구분선도 없다.
//   ④ 위험      「워크스페이스 나가기」 · 「로그아웃」 — 맨 아래, 그 아래 줄 0개. 둘 다 확인 창을 먼저 연다(§6).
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
  leaveDrawer,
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
  /** 폰의 서랍 안에 설 때 서랍을 닫는 길. 「앱 받기」 창은 서랍이 아니라 대화 위에 선다. */
  leaveDrawer?: () => void;
}) {
  const navigate = useNavigate();
  const formatMessage = useFormatMessage();
  const { session, logout } = useSession();
  const openAddWorkspace = useOpenAddWorkspace();
  // 「설정」 줄의 키캡은 지금 유효한 조합에서 그린다(설정 › 단축키에서 바꾸면 이 줄도 바뀐다, #3281).
  useShortcutBindingsVersion();
  const triggerRef = useRef<HTMLButtonElement>(null);
  /** 고른 줄이 창을 연다: 닫히는 메뉴가 초점을 카드로 되돌리지 않게 한다. */
  const openingWindowRef = useRef(false);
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
          if (next) {
            presence.dismiss();
            // 메뉴의 줄이 여는 창은 메뉴를 여는 동안 받아 둔다(#8029).
            warm(SetStatusDialog, PresenceDndDialog, LeaveWorkspaceDialog);
          }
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
          className="w-menu-wide max-w-menu-available max-h-menu-available overscroll-contain"
          onCloseAutoFocus={(event) => {
            menuClosingRef.current = false;
            // The add-workspace item hands the next layer a dialog. If this
            // menu yanks focus back to the card, Esc lands on the trigger and
            // the form stays up (H-2).
            if (openingWindowRef.current) {
              event.preventDefault();
              openingWindowRef.current = false;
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
                {/* 끊겨서 남에게 오프라인으로 보이는 것이다. 고른 상태(✓)와 어긋나 보이지 않게 까닭을 말한다(#8058). */}
                {formatMessage(
                  connected ? effectivePresenceLabelKey(effective) : "presence.menu.statusDisconnected"
                )}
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
              openingWindowRef.current = true;
              const trigger =
                triggerRef.current ??
                document.querySelector<HTMLElement>('[data-testid="profile-card"]');
              openAddWorkspace(trigger);
            }}
          >
            <Plus className="size-4" aria-hidden="true" />
            {formatMessage("workspace.add.title")}
          </DropdownMenuItem>
          {IS_TAURI ? null : (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid="profile-get-app"
                className="font-semibold"
                onSelect={() => {
                  openingWindowRef.current = true;
                  leaveDrawer?.();
                  // 서랍과 함께 카드가 물러나면 초점은 서랍을 여는 단추로 돌아간다.
                  openGetApp(
                    leaveDrawer
                      ? document.querySelector<HTMLElement>('[data-testid="open-sidebar-drawer"]')
                      : triggerRef.current
                  );
                }}
              >
                <Download className="size-4" aria-hidden="true" />
                {formatMessage("getApp.menu.open")}
              </DropdownMenuItem>
            </>
          )}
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
          data-testid="profile-logout-confirm"
        >
          <DialogHeader
            title={formatMessage("sidebar.profile.logoutTitle")}
            description={formatMessage("sidebar.profile.logoutDetail")}
          />
          <DialogBody />
          {/* 표준 테두리 버튼, 후행 정렬, 기본(파괴) 액션이 마지막(§8). */}
          <DialogFooter
            cancelLabel={formatMessage("common.action.cancel")}
            cancelTestId="profile-logout-cancel"
            onCancel={() => setConfirmLogout(false)}
            primaryLabel={formatMessage("sidebar.profile.logout")}
            primaryTone="destructive"
            primaryTestId="profile-logout-confirm-action"
            onPrimary={() => logout()}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
