import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { Check, EllipsisVertical, Pin, SlidersHorizontal, SquareTerminal, UserPlus, UserRound } from "lucide-react";
import { type Channel, type MembershipRole } from "@momo/core/lib/api";
import { normalizeChannelTopic } from "@momo/core/features/channels/model";
import { pinList, type PinListStatus, type PinMap } from "@momo/core/features/timeline/pins";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { type DialogFocusTarget } from "@/design/ui/dialog";
import { IconButton } from "@/design/ui/icon-button";
import { Tooltip } from "@/design/ui/tooltip";
import { useChannelArchiveSwitch } from "@/features/channels/useChannelArchive";
import { ChannelTopicDialog } from "@/features/channels/LazyChannelDialogs";
import { RenameChannelDialog } from "@/features/channels/RenameChannelDialog";
import { ChannelMemoryDialog } from "@/features/memory/ChannelMemoryDialog";
import { lazyDialog } from "@/features/common/lazyDialog";
import { PinListMenu } from "@/features/timeline/PinListMenu";
import { canChangeWorkspaceMemory } from "@momo/core/features/memory/presentation";
import { channelHeaderControlClass } from "@/features/chat/channelHeaderControl";
import { type Directory } from "@/features/workspace/useWorkspace";
import { DmAgentsMenuSection } from "./DmAgentsMenu";
import {
  ChannelActionMenuItems,
  ChannelArchiveConfirmDialog,
  ChannelLeaveConfirmDialog,
  useChannelActions,
} from "./channelActions";
import {
  channelActionMenuRef,
  type ChannelActionKey,
} from "@momo/core/features/channels/actionModel";
import { canArchiveChannel } from "@momo/core/features/channels/archive";
import { useFormatMessage } from "@/i18n/useFormatMessage";

