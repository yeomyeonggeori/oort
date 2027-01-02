import {ApiError, followThread, markThreadRead, unfollowThread, uuidEq, type Channel, type Message} from '@momo/core/lib/api';
import {createThreadReadSender} from '@momo/core/features/timeline/threadRead';
import {
  createThreadFollowController,
  threadFollowCopy,
} from '@momo/core/features/timeline/threadFollow';
import {readSignalSeq} from '@momo/core/features/timeline/threadSummary';
import {THREAD_COMPOSER_PLACEHOLDER_KEY} from '@momo/core/features/chat/composerCopy';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef} from 'react';
import {AccessibilityInfo, Animated, StyleSheet, type TextInput, View, type LayoutChangeEvent} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {ErrorState, NoticeBlock, Screen} from '../../design/atoms';
import {TOUCH_TARGET, type Palette} from '../../design/tokens';
import {usePalette, useStyles} from '../../design/theme';
import {EdgeSwipeBack, useLayerClose} from '../../nav/EdgeSwipeBack';
import {Composer, type ComposerSendOptions} from './Composer';
import {ConversationHeader} from './ConversationHeader';
import {conversationFloor} from './bubble';
import {CONV} from './convDesign';
import {ConversationLayout} from './ConversationLayout';
import {readDraft, seedDraft, threadDraftKey, useDraftFilled} from './drafts';
import {LockedDock} from './LockedDock';
import {useRoomDoor} from './roomDoor';
import {adoptSentAttachments, attachmentSurfaceKey} from '../attachments/draftStore';
import {useConnectionGates} from '../connection/useConnectionGates';
import {threadArrivalSurface} from './sendArrival';
import {Timeline} from './Timeline';
import type {WorkRequestOpen} from '@momo/core/features/timeline/commandSuggest';
import type {SignalStateSnapshot} from '@momo/core/features/timeline/signal';
import type {MessageRowActions} from './MessageRow';
import type {UseTimelineResult} from './useTimeline';
import type {MemoryEvidenceLink} from '@momo/core/features/memory/model';
import {MissedDigestCard} from '../memory/MissedDigestCard';
import type {ApprovalGate, ApprovalReceipt} from './approvalGate';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import {hasAgentRequest} from './requestLoop';
import {useAppForeground} from '../readState/useViewingBeat';
import {useFormatMessage} from '../../i18n/useFormatMessage';

// =============================================================================
// 스레드 — 한 메시지 아래에 달린 답글들.
//
// ## 이것은 두 번째 타임라인이 아니다
//
// 답글은 `rootId` 가 붙은 **이 채널의 메시지**다. 서버의 채널 히스토리 질의는
// 답글을 걸러내지 않고(`list_channel_page` 에 `root_id IS NULL` 술어가 없다),
// 레일도 같은 채널로 배달한다. 그래서 이 화면은 저장소를 새로 갖지 않고
// `useTimeline` 의 상태를 **거른다**. 얻는 것은 목록 하나가 아니라 일관성이다:
// 반응 맵도, seq 접기도, 에코 정착 규칙도 채널과 스레드가 같은 것을 본다 —
// 한 화면 건너에서 같은 메시지가 다른 이야기를 할 수 없다.
//
// ## 목록은 `Timeline` 그대로다
//
// 새 리스트를 쓰지 않는다. `Timeline` 은 이미 이 제품이 실측으로 얻은 두 가지를
// 지고 있다: **정방향**(뒤집힌 리스트는 실기기에서 46~91px 튀었고 정방향은
// 0px), 그리고 프리펜드 위치 보정(`maintainVisibleContentPosition`). 스레드에
// 새 리스트를 쓰면 그 두 증명을 처음부터 다시 해야 하고, 뒤집힌 리스트를 막는
// 가드도 새 파일에서 다시 지켜야 한다. 루트를 첫 메시지로 얹으면 seq 순서가 그대로
// 맞으므로, 스레드는 「메시지가 다르게 걸러진 Timeline」이 된다.
//
// ## 루트에는 「답글 달기」가 없다 — 답글에도 없다
//
// 이미 스레드 안이므로 루트의 답글 진입점은 자기 자신을 여는 문이고, 답글은
// 애초에 루트가 될 수 없다(코어 `canReplyToMessage`: 서버가 "thread root must be
// a top-level message" 로 거절한다). 그래서 이 화면의 행에는 `onOpenThread` 를
// 주지 않는다 — 코어가 이미 아는 규칙을 화면에서 다시 판정하지 않고, 진입점을
// 뺌으로써 표현한다.
// =============================================================================

/** 근거 착지 토큰의 시작. 알림 착지 토큰(1부터 오른다)과 겹치지 않는 대역이다. */
const EVIDENCE_TOKEN_BASE = 1_000_000;

