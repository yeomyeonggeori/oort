import {projectNewsFor} from '@momo/core/features/projects/newsApi';
import {type ProjectNews} from '@momo/core/features/projects/news';
import {useExpressionStore} from '../expressions/ExpressionProvider';
import {clearTyping} from './typingSignals';
import {
  deleteMessage as deleteMessageRequest,
  editMessage as editMessageRequest,
  fetchChannelPins,
  fetchMessages,
  fetchReactionSnapshot,
  fetchThreadReplies,
  setPin,
  setReaction,
  uuidEq,
  type Message,
  type MessageAttachment,
  type MessageQuery,
  type ThreadReadState,
} from '@momo/core/lib/api';
import {
  payloadToMessage,
  pinnedPayloadToWire,
  type MessageNewEvent,
} from '@momo/core/lib/realtimeEvents';
import {
  applyPinned,
  emptyPins,
  isPinned,
  normalizePinList,
  removePin,
  type PinListStatus,
  type PinMap,
} from '@momo/core/features/timeline/pins';
import {applyThreadReadState} from '@momo/core/features/timeline/threadSummary';
import {reprojectHeldRows} from '@momo/core/features/timeline/model';
import {
  createReconnectResync,
  readHeldRows,
  readOpenConversation,
  resyncHistoryQuery,
  resyncPinMap,
  resyncReactionMap,
  type ReconnectResync,
  type VisibleSeqRange,
} from '@momo/core/features/timeline/reconnectResync';
import {
  pruneRecoveryMarkers,
  RECOVERY_MARKER_TTL_MS,
} from '@momo/core/features/timeline/divider';
import {
  judgeRecoveryMarker,
  messageIdKey,
  NO_RECOVERY,
  type RecoveryMarkerVerdict,
} from '@momo/core/features/timeline/recoveryMarker';
import {
  isFailedRow,
  isSendingRow,
  type SendFailureKind,
} from '@momo/core/features/connection/sendFailure';
import {
  bundleCarriesOptions,
  planSendBundle,
} from '@momo/core/features/expressions/sendBundle';
import type {Expression} from '@momo/core/features/expressions/types';
import {forgetFailedSend, readStoredSends} from './failedSends';
import {ingestReactionChange} from './reactionChipMotion';
import type {SendFailure} from './sendMark';
import {
  listenSendLine,
  restoreSendLine,
  sendLineDiscard,
  sendLineEntry,
  sendLineFailure,
  sendLineFailureKind,
  sendLineResend,
  sendLineRows,
  sendLineSend,
} from './sendLine';
import {
  AROUND_MAX_PAGES,
  SEEK_MAX_PAGES,
  seekAroundPageLimit,
  seekAroundStartCursor,
  seekPageLimit,
  SeekOutcome,
} from './jumpSeek';
import {
  addPending,
  applyEditedMessage,
  applyTombstone,
  discardPending,
  emptyTimeline,
  failPending,
  isChannelListEcho,
  pinSettledEchoes,
  reconcileMessages,
  removePending,
  retryPending,
  unsettledPending,
  type EchoPins,
  type PendingMessage,
  type RecoveryMarker,
  type TimelineState,
} from '@momo/core/features/timeline/model';
import {observeServerClock, serverClockOffsetNowMs} from '@momo/core/features/timeline/serverClock';
import {
  clearMessageReactions,
  emptyReactions,
  normalizeReactionSnapshot,
  toggleDirection,
  type ReactionChange,
  type ReactionMap,
} from '@momo/core/features/timeline/reactions';
import type {ReactionChangeSource} from '@momo/core/features/timeline/reactionMotion';
import {endedStreamRunIds} from '@momo/core/features/timeline/streamStop';
import type {UnfurlMap} from '@momo/core/features/timeline/unfurl';
import type {OriginRefMessageShape, ResolvedMessageRef} from '@momo/core/features/timeline/originRef';
import {isBelowHistoryFloor} from '@momo/core/features/channels/dmLeave';
import {seedEndedRuns} from '../agents/endedRuns';
import {useMessageUnfurls} from './useMessageUnfurls';
import {useOriginRefs} from './OriginLine';
import {
  isWorkspaceAuthStale,
  nextWorkspaceAuthSeq,
  recordWorkspaceAuthDenial,
} from '../workspace/queries';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {ChannelRail} from '../../realtime/channelRail';
import {hapticScope, type HapticEvent} from '../../lib/haptics';

// =============================================================================
// One channel's messages: load, receive, send.
//
// The RN sibling of `clients/web/src/features/timeline/useTimeline.ts`, and
// deliberately the same shape — same merge point, same settlement rule, same
// resume healing. ADR-0137 D3 keeps react hooks in the HOST rather than the
// core, so this is host wiring; every decision it wires is the core's.
//
// ## Why this is not react-query, when everything else on this client is
//
// `features/workspace/queries.ts` and `features/inbox/useInbox.ts` are both
// react-query, and messages deliberately are not. A channel's message array is
// merged from three sources that disagree about order (a descending REST page,
// a realtime publication, an ascending `?after` backfill), paginates in both
// directions, and is keyed by `seq` rather than by a cache key. react-query's
// cache models none of that, and expressing it through `setQueryData` would put
// the fold — the one thing the seq gate re-implements and checks — inside a
// cache callback where no test can reach it. The web client made the same split
// for the same reason.
//
// ## The write side (goal RN-C5), and the one asymmetry inside it
//
// RN-C4 left this file read-only on purpose and said so here. The actions are
// now wired, and they keep the split the web client measured its way to:
//
//   반응    **낙관적**. The direction is DERIVED from the map rather than passed
//           in (`toggleDirection`), so the local update and the request cannot
//           disagree about which way the toggle was going. On failure the change
//           is undone with its own inverse — safe because `applyReactionDelta`
//           is idempotent, so if the realtime echo of a SUCCESSFUL twin already
//           landed, the revert is a no-op rather than a second wrong write.
//
//   고치기·지우기  **낙관적이 아니다.** The server stamps `edited_at` and decides
//           the resulting `state`; showing the new text first would leave the row
//           claiming an edit that a 403 then took back. One request, and the
//           editor says 저장 중… while it runs.
//
// Every one of these THROWS on failure rather than swallowing. The sentence a
// person reads is chosen at the row (`actionCopy`), because that is where the
// failure belongs — B8's rule that the server's wire sentence never reaches the
// screen, and B11's that the reason sits on the row rather than in a toast.
//
// The read-side asymmetry RN-C4 noted still holds and is still deliberate: a
// tombstone that ARRIVES is handled (`onMessageDeleted`), because receiving a
// delete someone else made is reading, not acting.
//
// ## Replies are channel messages, and that is why there is no second hook
//
// A reply is a message in this channel with `rootId` set — the same write path
// (`sendThreadReply` posts to the same endpoint), the same `seq`, and the server
// does NOT filter replies out of channel history (`list_channel_page` has no
// `root_id IS NULL` predicate). So a thread is a VIEW over this state, not a
// second store: `loadReplies` merges through the same `applyBatch`, the rail
// delivers replies to the same `onMessage`, and the thread surface filters by
// `rootId`. A separate hook would have meant a second copy of the seq fold, the
// settle rule and the reaction map — three things that must not be able to
// disagree with what the channel is showing one screen away.
//
// Echoes carry their root (`PendingMessage.rootId`) with them, so one settle effect still covers both surfaces and the
// channel list can draw a FAILED reply's echo with its 「↳ ○○님 스레드에 답글」 line (#4888, #5324).
// =============================================================================

const HEAD_LIMIT = 50;
const PAGE_LIMIT = 50;

export interface ResumeInfo {
  /** How the last (re)subscribe resolved. Null before the first one. */
  lastRecovered: boolean | null;
  /** Messages recovered by the last REST `?after` backfill after a gap. */
  lastBackfillCount: number;
  resubscribeCount: number;
}

/** `loadReplies` 가 돌려주는 값 — 서버가 알려 준 내 따라가기 상태(#4890). */
export interface ThreadRepliesLoad {
  following: boolean;
}

/**
 * 보낼 때 한 번 정해지는 선택(#5016). 켠 때만 있다 — 요청은 closed-world라 켜지 않은 전송은 이 필드 이전과
 * 바이트 단위로 같은 요청이어야 한다.
 */
export interface TimelineSendFlags {
  /** 입력칸의 ✕로 이 메시지의 링크 미리보기를 끄고 보낸다(ADR-0170 증보 2026-11-01). */
  suppressUnfurl?: boolean;
  /**
   * 입력창 위 미리 보기에 올라 있던 이모티콘·GIF(#5452). 있으면 **큰 표현 메시지 → 글 메시지** 두 개를 한 묶음으로 보낸다(코어 `planSendBundle`, 웹 #5453 과 같은 와이어):
   * 메시지마다 다른 `client_msg_id` 를 쓰고, 첫째가 확정되기 전에는 둘째가 나가지 않고, 첫째가 실패하면 둘째는 보내지 않은 채 실패한 행으로 남는다. 다시 보내기는 어느 행에서든 첫째부터다.
   * 글이 비어 있으면 표현 메시지 하나다. 인용·첨부·링크 미리보기 끄기는 마지막 메시지가 나른다.
   * 스레드 답글(`sendReply`: 밀어서 보낸 답글과 스레드 입력창, #5490)도 같은 묶음이다. 다른 점은 **두 메시지 모두** 같은 스레드의 답글이라는 것 하나다 - 답글 대상(`rootId`)은 옵션이 아니라
   * 메시지가 어디에 달리는가의 주소라서 마지막 메시지만 나르면 큰 그림만 본류에 홀로 남는다.
   */
  expression?: Expression;
}

