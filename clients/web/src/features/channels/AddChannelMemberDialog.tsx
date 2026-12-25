import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router-dom";
import { Check, Loader2, Search, UserPlus } from "lucide-react";
import { uuidEq, type RosterMember } from "@momo/core/lib/api";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  channelMemberCandidates,
  hasAddableMembers,
  isChannelMember,
} from "@momo/core/features/channels/memberAdd";
import {
  canOpenChannelAgentInvite,
  canRequestChannelPersonalAgent,
  canViewTeamQuickAdd,
} from "@momo/core/features/hostedAgents/quickAdd";
import { agentInviteFallbackPreset } from "@momo/core/features/hostedAgents/agentInvite";
import { isDefaultIdentity } from "@momo/core/features/workspace/avatar";
import { applyKeyboardModality } from "@/design/focusModality";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
} from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
import { ListGroup, ListRowSkeleton, StaticListRow } from "@/design/ui/list-row";
import { EmptyInvite, InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { cn } from "@/design/lib/cn";
import { Avatar } from "@/features/timeline/MessageRow";
import { memberFor, useDirectory, type Directory } from "@/features/workspace/useWorkspace";
import { useSession } from "@/app/session";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import {
  AddChannelMemberOpenContext,
  AddChannelMemberOpenStateContext,
  AgentInviteOpenContext,
  useAddChannelMember,
  type AddChannelMemberTarget,
  type AgentInviteRequest,
} from "./useAddChannelMember";
import { BlockedReason } from "@/features/common/BlockedReason";
import { ChannelAgentInviteTab } from "./ChannelAgentInviteTab";
import { AgentConnectGuideDialog } from "@/features/hostedAgents/AgentConnectGuideDialog";
import { HostedAgentWizard } from "@/features/hostedAgents/LazyHostedAgentWizard";
import { AgentInviteDialog, type AgentInviteLaunch } from "@/features/hostedAgents/AgentInviteDialog";
import { AgentInviteSection } from "@/features/hostedAgents/AgentInviteSection";
import { hostedWorkspaceQuery } from "@/features/hostedAgents/hostedCredentialScope";
import type { HostedWizardLaunch } from "@/features/hostedAgents/hostedWizardLaunch";
import { canCreateAgentNow } from "@/features/agentHub/createModel";
import type { HostedPresetId } from "@momo/core/features/hostedAgents/presets";
import { IDENTITY_NAME_KEY, numberedIdentitySeed } from "@momo/core/features/hostedAgents/externalPresets";

// =============================================================================
// 채널에 멤버 추가 다이얼로그 (검수 #2). Reading this as: a roster picker for
// internal team users on web+Tauri, density 6, motion 2.
//
// What this repairs is the same shape of dead end 채널 만들기 had. "멤버
// 초대하기" sent the reader to /settings, whose 초대 링크 생성기 is a
// workspace-level invite, not "add these people to this channel". The action
// now happens where it is offered: pick from the workspace roster and the
// person is in the channel, optimistically, before the server answers.
//
// The list is the directory's own vocabulary (channelMemberCandidates =
// groupDirectory minus me): humans and agents split, an agent named by its
// handle and attributed to its owner, because this roster really holds two
// 김인턴. Someone already in the channel stays in the list, shown "멤버" rather
// than removed, so the row you just added flips in place instead of vanishing.
//
// Workspace-level invite (bringing new people INTO the workspace) is a
// different act and stays in 설정 > 멤버; this dialog only moves existing
// members into a channel.
// =============================================================================

function CandidateRow({
  member,
  directory,
  channelId,
  pending,
  failure,
  offline,
  note,
  onAdd,
  onBecameMember,
}: {
  member: RosterMember;
  directory: Directory;
  channelId: string;
  pending: boolean;
  failure: string | undefined;
  offline: boolean;
  /** 핸들 옆에 서는 짧은 말(「팀 AI」). */
  note?: string;
  onAdd: (memberId: string) => void;
  /** This row just flipped to "멤버"; the panel decides where the caret goes. */
  onBecameMember: (memberId: string, rowEl: HTMLElement) => void;
}) {
  const formatMessage = useFormatMessage();
  const isAgent = member.kind === "agent";
  const owner = isAgent ? memberFor(directory, member.ownerHumanId) : null;
  const already = isChannelMember(member, channelId);

  // 낙관적 추가로 [추가] 버튼이 "멤버" 표시로 바뀌면 그 버튼은 언마운트되고
  // 키보드 포커스가 <body>로 떨어진다 — 여러 명을 넣는 피커에서 매번 맨 위부터
  // Tab을 다시 해야 했다(design-review F-2). 뒤집힘을 커밋 직후(레이아웃 이펙트,
  // paint 전)에 잡아 패널에 알리고, 패널이 다음 추가 가능 버튼으로 캐럿을
  // 옮긴다. 같은 프레임에서 옮기므로 포커스가 사라진 프레임이 그려지지 않는다.
  const rowRef = useRef<HTMLLIElement>(null);
  const wasAlready = useRef(already);
  useLayoutEffect(() => {
    const was = wasAlready.current;
    wasAlready.current = already;
    if (!was && already && rowRef.current) {
      onBecameMember(member.id, rowRef.current);
    }
  }, [already, member.id, onBecameMember]);

  const subtitle = [
    `@${member.handle}`,
    note ?? (owner ? formatMessage("channels.memberAdd.managedBy", { name: owner.displayName }) : null),
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");

  return (
    <StaticListRow
      ref={rowRef}
      data-testid="add-member-row"
      data-member-id={member.id}
      data-member-kind={member.kind}
      leading={<Avatar member={member} />}
      title={
        <span
          className={cn(
            "min-w-0 truncate font-semibold",
            isAgent ? "text-agent" : "text-ink"
          )}
        >
          {member.displayName}
        </span>
      }
      subtitle={subtitle}
      trailing={
        already ? (
          // 이미 채널에 있는 사람. 지운 적 없는 행을 목록에서 빼는 대신, 왜 추가
          // 버튼이 없는지를 그 자리에서 말한다. Check는 장식이 아니라 "여기 있음".
          <span
            className="inline-flex shrink-0 items-center gap-1 text-meta text-ink-muted"
            data-testid="add-member-present"
          >
            <Check className="size-4" aria-hidden="true" />
            {formatMessage("channels.memberAdd.present")}
          </span>
        ) : (
          // 진행 중은 비활성이 아니라 바쁜 것이다(CreateChannelDialog와 같은
          // 규칙): disabled로 흐려지면 라벨 대비가 떨어지는데 그 라벨이 유일한
          // 진행 신호다. aria-busy로 상태를 말하고, 중복 발화는 훅이 막는다.
          // 오프라인만 진짜 disabled다 — 이유는 위 배너가 이미 말한다.
          <Button
            size="sm"
            variant="secondary"
            className="shrink-0"
            disabled={offline}
            aria-busy={pending || undefined}
            aria-label={formatMessage("channels.memberAdd.addAria", {
              name: member.displayName,
              handle: member.handle,
            })}
            onClick={() => onAdd(member.id)}
            data-testid="add-member-button"
            data-member-id={member.id}
          >
            {pending && <Loader2 aria-hidden="true" className="spinner-busy" />}
            {formatMessage(
              pending
                ? "channels.memberAdd.adding"
                : "channels.memberAdd.addAction"
            )}
          </Button>
        )
      }
      after={
        failure ? (
          // 이 멤버에 대한 거절은 이 멤버의 행 아래에 붙는다(토스트 아님). 다시
          // [추가]를 누르면 훅이 이 문구를 지우고 재시도한다. role="alert"라 캐럿을
          // 훔치지 않고도 스크린리더가 실패를 읽는다.
          <p
            className="px-4 pb-2 text-meta text-danger"
            role="alert"
            data-testid="add-member-error"
            data-member-id={member.id}
          >
            {failure}
          </p>
        ) : null
      }
    />
  );
}

function AddChannelMemberPanel({
  target,
  onOpenChange,
  onOpenGuide,
  onAgentInvite,
  onAgentAdded,
}: {
  target: AddChannelMemberTarget;
  onOpenChange: (open: boolean) => void;
  onOpenGuide: () => void;
  onAgentInvite: (launch: AgentInviteLaunch) => void;
  onAgentAdded: (handle: string) => void;
}) {
  const { session, workspaceId } = useSession();
  const navigate = useNavigate();
  const rosterQuery = useDirectory(workspaceId);
  const directory = rosterQuery.directory;
  const { pendingIds, failures, add } = useAddChannelMember(target.id);
  const offline = useOffline();
  const [query, setQuery] = useState("");
  const [agentsBusy, setAgentsBusy] = useState(false);

  const viewer = memberFor(directory, session.member.id);
  const viewerRole =
    viewer?.kind === "human" && viewer.status === "active" ? viewer.role : undefined;
  // 활성 비게스트 사람이고 해당 채널의 활성 멤버임이 확인될 때만 에이전트 탭을 연다(ADR-0229 R91).
  const agentTabAllowed =
    canOpenChannelAgentInvite(viewerRole, target.kind ?? "public") &&
    canRequestChannelPersonalAgent(viewer, target.id);
  // 초대는 서버가 받는다고 말할 때만 세운다. 꺼 둔 서버 · 옛 서버 · 아직 모를 때는 지금의 연결 안내 그대로다(IV-U6).
  const invitesOpen =
    useGuardedCachedQuery(hostedWorkspaceQuery(workspaceId)).data?.agentInvitesEnabled === true;
  const [tab, setTab] = useState<"people" | "agents">(
    target.initialTab === "agents" ? "agents" : "people"
  );
  const activeTab = agentTabAllowed ? tab : "people";

  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const peopleTabRef = useRef<HTMLButtonElement>(null);
  const agentsTabRef = useRef<HTMLButtonElement>(null);

  const handleTabKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        const next = activeTab === "people" ? "agents" : "people";
        setTab(next);
        (next === "people" ? peopleTabRef : agentsTabRef).current?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        setTab("people");
        peopleTabRef.current?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        setTab("agents");
        agentsTabRef.current?.focus();
      }
    },
    [activeTab]
  );
  // 사용자가 방금 추가를 누른 멤버. 그 행이 "멤버"로 뒤집힐 때에만 캐럿을 옮기고,
  // 배경 갱신(남이 추가)으로 뒤집힌 행에서는 훔치지 않게 하는 표식이다.
  const focusAfterFlip = useRef<string | null>(null);

  const anyPending = pendingIds.size > 0 || agentsBusy;

  const roster = {
    pending: rosterQuery.isPending,
    failed: rosterQuery.error !== null,
  };
  const groups = useMemo(
    () => channelMemberCandidates(directory.members, session.member.id, query),
    [directory.members, session.member.id, query]
  );
  const anyAddable = hasAddableMembers(
    directory.members,
    target.id,
    session.member.id
  );
  const formatMessage = useFormatMessage();
  // 방금 만든 채널에서 이어 열린 창(#5784)은 아직 나 말고 아무도 없는 동안 닫는 단추가 「나중에」다 — 건너뛰는 일이라서.
  // 한 명이라도 들어오면 할 일을 한 것이라 평소의 「닫기」로 돌아간다. 판정은 명부의 `channelIds`(추가는 낙관적으로 먼저
  // 들어간다)라 누르는 순간 바뀐다.
  const skipping =
    target.afterCreate !== undefined &&
    !directory.members.some(
      (member) =>
        !uuidEq(member.id, session.member.id) && isChannelMember(member, target.id)
    );

  const handleAdd = useCallback(
    (memberId: string) => {
      focusAfterFlip.current = memberId;
      void add(memberId);
    },
    [add]
  );

  const onBecameMember = useCallback(
    (memberId: string, rowEl: HTMLElement) => {
      if (focusAfterFlip.current !== memberId) return;
      focusAfterFlip.current = null;
      const list = listRef.current;
      if (!list) return;
      const buttons = Array.from(
        list.querySelectorAll<HTMLElement>('[data-testid="add-member-button"]')
      );
      // 다음(이 행 뒤) 추가 버튼으로, 없으면 이전 버튼으로, 그것도 없으면(전원
      // 추가 완료) 검색 칸으로. 한 번의 Tab도 없이 다음 사람을 추가할 수 있다.
      const following = buttons.find(
        (b) =>
          (rowEl.compareDocumentPosition(b) &
            Node.DOCUMENT_POSITION_FOLLOWING) !==
          0
      );
      const preceding = [...buttons]
        .reverse()
        .find(
          (b) =>
            (rowEl.compareDocumentPosition(b) &
              Node.DOCUMENT_POSITION_PRECEDING) !==
            0
        );
      (following ?? preceding ?? searchRef.current)?.focus();
    },
    []
  );

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (event.nativeEvent.isComposing) return;
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>(
        '[data-testid="add-member-button"]:not([disabled]), [data-testid="add-member-clear"]:not([disabled])'
      ) ?? []
    );
    const stops: HTMLElement[] = [...(searchRef.current ? [searchRef.current] : []), ...buttons];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    if (at === -1) return;
    const next = event.key === "ArrowDown" ? Math.min(at + 1, stops.length - 1) : Math.max(at - 1, 0);
    if (next === at) return;
    event.preventDefault();
    applyKeyboardModality(document);
    stops[next].focus();
  }, []);

  const section = useCallback(
    (title: string, testId: string, members: RosterMember[]) => {
      if (members.length === 0) return null;
      return (
        <ListGroup label={title} count={members.length} surface="sheet" testId={testId}>
          {members.map((member) => (
            <CandidateRow
              key={member.id}
              member={member}
              directory={directory}
              channelId={target.id}
              pending={pendingIds.has(member.id)}
              failure={failures.get(member.id)}
              offline={offline}
              onAdd={handleAdd}
              onBecameMember={onBecameMember}
            />
          ))}
        </ListGroup>
      );
    },
    [directory, target.id, pendingIds, failures, offline, handleAdd, onBecameMember]
  );

  const wanted = query.trim().toLowerCase();
  const teamAi = invitesOpen
    ? directory.members.filter(
        (member) =>
          member.status === "active" &&
          isDefaultIdentity(member) &&
          (wanted === "" || member.displayName.toLowerCase().includes(wanted) || member.handle.toLowerCase().includes(wanted))
      )
    : [];

  let body: ReactNode;
  if (roster.pending && groups.total === 0) {
    body = (
      <div aria-hidden="true" data-testid="add-member-skeleton">
        <ListGroup
          label={<span className="inline-block h-2 w-8 rounded-sm bg-surface-hover align-middle" />}
          surface="sheet"
        >
          {Array.from({ length: 6 }, (_, i) => (
            <ListRowSkeleton key={i} testId="skeleton-row" />
          ))}
        </ListGroup>
      </div>
    );
  } else if (roster.failed && groups.total === 0) {
    body = (
      <InlineBanner
        message={formatMessage("channels.memberAdd.rosterFailed")}
        actionLabel={formatMessage("common.action.retry")}
        onAction={() => void rosterQuery.refetch()}
        separator={false}
        testId="add-member-roster-error"
      />
    );
  } else if (groups.total === 0) {
    // 워크스페이스에 나 말고 아무도 없다. 채널에 넣을 사람 자체가 없으므로,
    // 다음 행동(워크스페이스에 사람을 부르기)으로 데려가는 액션을 하나 둔다 —
    // 그건 설정의 워크스페이스 초대라, 눌러서 그리 보내고 이 다이얼로그는 닫는다.
    // 카피만 있고 액션이 없으면 이 배치가 없애려던 막다른 길이 여기서 재발한다
    // (design-review F-1, 오르트 구름 §4).
    //
    // 이 버튼의 「멤버 초대하기」는 의도적으로 남는다 (#1573): 초대는 워크스페이스에
    // 새 사람을 부르는 행위의 낱말이고, DirectoryRoute의 같은 행위와 같은 이름이다.
    // 개명된 쪽은 여기로 들어오는 문(빈 채널의 「멤버 추가하기」)이라, 첫 실행
    // 경로에서 같은 라벨이 두 번 나타나던 이중 의미는 그쪽에서 갈라졌다.
    body = (
      <EmptyInvite
        className="px-0"
        headline={formatMessage("channels.memberAdd.emptyWorkspaceHeadline")}
        detail={formatMessage("channels.memberAdd.emptyWorkspaceDetail")}
        actions={
          <Button
            size="sm"
            onClick={() => {
              navigate("/settings?section=members");
              onOpenChange(false);
            }}
            data-testid="add-member-invite-workspace"
          >
            {formatMessage("channels.memberAdd.inviteMembers")}
          </Button>
        }
        testId="add-member-empty-workspace"
      />
    );
  } else if (groups.matched === 0) {
    body = (
      <EmptyInvite
        className="px-0"
        headline={formatMessage("channels.memberAdd.noMatchHeadline")}
        detail={formatMessage("channels.memberAdd.noMatchDetail", {
          query: query.trim(),
        })}
        actions={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setQuery("");
              searchRef.current?.focus();
            }}
            data-testid="add-member-clear"
          >
            {formatMessage("channels.memberAdd.clearSearch")}
          </Button>
        }
        testId="add-member-no-match"
      />
    );
  } else {
    body = (
      <>
        {/* 검색 없이 열었는데 추가할 사람이 하나도 없다면(전원이 이미 이 채널에
            있음), 목록이 전부 "멤버"로 보이는 이유를 한 줄로 먼저 말한다. */}
        {!anyAddable && query.trim() === "" && (
          <p
            className="text-meta text-ink-muted"
            data-testid="add-member-all-present"
          >
            {formatMessage("channels.memberAdd.allPresent")}
          </p>
        )}
        {section(formatMessage("channels.memberAdd.people"), "add-member-people", groups.people)}
        {section(formatMessage("channels.memberAdd.agents"), "add-member-agents", groups.agents)}
      </>
    );
  }

  return (
    <DialogContent
      data-testid="add-channel-member-dialog"
      opener={target.opener}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        searchRef.current?.focus();
      }}
      // 추가가 진행 중일 때는 닫기를 막는다(CreateChannelDialog와 같은 규칙,
      // design-review F-3): 열려 있는 패널이 실패를 인라인으로 되돌려 보여주는데,
      // 그 사이 Esc나 바깥 클릭으로 닫으면 실패가 아무도 안 보는 곳에서 조용히
      // 롤백된다. 추가는 REST 한 번이라 이 잠금은 짧다.
      onEscapeKeyDown={(event) => {
        if (anyPending) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (anyPending) event.preventDefault();
      }}
      onKeyDown={onKeyDown}
    >
      <DialogHeader
        icon={<UserPlus aria-hidden="true" />}
        title={formatMessage("channels.memberAdd.title")}
      >
        <DialogDescription data-testid="add-member-description">
          {target.afterCreate ? (
            formatMessage(
              target.afterCreate === "public"
                ? "timeline.addMember.createdDescriptionPublic"
                : "timeline.addMember.createdDescription",
              { name: target.name }
            )
          ) : (
            <>{formatMessage("channels.memberAdd.description", { name: target.name })}</>
          )}
        </DialogDescription>
      </DialogHeader>

      {agentTabAllowed && (
        <div className="shrink-0 px-6 pt-3">
          <div
            role="tablist"
            aria-label={formatMessage("hostedAgents.quickAdd.tabsLabel")}
            className="inline-flex gap-1 rounded-full bg-sheet p-1"
            data-testid="add-member-tabs"
          >
            <Button
              ref={peopleTabRef}
              type="button"
              variant="ghost"
              size="sm"
              role="tab"
              aria-selected={activeTab === "people"}
              tabIndex={activeTab === "people" ? 0 : -1}
              onClick={() => setTab("people")}
              onKeyDown={handleTabKeyDown}
              data-testid="add-member-tab-people"
              className={cn(
                "h-auto rounded-full px-3 py-1 text-label font-semibold",
                activeTab === "people"
                  ? "bg-surface text-ink shadow-sm hover:bg-surface"
                  : "text-ink-muted hover:text-ink"
              )}
            >
              {formatMessage("hostedAgents.quickAdd.tabPeople")}
            </Button>
            <Button
              ref={agentsTabRef}
              type="button"
              variant="ghost"
              size="sm"
              role="tab"
              aria-selected={activeTab === "agents"}
              tabIndex={activeTab === "agents" ? 0 : -1}
              onClick={() => setTab("agents")}
              onKeyDown={handleTabKeyDown}
              data-testid="add-member-tab-agents"
              className={cn(
                "h-auto rounded-full px-3 py-1 text-label font-semibold",
                activeTab === "agents"
                  ? "bg-surface text-ink shadow-sm hover:bg-surface"
                  : "text-ink-muted hover:text-ink"
              )}
            >
              {formatMessage("hostedAgents.quickAdd.tabAgents")}
            </Button>
          </div>
        </div>
      )}

      <div className="shrink-0 px-6 pt-4">
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-ink-muted"
          />
          <Input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label={formatMessage("channels.memberAdd.searchLabel")}
            placeholder={formatMessage("channels.memberAdd.searchPlaceholder")}
            autoComplete="off"
            spellCheck={false}
            className="ps-8"
            data-testid="add-member-search"
          />
        </div>
      </div>

      <DialogBody scrollRef={listRef} data-testid="add-member-list">
        {/* 오프라인이면 추가할 수 없다고 말하고 버튼을 잠근다. 추가는 REST 한 번이고
            그 경로에는 데드라인이 걸려 있어(lib/http) 끊긴 채로 누르면 실패가
            돌아온다. 명부는 마지막으로 받은 상태로 계속 읽힌다(P15). */}
        {offline && activeTab === "people" && (
          <InlineBanner
            tone="neutral"
            separator={false}
            message={<BlockedReason frame="addMemberLater" />}
            testId="add-member-offline"
          />
        )}
        {activeTab === "agents" ? (
          <ChannelAgentInviteTab
            channelId={target.id}
            channelName={target.name}
            viewerRole={viewerRole}
            directory={directory}
            offline={offline}
            query={query}
            onClose={() => onOpenChange(false)}
            onAgentAdded={onAgentAdded}
            onOpenGuide={onOpenGuide}
            onBusyChange={setAgentsBusy}
            teamAi={
              teamAi.length > 0 && (
                <ListGroup label={formatMessage("hostedAgents.invite.teamGroup")} surface="sheet" testId="agent-invite-team">
                  {teamAi.map((member) => (
                    <CandidateRow
                      key={member.id}
                      member={member}
                      directory={directory}
                      channelId={target.id}
                      pending={pendingIds.has(member.id)}
                      failure={failures.get(member.id)}
                      offline={offline}
                      note={formatMessage("hostedAgents.invite.teamAi")}
                      onAdd={handleAdd}
                      onBecameMember={onBecameMember}
                    />
                  ))}
                </ListGroup>
              )
            }
            invites={
              invitesOpen ? (
                <AgentInviteSection
                  channelId={target.id}
                  isAdmin={canViewTeamQuickAdd(viewerRole)}
                  offline={offline}
                  query={query}
                  directory={directory}
                  onInvite={(kind) => onAgentInvite({ mode: "new", kind, channel: { id: target.id, name: target.name } })}
                  onOpenInvite={(invite) =>
                    onAgentInvite({ mode: "open", invite, channel: { id: target.id, name: target.name } })
                  }
                  onOtherWay={onOpenGuide}
                />
              ) : undefined
            }
          />
        ) : (
          body
        )}
      </DialogBody>

      <DialogFooter
        cancelLabel={
          skipping
            ? formatMessage("timeline.addMember.later")
            : formatMessage("common.action.close")
        }
        onCancel={() => onOpenChange(false)}
        cancelDisabled={anyPending}
        cancelTestId="add-member-close"
      />
    </DialogContent>
  );
}