const ChannelGithubDialog = lazyDialog(() => import("@/features/github/ChannelGithubDialog").then((m) => m.ChannelGithubDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

// =============================================================================
// 대화 헤더 ⋮ 메뉴 (검수 피드백 #3 · #1865 · #6680). 트리거는 헤더 오른쪽 끝의
// 단독 34px 단추다(왼쪽 그릇 밖). 고정한 메시지 · 조건부 터미널 · 채널/DM 액션을
// 한 `dropdown-menu` 프리미티브 안에 담는다.
//
// 항목:
//   * 주제 보기       — 토픽이 있을 때만. 기존 읽기 다이얼로그를 연다. 갱신
//                       라우트가 없어 「편집」은 그리지 않는다.
//   * 알림 끄기/켜기  — 누구나(활성 멤버). `notification_pref`는 자기 자신의
//                       설정이라 권한을 묻지 않는다. 한 번의 왕복 동안 메뉴를
//                       열어 두고(실패를 그 자리에서 말해야 하므로), 성공하면
//                       닫는다. 낱말은 상태다: 켜져 있으면 「끄기」.
//   * 채널 나가기     — 누구나(`canLeaveChannel`, DM 제외). 본인 나가기 길(`…/members/me`)이라
//                       역할을 보지 않는다(#5778 — 그 전에는 관리자 전용 `remove_member`로
//                       자기를 지워서 소유자/관리자에게만 내놓았다). 파괴적이라
//                       확인 다이얼로그를 거치고, 그 다이얼로그가 왕복 내내 서서
//                       「나가는 중」과 실패를 말한다(design-review #1937 H-1).
//
//   * 이름 바꾸기    — 소유자 · 관리자에게만, 이름이 `general` 인 채널에는 없다(ADR-0225 D10, #5835). 이름 칸이 있는 다이얼로그를
//                       연다(주제 · 기억 설정과 같은 넘김). 서버 라우트가 없던 때(2026-08-10 실측)의 「이름 수정은 없다」는 이 줄로 닫혔다.
//
// ## 이 파일에 실행부가 없는 이유 (BT-1 / #1929)
//
// 위 세 항목의 인벤토리는 코어 `channels/actionModel.ts`, 그 실행(알림 PUT · 나가기
// DELETE · 확인 다이얼로그)은 `channelActions.tsx`가
// 갖는다. 같은 일을 하는 두 번째 표면(사이드바 행 우클릭)이 생겼기 때문이고,
// 두 표면이 실행을 각자 들면 다음 수리는 한쪽에만 들어간다. 이 파일에 남는 것은
// **헤더가 헤더인 부분**뿐이다: ⋮ 트리거, 주제 다이얼로그로 넘기는 손(메뉴가
// 다 내려간 뒤에 연다, #2741), 그리고
// 다이얼로그로 넘어가는 동안의 포커스 복귀 억제(#1865 H-3).
//
// 헤더의 항목이 늘지 않은 것도 판정이다. 「읽음 처리」는 지금 읽고 있는 채널에
// 대고 할 말이 아니고(ChatShell이 이미 커서를 민다), 「이름 복사」는 행에서
// 목록을 훑는 사람의 물음이다. 표면별 열쇠 집합은 모델의 표 하나에 있다.
// =============================================================================

/** 「대화 나가기」 항목을 세우는 표지. 실행은 메뉴가 내려간 뒤 `onLeaveDm` 이 한다(#2741 과 같은 넘김). */
const LEAVE_DM_HANDED_OFF = () => undefined;

/** 「이름 바꾸기」 항목을 세우는 표지. 다이얼로그는 메뉴가 다 내려간 뒤 연다(아래 `onCloseAutoFocus`). */
const RENAME_HANDED_OFF = () => undefined;

export type ChannelHeaderMenuPins = {
  pins: PinMap;
  status: PinListStatus;
  directory: Directory;
  onJump: (messageId: string, seq: number) => void;
  onRetry: () => void;
};

export type ChannelHeaderMenuTerminal = {
  /** 데스크탑(맥 앱) 로컬 터미널 도크인가. 참이면 단축키(⌃`) 표지를 붙인다. */
  local: boolean;
  /** 현재 터미널 도크가 열려 있는가. */
  open: boolean;
  /** 메뉴가 다 내려간 뒤(#2741) ⋮ 단추를 들려 도크를 여닫는다. */
  onToggle: (opener: HTMLElement | null) => void;
};

export type ChannelHeaderMenuDmAgents = {
  directory: Directory;
  onChanged: () => Promise<unknown>;
};

type MenuHandOffKey = ChannelActionKey | "pins" | "terminal" | "agent-settings" | "profile" | "add-agent";

export function ChannelHeaderMenu({
  workspaceId,
  channel,
  title,
  selfMemberId,
  selfRole,
  onLeaveDm,
  pins,
  terminal,
  dmAgents,
  onOpenProfile,
  onAgentSettings,
  onAddAgent,
  triggerRef: externalTriggerRef,
}: {
  workspaceId: string;
  channel: Channel;
  /** 화면에 보이는 채널 이름(labelParts.text ?? label). ⋮ 의 접근 이름과
   *  나가기 확인 다이얼로그가 이름을 넣어 문장을 짓는 값. */
  title: string;
  selfMemberId: string;
  /** 로그인 멤버의 워크스페이스 역할(GitHub 알림처럼 역할을 보는 항목이 읽는다). undefined면 아직 안 온 것이다. */
  selfRole: MembershipRole | undefined;
  /**
   * 대화 머리의 「대화 나가기」 (ADR-0177 증보 2026-11-14 D21, #5825). 사람끼리의 1:1 에만 부르는 쪽이 넘긴다. 메뉴가 다 내려간 뒤
   * (#2741) ⋮ 단추를 들려 부른다 - 확인 창은 사이드바의 `DmLeaveHost` 가 세우고, 취소하면 캐럿이 이 단추로 돌아온다.
   */
  onLeaveDm?: (opener: HTMLElement | null) => void;
  /** 고정한 메시지 목록(#6680). 넘기면 ⋮ 안에 「고정한 메시지」 줄이 서고, 누르면 고정 목록이 열린다. */
  pins?: ChannelHeaderMenuPins;
  /** 터미널 도크 진입(#6680). 데스크탑 로컬 도크이거나 작업 표면이 열려 있는 브라우저일 때만 넘긴다. */
  terminal?: ChannelHeaderMenuTerminal;
  /** DM 에이전트 내보내기(#6680). 내보낼 수 있는 에이전트가 있을 때만 메뉴 아래 구역이 선다. */
  dmAgents?: ChannelHeaderMenuDmAgents;
  /**
   * 에이전트가 함께 있는 대화의 그 사람(#8126): 그 이름은 에이전트의 판을 열어서, 프로필로 가는 길이 여기와 얼굴에 선다. 1:1은 이름이 프로필이라 넘기지
   * 않는다. 메뉴가 다 내려간 뒤에 ⋮ 단추를 들려 부른다.
   */
  onOpenProfile?: { name: string; open: (opener: HTMLElement | null) => void };
  /** 에이전트와의 1:1에서 그 에이전트의 설정으로 가는 문(#8124). 볼 수 없는 사람에게는 넘기지 않는다. 메뉴가 다 내려간 뒤에 부른다. */
  onAgentSettings?: () => void;
  /**
   * 사람과의 대화에 에이전트를 부르는 문(#8126, ADR-0217 증보 3). 부를 에이전트가 있는 대화에만 넘긴다. 메뉴가 다 내려간 뒤에 닫히면 초점이 돌아올 ⋮ 단추를 들려
   * 부르고, 부르는 쪽이 이름 아래에 고르는 목록을 연다.
   */
  onAddAgent?: (opener: DialogFocusTarget) => void;
  /** 외부에서 ⋮ 단추에 초점을 돌려놓을 때(예: 관전 도크 닫힘) 넘기는 ref. */
  triggerRef?: MutableRefObject<HTMLButtonElement | null>;
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const setTriggerNode = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      if (externalTriggerRef) externalTriggerRef.current = node;
    },
    [externalTriggerRef]
  );
  // 닫히는 순간의 최신 ⋮ 단추를 읽는다(첫 렌더의 null 스냅샷 방지, #5913).
  const triggerOpener = useMemo<DialogFocusTarget>(
    () => ({
      get isConnected() {
        return triggerRef.current?.isConnected ?? false;
      },
      focus(options?: FocusOptions) {
        triggerRef.current?.focus(options);
      },
    }),
    []
  );
  // 메뉴가 넘겨 준 항목. 다이얼로그·고정 목록·도크는 메뉴가 **다 내려간 뒤**에 연다 (#2741).
  const pendingHandOffRef = useRef<MenuHandOffKey | null>(null);
  const [open, setOpen] = useState(false);
  const [pinListOpen, setPinListOpen] = useState(false);
  const [topicOpen, setTopicOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  useEffect(() => {
    setPinListOpen(false);
    pendingHandOffRef.current = null;
  }, [channel.id]);
  const topic = normalizeChannelTopic(channel.topic ?? "");
  const formatMessage = useFormatMessage();
  const menuRef = channelActionMenuRef(title, channel);
  const menuLabel = formatMessage(menuRef.key, menuRef.values as never);

  // 보관을 켜지 않은 서버(기본)에서는 「채널 보관」이 아예 서지 않는다. 메뉴를 열기 전에 물어 줄이 뒤늦게 끼어들지 않는다.
  const archiveSwitch = useChannelArchiveSwitch(workspaceId, canArchiveChannel(channel, selfRole));
  const actions = useChannelActions({
    workspaceId,
    channel,
    title,
    selfMemberId,
    selfRole,
    onActionSucceeded: () => setOpen(false),
    // 항목을 세우는 손만 넘긴다: 실제로 부르는 것은 메뉴가 다 내려간 뒤(아래 `onCloseAutoFocus`)다.
    onLeaveDm: onLeaveDm ? LEAVE_DM_HANDED_OFF : undefined,
    onRename: RENAME_HANDED_OFF,
    hostsArchive: archiveSwitch === "on",
  });

  const pinCount = pins ? pinList(pins.pins).length : 0;
  const showPinCount = pins !== undefined && pins.status === "ready" && pinCount > 0;
  // 낭독 이름은 보이는 글자로 시작한다(보이는 이름 = 낭독 이름): 「고정한 메시지」, 수가 서면 그 수를 뒤에 붙인다.
  // 읽지 못했거나(loading · failed) 0개이면 수를 말하지 않는다 — 읽지 못한 것을 세지 않는다.
  const pinsText = formatMessage("timeline.pins.listNone");
  const pinMenuLabel = showPinCount ? `${pinsText} ${pinCount}` : pinsText;
  const hasTopTools =
    pins !== undefined ||
    terminal !== undefined ||
    onAgentSettings !== undefined ||
    onOpenProfile !== undefined ||
    onAddAgent !== undefined;
  const hasChannelActions = actions.items("header").length > 0;

  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // 다시 열었으면 앞 선택은 끝났다. 앞 콘텐츠가 내려가기 전에 다시 열면
          // 그 콘텐츠는 언마운트되지 않으므로, 열쇠를 남겨 두면 이번 메뉴를
          // 선택 없이 닫을 때 앞 다이얼로그가 뒤늦게 열린다 (#2741 R1 M1).
          if (next) {
            pendingHandOffRef.current = null;
            setPinListOpen(false);
          }
          // 닫히면 이전 실패는 다음 열기까지 따라오지 않는다.
          if (!next) actions.clearError();
        }}
      >
        {/* 툴팁은 트리거 바깥, 방향은 아래(#4591). 이 단추는 머리의 맨 오른쪽 끝이고 라벨이 길어질 수 있어(`{이름} 채널 메뉴`)
            오른쪽 끝을 맞춘다(`align="end"`): 가운데 정렬이면 판의 오른쪽 여백 18을 넘어 잘린다. */}
        <Tooltip label={menuLabel} side="bottom" align="end">
          <DropdownMenuTrigger asChild>
            <IconButton
              ref={setTriggerNode}
              size="default"
              label={menuLabel}
              tooltip={false}
              data-testid="channel-title-menu"
              className={channelHeaderControlClass()}
            >
              <EllipsisVertical className="size-4" aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent
          align="end"
          data-testid="channel-title-menu-content"
          onCloseAutoFocus={(event) => {
            const pending = pendingHandOffRef.current;
            if (pending === null) return;
            pendingHandOffRef.current = null;
            if (pending === "terminal") {
              if (!terminal?.open) event.preventDefault();
              terminal?.onToggle(triggerRef.current);
              return;
            }
            // 다이얼로그·고정 목록으로 넘기는 동안 트리거로 되돌리면, 닫힘
            // 복귀가 새 표면의 auto-focus와 같은 틱에서 싸운다 (#1865 H-3).
            event.preventDefault();
            if (pending === "profile") onOpenProfile?.open(triggerRef.current);
            if (pending === "agent-settings") onAgentSettings?.();
            if (pending === "add-agent") onAddAgent?.(triggerOpener);
            if (pending === "pins") setPinListOpen(true);
            if (pending === "topic") setTopicOpen(true);
            if (pending === "memory") setMemoryOpen(true);
            if (pending === "github") setGithubOpen(true);
            if (pending === "rename") setRenameOpen(true);
            if (pending === "archive") actions.archive.open();
            if (pending === "leave") actions.leave.open();
            if (pending === "leave-dm") onLeaveDm?.(triggerRef.current);
          }}
        >
          {onOpenProfile !== undefined && (
            <DropdownMenuItem
              data-testid="open-person-profile"
              onSelect={(event) => {
                event.preventDefault();
                pendingHandOffRef.current = "profile";
                setOpen(false);
              }}
            >
              <UserRound className="size-4 shrink-0" aria-hidden="true" />
              <span>{formatMessage("chat.shell.openProfile", { name: onOpenProfile.name })}</span>
            </DropdownMenuItem>
          )}
          {onAgentSettings !== undefined && (
            <DropdownMenuItem
              data-testid="open-agent-settings"
              onSelect={(event) => {
                event.preventDefault();
                pendingHandOffRef.current = "agent-settings";
                setOpen(false);
              }}
            >
              <SlidersHorizontal className="size-4 shrink-0" aria-hidden="true" />
              <span>{formatMessage("timeline.requestCard.agentSettings")}</span>
            </DropdownMenuItem>
          )}
          {onAddAgent !== undefined && (
            <DropdownMenuItem
              data-testid="open-add-agent"
              onSelect={(event) => {
                event.preventDefault();
                pendingHandOffRef.current = "add-agent";
                setOpen(false);
              }}
            >
              <UserPlus className="size-4 shrink-0" aria-hidden="true" />
              <span>{formatMessage("hostedAgents.quickAdd.mentionAddRow")}</span>
            </DropdownMenuItem>
          )}
          {pins !== undefined && (
            <DropdownMenuItem
              data-testid="open-pin-list"
              data-pin-count={pinCount}
              data-pin-status={pins.status}
              aria-label={pinMenuLabel}
              onSelect={(event) => {
                event.preventDefault();
                pendingHandOffRef.current = "pins";
                setOpen(false);
              }}
            >
              <Pin className="size-4 shrink-0" aria-hidden="true" />
              <span>{pinsText}</span>
              {showPinCount && (
                <span
                  className="ml-auto shrink-0 pl-4 text-meta text-ink-muted"
                  data-numeric
                  aria-hidden="true"
                >
                  {pinCount}
                </span>
              )}
            </DropdownMenuItem>
          )}
          {terminal !== undefined && (
            <DropdownMenuCheckboxItem
              data-testid="open-terminal-dock"
              checked={terminal.open}
              aria-keyshortcuts={terminal.local ? "Control+`" : undefined}
              aria-label={formatMessage("chat.shell.terminal")}
              onSelect={(event) => {
                event.preventDefault();
                pendingHandOffRef.current = "terminal";
                setOpen(false);
              }}
            >
              <SquareTerminal className="size-4 shrink-0" aria-hidden="true" />
              <span>{formatMessage("chat.shell.terminal")}</span>
              {(terminal.local || terminal.open) && (
                <span
                  className="ml-auto flex shrink-0 items-center gap-2 pl-4"
                  aria-hidden="true"
                >
                  {terminal.local && (
                    <span
                      className="text-meta text-ink-muted"
                      data-testid="open-terminal-shortcut"
                    >
                      ⌃`
                    </span>
                  )}
                  {terminal.open && (
                    <Check
                      className="size-4 shrink-0 text-ink-muted"
                      data-testid="open-terminal-checked"
                    />
                  )}
                </span>
              )}
            </DropdownMenuCheckboxItem>
          )}
          {hasTopTools && hasChannelActions && <DropdownMenuSeparator />}
          <ChannelActionMenuItems
            surface="header"
            prefix="channel"
            actions={actions}
            onHandOff={(key) => {
              pendingHandOffRef.current = key;
              setOpen(false);
            }}
          />
          {dmAgents !== undefined && channel.kind === "dm" && (
            <DmAgentsMenuSection
              workspaceId={workspaceId}
              channel={channel}
              directory={dmAgents.directory}
              onChanged={dmAgents.onChanged}
              onDone={() => setOpen(false)}
              showSeparator={hasTopTools || hasChannelActions}
            />
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      {pins !== undefined && (
        <PinListMenu
          open={pinListOpen}
          onOpenChange={setPinListOpen}
          anchorRef={triggerRef}
          opener={triggerOpener}
          pins={pins.pins}
          status={pins.status}
          directory={pins.directory}
          onJump={pins.onJump}
          onRetry={pins.onRetry}
        />
      )}

      <ChannelArchiveConfirmDialog actions={actions} title={title} opener={triggerOpener} />
      <ChannelLeaveConfirmDialog
        actions={actions}
        title={title}
        testId="channel-leave-confirm"
        opener={triggerOpener}
      />

      {/* 열릴 때만 세운다: 닫힌 다이얼로그가 세션·질의 훅을 끌고 다닐 이유가 없다. */}
      {memoryOpen && (
        <ChannelMemoryDialog
          workspaceId={workspaceId}
          channelId={channel.id}
          channelTitle={title}
          canChange={canChangeWorkspaceMemory(selfRole)}
          open={memoryOpen}
          onOpenChange={setMemoryOpen}
          opener={triggerRef}
        />
      )}

      {/* 열릴 때만 세운다: 닫힌 다이얼로그가 질의 훅을 끌고 다닐 이유가 없다. 그러면 닫는 순간
          다이얼로그가 사라져 Radix 의 포커스 복귀가 없으므로, 닫힌 뒤 ⋮ 로 돌려놓는 것은 여기서 한다. */}
      {githubOpen && (
        <ChannelGithubDialog
          workspaceId={workspaceId}
          channel={channel}
          channelTitle={title}
          open={githubOpen}
          onOpenChange={(next) => {
            setGithubOpen(next);
            if (!next) window.requestAnimationFrame(() => triggerRef.current?.focus());
          }}
          opener={triggerRef}
        />
      )}

      {/* 소유자 · 관리자에게 문이 서는 채널에만 세운다. 닫히면 Radix 가 ⋮ 로 초점을 돌려준다(`opener`). */}
      {actions.available.rename === true && (
        <RenameChannelDialog
          workspaceId={workspaceId}
          channel={channel}
          open={renameOpen}
          onOpenChange={setRenameOpen}
          opener={triggerRef.current}
        />
      )}

      {topic !== "" && (
        <ChannelTopicDialog
          topic={topic}
          open={topicOpen}
          onOpenChange={setTopicOpen}
          opener={triggerRef}
        />
      )}
    </>
  );
}
