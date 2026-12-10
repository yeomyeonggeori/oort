import { useMemo, useRef, useState } from "react";
import { EllipsisVertical } from "lucide-react";
import { type Channel, type MembershipRole } from "@momo/core/lib/api";
import { normalizeChannelTopic } from "@momo/core/features/channels/model";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { type DialogFocusTarget } from "@/design/ui/dialog";
import { IconButton } from "@/design/ui/icon-button";
import { Tooltip } from "@/design/ui/tooltip";
import { ChannelTopicDialog } from "@/features/channels/ChannelContextControls";
import { RenameChannelDialog } from "@/features/channels/RenameChannelDialog";
import { ChannelMemoryDialog } from "@/features/memory/ChannelMemoryDialog";
import { ChannelGithubDialog } from "@/features/github/ChannelGithubDialog";
import { canChangeWorkspaceMemory } from "@momo/core/features/memory/presentation";
import { channelHeaderControlClass } from "@/features/chat/channelHeaderControl";
import {
  ChannelActionMenuItems,
  ChannelLeaveConfirmDialog,
  useChannelActions,
} from "./channelActions";
import {
  channelActionMenuRef,
  type ChannelActionKey,
} from "@momo/core/features/channels/actionModel";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 채널 헤더 ⋮ 메뉴 (검수 피드백 #3 · #1865). 트리거는 헤더 우측 라운드 버튼
// 그룹의 마지막이다. 헤더의 다른 버튼(고정 목록·터미널)이 이미 `dropdown-menu`로
// 여닫히므로 같은 프리미티브를 쓴다 — 새 컨트롤 문법을 만들 이유가 없다.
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

export function ChannelHeaderMenu({
  workspaceId,
  channel,
  title,
  selfMemberId,
  selfRole,
  onLeaveDm,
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
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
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
  // 메뉴가 넘겨 준 항목. 다이얼로그는 메뉴가 **다 내려간 뒤**에 연다 (#2741).
  //
  // 전에는 같은 손에서 `setOpen(false)`와 `setTopicOpen(true)`를 함께 불렀다.
  // 닫힌 메뉴 콘텐츠는 Presence가 언마운트할 때까지(비동기, 모션 0ms인
  // reduced-motion에서도) DOM에 남아 자기 Esc 층을 쥐고 있고, 그 층이 다이얼로그
  // 위에서 Esc를 가로채(preventDefault) 다이얼로그가 열린 채 남았다 —
  // gate:channel-header의 멈춤(메뉴 `data-state=closed` 잔존 4/4 실패, 부재 4/4
  // 통과). 원인은 모션 길이가 아니라 언마운트 전까지 남는 층이다. 메뉴의 닫힘
  // 포커스 콜백은 콘텐츠가 실제로 언마운트될 때 불리므로, 거기서 다이얼로그를
  // 열면 두 층이 겹치는 순간이 없다.
  //
  // 남는 것: 선택 직후 언마운트 전에 누른 Esc는 여전히 (닫히는) 메뉴 층이 받고,
  // 다이얼로그는 그 뒤에 열린다. 최종 상태(다이얼로그가 열려 있음)는 수리 전과
  // 같다 — 이 수리가 없애는 것은 「열린 다이얼로그에서 Esc가 먹히는」 경우다.
  const pendingHandOffRef = useRef<ChannelActionKey | null>(null);
  const [open, setOpen] = useState(false);
  const [topicOpen, setTopicOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const topic = normalizeChannelTopic(channel.topic ?? "");
  const formatMessage = useFormatMessage();
  const menuRef = channelActionMenuRef(title, channel);
  const menuLabel = formatMessage(menuRef.key, menuRef.values as never);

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
  });

  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // 다시 열었으면 앞 선택은 끝났다. 앞 콘텐츠가 내려가기 전에 다시 열면
          // 그 콘텐츠는 언마운트되지 않으므로, 열쇠를 남겨 두면 이번 메뉴를
          // 선택 없이 닫을 때 앞 다이얼로그가 뒤늦게 열린다 (#2741 R1 M1).
          if (next) pendingHandOffRef.current = null;
          // 닫히면 이전 실패는 다음 열기까지 따라오지 않는다.
          if (!next) actions.clearError();
        }}
      >
        {/* 툴팁은 트리거 바깥, 방향은 아래(#4591). 이 단추는 머리의 맨 오른쪽 끝이고 라벨이 길어질 수 있어(`{이름} 채널 메뉴`)
            오른쪽 끝을 맞춘다(`align="end"`): 가운데 정렬이면 판의 오른쪽 여백 18을 넘어 잘린다. */}
        <Tooltip label={menuLabel} side="bottom" align="end">
          <DropdownMenuTrigger asChild>
            <IconButton
              ref={triggerRef}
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
            // 주제/나가기 다이얼로그로 넘기는 동안 트리거로 되돌리면, 닫힘
            // 복귀가 다이얼로그 auto-focus와 같은 틱에서 싸운다 (#1865 H-3).
            event.preventDefault();
            if (pending === "topic") setTopicOpen(true);
            if (pending === "memory") setMemoryOpen(true);
            if (pending === "github") setGithubOpen(true);
            if (pending === "rename") setRenameOpen(true);
            if (pending === "leave") actions.leave.open();
            if (pending === "leave-dm") onLeaveDm?.(triggerRef.current);
          }}
        >
          <ChannelActionMenuItems
            surface="header"
            prefix="channel"
            actions={actions}
            onHandOff={(key) => {
              pendingHandOffRef.current = key;
              setOpen(false);
            }}
          />
        </DropdownMenuContent>
      </DropdownMenu>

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