export interface UseTimelineResult {
  projectNews?: ProjectNews;
  state: TimelineState;
  status: 'loading' | 'ready' | 'error';
  /**
   * The channel whose head page `state` holds, or null while one is being read
   * (#2569).
   *
   * `status` cannot say this on its own. This hook keeps its state across a
   * channel switch until its effect runs, so on the render where `channelId`
   * changes `status` is still the PREVIOUS channel's 'ready' and `state` still
   * holds that channel's rows. A caller that acts once "the timeline is ready" —
   * a notification landing on one message — would act on the wrong room.
   */
  loadedChannelId: string | null;
  /**
   * Read this channel's tail from Postgres **now** — everything after the newest
   * row held (#2584 design-review R2 H-1).
   *
   * The rail is transport, not truth. A conversation left open in the background
   * keeps its rows while the socket is dropped (ADR-0137 D4), and nothing re-reads
   * them when the same room is shown again: a notification tap for that room lands
   * on rows read before the tap. A caller that must judge "is this message here?"
   * against the server's present — the notification landing — reads first.
   *
   * Rejects when the read fails. Rows that arrive after the person moved to
   * another channel are dropped, not merged into the one now on screen.
   */
  catchUp: () => Promise<void>;
  resume: ResumeInfo;
  recoveryMarkers: RecoveryMarker[];
  /** Channel-level echoes awaiting their server seq. Never inside `state`. */
  pending: PendingMessage[];
  /** #5624 — 에코였던 확정본이 이 화면에서 이어 쓰는 에코의 시각. `buildTimelineItems`의 `echoPins`로 넘긴다(웹과 같은 코어 장부). */
  echoPins: EchoPins;
  /** #5624 — 서버 시계와 이 기기 시계의 차이(ms, 코어 `serverClock.ts`). 에코의 묶음과 시각 글자가 더해 쓴다. */
  serverOffsetMs: number;
  /**
   * The one send path: optimistic echo now, server seq when it lands.
   *
   * `replyToId` is ADR-0148 인용 — a column on the same write, never a second
   * path. It rides the pending row (core `PendingMessage.replyToId`), as `rootId`
   * does, because the echo has to draw its own quote
   * block: without it the optimistic row shows no quote and then grows one the
   * instant its seq lands, moving the text under the reader's eye.
   */
  send: (
    body: string,
    replyToId?: string,
    attachments?: MessageAttachment[],
    /** 호출 경로가 이미 한 번 시도한 글의 키(#3638) — 같은 키라야 서버가 중복을 접는다. */
    clientMsgId?: string,
    /**
     * #5016 — 입력칸의 ✕로 이 메시지의 링크 미리보기를 끄고 보낸다. 켠 때만 요청에 키가 간다
     * (`SendMessageOptions.suppressUnfurl`). 행이 들고 다니므로 「다시 보내기」도 같은 요청이다.
     */
    options?: TimelineSendFlags,
  ) => Promise<void>;
  /**
   * A message the caller already sent through another path (#3638: 개인 에이전트 호출은
   * 코어 `callPersonalAgent`가 보낸다). 서버가 확정한 줄이라 실시간 프레임과 같은 합류로
   * 들어가고, 다른 방으로 옮겨 간 뒤에 도착한 것은 버린다. 두 번 보내지 않는다.
   */
  ingest: (message: Message) => void;
  /** Re-run a failed echo with the SAME idempotency key. */
  resend: (clientMsgId: string) => Promise<void>;
  /**
   * 실패한 글 전부를 같은 멱등 키로 한 번씩 다시 보낸다(#5222). 보낸 순서대로 하나씩이고, 네트워크로 또 실패하면 멈춘다
   * (서버가 거절한 글은 건너뛰고 이어 간다).
   */
  resendAll: () => Promise<void>;
  /**
   * 못 보낸 글마다 원인 한 줄의 종류(#5222, 코어 `sendFailureKind`): 오프라인 · 서버에 닿지 못함 · 서버가 거절. 원인을 모르는 행(알 수 없는
   * 오류, 이 기기에 남은 것을 되살렸고 종류가 안 적힌 행)은 키가 없다 - 화면은 그때 「전송 실패」만 말한다.
   */
  failureKinds: ReadonlyMap<string, SendFailureKind>;
  /**
   * 못 보낸 글마다 줄의 사실(#6838): 이유 여덟 가운데 하나와 거절 판정. 말풍선 옆 연필(「입력창으로」)과 눌러 펼치는 이유 문장이 읽는다.
   * 줄이 모르는 실패 행은 키가 없다.
   */
  failures: ReadonlyMap<string, SendFailure>;
  /** 이 대화의 실패한 글을 모두 이 기기에서 지운다(#6838 알약의 「모두 지우기」 — 확인은 부르는 쪽이 받는다). 지운 수를 돌려준다. */
  discardAll: () => number;
  /**
   * 10초가 지난 기다리는 글을 지운다(#6838, 길게 누르면 뜨는 메뉴). 줄이 먼저 지운다: 요청이 날아가 있으면 줄이 거절하고(같은 열쇠의 요청을 서버가
   * 받았을 수 있다) 행도 그대로다. 지웠으면 그 글의 요청은 더 나가지 않는다.
   */
  discardWaiting: (clientMsgId: string) => boolean;
  /**
   * 보내지 못한 메시지를 이 기기에서만 지운다(#5210). 판정은 코어 `discardPending` 이고 서버로 가는 길이
   * 없다. 지운 행을 돌려주고, 지우지 않았으면(보내는 중·이미 없음) null.
   */
  discard: (clientMsgId: string) => PendingMessage | null;
  /**
   * Toggle my reaction, optimistically. **Throws** on failure, after having put
   * the chip back where it was — the caller turns the error into the sentence.
   */
  toggleReaction: (message: Message, emoji: string) => Promise<void>;
  /** Rewrite my own message. Not optimistic; throws on failure. */
  editBody: (message: Message, body: string) => Promise<void>;
  /** Soft-delete my own message; the returned tombstone replaces the row. */
  removeMessage: (message: Message) => Promise<void>;
  /** One page of a root's replies, merged into the same seq-ordered state. */
  /**
   * 스레드의 답글을 끝까지 받아 같은 상태에 합친다. 돌려주는 값은 서버가 알려 준 **내 따라가기 상태**(#4890, ADR-0206 증보 1 F8:
   * 스레드 열기 응답의 `following` — 마지막 쪽의 값, 키가 없는 옛 서버는 `false`).
   */
  loadReplies: (rootId: string) => Promise<ThreadRepliesLoad>;
  /**
   * The answer to a thread's 「read up to here」 signal (#4878, #4889 stage 2), folded into the HELD root's summary: a followed
   * thread's unread count becomes the server's (0 clears the 「새 답글 M」 chip), an unfollowed one loses the value.
   */
  applyThreadRead: (rootId: string, read: ThreadReadState) => void;
  /** Reply into a thread. Same echo machinery as `send`, tagged with its root. */
  sendReply: (
    rootId: string,
    body: string,
    attachments?: MessageAttachment[],
    /** `send`의 같은 이름 인자와 같다(#5016). 답글 요청(`sendThreadReply`)에도 같은 규칙으로 실린다. */
    options?: TimelineSendFlags,
  ) => Promise<void>;
  /** The echoes belonging to one thread (never shown in the channel list). */
  repliesPending: (rootId: string) => PendingMessage[];
  loadOlder: () => Promise<void>;
  /**
   * 점프의 목적지(`untilSeq`)가 불러온 범위 위에 있을 때, 그 seq 에 닿을 때까지 `before` 쪽 넘김을 **이어서** 읽는다 (#5383).
   *
   * `loadOlder` 와 다른 점 셋. ① 실패를 말한다(`loadOlder` 는 조용히 삼킨다 - 손으로 다시 올리면 되기 때문이다). ② 쪽을 읽는 동안
   * 목록에 합치지 않고 모았다가 **닿았을 때 한 번에** 합친다 - 사람은 바닥에 서 있고, 위에 쪽이 하나씩 붙을 때마다 목록이 흔들릴
   * 이유가 없다. 닿지 못한 끝(상한·실패·접음)은 아무것도 합치지 않아 화면이 읽기 전 그대로다. ③ 사람이 접을 수 있다
   * (`isCancelled` 가 참이 되면 다음 쪽을 읽지 않고, 늦게 온 답은 버린다).
   *
   * 수치(쪽 크기·쪽 상한·맥락 줄)와 그 이유는 `jumpSeek.ts` 머리말이다. 읽는 동안 `loadingOlder` 가 서서 손으로 올리는 읽기와 겹치지 않는다.
   */
  seekOlder: (untilSeq: number, isCancelled: () => boolean) => Promise<SeekOutcome>;
  /**
   * 300줄 경계 밖의 오래된 검색 결과로 갈 때 그 줄 주변만 따로 띄운 창(#6028).
   * 라이브 `state` 는 건드리지 않아 끊긴 틈이 생기지 않으며, `exitWindow` 나 새 전송 · 채널 이동으로 돌아온다.
   */
  windowState: TimelineState | null;
  windowReachedStart: boolean;
  /** `untilSeq` 주변 한 창을 `before=` 로 읽어 `windowState` 에 세운다. */
  seekAround: (untilSeq: number, isCancelled: () => boolean) => Promise<SeekOutcome>;
  /** 주변 창을 닫고 라이브 타임라인으로 돌아간다. */
  exitWindow: () => void;
  reload: () => void;
  loadingOlder: boolean;
  reachedStart: boolean;
  /** `message id -> emoji -> member ids`, case-folded on ingest. Display only. */
  reactions: ReactionMap;
  /** 이슈 #1112 — `message id -> the pin`, case-folded on ingest. */
  pins: PinMap;
  /**
   * 이슈 #1146 M2 — where the cold read of `pins` stands. An empty map means
   * two different things and only this says which.
   */
  pinsStatus: PinListStatus;
  /** Read the channel's pins again. The retry behind the failure sentence. */
  reloadPins: () => void;
  /**
   * 화면에 보이는 메시지 줄의 seq 범위를 알린다(#5885). 재연결 뒤 다시 읽기가 이 구간을 읽는다. `null` 이면 가장 새 쪽을 읽는다.
   */
  noteVisibleRange: (range: VisibleSeqRange | null) => void;
  /**
   * Pin or unpin one message. **Throws** on failure, after having put the list
   * back where it was — the caller turns the error into the sentence.
   */
  togglePin: (message: Message) => Promise<void>;
  /**
   * 링크 카드(ADR-0170 D5, #4883) — `message id(소문자) -> 서버 투영`. 빈 목록은 묘비다. 메시지 줄이 아니라
   * 곁가지라 `state` 에 들어 있지 않다.
   */
  unfurls: UnfurlMap;
  /** 작성자가 이 메시지의 링크 미리보기를 모두에게서 지운다. **던진다** — 문장은 부른 쪽이 고른다. */
  removeUnfurls: (message: Message) => Promise<void>;
  originRefs: ReadonlyMap<string, readonly ResolvedMessageRef[]>;
  resolveVisibleOrigins: (visibleMessages: readonly OriginRefMessageShape[]) => void;
}

export {RECOVERY_MARKER_TTL_MS};

function stripMessageResolvedRefs(message: Message): Message {
  if (message.resolvedRefs === undefined) return message;
  const rest: Message = {...message};
  delete rest.resolvedRefs;
  return rest;
}

function stripMessagesResolvedRefs(batch: Message[]): Message[] {
  return batch.some(m => m.resolvedRefs !== undefined) ? batch.map(stripMessageResolvedRefs) : batch;
}

