import {canBlockMember} from '@momo/core/features/moderation/blocks';
import {defaultIdentityStatusKey, isDefaultIdentity} from '@momo/core/features/workspace/avatar';
import type {
  ChannelActionItem,
  ChannelActionKey,
} from '@momo/core/features/channels/actionModel';
import type {ChannelMediaItem} from '@momo/core/features/attachments/channelMedia';
import {agentOwnerBadge, isPersonalClassifiedAgent} from '@momo/core/features/agents/agentOwner';
import {canEditAgentIdentity} from '@momo/core/features/agents/hubModel';
import {canAddDmAgent} from '@momo/core/features/agents/dmAgents';
import {roleLabel, type RoleLabels} from '@momo/core/features/directory/model';
import {agentInviteJosa} from '@momo/core/features/hostedAgents/agentInvite';
import type {StatusDot as PeerStatus} from '@momo/core/features/presence/statusDot';
import {memberFor, memberNameParts, missingMemberLabelKey, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type Channel, type RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {
  Animated,
  Image,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type ViewToken,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {AVATAR_INITIAL_MAX_SCALE, EmptyState, ErrorState, HEAD_MAX_SCALE, Screen, Sentence} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE, HOME_ICON_SIZE, HOME_ICONS, MENU_ICONS} from '../../design/icons';
import {BackCircle, PageHeader} from '../../design/SheetChrome';
import {GroupHero, GroupRoster, type GroupInfo} from './GroupDmInfo';
import {CONFIRM_ARM_MS, ConfirmStep, GroupCard, ListRow, RowIcon} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {DM_AGENTS, font, line, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {EdgeSwipeBack, useLayerClose} from '../../nav/EdgeSwipeBack';
import {AttachmentViewer, type AttachmentViewerItemMeta} from '../attachments/AttachmentViewer';
import {
  channelMediaCellSize,
  chunkChannelMedia,
  classifyChannelMediaTile,
  formatChannelMediaShortCount,
} from '../attachments/channelMediaModel';
import {DmAgentTag} from '../agents/DmAgentTag';
import {forgetChannelAttachmentContent} from '../attachments/content';
import {useGridStage} from '../attachments/heroSource';
import {HiddenMediaTile, MediaGridTile, MediaSkeletonGrid} from '../attachments/MediaGridTile';
import {useChannelMediaFeed} from '../attachments/useChannelMedia';
import {
  BigFace,
  HeroMeta,
  memberChip,
  memberCustomStatus,
  ProfileHero,
  StatusChips,
  type ProfilePhoto,
} from '../directory/profileHero';
import {PROFILE_ICONS} from '../directory/profileIcons';
import {QuickAction, QuickActions} from '../../design/QuickActions';
import {SavedToast, useHomeToast} from '../home/HomeToast';
import {HuddleQuickAction} from '../huddle/HuddleQuickAction';
import {useOnline} from '../inbox/useOnline';
import {BarredFace, BlockedTag, Unblock} from '../moderation/BlockParts';
import {isBlocked, useHidden} from '../moderation/hiddenContext';
import {useShownMedia} from '../moderation/useShownMedia';
import {ProfileEditPage} from '../profile/ProfileEditPage';
import {faceSquareRadius, useFaceRing} from '../profile/ProfileFace';
import {Avatar, avatarInitialMetrics} from './Avatar';
import type {HeaderAgents} from './ConversationHeader';
import {CONV, headRow} from './convDesign';
import type {ChannelLeaveStep, DmLeaveStepView} from '../sidebar/useChannelRowActions';
import {DmAgentAddSheet, type DmAgentAdd} from './DmAgentAddSheet';
import {MoreMenu, useActionRows, type MenuOrigin} from './MoreMenu';

// =============================================================================
// 대화·채널 정보 페이지 (#4319, owner 10-27 — 머리 가운데 이름·상태 알약이 여는 곳).
//
// 시트가 아니라 **페이지**다(`phone-sheets.md` §1): 이름·상태·알림·복사·나가기가 한 화면에 모이고, 되돌아올 곳(대화)이 있다. 대화 화면 안의 **안쪽
// 장**이라 머리는 ‹ 뒤로(「대화로 돌아가기」)이고, 오른쪽에서 밀려 들어와(`enter="push"`) 왼쪽 가장자리 밀기·‹·VoiceOver 두 손가락 문지르기가 한 겹만
// 벗긴다(대화는 밑에 남는다 — 안쪽 `EdgeSwipeBack` 이 바깥을 무장 해제한다). 고정 목록(`PinListPanel`)처럼 대화 화면의 지역 상태로 서고, 층은 JSX 순서다.
//
//   얼굴 · 이름 · 상태(DM) 또는 `#` 얼굴 · 부제 · 주제(채널)
//   빠른 동작    [다른 대화에서 열었으면 메시지] · 허들 · 검색 · 알림 · 더 보기 — 되는 것만 선다(#8126, owner 12-23)
//   줄           [에이전트: 관리하는 사람 · 프로필 고치기 ›(이름을 바꿀 수 있는 사람만) · 에이전트 정보 ›] · 이메일(사람) · 고정한 메시지 › · 에이전트 추가 ›(DM) · 멤버 추가 ›(채널)
//   사진 · 동영상  세 칸 격자. 제목은 내려 읽는 동안 위에 붙고, 사진은 누른 칸에서 자라며 열리고 그 칸으로 닫힌다
//
// 사람 · 에이전트(코메토) · 채널이 같은 페이지 · 같은 부품이다. 파일 · 링크는 서버에 목록이 없어 자리도 세우지 않는다.
//
// ## 항목은 이 파일이 정하지 않는다
//
// 알림·복사·숨기기·나가기는 부르는 쪽이 코어 표(`conversationInfoActionItems`)의 답을 그대로 넘기고 여기는 **그리기만** 한다 — 낱말·차례·위험색·진행 낱말·
// 복사 영수증(「복사됨」)·내밀지 말지(`canLeaveChannel`·`dmCloseOffered`)가 모두 코어의 것이다. 알림은 빠른 동작이, 나머지는 「더 보기」 메뉴
// (`MoreMenu`, 대화 머리 ⋮ 와 같은 것)가 그린다. 나가기의 확인 단계도 그 메뉴 안이다.
// 이 페이지는 훅의 **둘째 인스턴스**를 읽는다(화면이 든다): 훅은 시트 쪽 이름(`active`)을 쥐는데, 정보 페이지의 복사 영수증·알림 실패·나가기 확인이 ⋮ 시트를
// 띄우면 안 된다. 그래서 `active` 를 그리는 데 안 쓰고 `copied`·`error`·`isPending`·`confirmingLeave`·`leave` 만 읽는다.
//
// **별표·섹션 이동은 없다**: 폰에 그 손이 없어서(`channelRowActions.ts` 의 「죽은 항목 금지」, `canStar: false`·`sectionCount: 0`) 코어 표가 입력으로 이미 막는다.
// 멤버 목록도 이 페이지의 것이 아니다(후속).
//
// ## 이 페이지의 카드는 모두 앞 아이콘을 갖는다 (`phone-sheets.md` §4)
//
// 한 표면의 카드는 모두 앞 아이콘을 갖거나 모두 갖지 않는다. 「더 보기」 메뉴의 줄도 모두 갖는다.
// =============================================================================

/** 보조기술이 이 페이지의 얼굴(`#` 표지)에 주는 이름. 눈으로 보는 표지라 낭독은 이름·부제가 말하고, 비공개만 낱말을 더한다. */
const PRIVATE_FACE_KEY = 'chat.info.privateChannel' as const;

export interface ConversationInfoPageProps {
  group?: GroupInfo;
  dmAgents?: RosterMember[];
  onRemoveDmAgent?: (id: string) => Promise<void>;
  kind: Channel['kind'];
  /** 대화의 이름 — DM 은 상대 이름, 채널은 `#` 없는 이름. */
  title: string;
  /** 이름 뒤에 대표 얼굴과 수로 서는 에이전트들(머리와 같은 것, #8126). */
  agents?: HeaderAgents;
  directory: Directory;
  /** 코어 표의 복사·알림·닫기·나가기(`conversationInfoActionItems`). */
  items: readonly ChannelActionItem[];
  confirmingLeave: boolean;
  isPending: (key: ChannelActionKey) => boolean;
  /** 알림·복사·닫기가 서버에서 거절됐을 때 그 자리에서 하는 말(토스트가 아니다). */
  error: string | null;
  leave: ChannelLeaveStep;
  onRun: (key: ChannelActionKey) => void;
  onConfirmLeave: () => void;
  onCancelLeave: () => void;
  /** 1:1 「대화 나가기」 확인 단계(훅의 `dmLeave`). 있으면 행 대신 선다. */
  dmLeave?: DmLeaveStepView | null;
  onConfirmDmLeave?: () => void;
  onCancelDmLeave?: () => void;
  /** 한 겹 벗긴다 — ‹·가장자리 밀기·두 손가락 문지르기가 모두 이 길을 지난다(들어온 길의 반대로 나간 뒤 한 번). */
  onClose: () => void;
  /** 이 대화를 부르는 이름의 주인(`dmCounterpart`): 1:1 의 상대, 또는 에이전트들과 함께 쓰는 그 사람. 얼굴·핸들·상태 칩이 이 사람의 것이다. 사람이 여럿이거나 모르면 얼굴이 비어 있다. */
  peer?: RosterMember | null;
  /** 상대가 내 개인 에이전트다(#8124). 관리하는 사람 대신 「나만 부를 수 있어요」를 말한다. */
  peerOnlyMine?: boolean;
  selfMemberId?: string | null;
  /** DM 상대의 상태 점(머리의 점과 같은 코어 판정 — 화면이 한 번 하고 둘이 나눠 쓴다). */
  status?: PeerStatus | null;
  /** 한 줄 상태의 만료를 가르는 시각. */
  nowMs: number;
  roleLabels?: RoleLabels;
  /** 채널의 한 줄 부제(`conversationSubtitle` — 「6명 · 김인턴 참여 중」). */
  subtitle?: string;
  /** 채널의 주제(코어 `normalizeChannelTopic` 을 지난 것). 비어 있으면 줄이 없다. */
  topic?: string;
  /** 「에이전트 정보」 문. 에이전트 DM 에서만 준다 — 주지 않으면 행이 서지 않는다. */
  onOpenAgent?: () => void;
  /** 큰 얼굴을 눌렀을 때 사진을 크게 보여 달라는 요청. 뷰어는 이 페이지가 아니라 대화 화면이 연다(층은 JSX 순서). 사진이 없는 얼굴은 눌리지 않는다. */
  onEnlargeAvatar?: (photo: ProfilePhoto) => void;
  /** 시안 I1-a: 대화 정보의 「멤버 추가」 줄. 비게스트 채널에서만 넘긴다. */
  onAddMember?: () => void;
  /** 「사진 · 동영상」 격자(#7678 · #8126). 보관된 대화 · 꺼진 서버에서는 주지 않아 숨긴다. `onOpen`은 날짜별로 보고 여러 장을 고르는 페이지다. */
  media?: {
    workspaceId: string;
    channelId: string;
    onOpen: () => void;
  };
  /** 빠른 동작 「메시지」 — 다른 대화에서 연 1:1 프로필(`PersonProfilePage`)만 준다. 그 대화 안에서 연 페이지에는 할 일이 없다. */
  onMessage?: () => void;
  messageBusy?: boolean;
  /** 그 사람의 이메일. 부르는 쪽이 코어 `profileEmail` 로 거른 값이다(게스트 시점에서는 없다, #5780). */
  email?: string;
  /** 빠른 동작 「검색」 — 이 대화 안에서 찾기. 주지 않으면 서지 않는다. */
  onOpenSearch?: () => void;
  /** 「고정한 메시지」 줄. `count`가 `null`이면 아직 모른다 — 세지 않고 줄만 선다. */
  pins?: {count: number | null; onOpen: () => void};
  /** 빠른 동작 「허들」. 되는지는 훅이 정한다 — 지금 판처럼 통화 부품이 없으면 서지 않는다. */
  huddle?: {channelId: string; selfMemberId: string};
  /** DM 의 「에이전트 추가」. 부를 것도 기다리는 것도 없으면 줄이 서지 않는다. */
  dmAgentAdd?: DmAgentAdd;
  /** 보고 있는 나. 내가 이름을 바꿀 수 있는 에이전트면 「프로필 고치기」 줄이 선다(확정 시안 3 A). */
  editor?: {workspaceId: string; memberId: string};
  /** 이 페이지 위에 다른 안쪽 장(「사진 · 동영상」)이 쌓여 덮였는가. 덮인 동안은 모달 경계와 낭독 초점을 윗장에 넘긴다. */
  covered?: boolean;
}

function noop(): void {}

/** 이 페이지의 큰 얼굴(pt). 설정 페이지의 얼굴(112)보다 한 단 작다 — 빠른 동작과 사진 첫 줄이 한 화면에 들어온다. */
const INFO_FACE = 92;
/** 내려 읽을 때 머리에 서는 작은 얼굴. */
const BAR_FACE = 30;
/** 큰 이름이 머리 뒤로 지나가는 동안 머리의 이름이 서는 스크롤 구간(pt). */
const BAR_NAME_FADE = [96, 128];
/** 처음에 그림을 받는 격자 줄 수 — 보이는 줄을 알기 전이다. */
const FIRST_MEDIA_ROWS = 3;
const VIEWABILITY_CONFIG = {itemVisiblePercentThreshold: 1} as const;

type MediaState = 'loading' | 'error' | 'offline' | 'empty' | 'revoked';
type InfoRow =
  | {kind: 'media-title'; key: string}
  | {kind: 'media-state'; key: string; state: MediaState}
  | {kind: 'media-row'; key: string; items: ChannelMediaItem[]; startIndex: number};

/** 내가 고칠 수 있는 에이전트인가. 기본 신원(코메토)의 이름은 부르는 이름과 함께 설정의 제 장에서 바꾼다. */
function editableAgent(peer: RosterMember | null | undefined, viewer: RosterMember | null): boolean {
  return peer?.kind === 'agent' && !isDefaultIdentity(peer) && viewer !== null && canEditAgentIdentity(viewer, peer);
}

export function ConversationInfoPage({
  onClose,
  covered: coveredFromHost = false,
  ...rest
}: ConversationInfoPageProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [editing, setEditing] = useState(false);
  const {toast, say} = useHomeToast(true);
  const {editor, peer, directory, group} = rest;
  const editable =
    editor !== undefined && !group && rest.kind === 'dm' && editableAgent(peer, memberFor(directory, editor.memberId));
  const covered = coveredFromHost || (editing && editable);
  return (
    <>
      {/* 스레드 패널·고정 목록과 같은 층·같은 제스처. 대화의 엣지 스와이프 래퍼와 부모-자식으로 겹치고 안쪽이 이긴다는 판정은 `EdgeSwipeBack` 이 스스로 한다. */}
      <EdgeSwipeBack
        accessibilityViewIsModal={!covered}
        style={styles.overlay}
        onBack={onClose}
        // 1:1 나가기 요청이 가는 동안은 가장자리 밀기로 물러나지 않는다(요청은 이미 나갔다). 꺼도 겹침 계산에는 남아 바깥 대화의 밀기가 대신 받지 않는다.
        enabled={!covered && rest.dmLeave?.pending !== true && !(rest.group && rest.leave.pending)}
        // 스택의 push 처럼 오른쪽에서 밀려 들어오고, ‹ 는 오른쪽으로 물러난다(동작 줄이기면 즉시).
        enter="push"
        testID="conversation-info-pane">
        <InfoBody onClose={onClose} covered={covered} {...rest} onEdit={editable ? () => setEditing(true) : undefined} />
        <SavedToast toast={toast} />
      </EdgeSwipeBack>
      {editing && editable && editor !== undefined && peer ? (
        <EdgeSwipeBack accessibilityViewIsModal style={styles.overlay} onBack={() => setEditing(false)} enter="push" testID="conversation-info-edit-pane">
          <ProfileEditPage
            workspaceId={editor.workspaceId}
            memberId={peer.id}
            mine={false}
            name={peer.displayName}
            directory={directory}
            backLabel={formatMessage('chat.header.back')}
            onBack={() => setEditing(false)}
            onSaved={() => say(formatMessage('settings.profile.saved'))}
          />
        </EdgeSwipeBack>
      ) : null}
    </>
  );
}

function InfoBody({
  group,
  dmAgents = [],
  onRemoveDmAgent,
  kind,
  title,
  agents,
  directory,
  items,
  confirmingLeave,
  isPending,
  error,
  leave,
  onRun,
  onConfirmLeave,
  onCancelLeave,
  dmLeave = null,
  onConfirmDmLeave,
  onCancelDmLeave,
  onClose,
  peer = null,
  peerOnlyMine = false,
  selfMemberId = null,
  status = null,
  nowMs,
  roleLabels,
  subtitle,
  topic,
  onOpenAgent,
  onEnlargeAvatar,
  onAddMember,
  media,
  onMessage,
  messageBusy = false,
  email,
  onOpenSearch,
  pins,
  huddle,
  dmAgentAdd,
  covered = false,
  onEdit,
}: Omit<ConversationInfoPageProps, 'editor'> & {onEdit?: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const {width} = useWindowDimensions();
  const online = useOnline();
  // ‹ · VoiceOver escape 는 같은 길로 한 겹만 벗긴다: 들어온 길의 반대로 물러난 뒤 `onClose`(층 밖에서는 곧바로 `onClose`).
  const closeLayer = useLayerClose();
  const leaveGoing = dmLeave?.pending === true || (!!group && leave.pending);
  // 「대화 나가기」 요청이 가는 동안 ‹ · escape 는 아무 일도 하지 않는다(요청은 이미 나갔다, 끝나면 영수증이 선다).
  const goBack = leaveGoing ? noop : closeLayer ?? onClose;
  const [groupEdit, setGroupEdit] = useState<string | null>(null);
  const [addingAgent, setAddingAgent] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreOrigin, setMoreOrigin] = useState<MenuOrigin | null>(null);
  // 사람 신고(ADR-0241 D11): 지금 있는 누구에게나, 이 서버에 신고가 있을 때만. 상대(`peer`)는 내가 아니다. 메뉴가 그 자리에서 한 장으로 바뀐다.
  const [reporting, setReporting] = useState(false);
  const {canReport, canBlock, blocks, me} = useHidden();
  const reportable = canReport && peer?.status === 'active';
  // 사람 차단(D6). 에이전트와 나에게는 없고, 떠나거나 멈춘 사람도 풀 수는 있다.
  const [blocking, setBlocking] = useState(false);
  const barred = canBlock && peer !== null && isBlocked(blocks, peer.id);
  const blockable = canBlock && !barred && canBlockMember(peer, me);
  const moreRef = useRef<View>(null);
  // 내보내기는 한 번 묻는다(머리의 판과 같은 물음, #8126).
  const [evictingId, setEvictingId] = useState<string | null>(null);
  const [dmPending, setDmPending] = useState(false);
  const [dmError, setDmError] = useState<string | null>(null);
  const evicting = dmAgents.find(agent => agent.id === evictingId);
  const askEvict = (id: string | null) => {
    setDmError(null);
    setEvictingId(id);
  };
  const removeAgent = async (id: string) => {
    if (!onRemoveDmAgent) return;
    setDmPending(true); setDmError(null);
    try { await onRemoveDmAgent(id); setEvictingId(null); }
    catch { setDmError(formatMessage('chat.info.removeAgentFailed')); }
    finally { setDmPending(false); }
  };

  // 나가기의 확인도 「더 보기」 메뉴 안이다(#8126). 훅이 확인 단계를 세우면(누른 뒤 예약을 세는 동안 메뉴를 닫았어도) 메뉴가 그것을 말한다.
  const menuOpen = moreOpen || (!group && confirmingLeave) || dmLeave !== null;
  const actions = useActionRows(isPending, onRun, 'conversation-info');
  const closeMore = () => {
    setMoreOpen(false);
    setReporting(false);
    setBlocking(false);
  };

  // ---- 사진 · 동영상 -----------------------------------------------------------------
  const feed = useChannelMediaFeed({
    workspaceId: media?.workspaceId ?? '',
    channelId: media?.channelId ?? '',
    online,
    enabled: media !== undefined,
  });
  const {veilOf, shown, shownTotal} = useShownMedia(feed);
  const {viewing, open: openViewer, close: closeViewer, register, measureSource, windowRef, coveredTop} = useGridStage();
  const accessRevoked = feed.accessRevoked;
  const mediaWorkspaceId = media?.workspaceId;
  const mediaChannelId = media?.channelId;
  useEffect(() => {
    closeViewer();
  }, [mediaWorkspaceId, mediaChannelId, closeViewer]);
  useEffect(() => {
    // 열람 권한이 회수되면 받아 둔 사진도 이 기기에서 거둔다(「사진 · 동영상」 페이지와 같다).
    if (!accessRevoked || mediaWorkspaceId === undefined || mediaChannelId === undefined) return;
    forgetChannelAttachmentContent(mediaWorkspaceId, mediaChannelId);
    closeViewer();
  }, [accessRevoked, mediaWorkspaceId, mediaChannelId, closeViewer]);

  const tileGap = space.xs / 2;
  const cellSize = channelMediaCellSize(width, tileGap);
  const showMedia = media !== undefined && !feed.surfaceDisabled;
  const rows = useMemo<InfoRow[]>(() => {
    if (!showMedia) return [];
    const state: MediaState | null = accessRevoked
      ? 'revoked'
      : feed.items.length > 0
        ? null
        : !online
          ? 'offline'
          : feed.status === 'ready'
            ? 'empty'
            : feed.status;
    return [
      {kind: 'media-title', key: 'media-title'},
      ...(state !== null
        ? [{kind: 'media-state' as const, key: `media-${state}`, state}]
        : chunkChannelMedia(feed.items).map(chunk => ({kind: 'media-row' as const, ...chunk}))),
    ];
  }, [showMedia, accessRevoked, online, feed.items, feed.status]);

  // 보이는 줄만 그림을 받는다(「사진 · 동영상」 페이지와 같은 규칙).
  const [viewableKeys, setViewableKeys] = useState<ReadonlySet<string> | null>(null);
  const onViewableItemsChanged = useRef(({viewableItems}: {viewableItems: ViewToken[]}) => {
    setViewableKeys(new Set(viewableItems.map(token => String(token.key))));
  }).current;

  const viewerMeta = useMemo<AttachmentViewerItemMeta[]>(() => {
    const fallback = formatMessage(missingMemberLabelKey(directory));
    return shown.map(entry => ({
      senderName: memberNameParts(directory, entry.message.authorMemberId, fallback).name,
      sentAtMs: entry.message.createdAtMs,
    }));
  }, [shown, directory, formatMessage]);
  const viewerImages = useMemo(() => shown.map(entry => entry.attachment), [shown]);

  // ---- 머리의 작은 이름 -------------------------------------------------------------
  const scrollY = useRef(new Animated.Value(0)).current;
  const onScroll = useMemo(
    () => Animated.event([{nativeEvent: {contentOffset: {y: scrollY}}}], {useNativeDriver: true}),
    [scrollY],
  );
  const barNameOpacity = useMemo(
    () => scrollY.interpolate({inputRange: BAR_NAME_FADE, outputRange: [0, 1], extrapolate: 'clamp'}),
    [scrollY],
  );

  const isDm = kind === 'dm';
  const isAgent = peer?.kind === 'agent';
  // 팀이 함께 쓰는 코메토에는 주인이 없다(#8092).
  const ownable = isAgent && !isDefaultIdentity(peer);
  const owner = peer ? memberFor(directory, peer.ownerHumanId ?? peer.owner?.id) : null;
  const ownerName = owner?.displayName.trim() || peer?.owner?.displayName.trim() || null;
  const personalOwner =
    isAgent &&
    peer !== null &&
    isPersonalClassifiedAgent(peer) &&
    selfMemberId !== null &&
    uuidEq(peer.ownerHumanId ?? peer.owner?.id, selfMemberId);
  const personalBadge =
    personalOwner && peer !== null
      ? agentOwnerBadge(peer, directory, selfMemberId, formatMessage('hostedAgents.invite.scopePersonal'))
      : null;
  // 기본 신원(코메토)이 잠든 동안의 상태 글(#6826). 다른 사람 프로필 시트와 같은 판정이다.
  const asleepKey = peer ? defaultIdentityStatusKey(peer) : null;
  const kindWord = peer
    ? isAgent
      ? formatMessage('chat.info.agentKind')
      : roleLabel(peer, roleLabels, formatMessage)
    : null;

  const mute = items.find(item => item.key === 'mute');
  const muted = mute?.muted === true;
  const rest = items.filter(item => item.key !== 'mute');
  const canAddAgent = !group && isDm && dmAgentAdd !== undefined && canAddDmAgent(dmAgentAdd.calls.picks);
  const agentTag = agents === undefined ? null : <DmAgentTag agents={agents.agents} directory={directory} />;
  const mediaCount = formatChannelMediaShortCount(formatMessage, feed.total, feed.totalCapped);

  const hero = isDm ? (
    <ProfileHero
      heading
      face={
        peer ? (
          <BarredFace barred={barred}>
            <BigFace
              member={peer}
              directory={directory}
              isAgent={isAgent}
              size={INFO_FACE}
              onEnlarge={onEnlargeAvatar}
              testID="conversation-info-face"
            />
          </BarredFace>
        ) : (
          <ChannelFace kind={kind} testID="conversation-info-face" />
        )
      }
      name={title}
      spokenName={agents?.spoken}
      tag={agentTag}
      nameTestID="conversation-info-name"
      meta={
        peer ? (
          <>
            <HeroMeta numberOfLines={2}>
              <Text testID="conversation-info-handle">{`@${peer.handle}`}</Text>
              {kindWord ? (
                <>
                  <Text>{' · '}</Text>
                  <Text testID="conversation-info-role">{kindWord}</Text>
                </>
            ) : null}
            {personalBadge !== null ? (
              <>
                <Text>{' · '}</Text>
                <Text testID="conversation-info-personal-badge">{personalBadge}</Text>
              </>
            ) : null}
          </HeroMeta>
          {isAgent && peer.tagline?.trim() ? (
            <Sentence style={styles.tagline} testID="conversation-info-tagline">
              {peer.tagline.trim()}
            </Sentence>
          ) : null}
          </>
        ) : null
      }
      chips={
        barred ? (
          <BlockedTag />
        ) : peer ? (
          <StatusChips
            chip={memberChip(formatMessage, peer, status)}
            custom={memberCustomStatus(peer, nowMs)}
            ids={{
              chip: 'conversation-info-status',
              dot: 'conversation-info-status-dot',
              custom: 'conversation-info-status-text',
            }}
          />
        ) : null
      }
    />
  ) : (
    <ProfileHero
      heading
      face={<ChannelFace kind={kind} testID="conversation-info-face" />}
      name={title}
      spokenName={agents?.spoken}
      tag={agentTag}
      nameTestID="conversation-info-name"
      meta={
        <>
          {subtitle ? (
            <HeroMeta numberOfLines={2} testID="conversation-info-subtitle">
              {subtitle}
            </HeroMeta>
          ) : null}
          {topic ? (
            <Sentence style={styles.topic} testID="conversation-info-topic">
              {topic}
            </Sentence>
          ) : null}
        </>
      }
    />
  );

  const moreAction = (
    <QuickAction
      ref={moreRef}
      icon={HOME_ICONS.more}
      iconSize={HOME_ICON_SIZE.more}
      label={formatMessage('mobile.profile.more')}
      onPress={() => {
        // 메뉴는 누른 동그라미에서 자란다. 재기는 바로 답한다 — 답하지 않으면 메뉴만 선다.
        setMoreOrigin(null);
        moreRef.current?.measureInWindow?.((x, y, w, h) => {
          if (h > 0) setMoreOrigin({anchor: {x, y, width: w, height: h}, held: moreAction});
        });
        setMoreOpen(true);
      }}
      testID="conversation-info-more"
    />
  );
  const quickActions = group && confirmingLeave ? (
    <ConfirmStep
      headline={formatMessage('memberList.groupDm.leave')} detail="" focusCancel
      cancelLabel={formatMessage('common.action.cancel')} confirmLabel={formatMessage('channels.dmLeave.confirm')}
      pendingLabel={formatMessage('channels.dmLeave.busy')} pending={leave.pending} cancelDisabled={leave.pending}
      confirmDisabled={!online} error={leave.error} onCancel={onCancelLeave} onConfirm={onConfirmLeave}
      testID="group-leave-step" cancelTestID="group-leave-cancel" confirmTestID="group-leave-confirm"
    />
  ) : (
    <QuickActions>
      {group?.onAdd && (
        <QuickAction icon={PROFILE_ICONS.userPlus} iconSize={CONV_ICON_SIZE.search}
          label={formatMessage('memberList.groupDm.add')} onPress={group.onAdd} testID="group-add" />
      )}
      {onMessage !== undefined ? (
        <QuickAction
          icon={CONV_ICONS.message}
          iconSize={CONV_ICON_SIZE.message}
          label={formatMessage('mobile.faceCard.message')}
          accessibilityLabel={formatMessage(messageBusy ? 'directory.profile.messageBusy' : 'directory.profile.message')}
          busy={messageBusy}
          onPress={() => {
            if (!messageBusy) onMessage();
          }}
          testID="conversation-info-message"
        />
      ) : null}
      {!group && huddle !== undefined ? (
        <HuddleQuickAction
          channelId={huddle.channelId}
          selfMemberId={huddle.selfMemberId}
          agentDm={isAgent}
          offline={!online}
        />
      ) : null}
      {onOpenSearch !== undefined ? (
        <QuickAction
          icon={CONV_ICONS.search}
          iconSize={CONV_ICON_SIZE.search}
          label={formatMessage('mobile.profile.search')}
          onPress={onOpenSearch}
          testID="conversation-info-search"
        />
      ) : null}
      {mute !== undefined ? (
        <QuickAction
          icon={muted ? CONV_ICONS.bellOff : CONV_ICONS.bell}
          iconSize={muted ? CONV_ICON_SIZE.bellOff : CONV_ICON_SIZE.bell}
          label={formatMessage(muted ? 'mobile.profile.notificationsOff' : 'mobile.profile.notifications')}
          // 눈에는 「꺼짐」이지만 스위치의 이름은 늘 「알림」이다 — 켜짐 · 꺼짐은 스위치 상태가 말한다.
          accessibilityLabel={formatMessage('mobile.profile.notifications')}
          checked={!muted}
          filled={muted}
          busy={isPending('mute')}
          onPress={() => onRun('mute')}
          testID={`conversation-info-${mute.testKey}`}
        />
      ) : null}
      {group ? (
        <QuickAction icon={CONV_ICONS.leave} iconSize={CONV_ICON_SIZE.leave} danger
          label={formatMessage('channels.dmLeave.confirm')} accessibilityLabel={formatMessage('channels.dmLeave.action')}
          disabled={isPending('mute')} onPress={() => onRun('leave')} testID="group-leave" />
      ) : rest.length > 0 || reportable || blockable || barred ? (
        moreAction
      ) : null}
    </QuickActions>
  );

  const sections = (
    <>
      {/* 메뉴가 선 동안의 실패는 메뉴가 말한다. */}
      {error !== null && !menuOpen ? (
        <Sentence accessibilityRole="alert" style={styles.error} testID="conversation-info-error">
          {error}
        </Sentence>
      ) : null}
      {ownable || onEdit !== undefined || (isAgent && onOpenAgent !== undefined) || email !== undefined || pins !== undefined || canAddAgent || (!isDm && onAddMember !== undefined) ? (
        <GroupCard inset="icon" testID="conversation-info-doors">
          {ownable ? (
            <ListRow
              leading={<RowIcon source={PROFILE_ICONS.user} />}
              title={
                peerOnlyMine
                  ? formatMessage('timeline.emptyChannel.dmDetailOnlyMe')
                  : personalBadge !== null
                    ? personalBadge
                    : ownerName !== null
                      ? formatMessage('chat.info.owner', {name: ownerName})
                      : formatMessage('chat.info.ownerUnknown')
              }
              testID="conversation-info-owner"
            />
          ) : null}
          {onEdit !== undefined ? (
            <ListRow
              leading={<RowIcon source={PROFILE_ICONS.pencil} />}
              title={formatMessage('settings.profile.edit')}
              accessory="chevron"
              onPress={onEdit}
              testID="conversation-info-edit"
            />
          ) : null}
          {isAgent && onOpenAgent !== undefined ? (
            <ListRow
              leading={<RowIcon source={MENU_ICONS.agent} />}
              title={formatMessage('chat.info.agentInfo')}
              detail={asleepKey !== null ? formatMessage(asleepKey) : undefined}
              accessory="chevron"
              accessibilityHint={formatMessage('chat.info.agentInfoHint')}
              onPress={onOpenAgent}
              testID="conversation-info-agent-open"
            />
          ) : null}
          {email !== undefined ? (
            <ListRow
              leading={<RowIcon source={PROFILE_ICONS.mail} />}
              title={formatMessage('directory.profile.emailLabel')}
              value={email}
              testID="conversation-info-email"
            />
          ) : null}
          {pins !== undefined ? (
            <ListRow
              leading={<RowIcon source={PROFILE_ICONS.pin} />}
              title={formatMessage('timeline.pins.listNone')}
              value={pins.count !== null && pins.count > 0 ? formatMessage('attachments.mediaList.countShort', {count: pins.count}) : undefined}
              accessory="chevron"
              onPress={pins.onOpen}
              testID="conversation-info-pins"
            />
          ) : null}
          {canAddAgent ? (
            <ListRow
              leading={<RowIcon source={PROFILE_ICONS.userPlus} />}
              title={formatMessage('hostedAgents.quickAdd.mentionAddRow')}
              accessory="chevron"
              onPress={() => setAddingAgent(true)}
              testID="conversation-info-add-agent"
            />
          ) : null}
          {!isDm && onAddMember !== undefined ? (
            <ListRow
              leading={<RowIcon source={PROFILE_ICONS.userPlus} />}
              title={formatMessage('hostedAgents.quickAdd.channelInfoAddMember')}
              accessory="chevron"
              onPress={onAddMember}
              testID="conversation-info-add-member"
            />
          ) : null}
        </GroupCard>
      ) : null}
      {!group && dmAgents.length > 0 && onRemoveDmAgent ? (
        <GroupCard inset="icon" label={formatMessage('chat.info.dmAgents')} testID="conversation-info-dm-agents">
          {evicting !== undefined ? (
            <ConfirmStep
              // 이 카드가 곧 확인의 그릇이다.
              inMenu
              confirmArmMs={CONFIRM_ARM_MS}
              headline={formatMessage('hostedAgents.invite.evictTitle', {name: evicting.displayName, josa: agentInviteJosa(evicting.displayName)})}
              detail={formatMessage('chat.dmAgents.removeBody')}
              error={dmError}
              confirmLabel={formatMessage('hostedAgents.invite.evict')}
              pendingLabel={formatMessage('hostedAgents.invite.evicting')}
              cancelLabel={formatMessage('common.action.cancel')}
              pending={dmPending}
              cancelDisabled={dmPending}
              onCancel={() => askEvict(null)}
              onConfirm={() => { void removeAgent(evicting.id); }}
              testID="dm-agent-remove-ask"
              errorTestID="dm-agent-remove-error"
              cancelTestID="dm-agent-remove-cancel"
              confirmTestID="dm-agent-remove-confirm"
            />
          ) : (
            dmAgents.map(agent => (
              <ListRow
                key={agent.id}
                leading={<RowIcon source={MENU_ICONS.agent} />}
                title={formatMessage('chat.info.removeAgent', {name: agent.displayName, handle: agent.handle})}
                tone="danger"
                onPress={() => askEvict(agent.id)}
                testID="dm-agent-remove"
              />
            ))
          )}
        </GroupCard>
      ) : null}
    </>
  );

  const renderRow = ({item: row, index}: ListRenderItemInfo<InfoRow>): React.JSX.Element | null => {
    if (media === undefined) return null;
    if (row.kind === 'media-title') {
      const nothingThere = feed.status === 'ready' && online && feed.items.length === 0;
      return (
        <View
          onLayout={(event: LayoutChangeEvent) => { coveredTop.current = event.nativeEvent.layout.height; }}
          style={styles.mediaTitle}
          testID="conversation-info-media">
          <ListRow
            title={formatMessage('attachments.mediaList.title')}
            value={accessRevoked || nothingThere ? undefined : (mediaCount ?? undefined)}
            accessory={nothingThere ? 'none' : 'chevron'}
            accessibilityHint={nothingThere ? undefined : formatMessage('chat.info.mediaHint')}
            // 아직 아무것도 없으면 열어도 같은 말뿐이라 문을 두지 않는다.
            onPress={nothingThere ? undefined : media.onOpen}
            testID="conversation-info-media-row"
          />
        </View>
      );
    }
    if (row.kind === 'media-state') return <MediaStateRow state={row.state} cellSize={cellSize} onRetry={feed.retry} />;
    const visible = viewableKeys !== null && viewableKeys.size > 0 ? viewableKeys.has(row.key) : index <= FIRST_MEDIA_ROWS;
    return (
      <View style={styles.mediaRow} testID={`conversation-info-${row.key}`}>
        {row.items.map(entry => veilOf(entry) !== null ? <HiddenMediaTile key={entry.attachment.id} size={cellSize} mark={veilOf(entry)} /> : (
          <MediaGridTile
            key={entry.attachment.id}
            workspaceId={media.workspaceId}
            channelId={media.channelId}
            item={entry}
            size={cellSize}
            visible={visible}
            registerSource={register}
            onPress={() =>
              openViewer(
                shown.indexOf(entry),
                entry.attachment.id,
                classifyChannelMediaTile(entry.attachment) === 'image',
              )
            }
          />
        ))}
      </View>
    );
  };

  return (
    // VoiceOver 의 두 손가락 문지르기는 한 겹만 벗긴다 — 대화(밑의 층)까지 올라가지 않는다.
    <View
      style={styles.root}
      accessibilityElementsHidden={covered}
      importantForAccessibility={covered ? 'no-hide-descendants' : 'auto'}
      onAccessibilityEscape={goBack}
      testID="conversation-info-page">
      <Screen>
        {group ? (
          <PageHeader title={formatMessage('chat.menu.infoConversation')} testID="conversation-info-header"
            back={{label: formatMessage('chat.info.back'), onPress: goBack, disabled: leaveGoing, testID: 'conversation-info-back'}} />
        ) : (
          <View style={styles.bar} testID="conversation-info-header">
            {/* 이 페이지는 대화 위에 쌓인 안쪽 장이라 X 가 아니라 ‹ 이다(`phone-sheets.md` §3). 이름은 어디로 가는지 말한다. */}
            <BackCircle
              label={formatMessage('chat.info.back')}
              onPress={goBack}
              // 1:1 나가기 요청이 가는 동안은 돌아가지 않는다(요청은 이미 나갔다) — 흐리고 잠김으로 읽힌다(#5903).
              disabled={leaveGoing}
              testID="conversation-info-back"
            />
            {/* 큰 이름이 머리 뒤로 지나가면 작은 얼굴과 이름이 선다. 제목은 큰 이름이 이미 읽히므로 낭독에서는 뺀다. */}
            <Animated.View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              pointerEvents="none"
              style={[styles.barWho, {opacity: barNameOpacity}]}
              testID="conversation-info-bar-name">
              {peer ? (
                <Avatar directory={directory} memberId={peer.id} size={BAR_FACE} squareRadius={isAgent ? faceSquareRadius(BAR_FACE) : undefined} />
              ) : (
                <ChannelFace kind={kind} size={BAR_FACE} />
              )}
              <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={styles.barName}>
                {title}
              </Text>
              {agents && <DmAgentTag agents={agents.agents} directory={directory} style={styles.barTag} />}
            </Animated.View>
            <View style={styles.barEnd} />
          </View>
        )}
        <View ref={windowRef} collapsable={false} style={styles.root}>
          <Animated.FlatList<InfoRow>
            data={rows}
            automaticallyAdjustKeyboardInsets={group ? true : undefined}
            keyboardShouldPersistTaps={group ? 'handled' : undefined}
            extraData={viewableKeys}
            keyExtractor={rowKey}
            renderItem={renderRow}
            // 머리 다음 첫 줄(「사진 · 동영상」)이 내려 읽는 동안 위에 붙는다. 목록 머리가 0번이라 1이다.
            stickyHeaderIndices={rows.length > 0 ? STICKY_MEDIA_TITLE : undefined}
            onScroll={onScroll}
            scrollEventThrottle={16}
            viewabilityConfig={VIEWABILITY_CONFIG}
            onViewableItemsChanged={onViewableItemsChanged}
            onEndReached={showMedia && feed.nextCursor !== null && online ? feed.loadMore : undefined}
            onEndReachedThreshold={0.4}
            contentContainerStyle={{paddingBottom: Math.max(insets.bottom, space.lg) + space.lg}}
            ListHeaderComponent={
              <View style={styles.content}>
                {group ? <GroupHero group={group} directory={directory} size={INFO_FACE} online={online}
                  confirming={confirmingLeave} edit={groupEdit} setEdit={setGroupEdit} /> : hero}
                {groupEdit === null && quickActions}
                {group && <GroupRoster group={group} directory={directory} />}
                {sections}
              </View>
            }
            ListFooterComponent={
              !showMedia ? null : feed.loadingMore ? (
                <MediaSkeletonGrid cellSize={cellSize} rowCount={1} testID="conversation-info-media-loading-more" />
              ) : feed.loadMoreError ? (
                <ErrorState
                  headline={formatMessage('attachments.mediaList.loadMoreFailed')}
                  onRetry={feed.retryLoadMore}
                  retryLabel={formatMessage('attachments.mediaList.retry')}
                  testID="conversation-info-media-more-error"
                />
              ) : null
            }
            testID="conversation-info-scroll"
          />
        </View>
      </Screen>

      <MoreMenu
        open={menuOpen}
        origin={moreOrigin}
        end
        near={[
          ...actions(rest, ['copy-name', 'copy-link', 'copy-id', 'close-dm']),
          ...(reportable ? [{testID: 'conversation-info-report', icon: 'flag' as const, title: formatMessage('moderation.report.action'), press: () => setReporting(true)}] : []),
          ...(blockable ? [{testID: 'conversation-info-block', icon: 'block' as const, title: formatMessage('moderation.block.action'), danger: true, press: () => setBlocking(true)}] : []),
          ...(barred
            ? [{
                testID: 'conversation-info-unblock',
                icon: 'revert' as const,
                title: formatMessage('moderation.block.undo'),
                press: closeMore,
                node: <Unblock memberId={peer.id} testID="conversation-info-unblock" />,
              }]
            : []),
          ...actions(rest, ['leave', 'leave-dm']),
        ]}
        confirm={
          reporting && peer !== null ? {kind: 'report', member: peer, onBlocked: closeMore}
            : blocking && peer !== null ? {kind: 'block', member: peer, onCancel: () => setBlocking(false), onDone: closeMore}
            : dmLeave !== null && onConfirmDmLeave && onCancelDmLeave
            ? {kind: 'dm', step: dmLeave, onConfirm: onConfirmDmLeave, onCancel: onCancelDmLeave}
            : confirmingLeave
              ? {kind: 'channel', channelKind: kind, ...leave, onConfirm: onConfirmLeave, onCancel: onCancelLeave}
              : null
        }
        error={error}
        accessibilityLabel={formatMessage('mobile.profile.more')}
        dismissLabel={formatMessage('mobile.profile.moreClose')}
        prefix="conversation-info-more"
        confirmPrefix="conversation-info"
        testID="conversation-info-more-sheet"
        onClose={() => {
          closeMore();
          if (dmLeave !== null) onCancelDmLeave?.();
          else if (confirmingLeave) onCancelLeave();
        }}
      />
      {addingAgent && dmAgentAdd !== undefined ? (
        <DmAgentAddSheet add={dmAgentAdd} directory={directory} onClose={() => setAddingAgent(false)} />
      ) : null}
      {media !== undefined && !accessRevoked && viewing !== null && viewerImages.length > 0 ? (
        <AttachmentViewer
          workspaceId={media.workspaceId}
          channelId={media.channelId}
          images={viewerImages}
          startIndex={viewing.index}
          origin={viewing.origin}
          originPending={viewing.pending}
          measureSource={measureSource}
          itemMeta={viewerMeta}
          positionFormat="fraction"
          totalCount={shownTotal}
          totalCapped={feed.totalCapped}
          lazy
          onClose={closeViewer}
        />
      ) : null}
    </View>
  );
}

const STICKY_MEDIA_TITLE = [1];
const rowKey = (row: InfoRow): string => row.key;

/** 격자 자리의 상태 넷(불러오는 중 · 없음 · 오프라인 · 실패)과 열람 회수. 문장은 「사진 · 동영상」 페이지와 같다. */
function MediaStateRow({
  state,
  cellSize,
  onRetry,
}: {
  state: MediaState;
  cellSize: number;
  onRetry: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const testID = `conversation-info-media-${state}`;
  switch (state) {
    case 'loading':
      return (
        <View accessible accessibilityLabel={formatMessage('attachments.mediaList.loading')} accessibilityState={{busy: true}}>
          <MediaSkeletonGrid cellSize={cellSize} rowCount={2} testID={testID} />
        </View>
      );
    case 'error':
      return (
        <ErrorState
          headline={formatMessage('attachments.mediaList.errorHeadline')}
          detail={formatMessage('attachments.mediaList.errorDetail')}
          onRetry={onRetry}
          retryLabel={formatMessage('attachments.mediaList.retry')}
          testID={testID}
        />
      );
    case 'offline':
      return (
        <EmptyState
          headline={formatMessage('attachments.mediaList.offlineHeadline')}
          detail={formatMessage('attachments.mediaList.offlineEmptyDetail')}
          testID={testID}
        />
      );
    case 'revoked':
      return <EmptyState headline={formatMessage('mobile.fileCard.failUnavailable')} testID={testID} />;
    case 'empty':
      return (
        <EmptyState
          headline={formatMessage('attachments.mediaList.emptyHeadline')}
          detail={formatMessage('attachments.mediaList.emptyDetail')}
          testID={testID}
        />
      );
  }
}

/**
 * 채널의 얼굴 — 에이전트의 얼굴과 같은 비율의 둥근 사각 안에 `#`. 글자라 어느 크기에서도 선명하다(22pt 로 구운 `#` 글리프를
 * 키우면 흐려진다 — `phone-sheets.md` §4). 비공개는 22pt 자물쇠가 배지로 앉는다(원래 크기 그대로라 선명하다).
 */
function ChannelFace({
  kind,
  size = INFO_FACE,
  testID,
}: {
  kind: Channel['kind'];
  size?: number;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const ring = useFaceRing();
  // 머리의 작은 얼굴에는 배지가 앉을 자리가 없다 — 큰 얼굴이 이미 말했다.
  const isPrivate = kind === 'private' && size === INFO_FACE;
  return (
    <View
      accessible={isPrivate}
      accessibilityLabel={isPrivate ? formatMessage(PRIVATE_FACE_KEY) : undefined}
      style={[styles.channelFace, ring, {width: size, height: size, borderRadius: faceSquareRadius(size)}]}
      testID={testID}>
      {kind === 'dm' ? null : (
        <Text
          accessibilityElementsHidden
          importantForAccessibility="no"
          // 이니셜과 같은 처지다 — 상자에 갇힌 표지라 큰 글씨에서도 안에 머문다(`Avatar` 의 이니셜이 같은 상한을 쓴다).
          maxFontSizeMultiplier={AVATAR_INITIAL_MAX_SCALE}
          style={[styles.channelHash, avatarInitialMetrics(size)]}>
          #
        </Text>
      )}
      {isPrivate ? (
        <View style={styles.lockBadge}>
          <Image
            accessibilityElementsHidden
            source={HOME_ICONS.lock}
            style={styles.lock}
            testID="conversation-info-lock"
          />
        </View>
      ) : null}
    </View>
  );
}

const LOCK_BADGE = 40;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1},
    // 대화 화면 전체(안전 영역까지)를 덮는 한 겹. 불투명해야 밑의 대화가 비치지 않는다.
    overlay: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: color.bg,
    },
    // 설정 페이지 본문과 같은 거터·카드 사이 간격(16). 라벨·카드 사이 8 은 부품(`GroupCard`)이 쥔다.
    content: {
      paddingTop: space.xs,
      paddingBottom: space.lg,
      paddingHorizontal: SAFE_GUTTER,
      gap: space.lg,
    },
    // 머리 줄 — 밑에 있는 대화의 머리와 같은 줄이라, 들어오고 나갈 때 뒤로 단추가 제자리다. 가운데 이름만 내려 읽을 때 선다.
    bar: headRow,
    barWho: {flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.sm},
    barTag: {marginLeft: DM_AGENTS.tagBefore - space.sm},
    barName: {flexShrink: 1, fontSize: font.heading, fontWeight: '600', color: color.text},
    barEnd: {width: CONV.circle},
    // 붙어 있는 동안 밑으로 지나가는 사진이 비치지 않게 바닥색으로 채운다.
    mediaTitle: {
      backgroundColor: color.bg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: color.border,
    },
    mediaRow: {flexDirection: 'row', gap: space.xs / 2, marginTop: space.xs / 2},
    error: {fontSize: font.label, color: color.danger, lineHeight: line.label},
    topic: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
      textAlign: 'center',
    },
    tagline: {marginTop: space.xs, fontSize: font.body, lineHeight: line.body, color: color.text, textAlign: 'center'},
    channelFace: {
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.surface,
    },
    // 얼굴 안의 `#` — 크기는 이니셜이 큰 얼굴에서 크는 비율 그대로(`avatarInitialMetrics`, 위 JSX 가 얹는다).
    channelHash: {fontWeight: '700', color: color.textMuted},
    // 자물쇠 배지: 얼굴 오른쪽 아래에 걸친다(`StatusDot` 이 아바타 모서리에 앉는 것과 같은 자리).
    lockBadge: {
      position: 'absolute',
      right: -space.xs,
      bottom: -space.xs,
      width: LOCK_BADGE,
      height: LOCK_BADGE,
      borderRadius: LOCK_BADGE / 2,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.surface,
      borderWidth: 1,
      borderColor: color.textFaint,
    },
    lock: {width: HOME_ICON_SIZE.lock, height: HOME_ICON_SIZE.lock, tintColor: color.text},
  });