/**
 * Holds the one add-member dialog for the whole signed-in shell and hands its
 * entry points the verb that opens it, with the channel they mean. Mirrors
 * CreateChannelProvider: one dialog, one piece of state, no entry point can go
 * stale.
 */
export function AddChannelMemberProvider({ children }: { children: ReactNode }) {
  const { session, workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const { directory, isPending: rosterPending } = useDirectory(workspaceId);
  const viewer = memberFor(directory, session.member.id);

  const [target, setTarget] = useState<AddChannelMemberTarget | null>(null);
  const [guideTarget, setGuideTarget] = useState<AddChannelMemberTarget | null>(null);
  // 안내 창에서 고른 에이전트의 연결 창. 화면을 옮기지 않고 이 채널 위에서 끝까지 간다(#8037).
  const [connecting, setConnecting] = useState<{
    target: AddChannelMemberTarget;
    launch: HostedWizardLaunch;
  } | null>(null);
  // 초대 한 장(시안 W2 · W3 · W5). 멤버 추가 창을 닫고 같은 자리에 선다.
  const [inviting, setInviting] = useState<{
    target: AddChannelMemberTarget;
    launch: AgentInviteLaunch;
  } | null>(null);
  const [openSeq, setOpenSeq] = useState(0);
  const openSeqRef = useRef(0);
  const addedHandleRef = useRef<string | undefined>(undefined);
  const open = target !== null;
  const openAddMember = useCallback((next: AddChannelMemberTarget) => {
    openSeqRef.current += 1;
    setOpenSeq(openSeqRef.current);
    addedHandleRef.current = undefined;
    setGuideTarget(null);
    setConnecting(null);
    setInviting(null);
    // 이 창에서 이어지는 창(에이전트 초대 · 연결 안내 · 연결)도 닫히면 처음 연 자리로 돌아간다. 부른 쪽이 말하지 않으면 지금 초점이 있는 자리다.
    const active = document.activeElement;
    setTarget({
      ...next,
      opener: next.opener ?? (active instanceof HTMLElement && active !== document.body ? active : null),
    });
  }, []);
  const openAgentInvite = useCallback(({ launch, opener }: AgentInviteRequest) => {
    openSeqRef.current += 1;
    setTarget(null);
    setGuideTarget(null);
    setConnecting(null);
    setInviting({ target: { ...launch.channel, opener }, launch });
  }, []);
  const onOpenChange = useCallback(
    (next: boolean) => {
      // 열림 상태만 여기서 되돌린다. 검색어와 진행 중 상태는 패널이 열려 있는
      // 동안에만 존재하도록 열릴 때만 마운트한다(아래 `open &&`).
      if (!next) {
        openSeqRef.current += 1;
        const closing = target;
        const addedAgentHandle = addedHandleRef.current;
        addedHandleRef.current = undefined;
        setTarget(null);
        closing?.onAfterClose?.(
          addedAgentHandle === undefined ? {} : { addedAgentHandle }
        );
      }
    },
    [target]
  );

  const onOpenGuide = useCallback(() => {
    if (!target) return;
    openSeqRef.current += 1;
    const current = target;
    // 안내에서 고르면 바로 연결 창이 서게, 안내를 여는 동안 받아 둔다.
    void HostedAgentWizard.preload();
    setTarget(null);
    setGuideTarget(current);
  }, [target]);

  const connect = (channelTarget: AddChannelMemberTarget, presetId: HostedPresetId) => {
    const { number, ...identity } = numberedIdentitySeed(
      presetId,
      formatMessage(IDENTITY_NAME_KEY[presetId]),
      directory.members
    );
    setConnecting({
      target: channelTarget,
      launch: {
        presetId,
        ...identity,
        seedNumber: number,
        autoAdvance: "create",
        startChannelId: channelTarget.id,
      },
    });
  };
  const onConnect = (presetId: HostedPresetId) => {
    if (!guideTarget) return;
    connect(guideTarget, presetId);
    setGuideTarget(null);
  };

  const onAgentInvite = (launch: AgentInviteLaunch) => {
    if (!target) return;
    openSeqRef.current += 1;
    setTarget(null);
    setInviting({ target, launch });
  };
  // 「불러 보기」로 끝났으면 입력 칸이 이미 @이름을 들고 초점을 받는다. 연 자리를 되돌리는 일은 하지 않는다.
  const openedChannelRef = useRef(false);

  return (
    <AddChannelMemberOpenContext.Provider value={openAddMember}>
      <AddChannelMemberOpenStateContext.Provider value={open || guideTarget !== null || connecting !== null || inviting !== null}>
        <AgentInviteOpenContext.Provider value={openAgentInvite}>{children}</AgentInviteOpenContext.Provider>
      </AddChannelMemberOpenStateContext.Provider>
      <Dialog open={open} onOpenChange={onOpenChange}>
        {/* 열려 있는 동안에만 마운트한다: 이전에 친 검색어와 실패가 다음 열기까지
            따라오지 않고, 여는 순간의 activeElement가 곧 "무엇이 이걸 열었나"라
            닫을 때 캐럿이 그리로 돌아간다(dialog.tsx). key로 채널·열기 회차를
            갈라 이전 패널의 늦은 콜백이 현재 창의 핸들 값을 바꾸지 못하게 한다. */}
        {open && (
          <AddChannelMemberPanel
            key={`${target.id}:${openSeq}`}
            target={target}
            onOpenChange={onOpenChange}
            onOpenGuide={onOpenGuide}
            onAgentInvite={onAgentInvite}
            onAgentAdded={(handle) => {
              if (openSeqRef.current === openSeq) {
                addedHandleRef.current = handle;
              }
            }}
          />
        )}
      </Dialog>
      <AgentConnectGuideDialog
        open={guideTarget !== null}
        onOpenChange={(next) => {
          if (!next) {
            const closing = guideTarget;
            setGuideTarget(null);
            closing?.onAfterClose?.({});
          }
        }}
        canConnect={canCreateAgentNow(!rosterPending, session.member.kind, viewer?.role)}
        onConnect={onConnect}
        opener={guideTarget?.opener ?? null}
      />
      <AgentInviteDialog
        launch={inviting?.launch ?? null}
        opener={inviting?.target.opener ?? null}
        onClose={() => {
          const closing = inviting;
          setInviting(null);
          closing?.target.onAfterClose?.({});
        }}
        onFallback={(kind) => {
          if (!inviting) return;
          setInviting(null);
          connect(inviting.target, agentInviteFallbackPreset(kind));
        }}
      />
      <HostedAgentWizard
        open={connecting !== null}
        onOpenChange={(next) => {
          if (next) return;
          const closing = connecting;
          setConnecting(null);
          if (!openedChannelRef.current) closing?.target.onAfterClose?.({});
          openedChannelRef.current = false;
        }}
        opener={connecting?.target.opener ?? null}
        launch={connecting?.launch ?? null}
        onOpenedChannel={() => {
          openedChannelRef.current = true;
        }}
      />
    </AddChannelMemberOpenContext.Provider>
  );
}
