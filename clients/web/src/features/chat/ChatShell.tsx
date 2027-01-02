import { newsRoom } from "@momo/core/features/projects/news";
import { useEffectiveAppearance } from "@/design/theme";
import { ConversationWallpaper } from "@/design/wallpaper/WallpaperSurface";
import {
  readHeaderHuddleHint,
  readHeaderRoomKindHint,
  writeHeaderRoomKindHint,
  type HeaderReserveRoomKind,
} from "./headerReserveStore";
import { dmLeaveMode, dmLeaveOffered, higherHistoryFloor } from "@momo/core/features/channels/dmLeave";
import { dmMembershipRevision } from "@momo/core/features/agents/dmAdmission";
import { useFreshCalls } from "@/features/agents/agentRunProgressStore";
import { useGroupConversations } from "@/features/directory/groupConversations";
import { ConversationInfo } from "./ConversationInfo";
import { railAssistantBrand } from "@momo/core/features/workspace/avatar";
import { dmAnswersInTalk, idKey, showGroupCount } from "@momo/core/features/workspace/directory";
import { readProjectionPhase } from "@momo/core/features/sidebar/goneDm";
import { requestDmLeave, setOpenTimeline, useDmLeaveStore } from "@/features/sidebar/dmLeaveStore";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  cancelWorkspaceChannelsRefresh,
  scheduleWorkspaceChannelsRefresh,
} from "@/features/workspace/DmMembersLiveSync";
import { useDraftFilled } from "./draftStore";
import { surfaceKey, useAttachmentSurface } from "@/features/attachments/draftStore";
import { returnRejectedToComposer } from "@/features/timeline/rejectedToComposer";
import { useRequestThreadLanding } from "@/features/timeline/useRequestThreadLanding";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Search } from "lucide-react";
import {
  fetchMessages,
  uuidEq,
  type Channel,
  type MembershipRole,
  type Message,
  type WorkSession,
} from "@momo/core/lib/api";
import {
  advertiseReadState,
  channelReadAdvertisementReason,
  nextAdvertisedChannelId,
} from "@/features/chat/advertiseReadState";
import {
  consumeVisitMarkRolledBack,
  foldInVisitMark,
  freezeOpenedRead,
  timelineUnreadFromOpened,
  type OpenedReadSnapshot,
} from "@/features/chat/openedReadState";
import { useSession } from "@/app/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useChannelViewingBeat, useDocumentForeground } from "@/features/chat/useChannelViewingBeat";
import { indexFallbackChannelId } from "@/features/sidebar/sidebarDmClosure";
import { useDmVisibility } from "@/features/sidebar/useDmVisibility";
import { rosterLoaded } from "@momo/core/features/sidebar/goneDm";
import { applyFirstAgentFocus } from "@/features/welcome/firstAgentStore";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import {
  channelLabelParts,
  labelName,
  labelRecipientKind,
  labelSpoken,
  dmAutoReplyAgent,
  dmGroupFacts,
  dmFace,
  dmPeer,
  makeDirectory,
  memberFor,
  unreadFor,
  useChannels,
  useDirectory,
  useInvalidateReadStates,
  useReadStates,
} from "@/features/workspace/useWorkspace";
import {
  anchorMissKind,
  oldestLoadedSeq,
  takeUrlAnchor,
  urlAnchorForChannel,
  watchForMessage,
  watchForMessageId,
  type UrlAnchor,
} from "@/features/inbox/anchor";
import { useClearRenotifyNoticesForChannel } from "@/features/timeline/useMentionRenotify";
import { RENOTIFY_MISSING_NOTICE_KEY } from "@momo/core/features/timeline/mentionRenotify";
import {
  quoteDraftFor,
  quoteDraftStillValid,
  type QuoteDraft,
} from "@momo/core/features/timeline/quote";
import { Timeline, type TimelineJump } from "@/features/timeline/Timeline";
import { isActiveOriginRefParticipant } from "@/features/timeline/OriginRefLine";
import { messageLayoutOf } from "@/features/timeline/bubbleRows";
import { ChannelAudienceContext } from "@/features/timeline/appsTail";
import { resolveSignalViewerMembership } from "@momo/core/features/timeline/signal";
import { ChannelHeadFlags, ChannelHeadMark, DmHeadNote, DmNameButton, GroupHeadNote, HeadInfoButton } from "@/features/chat/ChannelHead";
import { AgentDm, useAgentDmSide } from "./AgentDm";
import { DmAgentsButton, type DmAgentsDoor } from "@/features/chat/DmAgentsPanel";
import { useDmDeliveryHint } from "@/features/chat/useDmDeliveryHint";
import { RoomDoorContext, useRoomDoorState } from "@/features/chat/roomDoor";
import { OpenRoom } from "@/features/moderation/OpenRoom";
import { seedComposerMention } from "@/features/chat/draftStore";
import { canAddChannelAgent, channelAgents } from "@momo/core/features/agents/channelAgents";
import { canAddDmAgent, dmAgentPicks } from "@momo/core/features/agents/dmAgents";
import { ChannelHeaderMenu } from "@/features/chat/ChannelHeaderMenu";
import { ConversationFindBar } from "@/features/search/ConversationFindBar";
import { FindHighlightContext, revealFindMatch } from "@/features/search/findHighlight";
import { useConversationFind } from "@/features/search/useConversationFind";
import { findKeycaps, useFindShortcut } from "@/features/search/useFindShortcut";
import { CascadeProvider } from "@/features/timeline/cascadeRail";
import { ThreadPanel } from "@/features/timeline/LazyThreadPanel";
import { LongPressHint } from "@/features/timeline/LongPressHint";
import { WorkPanel } from "@/features/work/LazyWorkPanel";
import { TerminalDock } from "@/features/work/LazyTerminalDock";
import { toggleDock, useDockState } from "@/features/workbench/local/dockState";
import { isDesktop } from "@/lib/tauri";
import type { OpenWorkSession } from "@/features/work/openWorkSession";
import { WorkPlanDock } from "@/features/work/WorkPlanDock";
import { usePersonalCall } from "@/features/chat/usePersonalCall";
import { closeWorkPanel, useWorkPanelTarget } from "@/features/agents/workLogStore";
import { mayActOnLiveness } from "@momo/core/features/agents/liveness";
import { RequestCardAsksProvider } from "@/features/agents/RequestCards";
import type { WorkScope } from "@momo/core/features/work/workSessionModel";
import { useTimeline } from "@/features/timeline/useTimeline";
import { useTalkChrome } from "@/features/timeline/talkInsets";
import { EditRequestContext, useEditRequestChannel } from "@/features/timeline/editRequest";
import { lastEditableMessage } from "@momo/core/features/timeline/model";
import { useTypingReceive } from "@/features/chat/useTyping";
import {
  makeStressRoster,
  makeSyntheticMessages,
} from "@momo/core/features/timeline/stress";
import { Composer } from "@/features/chat/Composer";
import { canCreateChannelNow } from "@momo/core/features/channels/model";
import {
  huddleControlShown,
  huddleNamesTarget,
} from "@momo/core/features/huddles/huddleModel";
import { threadsAreFollowable } from "@momo/core/features/timeline/threadFollow";
import { useSurfaceProvidedWhileOpen } from "@/features/capabilities/useSurfaceProvided";
import { useOpenCreateChannel } from "@/features/channels/useCreateChannel";
import { useOpenAddChannelMember } from "@/features/channels/useAddChannelMember";
import { ChannelMemberPanel } from "@/features/channels/ChannelMemberPanel";
import type { ChannelMemberListStatus } from "@/features/channels/ChannelContextControls";
import { ArchivedChannelFoot } from "@/features/channels/ArchivedChannel";
import { IconButton } from "@/design/ui/icon-button";
import {
  CHANNEL_HEADER_GROUP_CLASS,
  channelHeaderControlClass,
} from "@/features/chat/channelHeaderControl";
import {
  HuddleHeaderBanner,
  HuddleHeaderControl,
  HuddleHeaderNames,
  HuddleHeaderState,
} from "@/features/huddles/HuddleHeaderControl";
import type { HuddleController } from "@/features/huddles/useHuddle";
import {
  EmptyInvite,
  InlineBanner,
  Skeleton,
} from "@/features/common/States";
import { LoadFailureBox } from "@/features/common/LoadFailureBox";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { causeOfFailure } from "@momo/core/features/connection/failure";
import { deviceOnlineNow } from "@/lib/deviceOnline";
import { AgentCard, ArtifactCard, AttachmentList, UnfurlCards, StartCards, MissedSummary, useHoldForRowCards } from "@/features/timeline/lazyRowCards";
import { warmOn } from "@/lib/lazyPart";
import { useOffline } from "@/features/common/useOffline";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { FirstMentionOnboarding } from "@/features/hostedAgents/FirstMentionOnboarding";
import { useOpenMemberProfile } from "@/features/directory/memberProfileContext";
import { openAiConnectReentry } from "@/features/welcome/aiConnectReentry";
import { countActiveAgents } from "@/features/welcome/welcomeKickoff";
import { useWelcomeKickoff } from "@/features/welcome/useWelcomeKickoff";
import { WelcomeKickoffStage } from "@/features/welcome/WelcomeKickoffStage";
import { shouldMountStartCards } from "@/features/welcome/startCardsModel";
import { myPersonalAgent } from "@/features/work/personalAgentCalling";
import { AI_CONNECT_HUB_PATH, type AiConnectLine } from "@momo/core/features/commands/registry";
import { canReadAgentPrivateSettings } from "@momo/core/features/agents/hubModel";
import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { AiConnectCard, CommandSuggestion, useHoldForSuggestions } from "./lazyCards";
import { ExternalConnectSuggestion } from "./ExternalConnectCard";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import {
  memoryEligibleRoom,
  wantsMissedSummary,
} from "@momo/core/features/memory/presentation";
import { AppRunsNotice } from "@/features/appRuns/AppRunsNotice";
import { CommandSuggestSlot, ExternalConnectSlot } from "@/features/timeline/commandSuggestSlot";
import { registerLocalCardHost } from "./localCards";

// =============================================================================
// Channel surface (R-1 §3): header, offline banner, timeline, composer, thread
// panel. The realtime rail and the sidebar live in the shell above, so moving
// between channels never drops the connection.
// =============================================================================

// A missing/deleted root must not turn one click into an unbounded walk through
// channel history. Twenty-five full pages still cover 5,000 messages; after
// that the existing not-found result is the honest answer this client has.
const WORK_THREAD_ROOT_PAGE_LIMIT = 25;
const NO_MESSAGES: Message[] = [];
/** 대화에 마우스나 초점이 오면 스레드 판과 그 안에서 만날 수 있는 카드를 받아 둔다(#8029). */
const WARM_TALK = warmOn(ThreadPanel, AgentCard, ArtifactCard, AttachmentList, UnfurlCards);

// 서랍이 채널 표면 **옆 열**에서 표면 **위 오버레이**로 바뀌는 문턱 (#1421). 이
// 값은 tokens.css의 `work-pane`/`thread-pane`가 절대 배치로 넘어가는 폭과 **같아야**
// 한다 — 스타일시트가 덮개로 만든 폭과 스크립트가 탭 순서에서 빼는(`inert`) 폭이
// 어긋나면 화면에 없는 컨트롤로 Tab이 걸어 들어간다. 한 곳에만 적어 다음 사람이
// 한쪽만 옮기지 못하게 한다 (#1421 N1).
const DRAWER_OVERLAY_QUERY = "(width < 900px)";

/**
 * Offer "멤버 추가하기" on this channel?
 *
 * Same admin/owner predicate as channel create (`canCreateChannelNow`). While
 * the roster is in flight the answer is silence: a card that appears and then
 * vanishes is worse than one that arrives a beat late (R2 M5).
 */
export function canAddChannelMemberNow(
  rosterSettled: boolean,
  role: MembershipRole | undefined,
  kind: Channel["kind"] | undefined | null
): boolean {
  if (kind == null || kind === "dm") return false;
  return canCreateChannelNow(rosterSettled, role);
}

/** 채널 목록이 오기 전 머리 아이콘 단추(34px, 넓은 창 40px)의 자리를 미리 잡는다(#5913). 빈 자리라 유리는 입히지 않는다. */
function HeaderIconSlot({ testId }: { testId: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      className="head-slot flex size-icon-button shrink-0 items-center justify-center rounded-md border border-transparent"
    />
  );
}

/** 채널 목록이 오기 전 그릇 안 아이콘 단추(32px · size-control)의 자리를 미리 잡는다(#6644 · #6680). */
function HeaderGroupIconSlot({ testId }: { testId: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      className="flex size-control shrink-0 items-center justify-center rounded-md"
    />
  );
}

/** 채널 목록이 오기 전 그릇 안 멤버 수 단추(넓은 머리 세 자리 예약 · 좁은 머리 32px 아이콘만)의 폭을 미리 잡는다(#5913 · #6644 · #6680). */
function HeaderMemberCountSlot() {
  return (
    <span
      aria-hidden="true"
      data-testid="channel-member-count-slot"
      className="flex h-control channel-head-count-button shrink-0 items-center justify-center gap-1 rounded-md px-2 text-meta"
    >
      <span className="size-4 shrink-0" />
      <span className="invisible" data-numeric>
        0
      </span>
    </span>
  );
}

/** 둘만의 DM 인가(참여자 둘 · 나 포함 · 그룹·에이전트가 앉은 키가 아님). 상대가 사람인지는 묻지 않는다 - 명부 없이 정해지는 모양이다. */
function isOneToOneDm(channel: { memberIds?: string[]; dmKey?: string; isGroup?: boolean }, selfMemberId: string): boolean {
  const ids = channel.memberIds ?? [];
  const key = channel.dmKey ?? "";
  return (
    ids.length === 2 &&
    ids.some((id) => uuidEq(id, selfMemberId)) &&
    !(channel.isGroup ?? (key.startsWith("group:") || key.startsWith("admitted:")))
  );
}