export function ThreadPanel({
  dmAgent,
  root,
  pencilClientMsgId,
  workspaceId,
  channelId,
  channelKind, dmGroup,
  landOn,
  place,
  agents,
  notice,
  timeline,
  directory,
  channels,
  myMemberId,
  nowMs,
  onClose,
  onReplySent,
  onOpenProfile,
  covered = false,
  onReaderTookList,
  memory,
  approvalGates,
  asking,
  approvalReceipts,
  approvalsProvided,
  onApprovalSettled,
  onOpenMessage,
  onOpenWorkRequest,
  signalStates,
  signalActions,
  followable = true,
}: {
  /** 되살린 실패 답글은 원글이 아직 대화 목록에 없을 수 있다. */
  dmAgent?: Directory['members'][number] | null;
  root: Message | Pick<Message, 'id'>;
  pencilClientMsgId?: string;
  /**
   * 머리에 「따라가기」를 둘 수 있는 곳인가(#4890). DM 채널의 스레드는 따라가지 않는다(모든 메시지가 이미 알림이다 — 서버도
   * 400 `thread_follow_not_applicable`). 대화 화면이 채널 종류를 안다. 생략하면 둘 수 있다.
   */
  followable?: boolean;
  approvalGates?: ReadonlyMap<string, ApprovalGate>;
  asking?: ReadonlySet<string>;
  approvalReceipts?: ReadonlyMap<string, ApprovalReceipt>;
  approvalsProvided?: boolean;
  onApprovalSettled?: (approvalId: string, outcome: DecisionOutcome) => void;
  onOpenMessage?: (channelId: string, messageId: string) => void;
  /**
   * 스레드 안의 도우미 「작업 요청 열기」 카드를 누르면 「내 맥에 보내기」 시트를 미리 채워 연다(#4972).
   * 채널 화면과 같은 콜백이다. 없으면 카드는 한 줄로만 선다.
   */
  onOpenWorkRequest?: (prefill: WorkRequestOpen) => void;
  /** Optional external server `signal_state` snapshots keyed by signalId or messageId (ADR-0235 D1, #7468). */
  signalStates?: ReadonlyMap<string, SignalStateSnapshot>;
  /** Optional host-verified signal control handlers (closed when absent, ADR-0235 D5, #7468). */
  signalActions?: Pick<
    MessageRowActions,
    'onPauseSignal' | 'onTakeOverSignal' | 'onRevertSignalDecision'
  >;
  /** Production supplies both; isolated legacy render fixtures may omit them. */
  workspaceId?: string;
  channelId?: string;
  channelKind?: React.ComponentProps<typeof Timeline>['channelKind'];
  dmGroup?: React.ComponentProps<typeof Timeline>['dmGroup'];
  /**
   * 알림이 이 스레드를 열었을 때 착지할 답글 (#2569). 답글이 **다 온 뒤에** 건다 —
   * `loadReplies` 가 끝나기 전의 목록에는 루트 하나뿐이라, 그때 쏘면 빗나간다.
   */
  landOn?: {messageId: string; token: number};
  /** 이 스레드가 있는 대화의 이름(#8126). 머리의 이름 알약에 함께 선다. */
  place?: string;
  agents?: React.ComponentProps<typeof ConversationHeader>['agents'];
  /**
   * 그 착지가 무엇에 내려앉았는지의 한 문장 (#2584 리뷰 N-2) — 지금은 「이 알림의
   * 메시지는 삭제됐습니다」 하나다. 채널과 같은 상자·같은 testID 를 쓴다: 같은 사실을
   * 두 모양으로 말할 이유가 없고, 두 자리에 동시에 서는 일은 없다(화면이 한쪽만 준다).
   */
  notice?: {text: string; onDismiss: () => void};
  timeline: UseTimelineResult;
  directory: Directory;
  channels?: readonly Channel[];
  myMemberId: string;
  nowMs: number;
  onClose: () => void;
  onOpenProfile?: (memberId: string) => void;
  /** 이 스레드에서 연 프로필이나 첫 글 장이 위에 섰다 — 낭독의 경계를 윗장에 넘긴다. */
  covered?: boolean;
  /**
   * A reply was just issued. The channel underneath uses it to follow its own
   * tail, so that closing this panel lands on the thing that was just written
   * rather than somewhere above it.
   */
  onReplySent?: () => void;
  /**
   * 사람이 이 판의 목록을 잡았다 (#2632 N-1). 대화 화면이 아직 판정을 기다리는 알림
   * 착지를 접는 신호다 — 채널 목록의 같은 신호와 한 규칙이다. 판이 채널을 덮고
   * 있으면 사람이 잡는 목록은 이쪽이다.
   */
  onReaderTookList?: () => void;
  /**
   * 팀 기억 요약(#3166). 스레드에는 자기 안읽음 경계가 없어서, 채널이 이 방문에서 얼린
   * 경계(`sinceSeq`)보다 뒤에 온 답글이 있을 때만 「안 읽은 동안」을 세운다. 없으면
   * 카드도, 「기억 n개 참고」 칩도 없다. `onOpenEvidenceOutside`는 근거가 이 스레드
   * 밖(본류)에 있을 때 채널이 받아 간다.
   */
  memory?: {
    sinceSeq: number;
    headSeq: number;
    onOpenEvidenceOutside: (link: MemoryEvidenceLink) => void;
  };
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 403 | 404>('loading');
  const [reloadNonce, setReloadNonce] = useState(0);
  // 루트가 바뀌면 판정도 새로 한다 — **렌더 중에** (#2584 design-review R2 N-A).
  //
  // 이 판은 스레드를 옮길 때 다시 마운트되지 않는다(대화 화면이 `root` 만 갈아
  // 끼운다). 아래 효과가 'loading' 으로 되돌리기 전의 첫 렌더에는 `status` 가 **앞
  // 스레드의** 'ready' 라, 알림이 같은 방의 다른 스레드를 열면 착지 점프가 답글을
  // 읽기 전에 한 번 걸리고 'ready' 에서 한 번 더 걸렸다 — 스크롤이 두 번. 채널이
  // `loadedChannelId`·`judgedChannel` 로 푼 것과 같은 자리다(방의 정체성 대신 루트의
  // 정체성).
  const [judgedRootId, setJudgedRootId] = useState(root.id);
  if (!uuidEq(judgedRootId, root.id)) {
    setJudgedRootId(root.id);
    setStatus('loading');
  }

  // 따라가기(#4890): 스레드 열기 응답의 `following` 이 처음 값이고, 누르면 낙관적으로 바뀐다(코어 `threadFollow` 가 규칙).
  // 컨트롤러는 루트마다 하나다. 운영은 `workspaceId`·`channelId` 를 늘 준다; 격리 하니스는 안 주고, 그때는 보낼 곳이 없어 칸이 없다.
  const formatMessage = useFormatMessage();
  const follow = useMemo(
    () =>
      createThreadFollowController({
        initial: false,
        send: follow => {
          if (workspaceId === undefined || channelId === undefined) {
            return Promise.reject(new Error('thread-follow-without-channel'));
          }
          return follow
            ? followThread(workspaceId, channelId, root.id)
            : unfollowThread(workspaceId, channelId, root.id);
        },
      }),
    [workspaceId, channelId, root.id],
  );
  const followView = useSyncExternalStore(follow.subscribe, follow.getSnapshot, follow.getSnapshot);
  const followCopy = threadFollowCopy(followView.following, formatMessage);

  const {loadReplies} = timeline;
  // 스레드의 보내기 표시(#6838 P-9 — 대화와 같은 규칙): 거절된 답글의 연필은 이 스레드의 입력창으로 돌린다. 쓰던 글이 있으면 덮지 않는다.
  const threadComposerFilled = useDraftFilled(threadDraftKey(root.id));
  const {discard: discardThreadRow, discardWaiting: discardThreadWaiting, repliesPending} = timeline;
  const onThreadPencil = useCallback(
    (clientMsgId: string) => {
      const row = repliesPending(root.id).find(p => p.clientMsgId === clientMsgId);
      if (row === undefined) return;
      const key = threadDraftKey(root.id);
      if (row.body.trim() !== '') {
        if (!seedDraft(key, row.body, Date.now(), channelId)) return;
        if (clientMsgId === pencilClientMsgId && readDraft(key) !== row.body) return;
      } else if (readDraft(key).trim() !== '') {
        return;
      }
      if (row.attachments !== undefined && row.attachments.length > 0 && workspaceId !== undefined && channelId !== undefined) {
        adoptSentAttachments(attachmentSurfaceKey({workspaceId, channelId, rootId: root.id}), row.attachments);
      }
      discardThreadRow(clientMsgId);
    },
    [root.id, channelId, workspaceId, discardThreadRow, repliesPending, pencilClientMsgId],
  );
  // 대화와 같다(`ConversationScreen`): 새 말을 받지 않는 1:1이라 거절된 답글은 이 스레드의 쓰던 글로 돌아온다(ADR-0241 D6).
  const door = useRoomDoor();
  const refusedId = door.locked && !threadComposerFilled
    ? repliesPending(root.id).find(row => timeline.failures.get(row.clientMsgId)?.rejected === true)?.clientMsgId
    : undefined;
  useEffect(() => {
    if (refusedId !== undefined) onThreadPencil(refusedId);
  }, [refusedId, onThreadPencil]);
  const onThreadDiscardWaiting = useCallback(
    (clientMsgId: string) => void discardThreadWaiting(clientMsgId),
    [discardThreadWaiting],
  );
  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    loadReplies(root.id)
      .then(load => {
        if (cancelled) return;
        // 서버가 말한 값은 사람이 누르기 전까지만 받는다(컨트롤러가 가른다). 다시 읽어도(재시도) 누른 값을 뒤집지 않는다.
        follow.sync(load?.following === true);
        setStatus('ready');
      })
      .catch(error => {
        if (cancelled) return;
        setStatus(pencilClientMsgId && error instanceof ApiError && (error.status === 403 || error.status === 404)
          ? error.status
          : 'error');
      });
    return () => {
      cancelled = true;
    };
  }, [loadReplies, root.id, reloadNonce, follow, pencilClientMsgId]);

  // The replies already in the shared state — including any that arrived on the
  // rail while this panel was open, because they land in the same array.
  const replies = useMemo(
    () =>
      timeline.state.messages.filter(
        message =>
          message.rootId !== undefined && uuidEq(message.rootId, root.id),
      ),
    [timeline.state.messages, root.id],
  );

  // The root is re-read from the shared state rather than kept from the tap: it
  // may have been edited or deleted since, and a thread showing a stale root
  // would be the one place in the app where a tombstone did not arrive.
  const liveRoot = useMemo(
    () => timeline.state.messages.find(m => uuidEq(m.id, root.id)) ?? ('authorMemberId' in root ? root : undefined),
    [timeline.state.messages, root],
  );

  const messages = useMemo(() => liveRoot ? [liveRoot, ...replies] : replies, [liveRoot, replies]);

  // 답글을 다 받아 그린 뒤인가 — 착지 점프와 읽음 신호가 같은 때를 쓴다.
  const ready = status === 'ready';
  // 읽는 동안 쓴 초안도 덮지 않는다. 이후 초안을 비워도 연필을 다시 누르기 전에는 옮기지 않는다.
  const handledPencil = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!ready || !pencilClientMsgId || handledPencil.current === pencilClientMsgId) return;
    handledPencil.current = pencilClientMsgId;
    onThreadPencil(pencilClientMsgId);
  }, [ready, pencilClientMsgId, onThreadPencil]);

  // 「여기까지 읽었어요」 신호 (#4878, #4889 2단계): 답글을 다 받아 화면에 그린 뒤(`ready`), 그리고 새 답글이 그려질 때마다
  // 든 답글의 최대 seq가 오르면 한 번 보낸다. 앱이 앞에 있을 때만이다. 응답은 든 루트의 요약에 반영한다
  // (`timeline.applyThreadRead` — 채널 목록의 「새 답글 M」 칩이 그 루트에서 그려진다). 운영은 `workspaceId`·`channelId`를
  // 늘 준다; 격리 하니스는 안 주고, 그때는 보낼 곳이 없다 — 그 거절은 `send` 한 곳이 하고(가드가 하나다), 보내는 이는 그것을
  // 「보내지 못함」으로 삼켜 다음 신호에 다시 시도한다.
  const {applyThreadRead} = timeline;
  const readTarget = useRef({workspaceId, channelId, applyThreadRead});
  readTarget.current = {workspaceId, channelId, applyThreadRead};
  const readSender = useMemo(
    () =>
      createThreadReadSender({
        send: (rootId, seq) => {
          const target = readTarget.current;
          if (target.workspaceId === undefined || target.channelId === undefined) {
            return Promise.reject(new Error('thread-read-without-channel'));
          }
          return markThreadRead(target.workspaceId, target.channelId, rootId, seq);
        },
        onState: (rootId, state) => readTarget.current.applyThreadRead(rootId, state),
      }),
    [],
  );
  // 앱이 앞에 있는가 — 뒤에 있는 동안 온 답글을 읽은 것으로 치지 않는다. 채널 목록의 열린 스레드 요약(`viewingThreadId`)과 같은 값이다.
  const appActive = useAppForeground();
  useEffect(() => {
    if (!ready || !appActive) return;
    readSender.note(root.id, readSignalSeq(replies));
  }, [ready, appActive, readSender, root.id, replies]);

  // 경계 뒤에 온 남의 답글 수. 내가 쓴 답글은 안 읽은 것이 아니다.
  const sinceSeq = memory?.sinceSeq;
  const unreadReplies = useMemo(
    () =>
      sinceSeq === undefined
        ? 0
        : replies.filter(
            reply =>
              reply.seq > sinceSeq &&
              !uuidEq(reply.authorMemberId, myMemberId),
          ).length,
    [replies, sinceSeq, myMemberId],
  );

  // 채널의 점프와 같은 기계다(`Timeline.jumpTarget`). 토큰이 바뀌는 순간 한 번
  // 돌므로, 답글이 도착해 `ready` 가 되는 그 렌더에서 처음 모습을 드러낸다.
  //
  // 요약 근거로 스레드 안 답글에 내려앉는 것도 같은 기계다(#3166). 근거는 사람이 방금
  // 누른 것이라 알림 착지보다 나중이고, 그래서 한 번 눌린 뒤에는 근거가 이긴다.
  // 토큰은 알림 착지의 토큰과 겹치지 않는 대역을 쓴다(같은 값이면 Timeline이 새 요청으로
  // 보지 않는다).
  const [evidenceLanding, setEvidenceLanding] = useState<{
    messageId: string;
    token: number;
  } | null>(null);
  const openEvidence = useCallback(
    (link: MemoryEvidenceLink) => {
      const here = timeline.state.messages.some(
        m =>
          uuidEq(m.id, link.messageId) &&
          (uuidEq(m.id, root.id) ||
            (m.rootId !== undefined && uuidEq(m.rootId, root.id))),
      );
      if (here) {
        setEvidenceLanding(current => ({
          messageId: link.messageId,
          token: (current?.token ?? EVIDENCE_TOKEN_BASE) + 1,
        }));
      } else {
        memory?.onOpenEvidenceOutside(link);
      }
    },
    [timeline.state.messages, root.id, memory],
  );
  useEffect(() => setEvidenceLanding(null), [root.id]);
  const landingMessageId = evidenceLanding?.messageId ?? landOn?.messageId;
  const landingToken = evidenceLanding?.token ?? landOn?.token;
  const jumpTarget = useMemo(
    () =>
      landingMessageId !== undefined &&
      landingToken !== undefined &&
      ready
        ? {messageId: landingMessageId, seq: null, token: landingToken, sought: evidenceLanding === null}
        : undefined,
    [landingMessageId, landingToken, ready, evidenceLanding],
  );

  const {toggleReaction, editBody, removeMessage, removeUnfurls, togglePin} = timeline;
  const actions = useMemo<MessageRowActions>(
    () => ({
      myMemberId,
      onToggleReaction: toggleReaction,
      onEdit: editBody,
      onDelete: removeMessage,
      // 링크 미리보기 지우기(#4883) — 답글에 달린 카드도 같은 길로, 채널과 같은 상태를 지운다.
      onRemoveUnfurls: removeUnfurls,
      // 이슈 #1146 M1 — **a reply is pinned from where it is read**, which is
      // the sentence the web thread panel has carried since #1112. The phone
      // did not, and that split had no reason: it was the one action the web
      // offered here that this file forgot to pass on.
      //
      // 그리고 이것은 바로 아래 `onQuote` 의 부재와 **다른 종류의 판단**이다.
      // 인용은 결과가 이 패널 뒤의 채널 컴포저에 떨어져서 화면 밖으로 나가지만,
      // 고정의 결과는 **여기 있다**: 그 행의 액션 낱말이 「고정 해제하기」로
      // 뒤집히고, 꼬리에 「고정됨」이 서고, 거절 문장도 그 행 안에 선다(#1146 M3).
      // 헤더의 목록은 채널로 돌아가면 늘어 있지만, 그것은 이 행동의 영수증이
      // 아니라 그 결과가 모이는 곳이다.
      onTogglePin: togglePin,
      onOpenProfile,
      workspaceId,
      onOpenMemoryEvidence: openEvidence,
      onOpenMessage,
      // 닫힌 승인 카드의 「다시 요청」은 **이 스레드의** 입력창에 초안을 넣는다(#5171). 채널 입력창은 이 화면 뒤에 있어서 거기에 넣으면
      // 결과가 눈에 안 보인다(바로 아래 `onQuote` 의 부재와 같은 이유).
      onRepropose: (draft: string) => seedDraft(threadDraftKey(root.id), draft, undefined, channelId),
      ...(onOpenWorkRequest !== undefined ? {onOpenWorkRequest} : {}),
      ...(signalActions ?? {}),
      // No `onOpenThread`: see the header. Every row here is already in one.
      //
      // No `onQuote` either, and that absence is a decision rather than an
      // omission. ADR-0148 규칙 1 explicitly allows quoting a reply from inside
      // its thread — but the composer that would receive the quote is the
      // CHANNEL's, and on a phone that composer is behind this panel. Pinning a
      // quote to an input the person cannot see is the shape of thing this
      // product keeps refusing: an action whose result is off screen. The
      // honest version needs this panel's own composer to carry it, which is a
      // decision about where a quoted thread reply lands (본류 or the thread)
      // and belongs to whoever makes that one.
    }),
    [
      myMemberId,
      toggleReaction,
      editBody,
      removeMessage,
      removeUnfurls,
      togglePin,
      onOpenProfile,
      workspaceId,
      openEvidence,
      onOpenMessage,
      onOpenWorkRequest,
      signalActions,
      root.id,
      channelId,
    ],
  );

  const threadRows = timeline.repliesPending(root.id);
  const pending = pencilClientMsgId && !ready
    ? threadRows.filter(row => row.clientMsgId !== pencilClientMsgId)
    : threadRows;
  const missingRoot = !liveRoot ? formatMessage('timeline.actionFailure.replyOriginalNotFound') : undefined;
  const rootNotice = ready && (messages.length || pending.length) ? missingRoot : undefined;
  // 채널 컴포저·승인 카드와 **같은 신호**다(#5262, #5201 결정 ③) — 답글도 REST POST 로 나가고, 같은 앱의 두 입력창이 같은 상황에 다른 얼굴을 하면
  // 그것은 어휘 분열이다(`features/inbox/useOnline.ts` 머리말이 승인 컨트롤에 대해 하는 말과 같다). 막는 기준은 NetInfo 하나가 아니라 연결 상태
  // 모델의 답이다: 기기 오프라인이거나 서버에 닿지 못함이 확정일 때만 막고, 실시간(소켓)만 끊기면 열어 둔다. 모델이 없는 곳(격리 하네스·시험)은
  // NetInfo 만으로 같은 질문에 답한다(`useConnectionGates`).
  const gates = useConnectionGates();
  // 입력창을 막았을 때 위 한 줄이 말하는 원인 문장. 모델이 없으면 undefined 라 입력창의 기존 문장이 선다.
  const composerNote =
    gates.composerNote === null ? undefined : formatMessage(gates.composerNote);
  // 답글이 없는 스레드를 사람이 열었으면 다음 일은 첫 답글이다(#8126, 확정 시안): 자판이 함께 올라온다. 알림이 연 스레드와, 화면을 듣는
  // 사람에게는 하지 않는다 — 원글을 읽기 전에 초점이 입력칸으로 간다.
  const inputRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const begun = useRef<string | null>(null);
  const starts = ready && gates.canSend && liveRoot !== undefined && liveRoot.state !== 'deleted' && replies.length === 0 && pending.length === 0 && landOn === undefined && pencilClientMsgId === undefined;
  useEffect(() => {
    if (!ready || begun.current === root.id) return undefined;
    begun.current = root.id;
    if (!starts) return undefined;
    let alive = true;
    void AccessibilityInfo.isScreenReaderEnabled().then(listening => {
      if (alive && !listening) inputRef.current?.focus();
    }, () => undefined);
    return () => {
      alive = false;
    };
  }, [ready, starts, root.id]);
  const {sendReply} = timeline;
  // A reply is my own send, and the same rule applies here as in the channel:
  // it comes to me regardless of where I had scrolled to.
  const [selfSendToken, setSelfSendToken] = useState(0);
  const onSend = useCallback(
    (body: string, options?: ComposerSendOptions) => {
      setSelfSendToken(token => token + 1);
      // 채널도 같이 따라가게 한다. 답글은 이 채널의 메시지이고, 이 패널을 닫으면
      // 그것이 채널의 마지막 줄이다 — 내가 방금 쓴 것을 보려고 스크롤을 해야
      // 한다면 그것은 "내가 친 채팅이 아래로 떠서 스크롤해야 나온다"와 같은
      // 결함이 한 화면 건너에서 반복되는 것이다.
      onReplySent?.();
      // 켠 것만 싣는다: 링크 미리보기 ✕(#5016)와 미리 보기에 올린 이모티콘·GIF(#5490). 둘 다 없으면 예전과 같은 호출(옵션 자리가 비어 있음)이다.
      // 이모티콘이 있으면 [큰 그림, 글]이 둘 다 이 스레드의 답글로 나간다 - 묶음의 순서·멱등·실패 규칙은 `sendReply` 가 지킨다.
      const suppress = options?.suppressUnfurl === true;
      const expression = options?.expression;
      const flags =
        !suppress && expression === undefined
          ? undefined
          : {...(suppress ? {suppressUnfurl: true as const} : {}), ...(expression === undefined ? {} : {expression})};
      void sendReply(root.id, body, options?.attachments, options?.preparedRows || options?.editorDraft ? options : flags);
    },
    [sendReply, root.id, onReplySent],
  );

  const insets = useSafeAreaInsets();
  const [headerHeight, setHeaderHeight] = useState<number>(CONV.headHeight);
  const headerInset = insets.top + headerHeight;
  const onHeaderLayout = useCallback((event: LayoutChangeEvent) => {
    setHeaderHeight(event.nativeEvent.layout.height - insets.top);
  }, [insets.top]);

  // 「안 읽은 동안」은 스레드를 연 뒤에 온다. 원글 위 바깥에 서고 그 높이만큼 목록이 위로 더 당겨지므로(`Timeline.above`), 언제 와도 읽던 글은 움직이지
  // 않는다. 쉬는 자리에서는 떠 있는 머리와 시계 뒤로 비치지 않게 숨고, 당긴 만큼 짙어진다(#8126).
  const [cardHigh, setCardHigh] = useState(0);
  const onCardLayout = useCallback((event: LayoutChangeEvent) => setCardHigh(event.nativeEvent.layout.height), []);
  const scrollY = useRef(new Animated.Value(0)).current;
  const above = useMemo(() => ({high: cardHigh, scrollY}), [cardHigh, scrollY]);
  const cardStyle = useMemo(() => [
    styles.aboveRoot,
    {opacity: scrollY.interpolate({inputRange: [-TOUCH_TARGET, 0], outputRange: [1, 0], extrapolate: 'clamp'})},
  ], [scrollY, styles.aboveRoot]);

  const showFollow = followable && workspaceId !== undefined && channelId !== undefined && ready && !followView.unavailable;

  const topNotice = useMemo(() => (
    <>
      {rootNotice ? <NoticeBlock headline={rootNotice} testID="thread-root-missing" /> : null}
      {showFollow && followView.failed ? (
        <NoticeBlock headline={followCopy.failed} onDismiss={follow.dismissError} testID="thread-follow-failed" />
      ) : null}
      {notice ? (
        <NoticeBlock
          headline={notice.text}
          onDismiss={notice.onDismiss}
          testID="notification-landing-notice"
        />
      ) : null}
      {/* 안 읽은 동안 요약 (#3166): 채널이 얼린 경계 뒤에 온 남의 답글이 있을 때만. */}
      {memory !== undefined &&
      workspaceId !== undefined &&
      channelId !== undefined &&
      status === 'ready' ? (
        <Animated.View onLayout={onCardLayout} style={cardStyle} testID="thread-missed-digest">
          <MissedDigestCard
            workspaceId={workspaceId}
            channelId={channelId}
            threadRootId={root.id}
            sinceSeq={memory.sinceSeq}
            unreadCount={unreadReplies}
            headSeq={memory.headSeq}
            onOpenEvidence={openEvidence}
          />
        </Animated.View>
      ) : null}
    </>
  ), [rootNotice, notice, memory, workspaceId, channelId, status, root.id, unreadReplies, openEvidence, showFollow, followView.failed, followCopy.failed, follow, onCardLayout, cardStyle]);

  if (status === 'error' || status === 403 || status === 404) {
    return (
      // 실패 화면도 대화를 통째로 덮는다 — 낭독 경계는 아래 본 화면과 같다(#5544).
      <EdgeSwipeBack
        accessibilityViewIsModal={!covered}
        style={styles.overlay}
        onBack={onClose}
        enter="push"
        enterStill={landOn !== undefined}
        enterKey={root.id}>
        <Screen style={styles.screen}>
          <ThreadHeader
            title={formatMessage('chat.thread.title')}
            place={place}
            agents={agents}
            kind={undefined}
            directory={directory}
            railStatus="connected"
            onBack={onClose}
            backLabel={formatMessage('chat.thread.dismiss')}
            titleTestID="thread-title"
          />
          <ErrorState
            headline={formatMessage('chat.thread.loadFailed')}
            detail={formatMessage(status === 403
              ? 'timeline.workRecord.failureNotAuthorized'
              : status === 404
              ? 'timeline.actionFailure.replyOriginalNotFound'
              : 'chat.thread.loadFailedDetail')}
            onRetry={() => setReloadNonce(n => n + 1)}
            testID="thread-error"
          />
        </Screen>
      </EdgeSwipeBack>
    );
  }

  return (
    // 이 패널은 대화 **안에** 그려지므로 대화의 엣지 스와이프 래퍼와 부모-자식으로
    // 겹친다. 안쪽이 이긴다는 판정은 `EdgeSwipeBack` 이 컨텍스트로 스스로 한다 —
    // 스레드를 열어 둔 채 엣지를 밀면 닫히는 것은 스레드 하나이고, 대화는 그대로
    // 남는다. 뒤로가기가 한 번에 한 겹씩만 벗겨진다는 것은 헤더의 「‹」 버튼이
    // 이미 지키던 규칙이고, 제스처가 그것을 다르게 해석하면 안 된다.
    //
    // 판은 대화 화면 전체(채널 머리 포함)를 덮는 불투명한 면이라 판 자신이 VoiceOver 의 모달 경계다(#5544): 형제인
    // `conversation-column`(채널 머리의 ‹·이름 알약·돋보기·⋮, 목록, 채널 입력창)이 낭독에서 빠진다. 안 걸면 판 뒤의 보이지 않는
    // 채널 ‹·⋮ 에 낭독 초점이 닿는다 — 스레드를 닫는다고 믿고 대화를 나갈 수 있다. 같은 층의 정보 페이지(`ConversationInfoPage`)와 같은 자리다.
    // 이 플래그는 iOS 전용이라 목록·채널 입력창은 `ConversationScreen` 의 `conversation-layout-wrap` 이 두 플랫폼에서 따로 뺀다.
    //
    // 들어오고 나가는 움직임(#6150, 시안 1 P4): 대화 위로 오른쪽에서 밀려 들어오고, 머리의 ‹ 는 오른쪽으로 물러난 뒤에 닫는다
    // (`ThreadHeader`). 알림이 연 스레드(`landOn`)는 밀려 들어오지 않고 처음부터 자리에 선다. 다른 스레드로 바뀌면(`enterKey`)
    // 들어옴을 다시 돌린다. 위 실패 화면과 **같은 자리·같은 props** 다 — 다시 시도로 갈려도 같은 층이라 들어옴이 다시 돌지 않는다.
    <EdgeSwipeBack
      accessibilityViewIsModal={!covered}
      style={styles.overlay}
      onBack={onClose}
      enter="push"
      enterStill={landOn !== undefined}
      enterKey={root.id}>
      <Screen style={styles.screen}>
        <View pointerEvents="box-none" style={styles.headerOverlay} onLayout={onHeaderLayout} testID="thread-header-overlay">
          <ThreadHeader
            title={formatMessage('chat.thread.title')}
            place={place}
            agents={agents}
            kind={undefined}
            directory={directory}
            railStatus="connected"
            onBack={onClose}
            backLabel={formatMessage('chat.thread.dismiss')}
            titleTestID="thread-title"
            follow={
              showFollow
                ? {
                    label: followCopy.label,
                    on: followView.following,
                    busy: followView.pending,
                    onPress: () => void follow.toggle(),
                  }
                : undefined
            }
          />
        </View>
        <ConversationLayout
          floor={palette.backdrop === 'canvas' ? conversationFloor(palette) : undefined}
          list={
            <>
              <Timeline
                channelKind={channelKind}
                dmGroup={dmGroup}
                headerContent={topNotice}
                contentTopInset={headerInset}
                above={above}
                bottomInset={insets.bottom}
                messages={messages}
                directory={directory}
                status={missingRoot && !ready ? 'loading' : 'ready'}
                emptyOverride={missingRoot ? {headline: missingRoot} : undefined}
                pending={pending}
                // #5624 — 답글 에코도 같은 훅의 장부·시계 차이로 묶는다(확정 때 머리가 섰다 사라지지 않게).
                echoPins={timeline.echoPins}
                serverOffsetMs={timeline.serverOffsetMs}
                reactions={timeline.reactions}
                // 이슈 #1146 M1 — 채널과 **같은 지도**다. 행마다의 `pinned` 는
                // `Timeline` 이 여기서 유도하므로, 이것 없이 `onTogglePin` 만 주면
                // 이미 고정된 답글이 「고정하기」라고 말한다.
                pins={timeline.pins}
                // 링크 카드(#4883) — 채널과 **같은 지도**다. 답글에 달린 링크의 카드가 여기서도 선다.
                unfurls={timeline.unfurls}
                channels={channels}
                originRefs={timeline.originRefs}
                onVisibleMessages={timeline.resolveVisibleOrigins}
                signalStates={signalStates}
                myMemberId={myMemberId}
                // A thread has no older page to fetch: `loadReplies` walks every
                // cursor before it resolves.
                reachedStart
                nowMs={nowMs}
                actions={actions}
                selfSendToken={selfSendToken}
                // 여기서는 루트 하나를 빼면 전부 답글이다. 행마다 「답글」이라고
                // 적는 것은 정보의 모양을 한 소음이다 — 채널에서는 그 표식이
                // 유일한 단서지만, 여기서는 화면 제목이 이미 스레드다.
                markReplies={false}
                // 스레드 화면은 본류가 아니다: 루트와 그 답글 **전부**가 서야 한다(#4888).
                mainFlow={false}
                // 이 목록이 스레드 화면이라는 사실과 그 루트(#5381): 루트를 가리키는 인용은 맨 위 루트 행과 겹쳐 그리지 않는다.
                threadRootId={root.id}
                // 그리고 루트 행의 「답글 N개 · 마지막 …」도 그리지 않는다. 롤업은
                // **채널에서 "여기 스레드가 있다"를 알리는 장치**이고, 이미 그 스레드를
                // 열어 둔 사람에게는 자기가 서 있는 곳의 이름을 다시 읽어 주는 것에
                // 불과하다. 핸들러가 없으니 글로 그려지긴 했지만, 문제는 눌리느냐가
                // 아니라 **그 줄이 여기서 할 말이 없다**는 것이었다.
                showRollup={false}
                requestThoughts
                requestRootId={liveRoot && hasAgentRequest(liveRoot, directory) ? root.id : undefined}
                approvalGates={approvalGates}
                asking={asking}
                approvalReceipts={approvalReceipts}
                approvalOffline={!gates.canDecide}
                approvalsProvided={approvalsProvided}
                onApprovalSettled={onApprovalSettled}
                // 답글의 메아리는 **이 목록에만** 선다(`useTimeline` 의 `channelPending`). 보낸 메시지의 등장 보류도 이 표면의 것이라,
                // 확정된 답글을 아래 깔린 채널 목록이 메아리로 한 번 더 그리지 않게 이름을 준다(#4455 design-review r2 M4).
                arrivalSurface={threadArrivalSurface(root.id)}
                onResendPending={clientMsgId => void timeline.resend(clientMsgId)}
                onDiscardPending={clientMsgId => void timeline.discard(clientMsgId)}
                failures={timeline.failures}
                onDiscardWaiting={onThreadDiscardWaiting}
                onPencil={onThreadPencil}
                pencilBlocked={threadComposerFilled}
                jumpTarget={jumpTarget}
                onReaderTookList={onReaderTookList}
              />
            </>
          }
          composer={door.locked ? (
            <LockedDock surface="thread-composer" directory={directory} draftKey={threadDraftKey(root.id)} blockedPeerId={door.blockedPeerId} releasing={door.releasing} />
          ) : (
            <Composer
              hold={door.waiting}
              dmAgent={dmAgent}
              channelLabel={formatMessage('chat.thread.title')}
              // 스레드는 방이다. 이 호출은 플레이스홀더를 덮어써서 조사가
              // 문장에 닿지도 않지만, 그래도 적는다 — 기본값이 없어야 다음
              // 호출자가 모르는 채로 지나가지 못한다 (#1384).
              recipient="place"
              directory={directory}
              viewerHumanId={myMemberId}
              // 채널과 **다른 이름 공간**이다(`drafts.ts`). 스레드에 쓰다 만
              // 답글이 채널 입력창에서 되살아나면 그 글은 잘못된 방으로 간다.
              draftKey={threadDraftKey(root.id)}
              attachmentTarget={
                workspaceId === undefined || channelId === undefined
                  ? undefined
                  : {workspaceId, channelId, rootId: root.id}
              }
              offline={!gates.canSend}
              offlineNote={composerNote}
              // 웹 `timeline/ThreadComposer.tsx` 와 한 벌이다 (#1384).
              placeholder={formatMessage(THREAD_COMPOSER_PLACEHOLDER_KEY)}
              sendLabel={formatMessage('chat.thread.send')}
              onSend={onSend}
              inputRef={inputRef}
              // 스레드 입력창도 대화 입력창처럼 이모티콘·GIF 를 미리 보기에 올려 글과 함께 보낸다(#5490, 웹 스레드 입력창 #5487 의 짝).
              expressionBundle
            />
          )}
        />
      </Screen>
    </EdgeSwipeBack>
  );
}