export function useTimeline(
  rail: ChannelRail | null,
  workspaceId: string,
  channelId: string | null,
  authorMemberId: string,
  /**
   * 이 방의 읽기 하한(ADR-0177 증보 2026-11-14 D18 `historyFromSeq`). 그보다 낮은 seq 의 실시간 프레임 - 새 글·수정·지움·반응·고정·
   * 링크 카드 - 은 그리지 않는다(D22 한계 3 의 클라이언트 몫: 끊긴 구간 다시 보내기로 온 나가기 전 발행물). 없으면 거르지 않는다.
   */
  historyFloor: number | null = null,
): UseTimelineResult {
  const projectNews = useMemo(
    () => authorMemberId && channelId && rail ? projectNewsFor(workspaceId, channelId) : undefined,
    [workspaceId, channelId, authorMemberId, rail],
  );
  const expressionStore = useExpressionStore();
  // 구독을 다시 세우지 않고 지금 하한을 읽는다(하한은 나가기 뒤에만 오르고 내려가지 않는다).
  const historyFloorRef = useRef(historyFloor);
  historyFloorRef.current = historyFloor;
  const [state, setState] = useState<TimelineState>(emptyTimeline);
  const [windowState, setWindowState] = useState<TimelineState | null>(null);
  // 지금 든 줄(목록 · 창)을 렌더 밖에서 읽는다: 복구되지 않은 재연결이 든 줄을 모두 다시 읽을 때(#8175).
  const heldRef = useRef({list: state, window: windowState});
  heldRef.current = {list: state, window: windowState};
  const [windowReachedStart, setWindowReachedStart] = useState(false);
  const [status, setStatus] = useState<UseTimelineResult['status']>('loading');
  const [loadedChannelId, setLoadedChannelId] = useState<string | null>(null);
  const [resume, setResume] = useState<ResumeInfo>({
    lastRecovered: null,
    lastBackfillCount: 0,
    resubscribeCount: 0,
  });
  const [recoveryMarkers, setRecoveryMarkers] = useState<RecoveryMarker[]>([]);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  // #5624 — 에코였던 확정본이 묶음에 이어 쓸 에코의 시각과, 서버 시계와의 차이. 확정본이 들어오는 문(`applyBatch`)에서 함께 고친다.
  // ref는 「직전 렌더가 쓴 값」이다 — 장부는 그 값으로 적어야 확정본이 화면에 있던 에코와 같은 묶음을 받는다.
  const [echoPins, setEchoPins] = useState<EchoPins>(() => new Map());
  const echoPinsRef = useRef<EchoPins>(echoPins);
  const [serverOffsetMs, setServerOffsetMs] = useState(serverClockOffsetNowMs);
  const serverOffsetRef = useRef(serverOffsetMs);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [reachedStart, setReachedStart] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [reactions, setReactions] = useState<ReactionMap>(emptyReactions);
  const reactionsRef = useRef<ReactionMap>(reactions);
  // 이슈 #1112. Same shape and the same reason as `reactions`: a pin annotates a
  // message rather than being a field of it.
  const [pins, setPins] = useState<PinMap>(emptyPins);
  const pinsRef = useRef<PinMap>(pins);
  // 이슈 #1146 M2. The map alone cannot tell 「nobody pinned anything」 from
  // 「we never found out」, and the list was printing the first sentence for both.
  const [pinsStatus, setPinsStatus] = useState<PinListStatus>('loading');
  /** Which read owns the answer. See `loadPins`. */
  const pinReadRef = useRef(0);
  // 재연결 뒤 다시 읽기(#5885, 코어 `reconnectResync` — 웹과 같은 판정). 구독 효과가 대화마다 하나 만든다. 프레임 · 내 낙관 적용이 바꾼
  // 글은 `touch` 로 알려서, 읽는 동안 바뀐 글을 읽은 답(더 옛것)이 덮지 않게 한다.
  const resyncRef = useRef<ReconnectResync | null>(null);
  const touchResync = useCallback((messageId: string) => {
    resyncRef.current?.touch(messageId);
  }, []);
  // 화면에 보이는 줄의 seq 범위(`Timeline` 이 알린다). 렌더를 일으키지 않게 ref 로 든다.
  const visibleRangeRef = useRef<VisibleSeqRange | null>(null);
  const noteVisibleRange = useCallback((range: VisibleSeqRange | null) => {
    visibleRangeRef.current = range;
  }, []);

  // Authoritative newest-seq cursor, updated at MERGE time rather than at render
  // time, so a resubscribe firing between renders still reads truth. A send that
  // read it from `state` would stamp `sinceSeq` from a stale render and let an
  // older identical message settle the echo.
  const newestSeqRef = useRef<number | null>(null);
  const firstSubscribeRef = useRef(true);
  const markerCounterRef = useRef(0);

  // 복구 표지는 「복구가 **다른 사람(또는 에이전트)의 새 메시지**를 들여왔다」는 말이다(#4292). 그러니 「새것」은 seq 가 아니라 **id** 로,
  // 「남」은 작성자로 가린다 — seq 로 가리면 REST 응답이 먼저 들어와 seq 를 올려 둔 내 줄과, 더 작은 seq 로 뒤늦게 닿은 남의 줄을
  // 구별하지 못한다. 내가 방금 보낸 줄은 되쏘기·꼬리 읽기에도 실려 오지만(내 REST 응답보다 먼저 올 수도, 뒤에 올 수도 있다) 복구한 것이
  // 아니다. 판정은 코어의 것이고(#4328 — 웹·데스크탑과 같은 함수) 이 훅은 이미 든 줄 id 의 집합과 복구를 지켜보는 창만 쥔다.
  const knownIdsRef = useRef<Set<string>>(new Set());
  const authorRef = useRef(authorMemberId);
  authorRef.current = authorMemberId;
  /**
   * 레일이 끊긴 구간을 되쏘는 동안(`subscribed` 직후 동기 flush ~ 그 뒤 마이크로태스크) 병합되는 「남이 새로 보낸 줄」에 대한 코어 판정.
   * null 이면 세지 않는다. 되쏜 줄도 실시간 줄과 같은 문(`applyBatch`)을 지나므로 그 문이 이어 받는다.
   */
  const replayWatchRef = useRef<{verdict: RecoveryMarkerVerdict} | null>(null);

  const applyBatch = useCallback((batch: Message[]) => {
    if (batch.length === 0) return;
    // 판정은 **병합 전에** 묻는다 — 아래 루프가 이 줄들의 id 를 든 줄로 등록하면 「새것」이 사라진다.
    const watch = replayWatchRef.current;
    if (watch !== null) {
      watch.verdict = judgeRecoveryMarker(
        batch,
        knownIdsRef.current,
        authorRef.current,
        watch.verdict,
      );
    }
    for (const message of batch) {
      if (newestSeqRef.current === null || message.seq > newestSeqRef.current) {
        newestSeqRef.current = message.seq;
      }
      knownIdsRef.current.add(messageIdKey(message.id));
    }
    // #1166 — 종결 기록의 씨앗을 **머지 자리에서** 심는다. 페이지를 긷는 곳은
    // 넷(첫 화면·위로 더 읽기·재연결 백필·스레드 답글)이고, 그 넷이 전부 이 문을
    // 지난다. 호출부마다 심게 두면 언젠가 한 곳이 빠지고, 그 한 곳으로 들어온
    // 반쪽 답만 조용히 완결 행세를 한다. 실시간으로 온 행은 `runEnded` 를 달고
    // 오지 않으므로 여기서 아무것도 내놓지 않는다.
    seedEndedRuns(endedStreamRunIds(batch));
    // #5624 — 이 배치가 정착시키는 에코의 시각을 확정본에 잇고(보내기 응답·실시간 프레임 어느 쪽이 먼저 와도 이 문을 지난다), 이은
    // 짝마다 서버 시계를 잰다(에코를 보낸 기기 시각과 지금 사이에 서버가 확정본을 찍었다). 판정은 코어 한 곳이고 웹과 같다.
    const shownOffset = serverOffsetRef.current;
    const pinned = pinSettledEchoes(echoPinsRef.current, batch, pendingRef.current, shownOffset);
    if (pinned.pins !== echoPinsRef.current) {
      echoPinsRef.current = pinned.pins;
      setEchoPins(pinned.pins);
    }
    const receivedAtMs = Date.now();
    for (const {message, pending: row} of pinned.settled) {
      observeServerClock({sentAtMs: row.createdAtMs, receivedAtMs, serverAtMs: message.createdAtMs});
    }
    const measuredOffset = serverClockOffsetNowMs();
    if (measuredOffset !== shownOffset) {
      serverOffsetRef.current = measuredOffset;
      setServerOffsetMs(measuredOffset);
    }
    const cleanBatch = stripMessagesResolvedRefs(batch);
    setState(s => reconcileMessages(s, cleanBatch));
    // 복구 표지는 「여기까지 복구했다」는 한 번의 알림이다(#4016). 표지보다 새 메시지가 오면 그 알림은
    // 할 일을 마쳤으므로 걷는다 — 상시로 남으면 지난 일을 계속 말하는 줄이 된다. 같은 배치로 표지가
    // 서는 순서는 `addMarker` 가 배치 **뒤**에 부르므로 이 줄이 방금 선 표지를 지우지 않는다.
    setRecoveryMarkers(markers => pruneRecoveryMarkers(markers, batch));
  }, []);

  // 편집 투영(`message.edited` 프레임·PATCH 응답)은 도착이 아니다(#4450). 이미 든 줄을 다시 투영할 뿐
  // 줄을 들이지 않으므로 `applyBatch` 의 도착 장부(`newestSeqRef` 커서·든 줄 id·복구 표지 판정)를
  // 지나지 않는다. 지나면 못 찾은 줄의 편집이 꼬리 커서를 앞세우고 「든 줄」로 등록된다. 든 줄에 대한
  // 장부는 모두 이미 되어 있다. 판정은 코어 한 곳이다.
  const {
    originRefs,
    acceptInline: acceptInlineOrigins,
    resolveVisible: resolveVisibleOrigins,
    clearMessage: clearOriginRef,
    reset: resetOriginRefs,
  } = useOriginRefs(workspaceId, channelId, authorMemberId);
  const applyEdited = useCallback((edited: Message) => {
    touchResync(edited.id);
    if (edited.refs !== undefined && edited.resolvedRefs === undefined) clearOriginRef(edited.id);
    const cleanEdited = stripMessageResolvedRefs(edited);
    setState(s => applyEditedMessage(s, cleanEdited));
    setWindowState(w => (w === null ? null : applyEditedMessage(w, cleanEdited)));
  }, [touchResync, clearOriginRef]);

  // 새 메시지가 오지 않아도 표지는 오래 남지 않는다 — 일정 시간 뒤에 스스로 걷힌다.
  const markerTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => {
    const timers = markerTimersRef.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const addMarker = useCallback((source: RecoveryMarker['source']) => {
    const seq = newestSeqRef.current;
    if (seq === null) return;
    markerCounterRef.current += 1;
    const id = `recovery-${markerCounterRef.current}`;
    setRecoveryMarkers(markers => [...markers, {id, seq, source}]);
    const timer = setTimeout(() => {
      markerTimersRef.current.delete(timer);
      setRecoveryMarkers(markers => markers.filter(marker => marker.id !== id));
    }, RECOVERY_MARKER_TTL_MS);
    markerTimersRef.current.add(timer);
  }, []);

  // ---- optimistic send ------------------------------------------------------
  // Mirrored in a ref so a retry can read the row it is retrying without making
  // the callbacks depend on the list — a dependency there would rebuild the
  // composer's send handler on every keystroke, and this is the one file where
  // that matters most: the composer's `value` must stay synchronous (spike #837
  // gate 1), and a handler identity that churns per keystroke is the first step
  // toward someone "fixing" it with a queue.
  const pendingRef = useRef<PendingMessage[]>([]);
  const updatePending = useCallback(
    (fn: (list: PendingMessage[]) => PendingMessage[]) => {
      pendingRef.current = fn(pendingRef.current);
      setPending(pendingRef.current);
    },
    [],
  );

  // Which channel is on screen, read by in-flight sends that resolved after the
  // person moved on. Without it a POST for channel A merges into channel B.
  const channelRef = useRef<string | null>(null);
  const sendEpochRef = useRef(0);
  // 링크 카드(#4883). 읽기 답이 방을 옮긴 뒤에 오면 버리도록 지금 방을 묻는 함수를 넘긴다.
  const currentChannel = useCallback(() => channelRef.current, []);
  const {
    unfurls,
    hydrate: hydrateUnfurls,
    reset: resetUnfurls,
    applyFrame: applyUnfurlFrame,
    clear: clearUnfurls,
    remove: removeUnfurls,
  } = useMessageUnfurls(workspaceId, currentChannel);

  // Which echoes are thread replies: the echo carries its own `rootId`, the way `replyToId` rides the row — the channel
  // list needs it to draw a failed reply with its 「↳ ○○님 스레드에 답글」 line (#4888), and both surfaces still share
  // one array and one settle effect.

  // 보내지 못한 글의 원인 한 줄(#5222). 언제 · 몇 번 다시 보내고 무엇을 실패로 보는지는 보내기 줄(`sendLine.ts` → 코어 #6720)이 쥐고, 이 훅은 자기
  // 대화의 행 모양과 이 한 줄만 그린다. 원인은 줄의 기록에서 읽는다(`sendLineFailureKind`) - 화면 훅에 따로 된 재시도 판정은 없다.
  const [failureKinds, setFailureKinds] = useState<ReadonlyMap<string, SendFailureKind>>(
    () => new Map(),
  );
  const [failures, setFailures] = useState<ReadonlyMap<string, SendFailure>>(() => new Map());
  const syncFailureKinds = useCallback(() => {
    const next = new Map<string, SendFailureKind>();
    const facts = new Map<string, SendFailure>();
    for (const row of pendingRef.current) {
      if (!isFailedRow(row)) continue;
      const kind = sendLineFailureKind(row.clientMsgId);
      if (kind !== null) next.set(row.clientMsgId, kind);
      const fact = sendLineFailure(row.clientMsgId);
      if (fact !== null) facts.set(row.clientMsgId, fact);
    }
    setFailures(current =>
      current.size === facts.size &&
      [...facts].every(([id, fact]) => current.get(id)?.reason === fact.reason && current.get(id)?.rejected === fact.rejected)
        ? current
        : facts,
    );
    // 줄이 스스로 다시 보내는 동안 사건이 잦다: 같은 내용이면 같은 지도를 둬서 목록 전체를 다시 그리지 않는다.
    setFailureKinds(current =>
      current.size === next.size &&
      [...next].every(([id, kind]) => current.get(id) === kind)
        ? current
        : next,
    );
  }, []);
  // 사람이 누른 보내기 · 다시 보내기의 진동 자리(글 열쇠 → 그때 잡은 범위). 그 글이 끝내 실패하면 한 번 울리고, 그 사이 화면 · 앱을 떠났다 돌아왔으면
  // 울리지 않는다(`hapticScope`). 묶음은 머리 행에만 둔다: 한 번 누른 일에 한 번이다.
  const failureFeedbackRef = useRef(new Map<string, (event: HapticEvent) => void>());
  const armFailureFeedback = useCallback((row: Pick<PendingMessage, 'clientMsgId' | 'channelId'>) => {
    const epoch = sendEpochRef.current;
    failureFeedbackRef.current.set(
      row.clientMsgId,
      hapticScope(() => sendEpochRef.current === epoch && channelRef.current === row.channelId),
    );
  }, []);
  /** 이 글은 끝났다(지웠다·서버가 이미 받았다): 보내기 줄과 이 기기의 저장본에서 지운다. */
  const forgetRow = useCallback(
    (row: Pick<PendingMessage, 'clientMsgId' | 'channelId'>) => {
      sendLineDiscard(row.clientMsgId);
      forgetFailedSend(workspaceId, row.channelId, row.clientMsgId);
    },
    [workspaceId],
  );

  // 보내기 줄의 사건을 이 대화의 행에 옮긴다. 다른 대화의 글은 이 목록에 없어 지나간다(줄은 그 글을 계속 보낸다).
  //   단계가 바뀜   보내는 모양 하나다(줄 서는 중 · 보내는 중 · 다음 시도를 기다리는 중) - 스스로 다시 보내는 동안 실패 모양과 오가지 않는다.
  //   확정         서버의 확정본을 같은 합류(`applyBatch`)로 들인 **뒤에** 행을 뺀다(에코의 시각을 잇는 장부가 대기 목록을 읽는다).
  //   실패         지금의 실패 줄이다. 진동은 사람이 누른 보내기의 이 마지막 실패에 한 번이고, 스스로 다시 보낸 시도의 실패에는 사건이 없다. 되살린 글은
  //                누른 범위가 없어 울리지 않는다.
  //   조용히 지움 · 사라짐   행만 뺀다(나가기 전 대화의 글 · 저장본이 지워진 글).
  useEffect(
    () =>
      listenSendLine(event => {
        const listed = pendingRef.current.find(p => p.clientMsgId === event.clientMsgId);
        switch (event.type) {
          case 'confirmed': {
            const message = event.result as Message | undefined;
            const channel = event.row?.channelId ?? message?.channelId;
            if (message !== undefined && channelRef.current !== null && uuidEq(channelRef.current, channel)) {
              applyBatch([message]);
            }
            if (event.row !== null) {
              expressionStore?.recordSuccess(`message:${event.clientMsgId}`, event.row.body);
            }
            failureFeedbackRef.current.delete(event.clientMsgId);
            if (listed !== undefined) {
              updatePending(list => removePending(list, event.clientMsgId));
              syncFailureKinds();
            }
            return;
          }
          case 'dropped':
          case 'gone':
            failureFeedbackRef.current.delete(event.clientMsgId);
            if (listed !== undefined) {
              updatePending(list => removePending(list, event.clientMsgId));
              syncFailureKinds();
            }
            return;
          case 'stage':
            if (listed !== undefined && !isSendingRow(listed)) {
              updatePending(list => retryPending(list, event.clientMsgId));
              syncFailureKinds();
            }
            return;
          case 'failed': {
            const feedback = failureFeedbackRef.current.get(event.clientMsgId);
            failureFeedbackRef.current.delete(event.clientMsgId);
            if (listed === undefined) return;
            updatePending(list => failPending(list, event.clientMsgId));
            syncFailureKinds();
            feedback?.('actionFailed');
            return;
          }
        }
      }),
    [applyBatch, expressionStore, updatePending, syncFailureKinds],
  );

  /**
   * 보내기의 한 길: 행을 대기 목록에 세우고 보내기 줄에 넘긴다. 채널 글(`send`)과 스레드 답글(`sendReply`)이 같은 길이다(#5490) - 표현이 있으면 행이 둘이고 순서·멱등·실패 규칙은 둘 다 코어 묶음 규칙 하나다.
   * 답글이면 **모든 행이** `rootId` 를 싣는다(큰 그림도 같은 스레드에 달린다). 인용·첨부·링크 미리보기 끄기는 마지막 행만 나른다.
   */
  const sendRows = useCallback(
    async (
      target: {rootId?: string; replyToId?: string; reuseClientMsgId?: string},
      body: string,
      attachments?: MessageAttachment[],
      flags?: TimelineSendFlags,
    ) => {
      const {rootId, replyToId, reuseClientMsgId} = target;
      const channel = channelId;
      const expression = flags?.expression ?? null;
      if (
        channel === null ||
        (expression === null && body === '' && (attachments?.length ?? 0) === 0)
      ) {
        return;
      }
      // 이모티콘과 글을 한 번에(#5452): 표현 메시지 → 글 메시지. 표현이 없으면 메시지 하나이고 아래 행은 예전과 한 글자도 다르지 않다.
      const bundle =
        expression === null
          ? null
          : planSendBundle({
              expression,
              text: body,
              hasAttachments: (attachments?.length ?? 0) > 0,
              newId: () => crypto.randomUUID(),
            });
      if (bundle !== null && !bundle.ok) return;
      // 인용·첨부·링크 미리보기 끄기는 마지막 메시지(글)가 나른다. 표현 메시지는 `:이름:` 하나뿐이다(코어 `bundleCarriesOptions`).
      const makeRow = (
        clientMsgId: string,
        rowBody: string,
        carries: boolean,
        after?: string,
      ): PendingMessage => ({
        // `crypto.randomUUID()` — React Native has no `crypto` global at all, so
        // this call lands on the polyfill installed by `src/boot/polyfills.ts`
        // (RFC 4122 v4 over the platform CSPRNG). Without that import first,
        // every send would throw `ReferenceError` here.
        clientMsgId,
        channelId: channel,
        authorMemberId,
        body: rowBody,
        // Local clock. The timers compare it with this device's `Date.now()`;
        // grouping and the label add the server offset (#5624, `echoAtMs`).
        // Ordering still waits for seq.
        createdAtMs: Date.now(),
        sinceSeq: newestSeqRef.current,
        status: 'sending',
        ...(rootId === undefined ? {} : {rootId}),
        ...(carries && replyToId !== undefined ? {replyToId} : {}),
        ...(carries && attachments !== undefined && attachments.length > 0
          ? {attachments}
          : {}),
        ...(carries && flags?.suppressUnfurl === true ? {suppressUnfurl: true} : {}),
        ...(after === undefined ? {} : {after}),
      });
      const rows =
        bundle === null
          ? [makeRow(reuseClientMsgId ?? crypto.randomUUID(), body, true)]
          : bundle.messages.map((message, index) =>
              makeRow(
                message.clientMsgId,
                message.body,
                bundleCarriesOptions(bundle.messages, index),
                message.after,
              ),
            );
      // 목록에 먼저 세운다: 줄의 사건(단계 · 거절 실패)은 넘기는 그 자리에서 온다.
      if (rootId === undefined) {
        setWindowState(null);
        setWindowReachedStart(false);
      }
      updatePending(list => rows.reduce(addPending, list));
      armFailureFeedback(rows[0]);
      // 묶음의 뒤 메시지는 앞 메시지가 확정되기 전에는 나가지 않는다(줄이 코어 `bundleMayPost` 로 지킨다).
      for (const row of rows) sendLineSend(workspaceId, row);
    },
    [workspaceId, channelId, authorMemberId, updatePending, armFailureFeedback],
  );

  const send = useCallback(
    (
      body: string,
      replyToId?: string,
      attachments?: MessageAttachment[],
      reuseClientMsgId?: string,
      flags?: TimelineSendFlags,
    ) => sendRows({replyToId, reuseClientMsgId}, body, attachments, flags),
    [sendRows],
  );

  const ingest = useCallback(
    (message: Message) => {
      if (uuidEq(channelRef.current ?? undefined, message.channelId)) {
        applyBatch([message]);
      }
    },
    [applyBatch],
  );

  // The key is REUSED on purpose: a failed POST may still have committed (a dropped response, a timeout), and the
  // idempotency key is exactly what turns that ambiguity into "the server returns the original message". 손으로 다시 보내면
  // 새 5분이고, 이모티콘 + 글 묶음의 뒤 메시지에서 눌러도 앞 메시지부터다(#5452, 줄의 코어 `resendSend`).
  const resend = useCallback(
    async (clientMsgId: string) => {
      const row = pendingRef.current.find(p => p.clientMsgId === clientMsgId);
      if (!row || isSendingRow(row)) return;
      // 묶음의 뒤 메시지에서 눌러도 앞 메시지부터 나간다: 진동은 그 머리 행의 끝에 한 번이다.
      const head = pendingRef.current.find(p => p.clientMsgId === row.after && isFailedRow(p)) ?? row;
      armFailureFeedback(head);
      if (sendLineResend(clientMsgId)) return;
      // 줄이 모르는 실패 행(줄이 그사이 거둬졌다)은 같은 행으로 새로 세운다.
      if (sendLineEntry(clientMsgId) === undefined) {
        updatePending(list => retryPending(list, clientMsgId));
        syncFailureKinds();
        sendLineSend(workspaceId, row);
      }
    },
    [workspaceId, updatePending, syncFailureKinds, armFailureFeedback],
  );

  // 「모두 다시 보내기」(#5222): 이 대화의 실패한 글 전부를, 보낸 순서대로, 각자 **같은 멱등 키로** 줄에 다시 세운다. 한 대화에서는 앞의 글이 끝난 뒤에
  // 다음 글이 나가고(서버가 도착 순서로 seq 를 매긴다), 서버에 닿지 못하면 줄이 스스로 다시 보낸다. 서버가 거절한 글은 그 글만 실패로 남고 뒤의 글은 이어서
  // 나간다. 대상은 대화 화면 목록이 그리는 실패 행 전부다(`isChannelListEcho`: 밀어서 보낸 답글의 실패 행도 목록에 서므로 포함한다, #4888) - 단추가 센 수와
  // 보내는 수가 같다. 답글은 줄이 행의 `rootId` 로 답글 길을 탄다.
  const resendAll = useCallback(async () => {
    // 거절된 글은 세지도 보내지도 않는다(#6838): 다시 보내도 같은 답이다 — 알약이 센 수(M)와 보내는 수가 같다.
    const failed = pendingRef.current.filter(
      row => isFailedRow(row) && isChannelListEcho(row) && sendLineFailure(row.clientMsgId)?.rejected !== true,
    );
    for (const snapshot of failed) {
      const row = pendingRef.current.find(p => p.clientMsgId === snapshot.clientMsgId);
      // 묶음의 뒤 메시지는 앞 메시지를 다시 보낼 때 함께 줄에 섰다(지금은 보내는 모양이다).
      if (!row || !isFailedRow(row)) continue;
      await resend(row.clientMsgId);
    }
  }, [resend]);

  const discard = useCallback(
    (clientMsgId: string): PendingMessage | null => {
      const result = discardPending(pendingRef.current, clientMsgId);
      if (result.discarded === null) return null;
      updatePending(() => result.list);
      // 지운 글은 보내기 줄과 이 기기의 저장본에서도 지운다(#5222): 지우지 않으면 다음에 이 채널을 열 때 되살아난다.
      forgetRow(result.discarded);
      syncFailureKinds();
      return result.discarded;
    },
    [updatePending, forgetRow, syncFailureKinds],
  );

  // 「모두 지우기」(#6838): 알약이 센 실패 행 전부(`isChannelListEcho` — 「모두 다시 보내기」와 같은 대상).
  const discardAll = useCallback((): number => {
    let gone = 0;
    for (const row of pendingRef.current.filter(one => isFailedRow(one) && isChannelListEcho(one))) {
      if (discard(row.clientMsgId) !== null) gone += 1;
    }
    return gone;
  }, [discard]);

  const discardWaiting = useCallback(
    (clientMsgId: string): boolean => {
      const row = pendingRef.current.find(p => p.clientMsgId === clientMsgId);
      if (row === undefined || isFailedRow(row)) return false;
      // 줄이 모르는 글은 지우지 않는다(줄이 거둬졌으면 이 행은 곧 실패 줄이다).
      if (sendLineEntry(clientMsgId) === undefined) return false;
      if (!sendLineDiscard(clientMsgId)) return false;
      updatePending(list => removePending(list, clientMsgId));
      forgetFailedSend(workspaceId, row.channelId, clientMsgId);
      failureFeedbackRef.current.delete(clientMsgId);
      return true;
    },
    [updatePending, workspaceId],
  );

  // ---- message actions (goal RN-C5) -----------------------------------------

  // 반응 지도를 바꾸는 한 문(#8030, 웹과 같은 모양): 실시간 프레임과 내 손의 누름만 움직임의 근거로 적힌다.
  const applyReaction = useCallback((change: ReactionChange, source: ReactionChangeSource, occurredAtMs?: number) => {
    touchResync(change.messageId);
    reactionsRef.current = ingestReactionChange(reactionsRef.current, change, source, occurredAtMs);
    setReactions(reactionsRef.current);
  }, [touchResync]);

  const applyPins = useCallback((next: PinMap) => {
    pinsRef.current = next;
    setPins(next);
  }, []);

  /**
   * Read the channel's pins (이슈 #1146 M2).
   *
   * The read is here rather than inline in the channel effect because the
   * failure now has a retry behind it, and that retry is pressed from outside
   * that effect's closure. `pinReadRef` is what the effect's `cancelled` flag
   * was doing for it: a slow reply from the channel you just left, or from the
   * read a retry superseded, must not write over the one you are in.
   */
  const loadPins = useCallback(
    (channel: string) => {
      const read = ++pinReadRef.current;
      setPinsStatus('loading');
      fetchChannelPins(workspaceId, channel)
        .then(wire => {
          if (pinReadRef.current !== read) return;
          // Merge on the same side as the reaction snapshot: a `message.pinned`
          // that arrived while this was in flight is strictly newer than the
          // read it raced, so it wins.
          applyPins({...normalizePinList(wire), ...pinsRef.current});
          setPinsStatus('ready');
        })
        .catch(() => {
          if (pinReadRef.current !== read) return;
          // The channel stays fully usable — that judgement has not changed.
          // What changes is that the list now says so instead of claiming the
          // channel has no pins.
          setPinsStatus('failed');
        });
    },
    [workspaceId, applyPins],
  );

  /**
   * Pin or unpin one message (이슈 #1112).
   *
   * **Asymmetrically optimistic, and the asymmetry is the design.** An unpin is
   * applied at once — the entry to remove is already in hand, so the revert is
   * exact. A pin is not: the row the list draws is the server's projection, and
   * `pinnedAtMs` in particular is what the list sorts on, so a locally invented
   * one would seat the entry in the wrong place until a reload. That is a worse
   * lie than a half-second wait, and it is why this direction takes the delta
   * the server answers with, exactly as `editBody` takes the row.
   */
  const togglePin = useCallback(
    async (message: Message) => {
      touchResync(message.id);
      if (isPinned(pinsRef.current, message.id)) {
        const previous = pinsRef.current;
        applyPins(removePin(previous, message.id));
        try {
          await setPin(workspaceId, message.id, 'unpinned');
        } catch (error) {
          applyPins(previous);
          throw error;
        }
        touchResync(message.id);
        return;
      }
      const delta = await setPin(workspaceId, message.id, 'pinned');
      touchResync(message.id);
      if (delta.pinned) applyPins(applyPinned(pinsRef.current, delta.pinned));
    },
    [workspaceId, applyPins, touchResync],
  );

  const toggleReaction = useCallback(
    async (message: Message, emoji: string) => {
      // Derived, never remembered: the optimistic write and the request read the
      // same map at the same instant, so they cannot disagree about direction.
      const action = toggleDirection(
        reactionsRef.current,
        message.id,
        authorMemberId,
        emoji,
      );
      const change: ReactionChange = {
        messageId: message.id,
        memberId: authorMemberId,
        emoji,
        action,
      };
      applyReaction(change, 'mine');
      try {
        await setReaction(workspaceId, message.id, emoji, action);
        // 다시 읽기가 이 요청보다 먼저 읽기 시작했으면 그 답에는 이 반응이 없다 — 그 답이 덮지 않게 한 번 더 알린다(#5885).
        touchResync(message.id);
        if (action === 'added') expressionStore?.recordSuccess(`reaction:${message.id}:${emoji}:${Date.now()}`, emoji);
      } catch (error) {
        // Put it back, and say so on the row. The inverse is safe even if the
        // realtime echo of a successful twin already landed: the delta is
        // idempotent, so an unnecessary revert is a no-op rather than a second
        // wrong write.
        // 되돌림은 끝 상태만 맞춘다(움직임 0): 실패는 줄의 오류 문장이 말한다.
        applyReaction({
          ...change,
          action: action === 'added' ? 'removed' : 'added',
        }, 'resync');
        throw error;
      }
    },
    [workspaceId, authorMemberId, applyReaction, expressionStore, touchResync],
  );

  const editBody = useCallback(
    async (message: Message, body: string) => {
      const updated = await editMessageRequest(workspaceId, message.id, body);
      // 응답은 편집 투영이다(롤업·풀린 인용·첨부가 없다). 든 줄만 갱신한다 — 방을 옮긴 뒤 도착한
      // 응답이 지금 방의 타임라인에 끼지 않는다(#4450).
      applyEdited(updated);
    },
    [workspaceId, applyEdited],
  );

  const removeMessage = useCallback(
    async (message: Message) => {
      const tombstone = await deleteMessageRequest(workspaceId, message.id);
      touchResync(message.id);
      applyBatch([tombstone]);
      setWindowState(w =>
        w === null
          ? null
          : applyTombstone(w, tombstone.id, tombstone.deletedAtMs ?? Date.now()),
      );
      // The server deletes the reaction rows with the message, so chips for a
      // tombstone would be counts for rows that no longer exist.
      reactionsRef.current = clearMessageReactions(
        reactionsRef.current,
        message.id,
      );
      setReactions(reactionsRef.current);
      applyPins(removePin(pinsRef.current, message.id));
      clearUnfurls(message.id);
      clearOriginRef(message.id);
    },
    [workspaceId, applyBatch, applyPins, clearUnfurls, clearOriginRef, touchResync],
  );

  const loadReplies = useCallback(
    async (rootId: string): Promise<ThreadRepliesLoad> => {
      const channel = channelRef.current;
      if (channel === null) return {following: false};
      const startedAtSeq = nextWorkspaceAuthSeq();
      if (isWorkspaceAuthStale(workspaceId, startedAtSeq)) return {following: false};
      let cursor: number | undefined;
      let following = false;
      // Ascending pages until the server stops offering one. Replies are ordinary
      // channel messages, so every page lands in the same seq-ordered state the
      // channel is drawn from — loading a thread also heals the channel.
      for (;;) {
        let page;
        try {
          page = await fetchThreadReplies(
            workspaceId,
            channel,
            rootId,
            cursor,
          );
        } catch (err) {
          recordWorkspaceAuthDenial(workspaceId, err);
          throw err;
        }
        if (channelRef.current !== channel || isWorkspaceAuthStale(workspaceId, startedAtSeq)) {
          return {following: false};
        }
        acceptInlineOrigins(page.messages, startedAtSeq);
        applyBatch(page.messages);
        hydrateUnfurls(page.messages, channel);
        // 모든 쪽이 내 따라가기 상태를 싣는다. 가장 나중에 읽은 쪽의 값이 가장 새 값이다.
        following = page.following === true;
        if (page.nextCursor === undefined) break;
        cursor = page.nextCursor;
      }
      return {following};
    },
    [workspaceId, acceptInlineOrigins, applyBatch, hydrateUnfurls],
  );

  const sendReply = useCallback(
    (rootId: string, body: string, attachments?: MessageAttachment[], flags?: TimelineSendFlags) =>
      sendRows({rootId}, body, attachments, flags),
    [sendRows],
  );

  const repliesPending = useCallback(
    (rootId: string) => pending.filter(row => row.rootId === rootId),
    [pending],
  );

  // The channel list shows a reply's echo only where the reply is (or will be) a main-flow row, or where its failure
  // has nowhere else to be seen (#4888). A thread-only reply in flight belongs to the thread that is open over it — a
  // row in both places would be the same message told twice — but a reply sent from the swipe never opens a thread,
  // so when it FAILS the person must hear it here, with the same retry (same `client_msg_id`) and ✕ (#5210).
  // An also-sent reply's echo stands in the channel from the start, so the confirmed row does not pop in.
  const channelPending = useMemo(() => pending.filter(isChannelListEcho), [pending]);

  const backfillAfter = useCallback(
    async (
      channel: string,
      stillCurrent: () => boolean = () => true,
      // 어디서부터 메우는가. 주지 않으면 지금 든 가장 새 행 뒤다. 머리 페이지를
      // 기다린 역채움은 **머리의 끝**을 준다(#2633) — 그 사이 레일이 가져온 행 뒤에서
      // 시작하면, 머리와 레일 사이에 커밋된 행을 영영 건너뛴다. `null` 은 빈 방이다.
      from?: number | null,
    ) => {
      let after =
        from === undefined ? (newestSeqRef.current ?? 0) : (from ?? 0);
      let total = 0;
      let verdict = NO_RECOVERY;
      const startedAtSeq = nextWorkspaceAuthSeq();
      if (isWorkspaceAuthStale(workspaceId, startedAtSeq)) return {fetched: 0, verdict};
      for (;;) {
        let page;
        try {
          page = await fetchMessages(workspaceId, channel, {
            after,
            limit: PAGE_LIMIT,
          });
        } catch (err) {
          recordWorkspaceAuthDenial(workspaceId, err);
          throw err;
        }
        if (!stillCurrent() || isWorkspaceAuthStale(workspaceId, startedAtSeq)) break;
        if (page.messages.length === 0) break;
        total += page.messages.length;
        // 이 읽기가 **새로** 들여온 남의 줄 — 병합 **전**에 코어가 판정한다. 읽는 사이 이미 들어온 줄(내 REST 응답, 레일)과 내 줄은
        // 복구한 것이 아니다(#4292).
        verdict = judgeRecoveryMarker(
          page.messages,
          knownIdsRef.current,
          authorRef.current,
          verdict,
        );
        acceptInlineOrigins(page.messages, startedAtSeq);
        applyBatch(page.messages);
        hydrateUnfurls(page.messages, channel);
        const maxSeq = page.messages.reduce((m, x) => Math.max(m, x.seq), after);
        if (maxSeq <= after) break;
        after = maxSeq;
        if (page.messages.length < PAGE_LIMIT) break;
      }
      return {fetched: total, verdict};
    },
    [workspaceId, acceptInlineOrigins, applyBatch, hydrateUnfurls],
  );

  useEffect(() => {
    channelRef.current = channelId;
    return () => {
      sendEpochRef.current += 1;
    };
  }, [channelId, workspaceId]);

  const catchUp = useCallback(async () => {
    const channel = channelRef.current;
    if (!channel) return;
    await backfillAfter(channel, () => channelRef.current === channel);
  }, [backfillAfter]);

  // Drop echoes whose confirmed twin has landed in the seq stream even though
  // the POST that created them never resolved. That case is real: if the write
  // committed but the response was lost, the realtime frame delivers the row and
  // the echo is settled by content, while the request may hang until its
  // deadline. The render fold already hides such a row; without this the entry
  // would sit in state for the rest of the session, reported as still sending.
  useEffect(() => {
    const open = unsettledPending(state.messages, pendingRef.current);
    if (open.length !== pendingRef.current.length) {
      // 정착한 행은 이 기기의 저장본에서도 지운다(되살아난 실패 행이 사실은 서버에 있던 글인 경우가 이것이다, #5222).
      const keep = new Set(open.map(p => p.clientMsgId));
      for (const row of pendingRef.current) {
        if (!keep.has(row.clientMsgId)) forgetRow(row);
      }
      updatePending(() => open);
    }
  }, [state.messages, updatePending, forgetRow]);

  useEffect(() => {
    if (!channelId || !rail) return;
    let cancelled = false;
    firstSubscribeRef.current = true;
    newestSeqRef.current = null;
    knownIdsRef.current = new Set();
    replayWatchRef.current = null;
    markerCounterRef.current = 0;
    // 이 기기가 남겨 둔 이 채널의 글을 보내기 줄에 되살리고(#5222, #6805), 줄이 아는 이 채널의 글을 행으로 세운다. 처음 보낸 때로부터 5분 안의 글은
    // 줄이 이어 보내고(보내는 모양), 넘었거나 거절됐거나 옛 꼴로 남은 글은 실패 행이다. 이미 줄에 있는 글(다른 대화로 갔다 돌아옴)은 그대로 이어진다.
    restoreSendLine(workspaceId, readStoredSends(workspaceId, authorMemberId, channelId));
    updatePending(() => sendLineRows(workspaceId, channelId, authorMemberId));
    syncFailureKinds();
    setState(emptyTimeline());
    setWindowState(null);
    setWindowReachedStart(false);
    setStatus('loading');
    setLoadedChannelId(null);
    setReachedStart(false);
    setRecoveryMarkers([]);
    setResume({lastRecovered: null, lastBackfillCount: 0, resubscribeCount: 0});
    reactionsRef.current = emptyReactions();
    setReactions(reactionsRef.current);
    applyPins(emptyPins());
    resetUnfurls();
    resetOriginRefs();
    visibleRangeRef.current = null;

    // 복구되지 않은 (재)구독은 REST 로 꼬리를 메운다. 머리 페이지가 이미 왔으면
    // 곧바로, 아직이면 **머리가 온 뒤** 그 끝에서(#2633).
    //
    // 레일의 답(웹소켓 한 왕복)은 머리 읽기(HTTP·DB 한 왕복)보다 먼저 오기 쉽다. 그때
    // 곧바로 메우면 기준 seq 가 없어(`newestSeqRef` = null) `after=0` 에서 시작하고,
    // 가득 찬 페이지가 오는 동안 계속 읽는다 — 방을 열 때마다 방의 처음부터
    // 끝까지다(#2584 R3 관찰 1). 머리를 기다려도 잃는 것은 없다: 머리가 나간 뒤
    // 커밋된 행은 머리의 끝 뒤를 읽는 이 한 번이 가져오고, 구독 뒤의 행은 레일이
    // 가져온다. 머리 읽기가 실패하면 메우지 않는다 — 다시 읽기가 처음부터 다시 한다.
    let headLanded = false;
    let backfillOnHead: 'first' | 'resubscribe' | null = null;
    const healTail = (isFirst: boolean, from?: number | null) => {
      backfillAfter(channelId, () => !cancelled, from)
        .then(({fetched, verdict}) => {
          if (cancelled || isFirst) return;
          setResume(r => ({...r, lastBackfillCount: fetched}));
          // 표지는 「끊겼던 구간이 있었고, 다른 사람(또는 에이전트)의 새 메시지로 그것을 메웠다」는 말이다. 꼬리를 읽었더니 빈손이거나
          // 온 것이 전부 이미 든 줄·내 줄이면 메운 것이 없으므로 할 말도 없다 — 그 줄을 세우면 메시지가 하나도 안 왔는데(또는 방금 내가
          // 보낸 줄 아래에) 행이 붙었다 12초 뒤 걷히며 목록이 그만큼 미끄러졌다 돌아온다. 소켓이 흔들리는 서버 쪽 사고는 모든 기기에
          // **한꺼번에** 닿으므로, 같은 DM 을 연 두 사람이 같은 시각에 대화 화면이 흔들리는 것을 본다(#4292).
          if (verdict.show) addMarker('backfill');
        })
        .catch(() => {
          /* the rail is live again; the next resubscribe heals it */
        });
    };

    // 1) REST head (descending page; the merge is order-agnostic).
    const headStartedAtSeq = nextWorkspaceAuthSeq();
    fetchMessages(workspaceId, channelId, {limit: HEAD_LIMIT})
      .then(page => {
        if (cancelled || isWorkspaceAuthStale(workspaceId, headStartedAtSeq)) return;
        acceptInlineOrigins(page.messages, headStartedAtSeq);
        applyBatch(page.messages);
        hydrateUnfurls(page.messages, channelId);
        setReachedStart(page.nextBefore === undefined);
        setStatus('ready');
        setLoadedChannelId(channelId);
        headLanded = true;
        if (backfillOnHead !== null) {
          const isFirst = backfillOnHead === 'first';
          backfillOnHead = null;
          const headEnd = page.messages.reduce<number | null>(
            (max, message) =>
              max === null || message.seq > max ? message.seq : max,
            null,
          );
          healTail(isFirst, headEnd);
        }
      })
      .catch(err => {
        recordWorkspaceAuthDenial(workspaceId, err);
        if (!cancelled) setStatus('error');
      });

    // 1b) The channel's reaction map, in parallel and deliberately not fatal. A
    // channel whose messages loaded but whose chips did not is one you can still
    // read and still send in; failing the whole surface would trade it for an
    // annotation.
    fetchReactionSnapshot(workspaceId, channelId)
      .then(wire => {
        if (cancelled) return;
        // Merge rather than replace: a reaction that arrived on the rail while
        // this request was in flight would otherwise be erased by an older
        // snapshot.
        const cold = normalizeReactionSnapshot(wire);
        reactionsRef.current = {...cold, ...reactionsRef.current};
        setReactions(reactionsRef.current);
      })
      .catch(() => {
        /* chips stay empty; the channel is still fully usable */
      });

    // 1c) The channel's pins, on the same terms: in parallel, and not fatal. A
    // pin list that failed to load is an absent accessory; a channel that
    // refuses to open because of one is a broken app.
    // 이슈 #1146 M2 — 「absent」 is now something the list can say out loud.
    loadPins(channelId);

    // 재연결 뒤 다시 읽기(#5885, ADR-0177 증보 D17 「보관하지 않아요」 · D22 한계 5). 개인 채널로 돌려진 프레임은 복구로 다시 오지 않으므로,
    // 다시 붙으면(복구 여부와 무관하게, 앱이 앞으로 돌아온 재연결 포함) 화면에 든 구간의 이력 · 반응 · 고정을 한 번 읽어 **든 줄만** 맞춘다.
    // 같으면 같은 객체라 그리기 0, 실패는 조용히(코어 `readOpenConversation`). 언제 · 몇 번은 코어 `createReconnectResync` 가 정한다(웹과 같다).
    // 복구되지 않았으면(`whole`) 든 줄을 모두 읽는다(#8175, 코어 `readHeldRows`). 든 줄은 두 곳이다: 목록(열린 스레드의 답글도 여기 있다)과
    // 옛 글 둘레로 연 창(`windowState`).
    const resync = createReconnectResync(async whole => {
      const startedAtSeq = nextWorkspaceAuthSeq();
      if (isWorkspaceAuthStale(workspaceId, startedAtSeq)) return false;
      const fetchPage = async (query: MessageQuery) => {
        try {
          return await fetchMessages(workspaceId, channelId, query);
        } catch (err) {
          recordWorkspaceAuthDenial(workspaceId, err);
          throw err;
        }
      };
      const applyRows = (messages: Message[]): boolean => {
        if (cancelled || isWorkspaceAuthStale(workspaceId, startedAtSeq)) return false;
        const skip = resync.touched();
        const rows = messages.filter(m => !isBelowHistoryFloor(m.seq, historyFloorRef.current));
        acceptInlineOrigins(rows, startedAtSeq);
        const cleanRows = stripMessagesResolvedRefs(rows);
        setState(s => reprojectHeldRows(s, cleanRows, skip));
        setWindowState(w => (w === null ? null : reprojectHeldRows(w, cleanRows, skip)));
        for (const m of rows) {
          if (m.state !== 'deleted' || skip.has(m.id.toLowerCase())) continue;
          clearUnfurls(m.id);
          clearOriginRef(m.id);
        }
        return true;
      };
      const {list, window} = heldRef.current;
      const held = whole ? [...list.messages, ...(window?.messages ?? [])].map(m => m.seq) : [];
      const [readAll, read] = await Promise.all([
        readHeldRows(held, fetchPage, applyRows),
        readOpenConversation({
          query: whole ? null : resyncHistoryQuery(newestSeqRef.current, visibleRangeRef.current),
          fetchMessages: fetchPage,
          fetchReactions: () => fetchReactionSnapshot(workspaceId, channelId),
          fetchPins: () => fetchChannelPins(workspaceId, channelId),
        }),
      ]);
      if (cancelled || isWorkspaceAuthStale(workspaceId, startedAtSeq)) return false;
      if (read.messages !== null) applyRows(read.messages);
      const skip = resync.touched();
      if (read.reactions !== null) {
        const next = resyncReactionMap(reactionsRef.current, read.reactions, skip);
        if (next !== reactionsRef.current) {
          reactionsRef.current = next;
          setReactions(next);
        }
      }
      if (read.pins !== null) {
        const next = resyncPinMap(pinsRef.current, read.pins, skip);
        if (next !== pinsRef.current) applyPins(next);
      }
      return readAll;
    });
    resyncRef.current = resync;
    // 이 구독에서 첫 `subscribed` 를 지났는가(또는 이미 살아 있는 구독에 붙었는가). 그 뒤의 `subscribed` 는 모두 재연결이다. 첫 구독은 위
    // 머리 · 반응 · 고정 읽기가 이미 읽는다.
    let resyncArmed = false;

    // 2) The realtime rail, with resume healing.
    const unsub = rail.subscribeChannel(workspaceId, channelId, {
      onInterrupted: () => projectNews?.disconnect(),
      onSubscribed: ctx => {
        if (cancelled) return;
        projectNews?.connect();
        const recovered = ctx.recovered === true;
        const isFirst = firstSubscribeRef.current;
        firstSubscribeRef.current = false;
        if (resyncArmed) resync.reconnected(recovered);
        resyncArmed = true;
        setResume(r => ({
          ...r,
          lastRecovered: recovered,
          resubscribeCount: r.resubscribeCount + (isFirst ? 0 : 1),
        }));
        if (!recovered) {
          // A non-recovered (re)subscribe may have missed publications: pull the
          // authoritative tail from Postgres. Safe on first subscribe too — but
          // only from a known baseline: before the head has landed there is none,
          // so the heal waits for it (#2633, above).
          if (headLanded) {
            healTail(isFirst);
          } else {
            backfillOnHead =
              isFirst && backfillOnHead !== 'resubscribe' ? 'first' : 'resubscribe';
          }
        } else if (!isFirst) {
          // The transport replayed the gap. centrifuge-js flushes recovered
          // publications synchronously right after `subscribed`, so the marker
          // is queued behind that flush to state how far the timeline was
          // restored rather than how far it had got before it.
          //
          // 되쏜 것이 **다른 사람(또는 에이전트)의 새 메시지**를 들여왔을 때만 선다(#4292). `recovered: true` 는 「끊긴 구간을 이을 수
          // 있었다」일 뿐 그 구간에 무엇이 있었다는 말이 아니다 — 비어 있던 구간(아무도 말하지 않았다)의 복구에도 참이다. 되쏜 것이
          // 전부 이미 든 줄(내 REST 응답이 먼저 왔다)이거나 내 줄뿐이어도 복구한 것이 없다. 그때 표지를 세우면 행이 하나 붙었다 걷힌다.
          // 되쏜 줄은 이 동기 flush 안에서 `applyBatch` 를 지나므로 그 문이 센다.
          const watch = {verdict: NO_RECOVERY};
          replayWatchRef.current = watch;
          queueMicrotask(() => {
            if (replayWatchRef.current === watch) replayWatchRef.current = null;
            if (cancelled) return;
            if (watch.verdict.show) addMarker('replay');
          });
        }
      },
      onMessage: (event: MessageNewEvent) => {
        if (cancelled) return;
        const message = payloadToMessage(event.payload);
        if (isBelowHistoryFloor(message.seq, historyFloorRef.current)) return;
        // 편집 투영은 든 줄만 갱신한다(#4450): `applyEdited` 가 코어 판정을 지난다.
        if (event.type === 'message.edited') {
          projectNews?.edited(message.id);
          applyEdited(message);
          return;
        }
        // 새 글이 이 방에 서면 같은 프레임에서 그 사람의 「작성 중」을 걷는다.
        if (message.rootId == null || message.alsoInChannel === true) {
          clearTyping(message.channelId, message.authorMemberId);
        }
        applyBatch([message]);
      },
      // A tombstone marks the row it names in place. It cannot go through
      // `applyBatch`: the frame carries only an id (by design, so a delete never
      // re-broadcasts the body it erased) and the row must keep its seq.
      onMessageDeleted: event => {
        if (cancelled) return;
        // 이 프레임의 seq 는 대상 메시지의 것이다(코어 `realtimeEvents`) - 하한 아래 대상은 화면에 없는 글이다.
        if (isBelowHistoryFloor(event.seq, historyFloorRef.current)) return;
        const messageId = event.payload.message_id;
        touchResync(messageId);
        setState(s => applyTombstone(s, messageId, event.ts));
        setWindowState(w => (w === null ? null : applyTombstone(w, messageId, event.ts)));
        reactionsRef.current = clearMessageReactions(
          reactionsRef.current,
          messageId,
        );
        setReactions(reactionsRef.current);
        // …and its pin, which the server swept with the message. No
        // `message.unpinned` is published for a delete, so this is the only
        // place the pin list learns about it.
        applyPins(removePin(pinsRef.current, messageId));
        clearUnfurls(messageId);
        clearOriginRef(messageId);
      },
      onReaction: event => {
        if (cancelled) return;
        if (isBelowHistoryFloor(event.seq, historyFloorRef.current)) return;
        // 일어난 때는 서버 시각에서 시계 차를 뺀 이 기기 시각이다: 다시 붙으며 되받은 지난 프레임은 1초가 지나 움직이지 않는다.
        applyReaction(
          {
            messageId: event.payload.message_id,
            memberId: event.payload.member_id,
            emoji: event.payload.emoji,
            action: event.payload.action,
          },
          'live',
          Number.isFinite(event.ts) && event.ts > 0 ? event.ts - serverOffsetRef.current : undefined,
        );
      },
      // 이슈 #1112 — the pin list stays live off these two frames alone. The
      // `message.pinned` payload IS the list entry, so nothing here re-reads
      // the list to find out what was pinned.
      onPin: event => {
        if (cancelled) return;
        // 고정 목록은 프레임 자체가 목록 항목이라, 하한 아래 글의 고정이 목록에 서지 않게 여기서 거른다.
        if (isBelowHistoryFloor(event.seq, historyFloorRef.current)) return;
        touchResync(event.payload.message_id);
        if (event.type === 'message.pinned') {
          applyPins(
            applyPinned(pinsRef.current, pinnedPayloadToWire(event.payload)),
          );
        } else {
          applyPins(removePin(pinsRef.current, event.payload.message_id));
        }
      },
      onAttachedLive: () => {
        if (cancelled) return;
        projectNews?.connect();
        resyncArmed = true;
      },
      // ADR-0170 D5 — 서버가 만든 카드(또는 작성자의 지우기)가 같은 레일로 온다. 전체 투영이라 통째로 바꾼다.
      onUnfurl: event => {
        if (cancelled) return;
        if (isBelowHistoryFloor(event.seq, historyFloorRef.current)) return;
        applyUnfurlFrame(event);
      },
    });

    return () => {
      cancelled = true;
      resync.dispose();
      if (resyncRef.current === resync) resyncRef.current = null;
      projectNews?.disconnect();
      unsub();
    };
  }, [
    projectNews,
    rail,
    workspaceId,
    channelId,
    backfillAfter,
    applyBatch,
    acceptInlineOrigins,
    applyEdited,
    applyPins,
    applyReaction,
    loadPins,
    addMarker,
    updatePending,
    hydrateUnfurls,
    resetUnfurls,
    resetOriginRefs,
    applyUnfurlFrame,
    clearUnfurls,
    clearOriginRef,
    reloadNonce,
    authorMemberId,
    syncFailureKinds,
    touchResync,
  ]);

  /**
   * Read the list again (이슈 #1146 M2).
   *
   * Deliberately **not** `reload()`. That one re-runs the whole channel —
   * history, rail, subscription — and the person pressing this button is
   * answering one sentence about one accessory. Rebuilding the conversation
   * under them to refill a list would throw away their scroll position, which
   * on a phone is the thing hardest to get back.
   */
  const reloadPins = useCallback(() => {
    if (channelId) loadPins(channelId);
  }, [channelId, loadPins]);

  const exitWindow = useCallback(() => {
    setWindowState(null);
    setWindowReachedStart(false);
  }, []);

  const loadOlder = useCallback(async () => {
    const activeReachedStart = windowState !== null ? windowReachedStart : reachedStart;
    const oldest = windowState !== null ? windowState.oldestSeq : state.oldestSeq;
    if (!channelId || loadingOlder || activeReachedStart) return;
    if (oldest === null) return;
    const startedIn = channelId;
    const startedAtSeq = nextWorkspaceAuthSeq();
    if (isWorkspaceAuthStale(workspaceId, startedAtSeq)) return;
    const targetWindow = windowState !== null;
    setLoadingOlder(true);
    try {
      const page = await fetchMessages(workspaceId, startedIn, {
        before: oldest,
        limit: PAGE_LIMIT,
      });
      if (channelRef.current !== startedIn || isWorkspaceAuthStale(workspaceId, startedAtSeq)) return;
      acceptInlineOrigins(page.messages, startedAtSeq);
      const cleanMessages = stripMessagesResolvedRefs(page.messages);
      if (targetWindow) {
        setWindowState(w => (w === null ? null : reconcileMessages(w, cleanMessages)));
        hydrateUnfurls(page.messages, startedIn);
        if (page.nextBefore === undefined) setWindowReachedStart(true);
      } else {
        // 위로 읽은 쪽은 `applyBatch` 를 지나지 않는다 — 그 줄의 id 도 「이미 든 줄」이다(끊긴 사이 그 오래된 줄이 수정돼 되쏘기로 오면 새 줄이 아니다).
        for (const message of page.messages) knownIdsRef.current.add(messageIdKey(message.id));
        setState(s => reconcileMessages(s, cleanMessages));
        hydrateUnfurls(page.messages, startedIn);
        if (page.nextBefore === undefined) setReachedStart(true);
      }
    } catch (err) {
      recordWorkspaceAuthDenial(workspaceId, err);
      // Silent: the rows already on screen are still true, and the person can
      // pull again. Replacing a readable timeline with an error because its
      // NEXT page failed is the trade `status: "error"` is reserved for.
    } finally {
      setLoadingOlder(false);
    }
  }, [
    workspaceId,
    channelId,
    state.oldestSeq,
    windowState,
    windowReachedStart,
    loadingOlder,
    reachedStart,
    acceptInlineOrigins,
    hydrateUnfurls,
  ]);

  const seekOlder = useCallback(
    async (untilSeq: number, isCancelled: () => boolean): Promise<SeekOutcome> => {
      const startedIn = channelId;
      const targetWindow = windowState !== null;
      const from = targetWindow ? windowState.oldestSeq : state.oldestSeq;
      const startReached = targetWindow ? windowReachedStart : reachedStart;
      if (!startedIn || from === null) return SeekOutcome.Failed;
      if (startReached) return SeekOutcome.Start;
      const startedAtSeq = nextWorkspaceAuthSeq();
      if (isWorkspaceAuthStale(workspaceId, startedAtSeq)) return SeekOutcome.Cancelled;
      // 읽는 동안 손으로 올리는 읽기(`loadOlder`)가 같은 쪽을 또 읽지 않게 한다.
      setLoadingOlder(true);
      try {
        const pages: Message[] = [];
        let cursor = from;
        let outcome: SeekOutcome = SeekOutcome.Capped;
        let atStart = false;
        for (let turn = 0; turn < SEEK_MAX_PAGES; turn += 1) {
          if (isCancelled() || channelRef.current !== startedIn || isWorkspaceAuthStale(workspaceId, startedAtSeq)) {
            return SeekOutcome.Cancelled;
          }
          const page = await fetchMessages(workspaceId, startedIn, {
            before: cursor,
            limit: seekPageLimit(cursor, untilSeq),
          });
          // 늦게 온 답은 버린다: 접었거나 방을 옮겼거나 권한이 회수됐다.
          if (isCancelled() || channelRef.current !== startedIn || isWorkspaceAuthStale(workspaceId, startedAtSeq)) {
            return SeekOutcome.Cancelled;
          }
          pages.push(...page.messages);
          const lowest = page.messages.reduce<number | null>(
            (min, message) => (min === null || message.seq < min ? message.seq : min),
            null,
          );
          // 서버는 비어 있지 않은 쪽에는 언제나 `nextBefore`(그 쪽의 가장 작은 seq)를 싣는다. 없으면 더 오래된 줄이 없다(`loadOlder` 와 같은 판정).
          atStart = page.nextBefore === undefined;
          if (lowest !== null && lowest <= untilSeq) {
            outcome = SeekOutcome.Arrived;
            break;
          }
          if (atStart) {
            outcome = SeekOutcome.Start;
            break;
          }
          cursor = page.nextBefore ?? cursor;
        }
        if (outcome === SeekOutcome.Arrived || outcome === SeekOutcome.Start) {
          acceptInlineOrigins(pages, startedAtSeq);
          const cleanPages = stripMessagesResolvedRefs(pages);
          if (targetWindow) {
            setWindowState(w => (w === null ? null : reconcileMessages(w, cleanPages)));
            hydrateUnfurls(pages, startedIn);
            if (atStart) setWindowReachedStart(true);
          } else {
            // 닿은 끝만 합친다. 위로 읽은 쪽은 `applyBatch` 를 지나지 않는다 - `loadOlder` 와 같은 이유다.
            for (const message of pages) knownIdsRef.current.add(messageIdKey(message.id));
            setState(s => reconcileMessages(s, cleanPages));
            hydrateUnfurls(pages, startedIn);
            if (atStart) setReachedStart(true);
          }
        }
        return outcome;
      } catch (err) {
        recordWorkspaceAuthDenial(workspaceId, err);
        return SeekOutcome.Failed;
      } finally {
        setLoadingOlder(false);
      }
    },
    [workspaceId, channelId, state.oldestSeq, windowState, windowReachedStart, reachedStart, acceptInlineOrigins, hydrateUnfurls],
  );

  const seekAround = useCallback(
    async (untilSeq: number, isCancelled: () => boolean): Promise<SeekOutcome> => {
      const startedIn = channelId;
      if (!startedIn) return SeekOutcome.Failed;
      const startedAtSeq = nextWorkspaceAuthSeq();
      if (isWorkspaceAuthStale(workspaceId, startedAtSeq)) return SeekOutcome.Cancelled;
      setLoadingOlder(true);
      try {
        const pages: Message[] = [];
        let cursor = seekAroundStartCursor(untilSeq);
        let outcome: SeekOutcome = SeekOutcome.Capped;
        let atStart = false;
        for (let turn = 0; turn < AROUND_MAX_PAGES; turn += 1) {
          if (isCancelled() || channelRef.current !== startedIn || isWorkspaceAuthStale(workspaceId, startedAtSeq)) {
            return SeekOutcome.Cancelled;
          }
          const page = await fetchMessages(workspaceId, startedIn, {
            before: cursor,
            limit: seekAroundPageLimit(cursor, untilSeq),
          });
          if (isCancelled() || channelRef.current !== startedIn || isWorkspaceAuthStale(workspaceId, startedAtSeq)) {
            return SeekOutcome.Cancelled;
          }
          pages.push(...page.messages);
          const lowest = page.messages.reduce<number | null>(
            (min, message) => (min === null || message.seq < min ? message.seq : min),
            null,
          );
          atStart = page.nextBefore === undefined;
          if (lowest !== null && lowest <= untilSeq) {
            outcome = SeekOutcome.Arrived;
            break;
          }
          if (atStart) {
            outcome = SeekOutcome.Start;
            break;
          }
          cursor = page.nextBefore ?? cursor;
        }
        if (outcome === SeekOutcome.Arrived && pages.length > 0) {
          acceptInlineOrigins(pages, startedAtSeq);
          setWindowState(reconcileMessages(emptyTimeline(), stripMessagesResolvedRefs(pages)));
          setWindowReachedStart(atStart);
          hydrateUnfurls(pages, startedIn);
        }
        return outcome;
      } catch (err) {
        recordWorkspaceAuthDenial(workspaceId, err);
        return SeekOutcome.Failed;
      } finally {
        setLoadingOlder(false);
      }
    },
    [workspaceId, channelId, acceptInlineOrigins, hydrateUnfurls],
  );

  const reload = useCallback(() => setReloadNonce(n => n + 1), []);

  const applyThreadRead = useCallback((rootId: string, read: ThreadReadState) => {
    setState(s => applyThreadReadState(s, rootId, read));
  }, []);

  return {
    projectNews,
    state,
    status,
    loadedChannelId,
    catchUp,
    resume,
    recoveryMarkers,
    pending: channelPending,
    echoPins,
    serverOffsetMs,
    send,
    ingest,
    resend,
    resendAll,
    failureKinds,
    failures,
    discard,
    discardAll,
    discardWaiting,
    toggleReaction,
    editBody,
    removeMessage,
    loadReplies,
    applyThreadRead,
    sendReply,
    repliesPending,
    loadOlder,
    seekOlder,
    windowState,
    windowReachedStart,
    seekAround,
    exitWindow,
    reload,
    loadingOlder,
    reachedStart,
    reactions,
    pins,
    pinsStatus,
    reloadPins,
    noteVisibleRange,
    togglePin,
    unfurls,
    removeUnfurls,
    originRefs,
    resolveVisibleOrigins,
  };
}