/** `archivedChannel` 은 주소가 연 채널이 보관된 것일 때 길(`ChannelRoute`)이 찾아 준 그 채널이다(#8100). 채널 목록에는 없다. */
export function ChatShell({ archivedChannel }: { archivedChannel?: Channel } = {}) {
  const formatMessage = useFormatMessage();
  const { session, workspaceId, realtime, connStatus } = useSession();
  const isOffline = useOffline();
  const params = useParams();
  const navigate = useNavigate();
  const openAgentProfile = useContext(OpenAgentProfileContext);
  const openMemberProfile = useOpenMemberProfile();

  // ── 1k-scroll gate: ?stress=N renders synthetic rows, no network ───────────
  const stressCount = useMemo(() => {
    const n = Number(new URLSearchParams(location.search).get("stress"));
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }, []);
  const stressMessages = useMemo(
    () => (stressCount > 0 ? makeSyntheticMessages(stressCount) : []),
    [stressCount]
  );

  const channelsQuery = useChannels(workspaceId);
  const directoryQuery = useDirectory(workspaceId);
  const readStates = useReadStates(workspaceId);
  const invalidateReadStates = useInvalidateReadStates(workspaceId);

  // The stress path never hits /roster, so it carries its own members: without
  // them every row would render a uuid stub and the dense capture would review
  // a surface nobody ships.
  const stressDirectory = useMemo(
    () => makeDirectory(stressCount > 0 ? makeStressRoster() : []),
    [stressCount]
  );
  const directory =
    stressCount > 0 ? stressDirectory : directoryQuery.directory;

  // The index route lands on the first channel the server actually returned.
  // Nothing is hardcoded: a workspace with no channels renders the empty state
  // instead of pointing at an id that may not exist here.
  //
  // 닫은 DM(#3963)·나간 상대의 DM(#4252)·판정이 미뤄진 DM 은 이 폴백의 후보가 아니다. 사이드바가 **같은 훅**(`useDmVisibility`, 코어
  // `dmVisibility` 한 함수)으로 열린 대화를 정하므로, 채널이 없는 멤버의 첫 DM 을 닫으면 본문도 다음 DM(없으면 빈 상태)으로 간다. 둘이
  // 다르면 사이드바는 숨기는데 본문은 열어 숨긴 대화가 「열려 있음」으로 되살아난다(design-review #3963 R1 H1).
  const rosterReady = rosterLoaded(directoryQuery);
  const dmVisibility = useDmVisibility({
    workspaceId,
    dms: channelsQuery.groups.dms,
    directory,
    selfMemberId: session.member.id,
    rosterReady,
    readStates,
    // 별표·섹션 배치(코어 4번)는 읽지 않는다: 이 훅은 읽기 전용이고 배치는 사이드바가 든 쿼리다. 별표한 DM 은 웹이 만들 수 없고(별표 문은
    // 비-DM 뿐) 다른 클라이언트가 적은 배치에서만 생긴다. 모르면 별표가 아닌 것이라 이 폴백이 그 DM 을 건너뛸 수 있을 뿐, 숨은 대화를
    // 여는 쪽으로는 틀리지 않는다.
    prefs: undefined,
  });
  const indexFallbackId = indexFallbackChannelId({
    channels: channelsQuery.groups.channels,
    dms: channelsQuery.groups.dms,
    shown: (id) => dmVisibility.verdictOf(id).state === "shown",
  });
  const rawChannelId = params.channelId ?? indexFallbackId ?? null;

  const channel = useMemo(
    () =>
      rawChannelId === null
        ? null
        : [...channelsQuery.groups.channels, ...channelsQuery.groups.dms, ...(archivedChannel ? [archivedChannel] : [])].find(
            (c) => uuidEq(c.id, rawChannelId)
          ) ?? null,
    [channelsQuery.groups, archivedChannel, rawChannelId]
  );
  // 보관된 채널은 읽기만 한다(ADR-0229 R22, #8100). 서버도 새 글 · 답글 · 반응 · 고치기를 409로 거절한다.
  const archived = channel?.archivedAtMs !== undefined;
  const listedChannelId = useMemo(
    () =>
      rawChannelId === null
        ? null
        : (channelsQuery.data?.find((c) => uuidEq(c.id, rawChannelId))?.id ?? null),
    [channelsQuery.data, rawChannelId]
  );
  // 주소 없이 스스로 연 채널(`/`)과 주소로 연 채널(`/c/:channelId`, 대소문자 차이 포함)이 같은 상태 열쇠를 쓴다(#6377).
  const channelId =
    channel?.id ??
    listedChannelId ??
    (rawChannelId === null ? null : idKey(rawChannelId));
  // Two labels, one rule (channelLabelParts): the header renders the name and
  // the disambiguating handle as separate spans, and everything that can only
  // take a string (the composer placeholder, its sr-only label) gets them
  // joined. A DM in this workspace can be one of two 김인턴.
  const labelOptions = {
    rosterReady,
    selfName: session.member.displayName,
  };
  const labelParts = channel
    ? channelLabelParts(formatMessage, channel, directory, session.member.id, labelOptions)
    : null;
  const label = labelParts
    ? labelSpoken(formatMessage, labelParts, directory)
    : formatMessage("chat.shell.channelFallback");
  // 말을 거는 이름: 입력칸 · 대화의 소개. 함께 있는 에이전트는 여기에 섞이지 않는다(#8126).
  // 여럿의 「N명」도 이름이 아니다: 「배송 준비 · 3명에 보내기」가 되지 않게 이름만 부른다.
  const calledName = labelParts ? labelParts.group?.names ?? labelName(labelParts) : label;
  // 상대가 **진짜 하나**인 대화의 그 하나. 프로필 · 설정 · 나가기 · 기억의 자격이 이것을 읽는다. 에이전트가 함께 있으면 없다.
  const peer = channel ? dmPeer(channel, directory, session.member.id) : null;
  // 머리의 얼굴 · 점 · 한 마디의 주인(#8126). 나 혼자인 대화에서는 나, 에이전트가 함께 있는 대화에서는 그 사람이라 `peer`와 갈린다.
  const headFace = channel ? dmFace(channel, directory, session.member.id) : null;
  // 이름 단추는 프로필을 열고 에이전트 단추는 별도의 판을 연다.
  const panelAgents = labelParts?.agents ?? [];
  // ⋮ 메뉴의 「에이전트 추가」가 서는 대화인가. 허락할 사람이 있고 부를 에이전트가 있는 대화만이고, 폰의 ＋와 같은 판정이다.
  const canAddAgent = useMemo(
    () => channel !== null && canAddDmAgent(dmAgentPicks(channel, directory, session.member.id)),
    [channel, directory, session.member.id]
  );
  const agentsDoorRef = useRef<DmAgentsDoor | null>(null);
  const channelCanAdd = useMemo(
    () => channel?.kind !== "dm" && canAddChannelAgent(channelAgents(channel, directory, session.member.id)),
    [channel, directory, session.member.id]
  );
  // 상대가 내 개인 에이전트인가(#8124). 목록은 말하지 않고, 연 대화의 소개와 설정 문이 읽는다.
  const peerOnlyMine = peer !== null && myPersonalAgent(peer, session.member.id) !== null;
  // 머리 ⋮ 의 「에이전트 설정 열기」. 내 개인 에이전트는 내 도구 화면, 그 밖에는 그 에이전트의 설정 창이다.
  // 남의 개인 에이전트처럼 볼 수 없는 설정이면 문이 없다(프로필 창과 같은 판정).
  const openAgentSettings =
    peer?.kind !== "agent"
      ? undefined
      : peerOnlyMine
        ? () => navigate(AI_CONNECT_HUB_PATH)
        : openAgentProfile !== null &&
            canReadAgentPrivateSettings(
              {
                id: session.member.id,
                kind: session.member.kind,
                role: memberFor(directory, session.member.id)?.role,
              },
              peer
            )
          ? () => openAgentProfile(peer.id)
          : undefined;
  // 셋 이상 DM의 참여자 사실(ADR-0217). `peer`가 null인 까닭이 「그룹」이라는 것을 소개 문구에 알린다.
  const dmGroup = channel ? dmGroupFacts(channel, directory) : null;
  // goal B13 (QA H7): 이 채널이 멘션 없이도 답하는 방인가. `peer`와 따로 묻는다
  // — `peer`는 "상대가 누구냐"이고 이쪽은 "서버가 자동으로 부르느냐"라서, 그룹
  // DM이나 사람끼리의 DM에서 둘의 답이 갈린다.
  const dmAgent = channel
    ? dmAutoReplyAgent(channel, directory, session.member.id)
    : null;
  // 답하지 않을 때의 까닭은 입력칸이 말한다. 빈 대화는 그때 첫 일을 권하지 않는다.
  const peerSilent = useDmDeliveryHint({ workspaceId, channelId: channelId ?? "", directory, dmAgent }) !== null;
  // 에이전트의 답이 대화에 바로 서는 곳인가(#8097). 목록과 입력칸 위 줄이 같은 값을 읽는다: 갈리면 부른 글 아래도 입력칸 위도 말하지 않는 일이 생긴다.
  const answersInTalk = dmAnswersInTalk(channel, directory);

  // 읽기 하한(ADR-0177 증보 2026-11-14 D18·D22, #5825): 하한 아래 seq 의 실시간 발행물은 그리지 않는다. 하한은 읽음 투영에서 이벤트가 온
  // 순간 읽는다.
  const readRowsRef = useRef(readStates.byChannel);
  readRowsRef.current = readStates.byChannel;
  const historyFloorOf = useCallback(
    (forChannel: string) => higherHistoryFloor(readRowsRef.current?.get(idKey(forChannel))?.historyFromSeq, null),
    []
  );
  // 에이전트와 단둘인 1:1이면 그 에이전트. 답이 서면 부른 글의 👀를 함께 뗀다(#8126).
  const oneToOneAgentOf = (forChannel: string) =>
    channel && peer?.kind === "agent" && idKey(channel.id) === idKey(forChannel) ? peer.id : null;
  const timeline = useTimeline(
    realtime,
    workspaceId,
    stressCount > 0 ? null : channelId,
    session.member.id,
    { historyFloorOf, oneToOneAgentOf }
  );
  // 이 1:1에서 새 말을 할 수 있는가(ADR-0241 D6). 입력칸 둘 · 글의 메뉴 · 허들이 함께 읽는다.
  const door = useRoomDoorState(stressCount > 0 ? null : channel, directory, timeline.state.newestSeq);
  const personalCall = usePersonalCall({
    workspaceId,
    channelId: stressCount > 0 ? null : channelId,
    channelKind: channel?.kind,
    members: directory.members,
    selfId: session.member.id,
    dmAgent,
  });
  const messages = stressCount > 0 ? stressMessages : timeline.state.messages;
  const newest = messages.at(-1);
  useFreshCalls(stressCount > 0 ? null : channelId, newest && !uuidEq(newest.authorMemberId, session.member.id) ? newest.id : undefined);
  // 첫 대화의 시작 카드 묶음(#6840, ADR-0193 D26): 첫 대화 채널에서만, 글 목록 위. 킥오프 띠와
  // 함께 설 수 있다(차례: 카드 묶음 → 글 → 띠 → 입력창). 「폰에서도」 카드도 이 묶음 안에 선다.
  const startCardsMounted =
    stressCount === 0 && channelId !== null && shouldMountStartCards(channel);
  // 글이 다 와도 함께 서는 카드의 묶음을 4초까지 기다린다(#8029). 그동안 대화는 받는 중의 뼈대다.
  const suggestionsHeld = useHoldForSuggestions(messages, timeline.status === "ready");
  const rowsHeld = useHoldForRowCards(messages, timeline.status === "ready" && stressCount === 0, directory, timeline.unfurls, startCardsMounted);
  const cardsHeld = suggestionsHeld || rowsHeld;
  const membershipQueryClient = useQueryClient();
  const membershipRevision = dmMembershipRevision(messages);
  const dmRoomChannelId = channel?.kind === "dm" ? channel.id : undefined;
  useEffect(() => {
    if (membershipRevision === "") return;
    const owner = Symbol("chat-membership-revision");
    scheduleWorkspaceChannelsRefresh(membershipQueryClient, workspaceId, owner, {
      includeRoster: true,
      seatChannelId: dmRoomChannelId,
    });
    return () => cancelWorkspaceChannelsRefresh(membershipQueryClient, workspaceId, owner);
  }, [membershipRevision, membershipQueryClient, workspaceId, dmRoomChannelId]);

  const welcome = useWelcomeKickoff({
    workspaceId,
    memberId: session.member.id,
    channelKind: channel?.kind,
    channelName: channel?.name,
    channelId: stressCount > 0 ? null : channelId,
    timelineStatus:
      timeline.status === "error"
        ? "error"
        : timeline.status === "loading"
          ? "loading"
          : "ready",
    directoryStatus:
      stressCount > 0
        ? "success"
        : directoryQuery.status === "error"
          ? "error"
          : directoryQuery.status === "success"
            ? "success"
            : "pending",
    messages,
    directory,
    realtime: stressCount > 0 ? null : realtime,
  });
  const welcomeBandPhase =
    stressCount === 0 && channelId !== null && welcome.phase !== "hidden"
      ? welcome.phase
      : null;

  // 「작성 중」 수신 (ADR-0149). **보이는 채널만** 구독한다 - 그것이 이 레일의 유일한
  // 폭 제어다. 스트레스 픽스처에는 서버가 없으므로 걸지 않는다.
  useTypingReceive(
    stressCount > 0 ? null : realtime,
    workspaceId,
    stressCount > 0 ? null : channelId
  );

  // 「보고 있음」 존재 신호 (ADR-0204 증보 3, #4063): 이 채널이 앞에 있는 동안만.
  useChannelViewingBeat(workspaceId, channelId, stressCount === 0);

  // Unread boundary is the row as it stood when the channel was OPENED
  // (cursor AND mark). Advancing the cursor, or the open's own
  // explicit_open clearing the server mark, must not erase the divider
  // under the reader for this visit (P7, #1934 B-1).
  const [openedWith, setOpenedWith] = useState<OpenedReadSnapshot | null>(
    null
  );
  const [frozenFor, setFrozenFor] = useState<string | null>(null);
  const markedRef = useRef<string | null>(null);
  const advertisedChannelRef = useRef<string | null>(null);

  if (
    channelId !== null &&
    (frozenFor === null || !uuidEq(frozenFor, channelId))
  ) {
    setFrozenFor(channelId);
    setOpenedWith(
      freezeOpenedRead(channelId, unreadFor(readStates.byChannel, channelId))
    );
  }

  useEffect(() => {
    if (channelId === null) return;
    const read = unreadFor(readStates.byChannel, channelId);
    const source = consumeVisitMarkRolledBack(channelId)
      ? "rollback"
      : "open_advertisement";
    setOpenedWith((current) => {
      if (!current || !uuidEq(current.channelId, channelId)) return current;
      if (
        current.lastReadSeq === null &&
        read &&
        advertisedChannelRef.current !== channelId
      ) {
        return freezeOpenedRead(channelId, read);
      }
      return foldInVisitMark(current, read, source);
    });
  }, [channelId, readStates.byChannel]);

  const timelineUnread = useMemo(() => {
    if (
      !openedWith ||
      (channelId !== null && !uuidEq(openedWith.channelId, channelId))
    ) {
      return { lastReadSeq: null as number | null, unreadCount: 0 };
    }
    return timelineUnreadFromOpened(openedWith);
  }, [openedWith, channelId]);

  // Advance the server read cursor once history is on screen (P7: the server
  // owns unread, so the client reports a position instead of counting).
  //
  // ADR-0178 D6: the first PUT after the open channel id changes is
  // `explicit_open` (clears a mark). Later PUTs while that channel stays
  // open are background (arrival / coalesced flush) and omit `read_intent`.
  //
  // goal B8 H10: the failure branch used to keep `markedRef` pointing at the
  // seq whose PUT had just failed, so this effect refused to try that seq
  // again. One dropped request and the channel you are reading kept its unread
  // badge until a LATER message happened to arrive. Clearing the mark on
  // failure is what makes the retry the comment already promised real: the next
  // run of this effect (a new message, a remount, a channel round trip) sends
  // it again.
  //
  // #5660 H1: only while someone is looking at this conversation (window in front and document visible — the same
  // `documentForeground` judgment as the thread panel's read signal). The webview now stays alive behind the window, so a
  // mention or DM arriving in the conversation left open would otherwise be marked read at once: no menu-bar dot, and the
  // phone's unread cleared too. Coming back to the front runs this effect again and advances once then.
  const newestSeq = timeline.state.newestSeq;
  const viewingChannel = useDocumentForeground(stressCount === 0 && channelId !== null);
  useEffect(() => {
    if (stressCount > 0 || newestSeq === null || channelId === null) return;
    if (readStates.isPending) return;
    if (!viewingChannel) return;
    if (!openedWith || !uuidEq(openedWith.channelId, channelId)) return;
    const key = `${channelId}:${newestSeq}`;
    if (markedRef.current === key) return;
    markedRef.current = key;
    const reason = channelReadAdvertisementReason(
      advertisedChannelRef.current,
      channelId
    );
    advertiseReadState(workspaceId, channelId, newestSeq, reason)
      .then(() => {
        advertisedChannelRef.current = nextAdvertisedChannelId(
          advertisedChannelRef.current,
          channelId,
          true
        );
        invalidateReadStates();
      })
      .catch(() => {
        advertisedChannelRef.current = nextAdvertisedChannelId(
          advertisedChannelRef.current,
          channelId,
          false
        );
        if (markedRef.current === key) markedRef.current = null;
      });
  }, [
    workspaceId,
    channelId,
    newestSeq,
    stressCount,
    invalidateReadStates,
    openedWith,
    readStates.isPending,
    viewingChannel,
  ]);

  const [thread, setThread] = useState<Message | null>(null);
  useEffect(() => setThread(null), [channelId]);
  // 열린 스레드의 루트는 **채널 타임라인의 그 줄**을 따른다(#5191). `thread` 는 연 순간의 사본이라, 패널 안에서 루트를 고쳐도
  // 패널의 루트 줄은 옛 글 그대로였다. 타임라인에 그 줄이 없으면(알림·검색으로 연 스레드) 사본이 그대로 쓰인다.
  const threadRoot = useMemo(
    () =>
      thread === null
        ? null
        : (timeline.state.messages.find((message) => uuidEq(message.id, thread.id)) ?? thread),
    [thread, timeline.state.messages]
  );
  // 열린 스레드를 **보고 있는가**(패널이 떠 있고 창이 앞이다): 채널 목록의 그 루트 요약 줄은 남의 새 답글에도 안 읽은 수를 0으로
  // 읽는다. 패널이 읽음 신호를 보내는 조건(`ThreadPanel`)과 같은 창 앞 판정이다(#5032). 작업 패널이 덮으면 스레드 패널이 없다.
  // 스레드가 열려 있을 때만 구독한다. 이 컴포넌트는 대화가 열려 있는 동안 위의 읽음 판정(`viewingChannel`, #5660)으로 이미 창 앞뒤
  // 전환마다 한 번 다시 그려진다.
  const windowForeground = useDocumentForeground(thread !== null);

  // ── 걸어 둔 인용 (ADR-0148) ────────────────────────────────────────────────
  //
  // `thread`와 같은 자리에 산다. 둘 다 「이 표면이 지금 무엇을 가리키고 있나」이고,
  // 둘 다 채널을 옮기면 뜻을 잃는다. 컴포저 안에 두지 않는 이유는 컴포저가
  // 마운트/언마운트되기 때문이다 — 스레드를 열었다 닫는 사이에 걸어 둔 인용이
  // 사라지면, 사람은 자기가 무엇을 눌렀는지 의심하게 된다.
  const [quote, setQuote] = useState<QuoteDraft | null>(null);
  useEffect(() => setQuote(null), [channelId]);

  // 작업 세션 패널 (AX-3 / MOMO-618). One secondary pane at a time: a thread and
  // a work session are both "the thing you stepped aside to read", and stacking
  // two 320px panes on a 1280px window leaves the channel narrower than either.
  //
  // What the panel is SHOWING lives here rather than inside it, because closing
  // it unmounts it: held locally, the chosen range and the session being read
  // were thrown away on every close, and reopening dropped an all-workspace
  // view back to the current channel (frequently an empty list).
  //
  // TC-1 (#1758) 역할 구분 (헤더 ≠ WorkPanel):
  //   * 헤더 SquareTerminal 은 하단 터미널 도크만 연다 (`open-terminal-dock`).
  //     채널 컨텍스트의 관전 진입은 도크가 승계한다.
  //   * 우측 WorkPanel 은 목록·인수·화면 관전/조작·원장이다. 헤더로 열지 않는다.
  //     도달 경로: 타임라인 세션 카드 (`openWorkSession`) · `?work=` ·
  //     사이드바 「작업 콘솔」(`/work`) 의 `open-work-panel` → `?work-panel=1`.
  //   * 도크와 WorkPanel 은 XOR — 같은 세션의 ObserverTerminal 이중 마운트 금지.
  //     도크는 채팅 열 안, 컴포저 위에 앉고 컴포저를 덮지 않는다.
  //   * #2753: 도크는 사이드바 「작업 콘솔」·설정 「코드 실행 호스트」와 같은
  //     #2166 판정(`isSurfaceProvided("work")`) 뒤에 선다. 관전할 바이트를
  //     내보내는 호스트가 없는 서버(셀프호스트 기본)에서 헤더 버튼만 살아
  //     있으면 막다른 길이다. 로컬 워크벤치(M1, agent-workspace-2.0 §3.10)가
  //     들어오면 이 진입점은 그 로컬 터미널 진입점으로 대체된다.
  //   * #2774: 데스크탑 셸에서는 이 버튼이 로컬 터미널 도크(⌃`)를 연다. 관전
  //     도크의 헤더 진입점은 거기서 로컬 도크로 대체된다(관전은 작업 패널에
  //     남는다). 브라우저에는 로컬 PTY가 없으므로 지금까지대로 관전 도크다.
  const localTerminal = isDesktop();
  const localDock = useDockState();
  //   * #2780: 그 판정은 정적 표가 아니라 「이 워크스페이스에 온라인 호스트가
  //     있는가」다(useSurfaceProvided). 데스크탑 로컬 도크는 이 판정 밖이다.
  //   * #2893: 열어 둔 관전 도크는 호스트가 잠깐 오프라인이 돼도 유예 동안 남고,
  //     그 동안 버튼도 남는다(닫을 손잡이). 닫혀 있으면 유예 없이 바로 접힌다.
  const [workOpen, setWorkOpen] = useState(false);
  const [dockOpen, setDockOpen] = useState(false);
  const workProvided = useSurfaceProvidedWhileOpen("work", dockOpen && !localTerminal);
  const terminalDockProvided = !localTerminal && workProvided;
  const terminalButtonShown = localTerminal || terminalDockProvided;
  const terminalPressed = localTerminal ? localDock.open : dockOpen;
  const headerMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => setDockOpen(false), [channelId]);
  const [workScope, setWorkScope] = useState<WorkScope>("channel");
  const [workSessionId, setWorkSessionId] = useState<string | null>(null);
  const [openingWorkThreadId, setOpeningWorkThreadId] = useState<string | null>(
    null
  );
  const [workThreadOpenError, setWorkThreadOpenError] = useState<string | null>(
    null
  );
  const [pendingWorkThread, setPendingWorkThread] = useState<{
    channelId: string;
    root: Message;
  } | null>(null);
  const workThreadRequestRef = useRef(0);

  /**
   * 직접 조작 동선을 달고 온 딥링크인가 (LIVE-5b).
   *
   * 세션 id 와 함께 들고 다니는 이유는 이것이 **그 세션에 대한** 의도이기
   * 때문이다. 사람이 패널 안에서 다른 세션으로 옮겨 가면 이 의도는 따라가지
   * 않아야 하고, 세션 id 옆에 붙어 있으면 그 규칙을 따로 적을 필요가 없다.
   */
  const [workControlIntent, setWorkControlIntent] = useState<string | null>(
    null
  );

  const openWorkSession = useCallback<OpenWorkSession>(
    (sessionId, intent) => {
      setThread(null);
      setDockOpen(false);
      setWorkScope("channel");
      setWorkSessionId(sessionId);
      setWorkControlIntent(intent?.control === true ? sessionId : null);
      setWorkOpen(true);
    },
    []
  );

  const closeDock = useCallback(() => {
    setDockOpen(false);
    // overlayHeld lesson: the opener lives outside the dock (⋮ 메뉴, #6680). Restore
    // after unmount so Escape/닫기 does not dump focus onto the document body.
    requestAnimationFrame(() => headerMenuTriggerRef.current?.focus());
  }, []);

  // A scope chip means "show me that list". The panel keeps its selected
  // session across close/reopen (returning to where you were), so while a
  // detail is open the chips would otherwise change state with no visible
  // effect — a live-looking control that does nothing. Clearing the selection
  // makes the chip's promise and the screen agree.
  const changeWorkScope = useCallback((scope: WorkScope) => {
    setWorkSessionId(null);
    setWorkControlIntent(null);
    setWorkScope(scope);
  }, []);

  const openWorkSessionThread = useCallback(
    async (workSession: WorkSession) => {
      const request = workThreadRequestRef.current + 1;
      workThreadRequestRef.current = request;
      setOpeningWorkThreadId(workSession.id);
      setWorkThreadOpenError(null);

      try {
        let before: number | undefined;
        let root: Message | undefined;
        for (
          let pageIndex = 0;
          pageIndex < WORK_THREAD_ROOT_PAGE_LIMIT;
          pageIndex += 1
        ) {
          const page = await fetchMessages(
            workspaceId,
            workSession.channelId,
            before === undefined ? { limit: 200 } : { before, limit: 200 }
          );
          root = page.messages.find((message) =>
            uuidEq(message.id, workSession.rootMessageId)
          );
          if (
            root ||
            page.nextBefore === undefined ||
            page.nextBefore === before ||
            page.messages.length === 0 ||
            workThreadRequestRef.current !== request
          ) {
            break;
          }
          before = page.nextBefore;
        }
        if (workThreadRequestRef.current !== request) return;
        if (!root) {
          setWorkThreadOpenError(formatMessage("chat.shell.threadRootMissing"));
          return;
        }
        setPendingWorkThread({ channelId: workSession.channelId, root });
        if (!uuidEq(channelId ?? undefined, workSession.channelId)) {
          navigate(`/c/${workSession.channelId}`);
        }
      } catch {
        if (workThreadRequestRef.current === request) {
          setWorkThreadOpenError(formatMessage("chat.shell.threadLoadFailed"));
        }
      } finally {
        if (workThreadRequestRef.current === request) {
          setOpeningWorkThreadId(null);
        }
      }
    },
    [workspaceId, channelId, navigate, formatMessage]
  );

  useEffect(() => {
    if (
      pendingWorkThread === null ||
      !uuidEq(channelId ?? undefined, pendingWorkThread.channelId)
    ) {
      return;
    }
    setThread(pendingWorkThread.root);
    setPendingWorkThread(null);
    setWorkOpen(false);
  }, [channelId, pendingWorkThread]);

  // 걸어 둔 원본이 지워졌다. 인용은 서버가 받아 주지만(같은 채널이면 tombstone도
  // 유효한 대상이다) 그렇게 보낸 글은 태어날 때부터 「삭제된 메시지」를 가리킨다.
  // 조용히 떼는 것이 맞다: 걸어 둔 사람은 그 삭제를 이미 화면에서 봤다.
  useEffect(() => {
    if (quote === null) return;
    const lookup = (messageId: string) =>
      messages.find((message) => uuidEq(message.id, messageId));
    if (!quoteDraftStillValid(quote, lookup)) setQuote(null);
  }, [quote, messages]);

  // 거절된 글의 연필(#6852 W-7): 글 · 인용 · 첨부를 입력창으로 돌리고 줄을 지운다. 입력창에 쓰던 것(글 · 첨부 · 인용)이 있으면 덮지 않는다 -
  // 연필은 그동안 흐리게 막히고(`pencilBlocked`), 지우기는 그대로 눌린다. 돌려놓는 일이 다 받아들여진 **뒤에만** 줄을 지운다.
  // 글은 「찼나」 한 값만 구독한다 — 입력창이 글자마다 저장해도 이 화면은 빈 ↔ 찬이 바뀔 때만 다시 그린다.
  const composerDraftFilled = useDraftFilled(workspaceId, channelId);
  const composerTray = useAttachmentSurface(channelId === null ? "" : surfaceKey(workspaceId, channelId));
  const composerOccupied =
    channelId !== null && (composerDraftFilled || composerTray.drafts.length > 0 || quote !== null);
  const onPencilPending = useCallback(
    (clientMsgId: string) => {
      const row = timeline.pending.find((one) => one.clientMsgId === clientMsgId);
      if (row === undefined) return;
      const returned = returnRejectedToComposer(row, {
        workspaceId,
        occupied: composerOccupied,
        findQuoted: (messageId) => messages.find((message) => uuidEq(message.id, messageId)),
        setQuote: (message) => setQuote(quoteDraftFor(formatMessage, message)),
        discard: timeline.discard,
      });
      if (!returned) return;
      const input = document.getElementById("composer-input");
      if (input instanceof HTMLTextAreaElement) input.focus();
    },
    [timeline, composerOccupied, workspaceId, messages, formatMessage]
  );

  // 보내다가 「새 말을 받지 않는다」는 답을 받은 글은 줄로 남지 않고 쓰던 글로 돌아온다: 잠긴 칸 위에 「보내지 못한 글」로 선다(D6).
  useEffect(() => {
    if (!door.locked || composerOccupied) return;
    const refused = timeline.pending.find((row) => timeline.sendEntries.get(row.clientMsgId)?.stage === "rejected");
    if (refused !== undefined) onPencilPending(refused.clientMsgId);
  }, [door.locked, composerOccupied, timeline.pending, timeline.sendEntries, onPencilPending]);

  const onQuoteMessage = useCallback((message: Message) => {
    setQuote(quoteDraftFor(formatMessage, message));
    // 인용을 건 사람의 다음 동작은 100% 글쓰기다. 캐럿을 옮겨 주지 않으면 칩이
    // 떴는데 손은 아직 타임라인에 있다.
    const input = document.getElementById("composer-input");
    if (input instanceof HTMLTextAreaElement) input.focus();
  }, [formatMessage]);

  // ── URL이 데리고 온 자리 (MOMO-679) ────────────────────────────────────────
  //
  // 세 파라미터가 같은 성질이다: 다른 표면이 이 채널 안의 한 지점을 가리키며
  // 보낸 것. `?seq=`와 `?msg=`는 v1부터 링크에 실려 다녔지만 아무도 읽지
  // 않았다 — 점프는 인박스·활동 행의 onClick이 직접 워처를 돌려서만 일어났고,
  // 그래서 그 주소를 복사해 새 탭에 붙여넣으면 채널만 열렸다(PR 918 R1 Low가
  // `?msg=`에서 지적하고 `?seq=`도 같은 성질이라고 적어둔 그것). #1195가 둘을
  // 한 곳에서 읽기 시작했다. 다만 읽자마자 채널 효과가 같은 커밋에서 앵커를
  // 비워, 붙여넣은 콜드 오픈은 여전히 채널만 열렸다(design-review #1764 R2-B1).
  // 앵커에 소속 채널을 함께 두면 그 소거가 「방을 옮겼을 때」만 일어나고,
  // 이 PR(#1755)에서 붙여넣기 착지가 비로소 돈다. onClick 경로는 그대로 둔다:
  // 같은 주소를 두 번 누르면 파라미터가 바뀌지 않아 이 효과는 다시 돌지 않는다.
  //
  // `?work=`는 작업 흐름 상세의 실행 이력이 쓰는 새 열쇠다. 작업 세션은 라우트가
  // 아니라 이 채널 표면 안의 패널이라, 링크가 채널과 세션을 함께 말한다.
  const [searchParams, setSearchParams] = useSearchParams();
  const anchorWork = searchParams.get("work");
  const anchorWorkPanel = searchParams.get("work-panel");
  const anchorMsg = searchParams.get("msg");
  const anchorThread = searchParams.get("thread");
  const anchorSeq = searchParams.get("seq");
  const anchorRenotify = searchParams.get("renotify") === "1";
  const anchorFirstMention = searchParams.get("firstMention");

  // `?control=1`은 `?work=`의 부사다 — 혼자서는 아무 데도 가리키지 않는다
  // (LIVE-5b). 도착지에서 확인 단계를 무장할 뿐 창을 열지 않으므로, 주소를
  // 복사해 붙여넣은 사람이 그 한 번으로 남의 에이전트를 멈추는 일은 없다.
  const anchorControl = searchParams.get("control");

  // 위저드 「채널 열고 테스트 멘션」이 싣는 힌트. 읽고 나면 지운다 — 주소에
  // 남으면 새로고침마다 초대 직후인 것처럼 다시 무장한다. 왕복 판정 자체는
  // 채널 메시지가 하므로, 힌트는 목록이 늦을 때의 뱃지/로딩용이다.
  // 채널에 키잉한다: A 채널에서 무장한 힌트가 B 채널 타임라인에 따라가면 안 된다.
  const [firstMentionHints, setFirstMentionHints] = useState<
    Record<string, string>
  >({});
  useEffect(() => {
    if (anchorFirstMention === null || anchorFirstMention.trim() === "") return;
    if (channelId === null) return;
    const hinted = anchorFirstMention.trim();
    setFirstMentionHints((current) => ({
      ...current,
      [channelId.toLowerCase()]: hinted,
    }));
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("firstMention");
        return next;
      },
      { replace: true }
    );
  }, [anchorFirstMention, channelId, setSearchParams]);

  useEffect(() => {
    if (anchorWork === null) return;
    openWorkSession(
      anchorWork,
      anchorControl === "1" ? { control: true } : undefined
    );
    // 읽고 나면 주소에서 지운다. 패널의 열림/닫힘은 이 컴포넌트의 상태이므로,
    // 파라미터가 남으면 사람이 패널을 닫은 뒤에도 주소는 열려 있다고 말한다.
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("work");
        next.delete("control");
        return next;
      },
      { replace: true }
    );
  }, [anchorControl, anchorWork, openWorkSession, setSearchParams]);

  // 작업 콘솔(`/work`) 이 채널 우측 WorkPanel 을 여는 주소.
  // 세션 id 없이 목록을 연다 — `?work=` 는 한 세션을 가리키고, 이 열쇠는
  // 「그 채널의 작업 세션 원장」이다. 헤더 터미널 아이콘은 도크이므로
  // 이 경로가 WorkPanel 의 제품 진입점이다 (#1758).
  useEffect(() => {
    if (anchorWorkPanel === null) return;
    setThread(null);
    setDockOpen(false);
    setWorkOpen(true);
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("work-panel");
        return next;
      },
      { replace: true }
    );
  }, [anchorWorkPanel, setSearchParams]);

  /**
   * 주소가 가리킨 자리를 **읽고 나면 지운다** (리뷰 B2, #1193).
   *
   * `?work=` 는 이미 그렇게 한다(바로 위). `?msg=`/`?seq=` 만 남아 있었고, 그
   * 결과 같은 「대화로」를 두 번 누르면 두 번째 주소가 첫 번째와 **글자 단위로
   * 같아** 아래 효과가 다시 돌지 않았다 — 서랍은 닫히고 아무 일도 일어나지
   * 않는다. 리뷰 실측: `1st press -> seq 4102` / `2nd press -> seq null`.
   *
   * 지우는 것은 「패널을 닫은 뒤에도 주소는 열려 있다고 말한다」와 같은 이유이기도
   * 하다: 착지한 뒤 아래로 읽어 내려가면 주소는 여전히 「여기를 보고 있다」고
   * 말한다.
   *
   * 그래서 파라미터를 **상태로 옮겨 받는다.** 효과 안에서 지우면 그 삭제가 같은
   * 효과를 다시 돌려 방금 건 워처를 자기 정리 함수로 취소한다. 토큰은 「같은 곳을
   * 두 번 가리켰다」를 두 번의 요청으로 만드는 자리이고, 폰의 `jumpTarget` 이
   * 같은 이유로 같은 값을 든다.
   */
  const [urlAnchor, setUrlAnchor] = useState<UrlAnchor | null>(null);
  const requestThreadMissing = useCallback(() => setAnchorMissed("unknown"), []);
  const openRequestThread = useCallback((root: Message) => { closeWorkPanel(); setWorkOpen(false); setThread(root); }, []);
  // 찾은 답이 스레드가 아니라 채널에 선 글이면 보통의 `?msg=` 착지다.
  const landInChannel = useCallback(
    (message: Message) => setUrlAnchor((previous) => takeUrlAnchor(previous, { channelId: message.channelId, msg: message.id, seq: String(message.seq) })),
    []
  );
  const requestThreadLanding = useRequestThreadLanding({ workspaceId, channelId, messages, onOpen: openRequestThread, onChannel: landInChannel, onMissing: requestThreadMissing });
  useEffect(() => {
    if (anchorThread !== null) return;
    if (anchorMsg === null && anchorSeq === null) return;
    if (channelId === null) return;
    setUrlAnchor((previous) =>
      takeUrlAnchor(previous, {
        channelId,
        msg: anchorMsg,
        seq: anchorSeq,
        renotify: anchorRenotify,
      })
    );
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("msg");
        next.delete("seq");
        next.delete("renotify");
        return next;
      },
      { replace: true }
    );
  }, [anchorMsg, anchorSeq, anchorRenotify, anchorThread, channelId, setSearchParams]);
  // 방을 옮기면 앞선 주소가 가리키던 자리는 이 화면의 사실이 아니다.
  // 무조건 비우면 콜드 마운트에서 방금 담은 자기 채널 앵커도 죽는다.
  useEffect(() => {
    setUrlAnchor((current) => urlAnchorForChannel(current, channelId));
  }, [channelId]);

  // 워처는 행이 실제로 마운트된 뒤에만 찾을 것이 있다. 가상 목록이라 첫 페이지가
  // 도착하기 전에는 DOM에 행이 하나도 없고, 워처의 3초 창은 그 사이에 지나간다. 카드를 기다리는 동안(`cardsHeld`)도 같다.
  const anchorReady = messages.length > 0 && !cardsHeld;

  /**
   * 목록에게 「이 줄을 존재하게 하라」고 시키는 손잡이 (리뷰 B1).
   *
   * 워처 혼자서는 **가상 창 밖의 행**을 영원히 기다린다. 그 행은 로드돼 있는데도
   * DOM 에 없기 때문이고, 그 침묵은 화면에서 「위로 올려 더 불러오세요」라는
   * 거짓 지시가 된다. 목록만 아는 것(무엇이 로드돼 있나)을 목록에게 묻고, 답이
   * 「없다」일 때만 그 문장을 말한다.
   */
  const timelineJump = useRef<TimelineJump | null>(null);
  // 이 대화에 들어온 까닭인 글(#8183). 목록이 첫 줄을 그리기 **전에** 알아야 바닥으로 갔다가 되돌아오지 않는다: 주소는 읽자마자 지우고 상태로
  // 옮기므로(위) 그 렌더에는 주소에서, 그 뒤에는 상태에서 읽는다.
  const entryMsg = anchorThread === null ? (anchorMsg ?? (anchorSeq === null ? urlAnchorForChannel(urlAnchor, channelId)?.msg : null) ?? null) : null;
  const entrySeq = anchorThread === null ? (anchorSeq ?? (anchorMsg === null ? urlAnchorForChannel(urlAnchor, channelId)?.seq : null) ?? null) : null;
  const entryAnchor = useMemo(() => {
    if (entryMsg !== null) return { messageId: entryMsg };
    const seq = entrySeq === null || entrySeq === "" ? Number.NaN : Number(entrySeq);
    return Number.isFinite(seq) ? { seq } : null;
  }, [entryMsg, entrySeq]);

  // 앵커를 끝내 못 찾았다 (goal B12 R1 High-3).
  //
  // 예전에는 이 실패가 아무 자국도 남기지 않았다. 인박스에서는 대개 맞는
  // 절충이었지만 검색에서는 가정이 뒤집힌다: 검색은 정의상 로드된 머리에 없는
  // 것을 찾아 주는 표면이라, 사용자는 방금 화면에서 읽은 문장을 누르고 전혀
  // 다른 메시지가 있는 채널 바닥에 도착한다. 표식도, 문장도, 재시도도 없이.
  //
  // 백필까지 가지 않고 **신호**로 갚는다. 다만 신호는 참이어야 하므로, 무슨 일이
  // 일어났는지 아는 만큼만 말한다.
  const [anchorMissed, setAnchorMissed] = useState<"older" | "unknown" | "renotify-missing" | null>(null);
  useClearRenotifyNoticesForChannel(channelId);

  // 주소가 가리키는 자리가 바뀌면 앞선 실패는 이 화면의 사실이 아니다.
  useEffect(() => {
    setAnchorMissed(null);
  }, [urlAnchor?.token, channelId]);

  /**
   * 인용 블록을 눌렀다 → 원본으로 점프 (ADR-0148 · goal B3 W1).
   *
   * **기존 앵커 기계 그대로**다. 새 메커니즘을 만들지 않는 이유는 이 자리가 이미
   * 인박스·활동·검색·작업흐름이 쓰는 그 자리이기 때문이고, 못 찾았을 때 할 말도
   * 이미 위에 있다(`anchorMissed`). 라우트를 건드리지 않는 이유는 인용 대상이 같은
   * 채널 안에 있어야 하기 때문이다(규칙 2) — `?msg=`로 우회하면 주소가 「여기를
   * 보고 있다」고 계속 말하는데 사람은 이미 다른 곳을 읽고 있게 된다.
   *
   * `seq`를 함께 받는 이유: 못 찾았을 때 「더 위쪽에 있어 아직 안 불러왔다」를
   * 추측이 아니라 사실로 말할 수 있다. 서버가 인용에 원본의 seq를 실어 준다
   * (`replyTo.seq`), 라이브 프레임으로 온 인용은 실어 주지 않으므로 null이 온다.
   */
  const quoteJumpRef = useRef<(() => void) | null>(null);
  const onJumpToMessage = useCallback(
    (messageId: string, seq: number | null) => {
      // 앞선 점프가 아직 행을 기다리고 있으면 접는다. 두 워처가 동시에 돌면 나중에
      // 만료되는 쪽이 이미 도착한 점프에 대해 「못 찾았다」를 띄운다.
      quoteJumpRef.current?.();
      setAnchorMissed(null);
      const missKind = (): "older" | "unknown" =>
        anchorMissKind(seq, oldestLoadedSeq(messages));
      // 목록에게 먼저 묻는다 (리뷰 B1). 「없다」면 기다릴 것이 없으므로 3초를
      // 흘려보내지 않고 그 자리에서 사실을 말한다.
      if (timelineJump.current?.bringIntoView({ messageId }) === false) {
        setAnchorMissed(missKind());
        return;
      }
      quoteJumpRef.current = watchForMessageId(messageId, {
        onExpire: () => setAnchorMissed(missKind()),
        tint: false,
      });
    },
    [messages]
  );
  useEffect(() => () => quoteJumpRef.current?.(), []);

  useEffect(() => {
    if (!anchorReady) return undefined;
    const live = urlAnchorForChannel(urlAnchor, channelId);
    if (live === null) return undefined;
    const { msg, seq: rawSeq, renotify: isRenotify } = live;

    /**
     * 목표가 지금 로드된 창보다 **위쪽**인가. seq는 채널의 순서값이므로, 목표가
     * 가장 오래된 로드분보다 작으면 그것은 추측이 아니라 사실이다. seq를 모르면
     * (`?seq=` 없이 온 링크) 모른다고 답하고, 화면도 모르는 채로 말한다.
     */
    const missKind = (): "older" | "unknown" | "renotify-missing" =>
      isRenotify
        ? "renotify-missing"
        : anchorMissKind(
            rawSeq === null ? null : Number(rawSeq),
            oldestLoadedSeq(messages)
          );
    const onExpire = () => setAnchorMissed(missKind());
    const nudge = () => {
      if (msg !== null) {
        timelineJump.current?.bringIntoView({ messageId: msg });
        return;
      }
      if (rawSeq === null) return;
      const seq = Number(rawSeq);
      if (Number.isFinite(seq)) timelineJump.current?.bringIntoView({ seq });
    };

    // 목록에게 먼저 묻는다 (리뷰 B1). 가상 창 밖의 행은 로드돼 있어도 DOM 에
    // 없으므로, 워처만 돌리면 「이미 들고 있는 줄」에 대고 「더 불러오세요」라고
    // 말하게 된다. 여기서 답이 갈린다: 옮겨 놓았거나, 정말로 없거나.
    // 콜드 오픈에서는 첫 scrollToIndex가 align-to-bottom에 덮이므로, 워처가
    // 매 틱 nudge로 다시 민다. 오버스캔에 걸린 행은 화면 안이 될 때까지 착지가 아니다.
    if (msg !== null) {
      if (isRenotify) {
        const matched = messages.find((m) => uuidEq(m.id, msg));
        if (matched !== undefined) {
          if (matched.state === "deleted") {
            setAnchorMissed("renotify-missing");
            return undefined;
          }
          if (timelineJump.current?.bringIntoView({ messageId: msg }) === false) {
            setAnchorMissed("renotify-missing");
            return undefined;
          }
          return watchForMessageId(msg, { onExpire, nudge });
        }
        if (typeof timeline.loadUntilMessage === "function") {
          let cancelled = false;
          let stopWatch: (() => void) | undefined;
          const parsedSeq =
            rawSeq !== null && Number.isFinite(Number(rawSeq))
              ? Number(rawSeq)
              : null;
          void timeline.loadUntilMessage(msg, parsedSeq).then((outcome) => {
            if (cancelled) return;
            if (outcome === "found") {
              stopWatch = watchForMessageId(msg, {
                onExpire: () => setAnchorMissed("unknown"),
                nudge,
              });
              nudge();
              return;
            }
            if (outcome === "deleted" || outcome === "missing") {
              setAnchorMissed("renotify-missing");
              return;
            }
            if (outcome === "older") {
              setAnchorMissed("older");
              return;
            }
            setAnchorMissed("unknown");
          });
          return () => {
            cancelled = true;
            stopWatch?.();
          };
        }
      }
      if (timelineJump.current?.bringIntoView({ messageId: msg }) === false) {
        setAnchorMissed(missKind());
        return undefined;
      }
      return watchForMessageId(msg, { onExpire, nudge });
    }
    if (rawSeq !== null) {
      const seq = Number(rawSeq);
      if (!Number.isFinite(seq)) return undefined;
      if (timelineJump.current?.bringIntoView({ seq }) === false) {
        setAnchorMissed(missKind());
        return undefined;
      }
      return watchForMessage(seq, { onExpire, nudge });
    }
    return undefined;
    // `messages`는 의도적으로 빼 둔다: 새 메시지가 도착할 때마다 워처를 다시
    // 돌리면 3초 창이 영원히 갱신된다. 만료 시점의 창은 `missKind`가 클로저로
    // 잡은 그 목록이면 충분하다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorReady, urlAnchor, channelId]);

  // Under 900px the two panes that share this row — the 작업 세션 pane and the
  // 스레드 패널 — stop being a column beside the channel and become a drawer over
  // it (tokens.css `work-pane` / `thread-pane`: position absolute, inset
  // 0, `--layer-overlay-scrim`). A surface that is covered has to leave the tab order with
  // it. Without that, Tab walked straight through the drawer into controls that
  // were not on screen: from the sidebar it took three stops to reach
  // `composer-input`, buried under the drawer with elementFromPoint returning
  // the drawer at every one of them, and typing there filled a composer nobody
  // could see. `inert` is the platform's own answer (it removes focusability
  // AND hides the subtree from assistive tech), so it is what this uses, driven
  // from the same 900px breakpoint the stylesheet uses so the two cannot drift.
  const coveredRef = useRef<HTMLDivElement>(null);
  useTalkChrome(coveredRef);
  // 첫 렌더에서 이미 답을 알고 시작한다 (`useIsMobileShell`과 같은 이유): `false`로
  // 시작해 효과에서 고치면 서랍이 이미 표면을 덮은 한 프레임 동안 덮인 컨트롤이
  // 탭 순서에 남는다. 그 한 프레임이 바로 이 장치가 막으려는 것이다.
  const [drawerWidth, setDrawerWidth] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(DRAWER_OVERLAY_QUERY).matches
  );
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia(DRAWER_OVERLAY_QUERY);
    const sync = () => setDrawerWidth(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  // 「작업 패널」(goal WEB-WP1)은 이 표면 **바깥**, 셸의 라우트 상자 옆에 산다.
  // 그래서 이 파일이 이미 지키던 "부차 표면은 한 번에 하나" 규칙의 사각지대에
  // 있었다: 사이드바 240 + 스레드 320 + 작업 패널 320 = 880이라, 900px 창에서
  // 채팅에 20px가 남는다. 산술이 아니라 실렌더로 쟀고 컴포저가 26px였다
  // (gate-work-panel의 co-open-900 시나리오).
  //
  // 그래서 규칙을 그대로 한 칸 넓힌다. 스레드가 작업 세션 패널을 가리고 있다가
  // 닫히면 되돌아오는 것과 **같은 방식으로**(닫는 것이 아니라 가리는 것이다),
  // 작업 패널이 열려 있는 동안은 이 표면의 부차 패널이 물러난다. 상태는 그대로
  // 남아 있으므로 작업 패널을 닫으면 읽던 스레드가 그 자리에 돌아온다.
  const workPanelOpen = useWorkPanelTarget() !== null;
  // 멘션 없이 답할지와 무관하다. 명부가 확인한 둘만의 방에서만 자리를 잡는다.
  const companion = stressCount === 0 && channel && peer?.kind === "agent" && !railAssistantBrand(peer) && isOneToOneDm(channel, session.member.id) ? peer : null;
  const [readingUp, setReadingUp] = useState(false);
  const agentSide = useAgentDmSide(
    coveredRef, companion ? session.member.id : null, thread !== null || workOpen || workPanelOpen || terminalPressed
  );
  // 스레드 패널도 같은 문턱에서 같은 성질이 된다 (#1421). 앞 판은 이 절만 폰
  // 문턱(`useIsMobileShell`, 600px)을 읽었고, 그래서 600~899px에서 스레드는 채널
  // 옆에 320px 열로 서서 컴포저를 36px(700px 창)까지 밀었다. tokens.css
  // `thread-pane`이 그 문턱을 work-pane과 같은 900px로 옮겼으므로 여기도 같은 값을
  // 읽는다 — 스타일시트가 덮개로 만든 폭과 스크립트가 탭 순서에서 빼는 폭이
  // 어긋나면, 화면에 없는 컨트롤로 Tab이 걸어 들어간다.
  //
  // `drawerWidth`가 두 절 **밖**에 있는 것이 그 사실의 모양이다: 무엇이 덮느냐는
  // 절마다 다르지만 덮는 폭은 하나다. 절 안에 두 번 적으면 다음 사람이 한쪽만
  // 옮길 수 있고, 그것이 이 티켓이 고친 결함이다.
  const { threadLayout, bubble: bubbleChoice } = useEffectiveAppearance();
  const focusOverlay = threadLayout === "focus";
  const covered =
    !workPanelOpen &&
    (drawerWidth || focusOverlay) &&
    ((workOpen && !thread && stressCount === 0) ||
      (thread !== null && channelId !== null));
  useEffect(() => {
    const node = coveredRef.current;
    if (!node) return;
    if (covered) node.setAttribute("inert", "");
    else node.removeAttribute("inert");
  }, [covered]);

  // The composer owns its own ref for the mention popover, so this reaches it
  // by the id it already publishes (its sr-only <label htmlFor> points at the
  // same one). Focus, not scroll or fake typing: the empty DM state's action is
  // "start writing", and writing happens in the composer that is already there.
  const focusComposer = useCallback(() => {
    const input = document.getElementById("composer-input");
    if (input instanceof HTMLTextAreaElement) input.focus();
  }, []);

  // 대화 안에서 찾기(#6676). 머리의 돋보기와 ⌘F가 같은 줄을 연다. 다른 판이 대화를 덮고 있으면(`covered`) 보이지 않는 줄을 열지 않는다.
  const findWatchRef = useRef<(() => void) | null>(null);
  const stopFindWatch = useCallback(() => {
    findWatchRef.current?.();
    findWatchRef.current = null;
  }, []);
  const find = useConversationFind({
    channelId: stressCount > 0 ? null : channelId,
    isDirect: channel?.kind === "dm",
    messages,
    loadUntilMessage: timeline.loadUntilMessage,
    bringIntoView: (messageId) => {
      stopFindWatch();
      const nudge = () => timelineJump.current?.bringIntoView({ messageId });
      if (nudge() === false) return false;
      findWatchRef.current = watchForMessageId(messageId, { nudge, onLand: revealFindMatch });
      return true;
    },
    onClosed: focusComposer,
  });
  useFindShortcut(stressCount === 0 && channelId !== null && !covered, find.open);
  // 닫거나 대화를 옮긴 뒤에 늦게 그려진 줄로 화면이 끌려가지 않게 한다.
  useEffect(() => {
    if (!find.isOpen) stopFindWatch();
  }, [find.isOpen, stopFindWatch]);
  useEffect(() => stopFindWatch, [stopFindWatch]);

  // #5191 - 빈 입력칸의 ↑ = 이 대화에서 내 마지막 글 있는 메시지 고치기(Slack식). 고치는 중인지는 행이 쥐므로(`MessageRow`) 여기서는
  // 대상을 정해 **요청 하나**를 내려 보내고, 요청으로 열린 편집기가 끝나면(저장·취소) 초점을 입력칸으로 돌려받는다.
  const editRequest = useEditRequestChannel(focusComposer);
  const requestEdit = editRequest.requestEdit;
  const bringTimelineRowIntoView = useCallback((messageId: string) => {
    // 가상 목록이라 대상 행이 마운트돼 있지 않을 수 있다(오래 안 쓴 방에서 내 마지막 글이 위에 있는 경우). 마운트돼 있으면
    // 목록을 건드리지 않는다: 이미 보이는 줄을 가운데로 다시 맞추면 읽던 자리가 흔들린다.
    const mounted = document.querySelector(`[data-testid="timeline-message"][data-message-id="${messageId.toLowerCase()}"]`);
    if (mounted === null) timelineJump.current?.bringIntoView({ messageId });
  }, []);
  const editLastMessage = useCallback((): boolean => {
    const target = lastEditableMessage(messages, session.member.id);
    if (target === undefined) return false;
    bringTimelineRowIntoView(target.id);
    requestEdit(target.id);
    return true;
  }, [messages, session.member.id, bringTimelineRowIntoView, requestEdit]);

  useEffect(() => {
    applyFirstAgentFocus();
  }, [channelId]);

  // 로컬 연결 카드의 자리 (#2944 GC-3, brief §3.2 · Q1). `/연결`·⌘K가
  // `openLocalCardIn(채널)`로 부탁하면 이 채널의 타임라인 꼬리에 카드가 선다.
  // 채널당 한 장이고, 다시 부르면 새 카드를 쌓지 않고 초점만 옮긴다(nonce).
  // 이 기기 메모리에만 있다: 채널을 옮기면 버리고, 새로고침이면 없다.
  const [localCard, setLocalCard] = useState<{
    channelId: string;
    line: AiConnectLine | null;
    nonce: number;
  } | null>(null);
  // nonce는 이 화면에서 줄곧 는다(닫고 다시 열어도 새 값): 초점 판정의 열쇠다.
  const cardNonce = useRef(0);
  useEffect(() => {
    setLocalCard(null);
    if (channelId === null || stressCount > 0) return;
    return registerLocalCardHost(channelId, (card, args) => {
      if (card !== "ai.connect") return false;
      setLocalCard(() => ({
        channelId,
        line: args.line ?? null,
        nonce: ++cardNonce.current,
      }));
      return true;
    });
  }, [channelId, stressCount]);
  // 카드가 다시 마운트돼도(타임라인 epoch) 같은 nonce로 초점을 두 번 옮기지 않는다.
  const focusedCardNonce = useRef(0);
  const claimCardFocus = useCallback((nonce: number) => {
    if (focusedCardNonce.current === nonce) return false;
    focusedCardNonce.current = nonce;
    return true;
  }, []);
  const closeLocalCard = useCallback(() => {
    setLocalCard(null);
    focusComposer();
  }, [focusComposer]);
  const openCard = localCard !== null && localCard.channelId === channelId ? localCard : null;

  // Re-send a row the SERVER stored as `failed`. That message is durable and
  // will not change, so this is a genuinely new send with a fresh idempotency
  // key, not a retry of the old one: it goes through the same send path as the
  // composer and appears as a local echo until its own seq arrives. (The retry
  // on an unconfirmed echo is the opposite case and reuses its key; see
  // model.ts retryPending.)
  const timelineSend = timeline.send;
  const onResend = useCallback(
    (message: Message) => {
      if (channelId === null || !message.body) return;
      return timelineSend(message.body);
    },
    [channelId, timelineSend]
  );

  // Read-only probe for the browser gate runner (DOM stays the primary source
  // of truth; this just avoids scraping when convenient).
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__spike = {
      count: messages.length,
      newestSeq: timeline.state.newestSeq,
      oldestSeq: timeline.state.oldestSeq,
      connStatus,
      resume: timeline.resume,
      // Local echoes still awaiting a seq. A gate that sees this fall back to 0
      // has watched the optimistic row reconcile into the confirmed stream.
      pending: timeline.pending.length,
      stress: stressCount,
    };
  }, [
    messages.length,
    timeline.state,
    timeline.resume,
    timeline.pending,
    connStatus,
    stressCount,
  ]);

  // 검수 피드백 #3 ①과 #1680: 인원수와 목록은 같은 배열에서 나온다. 둘을 따로
  // 필터링하면 헤더가 「3명」이라고 말하는 동안 패널에는 2행이 서는 드리프트가
  // 생긴다. 서버 count 필드가 없으므로 roster의 channelIds를 한 번만 읽고,
  // 사람·에이전트를 함께 센다. DM은 상대가 제목에 이미 있으므로 이 패널을 내지
  // 않는다. 정지된 사람(소유자·관리자의 명부에만, #5814)도 채널 멤버십이 남아
  // 이 배열에 들지만, 머리 수는 활성만 세고(`channelHeadCount`) 패널은 그 사람을
  // 맨 아래 「정지됨」 묶음에 따로 세운다(#5781) — 활성 묶음들의 합이 머리 수다.
  const channelMembers = useMemo(() => {
    if (!channel || channel.kind === "dm") return [];
    return directory.members.filter((member) =>
      member.channelIds.some((id) => uuidEq(id, channel.id))
    );
  }, [channel, directory]);
  // 앱 결과가 이 채널에서 읽히는 사람 수(ADR-0113 증보 2 E10, #3950). 에이전트는 읽는 사람이
  // 아니라서 센 사람만 센다. DM 이거나 명단을 아직 모르면 null — 수를 짐작해 말하지 않는다.
  const channelAudience = useMemo(() => {
    if (!channel || channel.kind === "dm" || directoryQuery.isPending) return null;
    const humans = channelMembers.filter(
      (member) => member.kind === "human" && member.status === "active"
    ).length;
    return humans > 0 ? humans : null;
  }, [channel, channelMembers, directoryQuery.isPending]);
  // 신호 원문·조작 자격(ADR-0235 D3 · D5, #7468): 현재 공간·채널의 활성 사람 멤버로 확인될 때만 허용한다.
  const viewerIsActiveChannelMember = useMemo(() => {
    if (!channel || channel.kind === "dm" || directoryQuery.isPending) return false;
    const me = memberFor(directory, session.member.id);
    const inChannelList = channelsQuery.groups.channels.some((c) => uuidEq(c.id, channel.id));
    return resolveSignalViewerMembership({
      workspaceId,
      channelId: channel.id,
      viewerMember: me,
      sessionMember: session.member,
      hostChannelActive: inChannelList,
    }).isChannelActiveMember;
  }, [
    channel,
    channelsQuery.groups.channels,
    directory,
    directoryQuery.isPending,
    session.member,
    workspaceId,
  ]);
  // 출처 줄 실시간 묶음 풀기 자격(ADR-0226 D5, #7841): 신호 판정과 분리해 현재 대화(채널·DM) 참여 여부로 가른다.
  const viewerCanResolveOriginRefs = useMemo(() => {
    if (stressCount > 0) return false;
    const me = memberFor(directory, session.member.id);
    return isActiveOriginRefParticipant({
      workspaceId,
      channel,
      activeChannels: channelsQuery.groups.channels,
      activeDms: channelsQuery.groups.dms,
      viewerMember: me,
      sessionMember: session.member,
      directoryPending: directoryQuery.isPending,
    });
  }, [
    channel,
    channelsQuery.groups.channels,
    channelsQuery.groups.dms,
    directory,
    directoryQuery.isPending,
    session.member,
    stressCount,
    workspaceId,
  ]);
  const channelMemberListStatus: ChannelMemberListStatus = directoryQuery.isFetching
    ? "loading"
    : directoryQuery.error !== null
      ? "failed"
      : "ready";

  const offline = stressCount === 0 && isOffline;
  const hasChannel = stressCount > 0 || channelId !== null;

  // 열려 있는 대화의 이력이 아는 것(가장 큰 seq · 글 id)을 「대화 나가기」가 읽는 자리에 적는다(D16 `seenSeq` · 답글 초안 뿌리 후보).
  const openNewestSeq = timeline.state.newestSeq;
  const openMessages = timeline.state.messages;
  useEffect(() => {
    if (stressCount > 0 || channelId === null) return;
    setOpenTimeline({
      workspaceId,
      channelId,
      newestSeq: openNewestSeq,
      messageIds: openMessages.map((message) => message.id),
    });
    return () => setOpenTimeline(null);
  }, [stressCount, workspaceId, channelId, openNewestSeq, openMessages]);

  // 대화 머리의 「대화 나가기」(ADR-0177 증보 2026-11-14 D21, #5825): 사람끼리의 1:1 · 나가기를 싣는 서버 · 투영 준비일 때만 메뉴에 선다(D20).
  // ⋮ 자체는 모든 대화(채널 · 1:1 DM · 그룹 DM · 에이전트가 앉은 DM) 머리에 늘 선다(#6680):
  // 고정한 메시지(· 조건부 터미널 · DM 에이전트 내보내기)가 이 안에 들므로 방 종류가 달라도 진입 자리가 같다.
  useDmLeaveStore();
  const leaveOffered =
    stressCount === 0 &&
    channel?.kind === "dm" &&
    dmLeaveOffered({
      mode: dmLeaveMode({ workspaceId, rows: readStates.data }),
      phase: readProjectionPhase(readStates),
      channel,
      directory,
      selfMemberId: session.member.id,
    });

  // `/` 첫 진입에서 채널 목록이 오기 전(`channelId === null && channelsQuery.isLoading`)에도
  // 이 기기가 마지막으로 확인한 첫 방의 종류(채널 · 1:1 DM · 그룹 DM · 빈 방)와 서버 허들 유무에 맞춰
  // 머리 오른쪽 단추 묶음 폭을 예약한다(#5913 · #6644 · #6680). 새 서버 요청은 없다.
  // `/c/:id` 는 목록 도착 전 `ChannelRoute` 가 `ChannelPreviewScreen`(골격)만 세우고 목록이 온 뒤에야
  // `ChatShell` 을 마운트하므로, `channelId !== null && channel === null && isLoading` 분기는 두지 않는다.
  const reservingIndexHeader =
    stressCount === 0 && channelId === null && channelsQuery.isLoading;
  // 첫 방문처럼 방 종류 기억이 없으면 단추 수가 가장 많은 channel을 가정한다(가장 큰 자리를 잡는 안전한 쪽, #6644).
  const reservedRoomKind: HeaderReserveRoomKind =
    readHeaderRoomKindHint(workspaceId) ?? "channel";
  const reservedHuddleAvailable =
    readHeaderHuddleHint(workspaceId) !== "unconfigured";
  const reserveSearch = reservingIndexHeader && reservedRoomKind !== "empty";
  const reserveMembers = reservingIndexHeader && reservedRoomKind === "channel";
  const reserveHuddle =
    reservingIndexHeader &&
    reservedRoomKind !== "empty" &&
    reservedHuddleAvailable;
  const reserveMenu = reservingIndexHeader && reservedRoomKind !== "empty";

  // 목록이 정착하면 `/`에서 열릴 첫 방의 종류를 기기에 기억해 다음 `/` 콜드 진입의 예약에 쓴다(#6644).
  useEffect(() => {
    if (stressCount > 0 || channelsQuery.isLoading || channelsQuery.isError) return;
    if (indexFallbackId !== null) {
      const target =
        [...channelsQuery.groups.channels, ...channelsQuery.groups.dms].find((c) =>
          uuidEq(c.id, indexFallbackId)
        ) ?? null;
      if (!target) return;
      if (target.kind !== "dm") {
        writeHeaderRoomKindHint(workspaceId, "channel");
        return;
      }
      if (isOneToOneDm(target, session.member.id)) {
        writeHeaderRoomKindHint(workspaceId, "dm");
        return;
      }
      writeHeaderRoomKindHint(workspaceId, "group-dm");
      return;
    }
    if (
      channelsQuery.groups.channels.length === 0 &&
      (channelsQuery.groups.dms.length === 0 || rosterReady)
    ) {
      writeHeaderRoomKindHint(workspaceId, "empty");
    }
  }, [
    stressCount,
    channelsQuery.isLoading,
    channelsQuery.isError,
    channelsQuery.groups,
    indexFallbackId,
    workspaceId,
    session.member.id,
    rosterReady,
  ]);

  // 머리 오른쪽 컨트롤 묶음 (#6680 QA 시안 12-09 Q4 · 12-10 다 안 「한 그릇에 담기」):
  //   - 한 그릇(`CHANNEL_HEADER_GROUP_CLASS`): 돋보기 · 멤버 수(채널) · 허들
  //   - 그릇 밖 오른쪽: ⋮ 메뉴 (고정한 메시지 · 조건부 터미널 · 채널/DM 액션)
  // **⋮는 혼자 한 줄에 서지 않는다** (#5206): 그릇과 ⋮를 `flex shrink-0` 한 덩어리로 묶어
  // 계획 독 등과 줄이 나뉠 때도 ⋮가 외톨이가 되지 않는다.
  const renderControlsEnd = (huddle: HuddleController | null) => {
    const search =
      stressCount === 0 && channelId !== null ? (
        // 머리 단추의 툴팁은 디자인 시스템 `Tooltip`이다(#4591). 낭독 이름 = 풍선 도움말 이름(공용 `IconButton`의 `label` 한 길).
        // 네이티브 `title`은 두지 않는다: 툴팁이 이미 떠서 같은 말이 두 번 뜬다. 그릇 안이라 32px(`md`)이다.
        <IconButton
          size="md"
          label={formatMessage("search.find.openLabel")}
          tooltipSide="bottom"
          tooltipShortcut={findKeycaps()}
          aria-pressed={find.isOpen}
          onClick={find.isOpen ? find.close : find.open}
          data-testid="channel-search"
          className={channelHeaderControlClass({ grouped: true, pressed: find.isOpen })}
        >
          <Search className="size-4" aria-hidden="true" />
        </IconButton>
      ) : reserveSearch ? (
        <HeaderGroupIconSlot testId="channel-search-slot" />
      ) : null;
    const members =
      stressCount === 0 && channel && channel.kind !== "dm" && !archived ? (
        <ChannelMemberPanel
          channelId={channel.id}
          channelName={channel.name ?? label}
          members={channelMembers}
          status={channelMemberListStatus}
          offline={offline}
          onRetry={() => void directoryQuery.refetch()}
          onAddMember={() =>
            openAddMember({
              id: channel.id,
              name: channel.name ?? label,
              kind: channel.kind === "private" ? "private" : "public",
            })
          }
          grouped
        />
      ) : reserveMembers ? (
        <HeaderMemberCountSlot />
      ) : null;
    const huddleLive =
      huddle !== null &&
      huddleControlShown(huddle) &&
      (huddle.joined || (!offline && huddle.active !== null));
    const huddleInGroup =
      huddle !== null && !huddleLive ? (
        <HuddleHeaderControl huddle={huddle} offline={offline} grouped />
      ) : reserveHuddle ? (
        <HeaderGroupIconSlot testId="huddle-control-slot" />
      ) : null;
    const huddleOutsideGroup =
      huddle !== null && huddleLive ? (
        <HuddleHeaderControl huddle={huddle} offline={offline} />
      ) : null;
    const hasHuddleInGroup =
      (huddle !== null && !huddleLive && huddleControlShown(huddle)) ||
      reserveHuddle;
    const hasGroupContent =
      search !== null || members !== null || hasHuddleInGroup;
    const menu =
      stressCount === 0 && channel !== null ? (
        <ChannelHeaderMenu
          workspaceId={workspaceId}
          channel={channel}
          title={labelParts?.text ?? label}
          onOpenProfile={
            labelParts?.agents && labelParts.person
              ? { name: labelParts.text, open: (opener) => openMemberProfile(labelParts.person!.id, opener) }
              : undefined
          }
          selfMemberId={session.member.id}
          selfRole={memberFor(directory, session.member.id)?.role}
          triggerRef={headerMenuTriggerRef}
          onAgentSettings={openAgentSettings}
          onAddAgent={canAddAgent && !door.locked ? (opener) => agentsDoorRef.current?.openPick(opener) : undefined}
          onLeaveDm={
            leaveOffered
              ? (opener) =>
                  requestDmLeave({
                    workspaceId,
                    channelId: channel.id,
                    name: peer?.displayName ?? labelParts?.text ?? label,
                    via: "header",
                    opener,
                    // 열려 있는 이력의 seq·글 id 는 위 `setOpenTimeline` 이 넘긴다(줄 메뉴와 같은 길).
                    observedSeq: null,
                    rootIds: [],
                  })
              : undefined
          }
          pins={{
            pins: timeline.pins,
            status: timeline.pinsStatus,
            directory,
            onJump: (messageId, seq) => onJumpToMessage(messageId, seq),
            onRetry: timeline.reloadPins,
          }}
          terminal={
            terminalButtonShown
              ? {
                  local: localTerminal,
                  open: terminalPressed,
                  onToggle: (opener) => {
                    if (localTerminal) {
                      toggleDock(opener);
                      return;
                    }
                    setWorkOpen(false);
                    setDockOpen((open) => !open);
                  },
                }
              : undefined
          }
          // 판이 있는 대화의 내보내기는 판에 있다(한 번 묻는다). 여기에는 판이 없는 대화의 것만 선다.
          dmAgents={
            channel.kind === "dm" && panelAgents.length === 0
              ? {
                  directory,
                  onChanged: () =>
                    Promise.all([channelsQuery.refetch(), directoryQuery.refetch()]),
                }
              : undefined
          }
        />
      ) : reserveMenu ? (
        <HeaderIconSlot testId="channel-title-menu-slot" />
      ) : null;
    const vessel = hasGroupContent ? (
      <div
        className={CHANNEL_HEADER_GROUP_CLASS}
        data-testid="channel-header-action-group"
      >
        {search}
        {members}
        {huddleInGroup}
      </div>
    ) : null;
    if (vessel === null && huddleOutsideGroup === null && menu === null) return null;
    // 허들이 진행 중·참가 중이면 상태 칩 · 참가 알약(둥근 채움 단추)이 아이콘 그릇의 사각 테두리 안에
    // 끼지 않게 그릇 밖으로 세우고, ⋮와 한 줄바꿈 덩어리로 묶어 ⋮ 외톨이를 막는다(#5206 · #6680).
    if (huddleOutsideGroup !== null) {
      return (
        <>
          {vessel}
          <div className="channel-head-gap flex shrink-0 items-center">
            {huddleOutsideGroup}
            {menu}
          </div>
        </>
      );
    }
    return (
      <div className="channel-head-gap flex shrink-0 items-center">
        {vessel}
        {menu}
      </div>
    );
  };

  // 머리에 서는 토픽 한 줄(채널만: DM·스트레스 픽스처는 없다). 꼬리 칸을 둘지와 토픽 글이 같은 값을 읽는다.
  const headerTopic =
    stressCount === 0 && channel && channel.kind !== "dm"
      ? (channel.topic?.trim() ?? "")
      : "";
  // 머리의 얼굴 점은 목록과 같은 판정이다: 생존 경고는 다시 깨울 수 있는 사람(owner/admin)에게만 경고로 보인다.
  const mayActOnAgents = mayActOnLiveness(memberFor(directory, session.member.id)?.role);
  // 제목 칸 꼬리에 설 것이 있나: 토픽(채널) 또는 허들 참가자 이름 글.
  const headerTailShown = (huddle: HuddleController | null) =>
    headerTopic !== "" ||
    (stressCount === 0 &&
      huddle !== null &&
      huddleNamesTarget(huddle, offline) !== null);

  const conversations = useGroupConversations();
  const profile = peer ?? labelParts?.person;
  const infoName = channel && (channel.kind !== "dm" || labelParts?.group) ? (
    <HeadInfoButton
      key={`info-${channel.id}`}
      channel={channel}
      name={labelParts?.group?.names ?? labelParts?.text ?? label}
      directory={directory}
      members={channelMembers}
    />
  ) : null;
  const plainHeadName =
    stressCount === 0 && conversations && channel?.kind === "dm" && !archived && (channel.isGroup === true || peer) ? (
      // 이름과 바로 옆의 에이전트 단추는 한 부모의 형제다. 열쇠가 같으면 대화를 옮길 때 앞 대화의 이름이 남아 쌓인다.
      <ConversationInfo key={`info-${channel.id}`} channel={channel} directory={directory} selfId={session.member.id}
        peer={peer} name={labelParts?.group?.names ?? labelParts?.text ?? label} fullName={labelParts ? labelName(labelParts) : label}
        onProfile={anchor => { if (peer) openMemberProfile(peer.id, anchor); }} />
    ) :
    stressCount === 0 && channel?.kind === "dm" && profile ? (
      // DM 제목의 마우스 올림 글(`title`)은 핸들까지 담은 전체 이름(`label`)이다(#5206): 좁은 폭에서 구분용
      // 핸들이 통째로 숨어도 같은 이름의 두 DM을 마우스로 구별할 수 있다. 낭독 이름(단추의 `aria-label`)도 `label`이다.
      <h1
        className="channel-head-title flex min-w-0 items-center"
        title={calledName}
      >
        <DmNameButton
          peer={profile}
          label={calledName}
          mayAct={mayActOnAgents}
          onOpen={(anchor) => openMemberProfile(profile.id, anchor)}
        >
          {labelParts?.text ?? label}
        </DmNameButton>
      </h1>
    ) : (
      <h1
        className={cn(
          "channel-head-title min-w-0 truncate",
          labelParts?.isAgent && stressCount === 0 && "text-agent"
        )}
        title={stressCount > 0 ? undefined : labelParts?.text ?? label}
      >
        {/* 여럿은 이름만 제목이고 「N명」은 뒤의 한 마디다. `title`은 둘을 합친 전문이다. */}
        {stressCount > 0
          ? formatMessage("chat.shell.scrollMeasure", { count: stressCount })
          : infoName ?? <span>{labelParts?.text ?? label}</span>}
      </h1>
    );

  const agentHead = companion && channelId ? (
    <AgentDm key={JSON.stringify([workspaceId, session.member.id, channelId, companion.id])}
      peer={companion} channelId={channelId} messages={messages} directory={directory}
      live={connStatus === "connected"} side={agentSide} name={labelParts?.text ?? calledName}
      profile={plainHeadName} readingUp={readingUp} />
  ) : null;
  const renderChannelHeader = (huddle: HuddleController | null) => (
    <>
      {/* 1줄 헤더 (#1865). 넓은 창에서는 떠 있는 판의 머리(DS2-6, 시안 A
          `.a-mhd`: 높이 60 · 좌 24 우 18 · 제목 17/800 · 토픽 13.5)다. 폰에서는
          세로 여백이 py-row-fixed(6)×2다. `py-row`가 아닌 이유: 그것은 대화 밀도를 따르는 대화 행의 값이라 머리 키가
          밀도에 따라 변한다(#4189, 폰 폭에서 53/57/61px로 실측). */}
      {/* #4230: 머리는 두 묶음이다. **컨트롤 묶음(`channel-head-tools`)이 제 폭을 먼저 갖는다.** 제목 묶음
          (`channel-head-main`)은 그다음 남는 폭을 받고, 제목은 한 줄 말줄임이다(전문은 `title`과 글 그대로의 낭독).
          예전에는 반대였다: 제목 묶음이 제 글 폭을 다 잡고 컨트롤 묶음이 남는 자리(기준 0)만 받아, 이름이 조금만 길어도
          컨트롤이 판 밖으로 밀렸다(판이 `overflow: clip`이라 스크롤로도 못 닿는다). 제목 몫이 바닥(3rem)보다 좁아져야 하는
          폭(폰 320, 단추가 다 선 대화의 390·600)에서는 컨트롤 묶음이 제목 아래 줄로 내려온다(`flex-wrap`).
          단추를 줄이거나 숨기지 않는다. */}
      <header
        data-testid="channel-header"
        className="channel-head flex min-w-0 flex-wrap items-center gap-y-1 py-row-fixed"
      >
        <div className="channel-head-main flex items-center gap-2">
          {/* 폰에서 채널 목록으로 돌아가는 길 (goal B6). 사이드바가 열이 아니라
              서랍이므로, 목록은 이 컨트롤로만 다시 열린다. */}
          <SidebarDrawerToggle />
          {/* 채널은 # · 자물쇠, 1:1은 상대의 얼굴 28 + 상태 점, 여럿은 겹친 얼굴 둘(#8126 ④). */}
          {!companion && <ChannelHeadMark
            groupsEnabled={!!conversations}
            channel={stressCount === 0 ? channel : null}
            directory={directory}
            selfId={session.member.id}
            mayAct={mayActOnAgents}
          />}
          {/* 제목 칸(`channel-head-body`): 서랍 단추·아이콘 뒤에서 남는 폭을 전부 받는다. 안에서는 제목이 글 폭만큼
              서고 토픽이 그 뒤 남은 자리를 받는다. 칸의 기본 폭은 0이라 긴 이름·긴 토픽이 윗 묶음의 폭을 부풀리지
              못한다(그래서 컨트롤 묶음을 밀어내지 못한다). */}
          <div className="channel-head-body flex items-center gap-2">
          {/* 검수 피드백 #3 ② / #1865: 채널 이름은 한 줄 제목이고, 대화 메뉴는
              우측 ⋮에 있다(#6680: 채널 · 1:1 DM · 그룹 DM 모두). DM 헤더의 이름은
              상대 프로필 카드를 여는 트리거다(#1679). */}
          {stressCount === 0 && channel && channel.kind !== "dm" ? (
            <h1
              tabIndex={-1}
              className="channel-head-title min-w-0 truncate text-ink outline-none focus-visible:focus-ring"
              title={labelParts?.text ?? label}
            >
              {infoName}
            </h1>
          ) : agentHead ?? plainHeadName}
          {/* 「N명」은 이름에 붙은 말이라 에이전트 단추보다 먼저다. */}
          {stressCount === 0 && channel && labelParts?.group && showGroupCount(channel, labelParts.group.count) && <GroupHeadNote count={labelParts.group.count} />}
          {stressCount === 0 && channel && (
            <DmAgentsButton
              key={`agents-${channel.id}`}
              workspaceId={workspaceId}
              channel={channel}
              directory={directory}
              selfId={session.member.id}
              messages={messages}
              membershipRevision={membershipRevision}
              agents={panelAgents}
              locked={door.locked}
              onAddChannel={channelCanAdd ? (opener, onAfterClose) => openAddMember({
                id: channel.id,
                name: channel.name ?? calledName,
                kind: channel.kind === "private" ? "private" : "public",
                initialTab: "agents",
                opener,
                onAfterClose,
              }) : undefined}
              onChanged={() => Promise.all([channelsQuery.refetch(), directoryQuery.refetch()])}
              onSeedMention={(agent) => seedComposerMention(workspaceId, channel.id, `@${agent.handle} `)}
              focusComposer={focusComposer}
              focusMenu={() => headerMenuTriggerRef.current?.focus()}
              doorRef={agentsDoorRef}
            />
          )}
          {archived && (
            <span className="shrink-0 text-meta text-ink-muted" data-testid="channel-archived-tag">
              {formatMessage("channels.archive.section")}
            </span>
          )}
          {/* 같은 이름 DM의 구분용 핸들 (#5206): 통째로 보이거나 통째로 숨는다(「@」 조각 금지). 칸(`channel-head-handle`)이
              핸들의 글 폭까지만 자라고, 그 폭이 안 나오면 핸들은 보이지 않는 둘째 줄로 간다(tokens.css: 칸 맨 앞의 폭 0짜리 빈 조각이
              첫 줄을 차지해, 핸들이 줄에서 첫 칸이 되어 칸보다 넓어도 억지로 남는 것을 막는다). 숨은 핸들도 글(낭독)과 제목의
              `title`에는 남는다. */}
          {stressCount === 0 && labelParts?.handle && (
            <span className="channel-head-handle" data-testid="channel-handle-slot">
              <span
                className="shrink-0 whitespace-nowrap text-meta text-ink-muted"
                data-testid="channel-handle"
              >
                {labelParts.handle}
              </span>
            </span>
          )}
          {/* 이름 바로 옆: 고정 · 알림 끔. 그 뒤의 한 마디는 말이 필요할 때만 선다: 상대가 쓴 상태 글, 사람의 자리 비움 · 방해 금지 ·
              오프라인(ADR-0160, #4692), 에이전트의 꺼짐 · 경고(ADR-0200 D4). 「온라인」은 얼굴의 점이 말하고 낭독에는 늘 있다. */}
          {stressCount === 0 && channel && <ChannelHeadFlags channel={channel} />}
          {stressCount === 0 && channel?.kind === "dm" && headFace && <DmHeadNote member={headFace} channelId={channel.id} mayAct={mayActOnAgents} />}
          <span className="sr-only" data-testid="message-count">
            {formatMessage("chat.shell.messageCount", { count: messages.length })}
          </span>
          {/* 제목 칸의 꼬리(`channel-head-tail`): 토픽 한 줄과 허들 참가자 이름 글이 서는 곳이다 (#5184).
              **제목(과 핸들)이 다 선 뒤 남는 폭만** 받는다(기준 0, `flex: 1 1 0`): 제목이 칸을 다 쓰면 꼬리는 0이 되어 먼저
              사라진다. 이 칸은 기준이 0이라 긴 토픽·긴 참가자 요약이 컨트롤 묶음을 밀어내지 못한다(#4230 이전에는 오른쪽 무리
              안에 둬야 했다: 왼쪽 무리가 글 폭을 잡고 있어서, 실측 gate:channel-header). 꼬리가 비어 있으면 칸 자체를 두지
              않는다(빈 칸도 칸 틈 8을 제목에서 가져간다). */}
          {headerTailShown(huddle) && (
            <div className="channel-head-tail">
              {/* 토픽 한 줄 (시안 A `.a-mhd .tp`). 읽기 전용 글자이고 컨트롤이 아니다:
                  토픽을 읽고 고치는 문은 여전히 ⋮ 메뉴 하나다(BZ-2). 넓은 창에서만
                  선다 — 폰 헤더 한 줄은 제목이 먼저다(`wide-only`). `ms-px`는 칸 틈 8과 합쳐 이름과 한 마디 사이 9다
                  (#8126 ④). 참가자 이름 글이 있으면 그 글이 먼저 폭을 받고 토픽이 나머지다. */}
              {headerTopic && (
                <span
                  className="channel-head-topic wide-only ms-px flex-1"
                  data-testid="channel-header-topic"
                  title={headerTopic}
                >
                  {headerTopic}
                </span>
              )}
              {huddle && stressCount === 0 && (
                <HuddleHeaderNames huddle={huddle} offline={offline} />
              )}
            </div>
          )}
          </div>
        </div>
        {/* 컨트롤 묶음: 제 폭을 먼저 갖는다. 제목 바닥 옆에 못 서면 줄이 바뀌어 제목 아래로 내려오고, 그 줄에서도
            모자라면(폰 320, 판이 좁은 600대에서 단추가 다 선 대화) 묶음 안에서 줄이 바뀐다(`flex-wrap`).
            어느 쪽이든 단추는 뷰포트 안에 남는다. */}
        <div className="channel-head-tools flex items-center justify-end gap-2">
          <TryOnHeadSlot />
          {/* 재연결 횟수는 머리에 두지 않는다(#6025): 쓰는 사람이 뜻을 알 수 없는 글이었다. 같은 사실(연결이 바뀐 횟수)은
              설정 › 업데이트 › 연결 기록에 있다. */}
          <div
            className="channel-head-gap flex min-w-0 flex-wrap items-center justify-end"
            role="group"
            aria-label={formatMessage("chat.shell.channelTools")}
            data-testid="channel-header-controls"
          >
            {/* 계획 독 (#4578): 이 대화에서 지금 돌거나 마지막으로 돈 작업 세션의 계획이 있을 때만 선다.
                없으면 자리도 남기지 않는다. 「모두 보기」는 기존 작업 세션 패널을 연다. */}
            {stressCount === 0 && channelId !== null && (
              <WorkPlanDock
                workspaceId={workspaceId}
                channelId={channelId}
                onOpenSession={openWorkSession}
              />
            )}
            {renderControlsEnd(huddle)}
          </div>
        </div>
      </header>
      {huddle && <HuddleHeaderBanner huddle={huddle} offline={offline} />}
    </>
  );

  // 빈 워크스페이스에서 가장 큰 행동. 이 버튼은 /settings로 보내는 막다른
  // 골목이었고 (설정에는 그런 폼이 없다), 이제 같은 자리에서 채널 만들기
  // 다이얼로그를 연다 (MOMO-614). 만들 수 없는 멤버에게는 버튼 대신 누가 만들 수
  // 있는지 말한다. 명부가 도착하기 전에는 아무 말도 하지 않는다: 늦게 오는
  // 버튼보다 왔다가 사라지는 버튼이 나쁘다 (R2 M5).
  const openCreateChannel = useOpenCreateChannel();
  // 빈 채널의 멤버 추가(옛 이름 "멤버 초대하기")는 /settings의 워크스페이스
  // 초대 링크 생성기로 보내던 막다른 길이었다(검수 #2). 이제 같은 자리에서 이
  // 채널에 워크스페이스 멤버를 넣는 다이얼로그를 열고, 이름도 그 다이얼로그의
  // 동사(추가)를 따른다(#1573). 워크스페이스 초대(새 사람 부르기)는 별개라
  // 설정에 그대로 있다.
  const openAddMember = useOpenAddChannelMember();
  const canCreate = canCreateChannelNow(
    !directoryQuery.isPending,
    memberFor(directory, session.member.id)?.role
  );

  return (
    // 프로바이더 캐스캐이드 전환 (ADR-0135 D1) is channel-scoped and read by both
    // the timeline and the thread panel, so the subscription lives once here
    // rather than in each row.
    <CascadeProvider
      realtime={stressCount > 0 ? null : realtime}
      workspaceId={workspaceId}
      channelId={stressCount > 0 ? null : channelId}
    >
    {/* 에이전트 제안 카드(#2948 GC-7)는 채널 표면에서만 선다: 타임라인과 스레드 둘 다. */}
    <CommandSuggestSlot.Provider value={CommandSuggestion}>
    <ExternalConnectSlot.Provider value={ExternalConnectSuggestion}>
    <RoomDoorContext.Provider value={door}>
    <OpenRoom open={door.blockedPeerId !== null}>
    {/* `relative` is the anchor the 작업 세션 pane needs on a narrow window,
        where it stops being a column beside the channel and becomes a drawer
        over it (tokens.css `work-pane`). */}
    <div className="relative flex min-w-0 flex-1">
      {/* `chat-region`은 `min-w-0`을 대신한다(tokens.css): 이 열은 위쪽 상한
          (긴 코드 블록에 밀리지 않는다)과 아래쪽 바닥(옆에 선 pane이 컴포저를
          바닥 아래로 밀지 못한다, #1418)이 함께 필요하고, 같은 축을 두 곳에서
          적으면 순서가 이긴다. 라우트 상자의 `route-region`(#1413)과 같은
          장치이고, 그쪽이 못 보던 판(pane이 이 상자 **안쪽**에 설 때)을 든다. */}
      <div
        ref={coveredRef}
        // 말풍선 꼴이라는 표시: 입력칸과 그 둘레가 말풍선의 양 끝(판 끝에서 24)과 한 선에 선다. 줄 보기에는 없다(`tokens.css` `talk-lane-pad`).
        data-agent-side={agentSide.open ? "" : undefined}
        data-talk-lane={messageLayoutOf(bubbleChoice) === "bubble" ? "" : undefined}
        className="chat-region flex flex-1 flex-col"
        data-url-anchor-msg={
          urlAnchorForChannel(urlAnchor, channelId)?.msg ?? undefined
        }
        data-url-anchor-seq={
          urlAnchorForChannel(urlAnchor, channelId)?.seq ?? undefined
        }
      >
        {stressCount === 0 && channelId !== null && !archived ? (
          <HuddleHeaderState
            workspaceId={workspaceId}
            channelId={channelId}
            realtime={realtime}
            offline={offline}
          >
            {(huddle) => renderChannelHeader(huddle)}
          </HuddleHeaderState>
        ) : (
          renderChannelHeader(null)
        )}

        {/* 「앱이 꺼진 횟수를 보내요」(#8174). 맥 앱에서만, 답할 때까지 선다. */}
        {stressCount === 0 && (
          <AppRunsNotice
            workspaceId={workspaceId}
            ready={channelId !== null && timeline.status !== "loading" && welcomeBandPhase === null}
            onAnswered={focusComposer}
          />
        )}

        {find.isOpen && (
          <ConversationFindBar scope={channel?.kind === "dm" ? "dm" : "channel"} find={find} />
        )}

        {/* 연결 표시는 셸로 올라갔다 (goal B8 B2; #5220 이후 연결 카드·위쪽 띠, AppShell):
            같은 사실을 채널에서만 말하면 인박스·활동·설정에서는 갱신이 멈춘 줄
            모른 채 조용한 화면을 읽게 된다. `offline`은 여전히 여기 남는다 —
            허들 컨트롤처럼 지금 쓸 수 있는지를 물어야 하는 것들이 읽는다. */}

        {/* 가리켜진 메시지를 끝내 못 찾았다 (goal B12 R1 High-3).
            tone="neutral": 고장이 아니라 아직 안 불러온 것이라 --danger도
            role="alert"도 맞지 않는다. 닫기가 있는 이유는 이 줄이 사람의 다음
            행동을 막지 않아야 하기 때문이다. */}
        {anchorMissed !== null && (
          <InlineBanner
            tone="neutral"
            message={
              anchorMissed === "renotify-missing"
                ? formatMessage(RENOTIFY_MISSING_NOTICE_KEY)
                : anchorMissed === "older"
                  ? formatMessage("chat.shell.anchorOlder")
                  : formatMessage("chat.shell.anchorMissing")
            }
            actionLabel={formatMessage("chat.shell.anchorDismiss")}
            onAction={() => setAnchorMissed(null)}
            testId="chat-anchor-missed"
          />
        )}

        {stressCount === 0 && channelId !== null && (
          <FirstMentionOnboarding
            workspaceId={workspaceId}
            channelId={channelId}
            members={directory.members}
            selfMemberId={session.member.id}
            selfKind={session.member.kind}
            selfRole={memberFor(directory, session.member.id)?.role}
            rosterSettled={!directoryQuery.isPending}
            messages={messages}
            pending={timeline.pending}
            messagesStatus={timeline.status}
            hintedAgentMemberId={
              firstMentionHints[channelId.toLowerCase()] ?? null
            }
            onRetryMessages={timeline.reload}
          />
        )}

        {/* 놓친 대화 요약 (ADR-0196 D12 V1, #3165). 목록 밖, 타임라인 위 띠다:
            가상 리스트의 키·높이 계산에 끼지 않는다. 기준은 채널을 **열 때**
            얼려 둔 커서와 머리(`openedWith`)다. 살아 있는 커서는 기록이 화면에
            오르자마자 머리로 밀려서, 그것으로 물으면 늘 빈 페이지가 온다. */}
        {stressCount === 0 &&
          channelId !== null &&
          openedWith !== null &&
          wantsMissedSummary({
            provided: isSurfaceProvided("teamMemory"),
            channelId,
            unreadCount: timelineUnread.unreadCount,
            // 사람끼리의 DM은 서버가 기본으로 요약하지 않는다(ADR-0196 D9). 상대를
            // 모르는 DM도 같은 쪽으로 접는다. 에이전트와의 DM은 그대로 대상이다.
            eligible: memoryEligibleRoom({ kind: channel?.kind, peerKind: peer?.kind }),
          }) && (
            <MissedSummary
              key={`${channelId}:${openedWith.lastReadSeq ?? 0}`}
              workspaceId={workspaceId}
              channelId={channelId}
              lastReadSeq={openedWith.lastReadSeq}
              headSeq={openedWith.latestSeq}
              onJump={onJumpToMessage}
              // 카드를 닫으면 닫기 버튼(초점이 있던 곳)이 사라진다. 포인터가 세밀한
              // 기기(키보드가 있는 쪽)에서만 컴포저로 초점을 돌려준다: 폰에서는
              // 초점이 곧 화상 키보드라 닫기 한 번에 키보드가 올라오면 안 된다.
              onDismissed={() => {
                if (window.matchMedia("(pointer: fine)").matches) focusComposer();
              }}
            />
          )}

        {startCardsMounted && (
          <StartCards
            workspaceId={workspaceId}
            // 명부를 읽는 중 → 묶음 자리 비움 / 한 번도 못 읽음 → 카드를 세우지 않음(오류 띠 없음) / 읽음.
            // 주기 다시 읽기가 한 번 실패해도 받아 둔 명부가 있으면 카드는 그대로다.
            roster={
              directoryQuery.isPending
                ? "pending"
                : directoryQuery.error && directoryQuery.data === undefined
                  ? "error"
                  : "ready"
            }
            role={memberFor(directory, session.member.id)?.role}
            hasPersonalAgent={directory.members.some(
              (member) => myPersonalAgent(member, session.member.id) !== null
            )}
            offline={offline}
            onPhoneDismissed={focusComposer}
          />
        )}

        <div
          // `timeline-inset`(DS2-6): 넓은 창에서 좌우 8을 더해 메시지 행(px-4)이
          // 판의 머리·컴포저와 같은 24 선에 선다(시안 A `.a-mbody` 좌우 24).
          // `talk-bleed`: 넓은 창에서는 대화가 떠 있는 머리와 입력칸 뒤로 지나간다(`talkInsets.ts`).
          // `overflow-clip`: `hidden`은 초점이 옮겨 갈 때 브라우저가 안쪽을 밀 수 있는 상자라, 입력칸 뒤로 들어간 몫만큼 목록이 통째로 올라간다.
          className="talk-bleed timeline-inset flex-1 overflow-clip timeline-strip"
          data-testid="chat-timeline"
          {...WARM_TALK}
        >
          <ConversationWallpaper />
          {hasChannel ? (
            <ChannelAudienceContext.Provider value={channelAudience}>
            <EditRequestContext.Provider value={editRequest.channel}>
            <FindHighlightContext.Provider value={find.highlight}>
            <RequestCardAsksProvider channelId={channelId ?? ""}>
            <Timeline
              projectNews={newsRoom(channel) ? timeline.projectNews : undefined}
              typingChannelId={offline ? null : channelId}
              tail={
                openCard ? (
                  <AiConnectCard
                    key={openCard.channelId}
                    line={openCard.line}
                    focusNonce={openCard.nonce}
                    offline={offline}
                    onClose={closeLocalCard}
                    claimFocus={claimCardFocus}
                  />
                ) : null
              }
              messages={cardsHeld ? NO_MESSAGES : messages}
              directory={directory}
              status={stressCount > 0 ? "ready" : cardsHeld ? "loading" : timeline.status}
              lastReadSeq={timelineUnread.lastReadSeq}
              unreadCount={timelineUnread.unreadCount}
              pending={stressCount > 0 ? undefined : timeline.pending}
              echoPins={stressCount > 0 ? undefined : timeline.echoPins}
              serverOffsetMs={timeline.serverOffsetMs}
              // B11 — the stress fixture renders synthetic rows with no server
              // row behind them, so the actions are withheld there rather than
              // offered and then failing on every click.
              reactions={stressCount > 0 ? undefined : timeline.reactions}
              pins={stressCount > 0 ? undefined : timeline.pins}
              unfurls={stressCount > 0 ? undefined : timeline.unfurls}
              onVisibleSeqRange={stressCount > 0 ? undefined : timeline.noteVisibleRange}
              actions={
                stressCount > 0
                  ? undefined
                  : {
                      myMemberId: session.member.id,
                      onToggleReaction: timeline.toggleReaction,
                      onTogglePin: timeline.togglePin,
                      onEditMessage: timeline.editMessage,
                      onDeleteMessage: timeline.deleteMessage,
                      onRemoveUnfurls: timeline.removeUnfurls,
                    }
              }
              onStartReached={stressCount > 0 ? undefined : timeline.loadOlder}
              olderFailed={stressCount > 0 ? false : timeline.olderFailed}
              onRetryOlder={timeline.retryOlder}
              onRetry={timeline.reload}
              onOpenThread={(message) => {
                setWorkOpen(false);
                setThread(message);
              }}
              onQuoteMessage={stressCount > 0 || archived ? undefined : onQuoteMessage}
              onJumpToMessage={onJumpToMessage}
              jumpHandleRef={timelineJump}
              entryAnchor={entryAnchor}
              onOpenWorkSession={openWorkSession}
              onResend={stressCount > 0 || archived ? undefined : onResend}
              onResendPending={stressCount > 0 ? undefined : timeline.resend}
              onDiscardPending={stressCount > 0 ? undefined : timeline.discard}
              loadCause={timeline.loadCause}
              failureKinds={timeline.failureKinds}
              onResendAllPending={stressCount > 0 ? undefined : timeline.resendAll}
              sendEntries={timeline.sendEntries}
              onPencilPending={stressCount > 0 ? undefined : onPencilPending}
              pencilBlocked={composerOccupied}
              onDiscardAllPending={stressCount > 0 ? undefined : timeline.discardAll}
              discardablePendingCount={timeline.discardableCount}
              channelKind={channel?.kind}
              channelArchived={archived}
              messageLayout={messageLayoutOf(bubbleChoice)}
              viewingThreadId={thread !== null && !workPanelOpen && windowForeground ? thread.id : null}
              channelName={calledName}
              channelTopic={channel?.topic}
              channels={channelsQuery.data}
              isChannelActiveMember={viewerIsActiveChannelMember}
              canResolveOriginRefs={viewerCanResolveOriginRefs}
              peer={peer}
              introFace={headFace}
              peerOnlyMine={peerOnlyMine}
              peerSilent={peerSilent}
              dmGroup={dmGroup}
              answersInTalk={answersInTalk}
              agentSide={agentSide.open}
              onReadingUp={companion ? setReadingUp : undefined}
              reachedStart={timeline.reachedStart}
              canAddMember={!archived && canAddChannelMemberNow(
                !directoryQuery.isPending,
                memberFor(directory, session.member.id)?.role,
                channel?.kind
              )}
              onAddMember={() => {
                if (channelId && channel)
                  openAddMember({
                    id: channelId,
                    name: channel.name ?? label,
                    kind: channel.kind === "private" ? "private" : "public",
                  });
              }}
              // 에이전트가 한 명도 없는 워크스페이스의 관리자에게만(#3697). 로스터가
              // 정착하기 전에는 모르므로 세우지 않는다.
              canConnectAgent={
                !archived &&
                canAddChannelMemberNow(
                  !directoryQuery.isPending,
                  memberFor(directory, session.member.id)?.role,
                  channel?.kind
                ) && countActiveAgents(directory.members) === 0
              }
              onConnectAgent={() => openAiConnectReentry("agents")}
              onStartWriting={archived || door.locked ? undefined : focusComposer}
              isPlayEntrance={timeline.isPlayEntrance}
              onEntranceConsumed={timeline.consumeEntrance}
              capUnmountedArrivals={timeline.capUnmountedArrivals}
              welcomePhase={welcome.phase}
              welcomeHoldWriteAction={welcome.holdWriteAction}
            />
            </RequestCardAsksProvider>
            </FindHighlightContext.Provider>
            </EditRequestContext.Provider>
            </ChannelAudienceContext.Provider>
          ) : (
            <Skeleton ready={!channelsQuery.isLoading} rows={6} className="p-4">
              {channelsQuery.isLoading ? null : channelsQuery.error ? (
                <LoadFailureBox
                  titleKey={CONNECTION_KEYS.loadChannelListTitle}
                  cause={causeOfFailure(channelsQuery.error, deviceOnlineNow())}
                  onRetry={() => void channelsQuery.refetch()}
                  testId="chat-channels-error"
                />
              ) : canCreate ? (
                <EmptyInvite
                  headline={formatMessage("chat.shell.emptyCreate")}
                  actions={
                    <Button
                      size="sm"
                      onClick={() => openCreateChannel()}
                      data-testid="chat-create-channel"
                    >
                      {formatMessage("chat.shell.createChannel")}
                    </Button>
                  }
                  testId="chat-no-channel"
                />
              ) : (
                <EmptyInvite
                  headline={formatMessage("chat.shell.empty")}
                  detail={formatMessage("chat.shell.emptyNoPermission")}
                  testId="chat-no-channel"
                />
              )}
            </Skeleton>
          )}
        </div>

        {dockOpen && stressCount === 0 && terminalDockProvided && (
          <TerminalDock channelId={channelId} onClose={closeDock} />
        )}

        {/* 폰에는 액션이 있다는 것을 말해 주는 것이 화면에 하나도 없었다
            (R2 H4). 손가락 기기에서만, 한 번만, 컴포저 바로 위에서. */}
        {/* 첫 대화 코메토 띠 (#2817, ADR-0193 D5): 컴포저 바로 위. 「폰에서도」 카드는 이제
            글 목록 위의 시작 카드 묶음 안에 서서(#6840, ADR-0193 D26) 이 자리를 나누지 않는다. */}
        {welcomeBandPhase && (
          <WelcomeKickoffStage
            phase={welcomeBandPhase}
            reducedMotion={welcome.reducedMotion}
            speaker={welcome.speaker}
            onExitComplete={welcome.onExitComplete}
          />
        )}
        {stressCount === 0 && channelId !== null && !door.locked && <LongPressHint />}
        {stressCount === 0 && archived && channel && (
          <ArchivedChannelFoot key={channel.id} workspaceId={workspaceId} channel={channel} selfRole={memberFor(directory, session.member.id)?.role} />
        )}
        {stressCount === 0 && channelId !== null && !archived && (
          <Composer
            channel={channel}
            workspaceId={workspaceId}
            channelId={channelId}
            directory={directory}
            channels={channelsQuery.groups.channels}
            channelLabel={calledName}
            // 조사를 정하는 사실 (#1384): DM 의 이름은 방 이름이 아니라 상대
            // 이름이라 「hermes에」가 아니라 「hermes에게」여야 한다. 상대가 명부에 없어
            // 「나간 멤버」여도 사람이다. 명부를 받는 중의 「불러오는 중」만 사람 이름이
            // 아니라서 에가 맞다(`channelLabelParts.kind`).
            // 이름을 붙이지 않은 여럿은 사람 이름을 이은 것이라 「에게」다.
            recipient={labelParts ? labelParts.group && !channel?.name ? "person" : labelRecipientKind(labelParts) : "place"}
            dmAgent={dmAgent}
            agentCompanion={companion !== null}
            answersInTalk={answersInTalk}
            quote={quote}
            onRestoreQuote={setQuote}
            onCancelQuote={() => setQuote(null)}
            onSend={timeline.send}
            personalCall={personalCall}
            onEditLast={editLastMessage}
          />
        )}
      </div>

      {channelId !== null && !workPanelOpen && (
        <ChannelAudienceContext.Provider value={channelAudience}>
        <ThreadPanel
          workspaceId={workspaceId}
          channelId={channelId}
          root={threadRoot}
          offline={offline}
          requestLanding={requestThreadLanding}
          realtime={realtime}
          directory={directory}
          channels={channelsQuery.groups.channels}
          originChannels={channelsQuery.data}
          reactions={timeline.reactions}
          pins={timeline.pins}
          actions={{
            myMemberId: session.member.id,
            onToggleReaction: timeline.toggleReaction,
            onTogglePin: timeline.togglePin,
            onEditMessage: timeline.editMessage,
            onDeleteMessage: timeline.deleteMessage,
          }}
          onOpenWorkSession={openWorkSession}
          onJumpToMessage={onJumpToMessage}
          isChannelActiveMember={viewerIsActiveChannelMember}
          canResolveOriginRefs={viewerCanResolveOriginRefs}
          isPlayEntrance={timeline.isPlayEntrance}
          onEntranceConsumed={timeline.consumeEntrance}
          onThreadRead={timeline.applyThreadRead}
          followable={threadsAreFollowable(channel?.kind)}
          readOnly={archived}
          onClose={() => {
            // 작업 패널의 onClose와 같은 이유 (#1431 · 아래 993-1004 주석): 이 서랍이
            // 덮어 `inert`로 만든 표면(chat-region) 안에 opener(답글 앵커)가 산다.
            // ThreadPanel.closePanel은 onClose() 뒤에 opener.focus()를 부르는데,
            // React는 언마운트 커밋 전까지 속성을 떼지 않으므로 그 focus()보다 먼저
            // 여기서 뗀다. `covered` 효과가 다시 맞춘다(뗄 게 없으면 no-op).
            // Presence stays mounted on this host so a new root can interrupt
            // the visual exit; parent state flips immediately (#1997 B-1).
            coveredRef.current?.removeAttribute("inert");
            setThread(null);
          }}
        />
        </ChannelAudienceContext.Provider>
      )}

      {workOpen && !thread && stressCount === 0 && !workPanelOpen && !dockOpen && (
        <WorkPanel
          channelId={channelId}
          scope={workScope}
          onScopeChange={changeWorkScope}
          selectedId={workSessionId}
          onSelectedIdChange={setWorkSessionId}
          controlIntentSessionId={workControlIntent}
          onControlIntentConsumed={() => setWorkControlIntent(null)}
          openingThreadId={openingWorkThreadId}
          threadOpenError={workThreadOpenError}
          onOpenThread={(workSession) => void openWorkSessionThread(workSession)}
          onClose={() => {
            // The panel hands the caret back to the toggle that opened it, and
            // that toggle lives in the surface this drawer just made `inert`.
            // React would not drop the attribute until the commit that unmounts
            // the panel, i.e. after that focus() call, so it comes off here
            // first. The effect above re-syncs and finds nothing to do.
            coveredRef.current?.removeAttribute("inert");
            workThreadRequestRef.current += 1;
            setOpeningWorkThreadId(null);
            setWorkThreadOpenError(null);
            setWorkOpen(false);
          }}
        />
      )}
    </div>
    </OpenRoom>
    </RoomDoorContext.Provider>
    </ExternalConnectSlot.Provider>
    </CommandSuggestSlot.Provider>
    </CascadeProvider>
  );
}