/**
 * 스레드 머리 — ‹ 가 스레드 층을 닫는 공용 길(`useLayerClose`)을 탄다(#6150): 층이 물러난 **뒤에** `onBack` 이 한 번 불린다.
 * 훅은 층 **안쪽** 컴포넌트에서 불러야 이 층의 닫기를 받는다 — `ThreadPanel` 의 몸에서 부르면 바깥 대화 층의 닫기가 와서 대화가 통째로
 * 닫힌다. 층 밖(하네스)에서는 받은 `onBack` 그대로다.
 */
function ThreadHeader({onBack, ...header}: React.ComponentProps<typeof ConversationHeader>): React.JSX.Element {
  const closeLayer = useLayerClose();
  return <ConversationHeader {...header} onBack={closeLayer ?? onBack} />;
}

const buildStyles = (color: Palette) => StyleSheet.create({
  // 대화 화면과 같은 바닥이다(#8126): 스레드는 그 대화의 한 겹이고, 원글과 얼굴이 옅은 회색 판이 아니라 글을 읽는 바닥 위에 선다.
  screen: {
    paddingTop: 0,
    ...(color.backdrop === 'image'
      ? {backgroundColor: color.bg}
      : {experimental_backgroundImage: `linear-gradient(180deg, ${color.canvasTop} 0%, ${conversationFloor(color)} 25%)`}),
  },
  headerOverlay: {position: 'absolute', top: 0, left: 0, right: 0, zIndex: 1},
  aboveRoot: {position: 'absolute', top: 0, left: 0, right: 0},
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: color.bg,
  },
});
