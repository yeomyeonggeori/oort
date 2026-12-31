import type { EditorDraft } from "@/features/aiConsent/consentLine";
import type { BeforeSend } from "@/features/aiConsent/useConsentSend";
import { projectNewsFor } from "@momo/core/features/projects/newsApi";
import { type ProjectNews } from "@momo/core/features/projects/news";
import { useExpressions } from "@/features/expressions/context";
import { clearTyping } from "@/features/chat/typingStore";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  pruneRecoveryMarkers,
  RECOVERY_MARKER_TTL_MS,
} from "@momo/core/features/timeline/divider";
import { isSignalMessage } from "@momo/core/features/timeline/signal";
import {
  deleteMessage as deleteMessageRequest,
  editMessage as editMessageRequest,
  fetchChannelPins,
  fetchMessageUnfurls,
  fetchMessages,
  fetchReactionSnapshot,
  removeMessageUnfurls,
  setPin,
  setReaction,
  uuidEq,
  type Message,
  type MessageAttachment,
  type MessageQuery,
  type SendMessageOptions,
  type ThreadReadState,
} from "@momo/core/lib/api";
import {
  payloadToMessage,
  pinnedPayloadToWire,
  type RealtimeHandle,
} from "@/lib/realtime";
import { causeOfFailure } from "@momo/core/features/connection/failure";
import { isBelowHistoryFloor } from "@momo/core/features/channels/dmLeave";
import type { ConnectionCause } from "@momo/core/features/connection/model";
import { deviceOnlineNow } from "@/lib/deviceOnline";
import { bundleCarriesOptions, planSendBundle } from "@momo/core/features/expressions/sendBundle";
import type { Expression } from "@momo/core/features/expressions/types";
import type { SendFailureKind } from "@momo/core/features/connection/sendFailure";
import { acquireSendLine, type SendLine } from "./sendLine";
import { noteSendConfirmed } from "./sendMarkFade";
import type { SendEntry } from "@momo/core/features/connection/sendQueue";
import { getCurrentSlot } from "@/lib/session";
import {
  applyEditedMessage,
  applyTombstone,
  emptyTimeline,
  pinSettledEchoes,
  reconcileMessages,
  unsettledPending,
  type EchoPins,
  type PendingMessage,
  type RecoveryMarker,
  type TimelineState,
} from "@momo/core/features/timeline/model";
import { observeServerClock, serverClockOffsetNowMs } from "@momo/core/features/timeline/serverClock";
import { reprojectHeldRows } from "@momo/core/features/timeline/model";
import {
  createReconnectResync,
  readHeldRows,
  readOpenConversation,
  resyncHistoryQuery,
  resyncPinMap,
  resyncReactionMap,
  type ReconnectResync,
  type VisibleSeqRange,
} from "@momo/core/features/timeline/reconnectResync";
import {
  MAX_CONSUMED_ARRIVAL_IDS,
  MAX_PENDING_ARRIVAL_GRANTS,
  capArrivalSet,
  takeArrivalPlay,
  type ArrivalEventType,
  type MessageArrivalProvenance,
} from "@momo/core/features/timeline/arrival";
import { createReplayGate } from "@momo/core/lib/realtimeEvents";
import {
  judgeRecoveryMarker,
  messageIdKey,
  NO_RECOVERY,
  type RecoveryMarkerVerdict,
} from "@momo/core/features/timeline/recoveryMarker";
import type { PersonalCallSpec } from "@/features/work/personalAgentCalling";
import { prefersReducedMotion } from "@/app/sidebarPane";
import { grantBigEmojiPop } from "./bigEmojiPop";
import { ingestReactionChange } from "./reactionChipMotion";
import { AGENT_STATUS_EYE, type ReactionChangeSource } from "@momo/core/features/timeline/reactionMotion";
import { settledCallId } from "@momo/core/features/timeline/settledCall";
import {
  clearMessageReactions,
  emptyReactions,
  normalizeReactionSnapshot,
  toggleDirection,
  type ReactionChange,
  type ReactionMap,
} from "@momo/core/features/timeline/reactions";
import {
  applyPinned,
  emptyPins,
  isPinned,
  normalizePinList,
  removePin,
  type PinListStatus,
  type PinMap,
} from "@momo/core/features/timeline/pins";
import { endedStreamRunIds } from "@momo/core/features/timeline/streamStop";
import { applyThreadReadState } from "@momo/core/features/timeline/threadSummary";
import { seedEndedRuns } from "@/features/agents/endedRuns";
import {
  clearMessageUnfurls,
  emptyUnfurls,
  mergeColdMessageUnfurls,
  messageMayHaveUnfurls,
  replaceMessageUnfurls,
  type MessageUnfurl,
  type UnfurlMap,
} from "@momo/core/features/timeline/unfurl";

/** Bottom-side pair of `MAX_PENDING_ARRIVAL_GRANTS` (scroll-up leftover cap 1).
 *  ADR-0179 D3 erratum: same-tick live arrivals at the bottom play at most 3;
 *  the rest settle immediately. Stagger is out of ladder. */
export const MAX_SIMULTANEOUS_ARRIVALS = 3;

const HEAD_LIMIT = 50;
const PAGE_LIMIT = 50;
const JUMP_OLDER_PAGE_LIMIT = 20;

export type LoadUntilMessageOutcome =
  | "found"
  | "deleted"
  | "missing"
  | "older"
  | "failed";

/** 대화를 바꾼 첫 렌더가 내주는 빈 상태(#5678). 렌더마다 새 객체를 만들지 않는다. */
const SWITCHING_STATE: TimelineState = emptyTimeline();
const NO_MARKERS: RecoveryMarker[] = [];
const NO_PENDING: PendingMessage[] = [];
const NO_FAILURE_KINDS: ReadonlyMap<string, SendFailureKind> = new Map();

/** 같은 행들(같은 객체, 같은 차례)인가. 보내기 줄은 바뀌지 않은 행을 같은 객체로 준다. */
function samePendingRows(a: readonly PendingMessage[], b: readonly PendingMessage[]): boolean {
  return a.length === b.length && a.every((row, index) => row === b[index]);
}

function sameFailureKinds(
  a: ReadonlyMap<string, SendFailureKind>,
  b: ReadonlyMap<string, SendFailureKind>
): boolean {
  if (a.size !== b.size) return false;
  for (const [id, kind] of a) if (b.get(id) !== kind) return false;
  return true;
}

const NO_SEND_ENTRIES: ReadonlyMap<string, SendEntry> = new Map();

/** 줄의 기록은 바뀔 때만 새 객체다(코어 `replace`): 같은 열쇠의 같은 객체면 그대로다. */
function sameSendEntries(a: ReadonlyMap<string, SendEntry>, b: ReadonlyMap<string, SendEntry>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, entry] of a) if (b.get(id) !== entry) return false;
  return true;
}

/**
 * 옛 쪽 읽기가 `failures` 번 이어 실패한 뒤, 맨 위 닿음으로 다시 읽기까지 둘 간격(#5662): 1초에서 두 배씩, 30초에서 멈춘다.
 * 「다시 시도」 단추는 이 간격을 넘는다.
 */
export function olderRetryGapMs(failures: number): number {
  return Math.min(30_000, 1_000 * 2 ** Math.max(0, failures - 1));
}


export interface ResumeInfo {
  /** How the last (re)subscribe resolved. */
  lastRecovered: boolean | null;
  /** Messages recovered by the last REST `?after` backfill after a gap. */
  lastBackfillCount: number;
  resubscribeCount: number;
}

/**
 * 컴포저가 전송에 실을 수 있는 것들.
 *
 * 와이어의 `SendMessageOptions`와 한 자리만 다르다: 그쪽은 첨부를 **id 배열**로
 * 받고 이쪽은 **행 전체**를 받는다. 이유는 낙관적 echo 다 — id 만으로는 이름도
 * 크기도 없어서 카드를 그릴 수 없고, 그 값들은 컴포저가 이미 손에 들고 있다.
 * id 로 줄이는 것은 `post`가 요청을 만들 때 한 번 한다.
 */
export interface TimelineSendOptions
  extends Omit<SendMessageOptions, "attachmentIds"> {
  beforeSend?: BeforeSend;
  editorDraft?: EditorDraft;
  attachments?: MessageAttachment[];
  /**
   * 소유자가 자기 개인 에이전트를 불렀다(#3653). 같은 낙관적 echo로 메시지를 보낸 뒤,
   * 커밋된 메시지 id를 서명해 내 맥을 부른다. 재시도(`resend`)도 같은 갈래로 들어온다.
   */
  personalCall?: PersonalCallSpec;
  /**
   * #5453 - 입력창 위에서 미리 본 큰 표현(이모티콘·GIF). 있으면 이 보내기는 **메시지 둘**이다: 표현 메시지(`:이름:` 하나, ADR-0218 D1 그대로) 다음에 글
   * 메시지. 둘은 서로 다른 멱등 열쇠를 쓰고, 글 메시지는 표현 메시지가 확정되기 전에는 나가지 않는다(코어 `sendBundle.ts`). 인용·라우팅·첨부·링크
   * 미리보기 끄기·개인 에이전트 호출은 글 메시지가 나른다(글이 비면 표현 메시지가 나른다). 없으면 예전과 한 글자도 다르지 않다.
   */
  expression?: Expression;
}

export interface UseTimelineResult {
  projectNews?: ProjectNews;
  state: TimelineState;
  status: "loading" | "ready" | "error";
  /**
   * 머리 읽기가 실패했을 때 그 실패가 말하는 원인(#5221). 연결 쪽 원인이 아니면(서버가 직접 거절했거나 알 수 없음) `null`.
   * `status`가 `error`가 아니면 항상 `null`이다.
   */
  loadCause: ConnectionCause | null;
  resume: ResumeInfo;
  /** Reconnect markers, rendered inline as "재연결됨, 여기까지 복구" — one per recovery that brought in someone else's new messages (#4328). */
  recoveryMarkers: RecoveryMarker[];
  /** Local echoes awaiting their server seq (M10). Never inside `state`. */
  pending: PendingMessage[];
  /** #5624 — 에코였던 확정본이 이 화면에서 이어 쓰는 에코의 시각. `buildTimelineItems`의 `echoPins`로 넘긴다. */
  echoPins: EchoPins;
  /** #5624 — 서버 시계와 이 기기 시계의 차이(ms). `buildTimelineItems`의 `serverOffsetMs`·에코의 시각 글자로 넘긴다. */
  serverOffsetMs: number;
  /**
   * The one send path: optimistic echo now, server seq when it lands.
   * `replyToId` is ADR-0148's quote binding; it rides the pending row so a
   * retry re-sends what the person actually chose rather than dropping the quote.
   */
  send: (body: string, options?: TimelineSendOptions) => Promise<void>;
  /** Re-run a failed echo with the SAME idempotency key. */
  resend: (clientMsgId: string) => Promise<void>;
  /**
   * 보내지 못한 메시지를 이 기기에서만 지운다(#5210). 판정은 코어 `discardPending` 이고
   * 서버로 가는 길이 없다. 지운 행을 돌려주고, 지우지 않았으면(보내는 중·이미 없음) null.
   */
  discard: (clientMsgId: string) => PendingMessage | null;
  /**
   * 실패한 모든 행을 보낸 순서대로 같은 키로 다시 보낸다(#5221). 서버가 거절한 글은 다시 보내도 같은 답이라 세우지 않는다(#6852).
   * 네트워크로 또 실패하면 멈춘다(뒤의 글이 앞의 글을 앞지르지 않게). 서버가 거절한 글은 건너뛰고 이어 간다.
   */
  resendAll: () => Promise<void>;
  /** 실패한 행마다 원인 한 줄의 종류(#5221). 알 수 없는 오류는 항목이 없다. 되살린 행도 남겨 둔 종류가 돌아온다. */
  failureKinds: ReadonlyMap<string, SendFailureKind>;
  /**
   * 이 대화의 행마다 보내기 줄의 기록(#6852): 단계 · 이번 5분이 시작된 때 · 시도 수 · 실패 이유. 글 옆의 표시(시계 · 점 · 실패 아이콘 ·
   * 연필)가 읽는다. 줄이 모르는 행은 키가 없다.
   */
  sendEntries: ReadonlyMap<string, SendEntry>;
  /** 이 대화의 실패한 글(거절 포함)을 모두 이 기기에서 지운다(#6852 알약의 「모두 지우기」 — 확인은 부르는 쪽이 받는다). 지운 수. */
  discardAll: () => number;
  /** 「모두 지우기」가 지금 지울 글의 수(#6920, 줄의 `discardableCount`). 다른 창이 보내는 중인 글은 빠진다. 확인 창이 이 수를 말한다. */
  discardableCount: number;
  /**
   * 맨 위에 닿았을 때의 옛 쪽 읽기. 거부하지 않는다(실패는 `olderFailed`). 이미 읽는 중이면 하나 더 내지 않고, 실패가 이어지면
   * 닿을 때마다 바로 다시 내지 않고 간격을 둔다(#5662).
   */
  loadOlder: () => Promise<void>;
  /**
   * 원문 이동(재알림 등)이 첫 쪽 밖의 메시지를 가리킬 때 기존 `fetchMessages` 페이지를
   * 제한 횟수 안에서 거슬러 확인하고 타임라인에 합친다.
   *
   * `pageLimit`은 한 쪽의 줄 수, `isCancelled`는 부른 쪽이 그만둔 때다(#6676): 지금 읽던 쪽만 합치고 멈춘다.
   */
  loadUntilMessage?: (
    messageId: string,
    targetSeq?: number | null,
    options?: { pageLimit?: number; isCancelled?: () => boolean }
  ) => Promise<LoadUntilMessageOutcome>;
  reload: () => void;
  loadingOlder: boolean;
  reachedStart: boolean;
  /** 마지막 옛 쪽 읽기가 실패했다(#5662). 다음 읽기가 성공하거나 대화를 바꾸면 내려간다. */
  olderFailed: boolean;
  /** 실패 줄의 「다시 시도」(#5662): 연속 실패 간격 없이 바로 읽는다. 읽는 중이면 아무것도 하지 않는다. */
  retryOlder: () => void;
  /** B11 — `message id -> emoji -> member ids`, case-folded on ingest. */
  reactions: ReactionMap;
  /**
   * Toggle my reaction on one message. Optimistic, and reverted on failure —
   * the caller surfaces the refusal as a sentence.
   */
  toggleReaction: (message: Message, emoji: string) => Promise<void>;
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
   * 화면에 그려진 메시지 줄의 seq 범위를 알린다(#5885). 재연결 뒤 다시 읽기가 이 구간을 읽는다. `null` 이면 가장 새 쪽을 읽는다.
   */
  noteVisibleRange: (range: VisibleSeqRange | null) => void;
  /**
   * Pin or unpin one message. Optimistic only in the unpin direction — see the
   * implementation for why a pin waits for the server.
   */
  togglePin: (message: Message) => Promise<void>;
  /**
   * Rewrite my own message. The answer is an edit projection: it updates the row
   * I hold in place (the read decorations it does not carry stay) and is dropped
   * if I do not hold that row (#4450).
   */
  editMessage: (message: Message, body: string) => Promise<void>;
  /** Soft-delete my own message. The tombstone replaces the local row. */
  deleteMessage: (message: Message) => Promise<void>;
  /** ADR-0170 — author-only removal; success also tombstones regeneration. */
  removeUnfurls: (message: Message) => Promise<void>;
  /** Server projection keyed by case-folded message id. */
  unfurls: UnfurlMap;
  /** ADR-0179 D3 — live-arrival grant still waiting for first mount. */
  isPlayEntrance: (messageId: string) => boolean;
  consumeEntrance: (messageId: string) => void;
  /**
   * 스레드 패널이 보낸 「여기까지 읽었어요」의 응답을 **든 루트**의 요약에 반영한다(#4878, #4889 2단계) —
   * 따라가는 스레드면 안 읽은 수를 서버 값으로 맞춰 「새 답글 M」 칩이 사라지게 하고, 아니면 값을 지운다.
   */
  applyThreadRead: (rootId: string, read: ThreadReadState) => void;
  /**
   * Evict unmounted leftover grants (scrolled-up backlog). Timeline calls
   * this when the reader is not at the bottom. Mounted rows consume
   * themselves; a paint-tick cap would race virtuoso's later commit.
   */
  capUnmountedArrivals: () => void;
}

/**
 * Loads channel history head, subscribes the realtime rail, heals gaps via REST
 * `?after` backfill on a non-recovered resubscribe, and owns the send path.
 * `seq` is the sole ordering authority throughout (reconcileMessages).
 *
 * A heal that brought in other people's (or agents') new messages also records
 * a RecoveryMarker so the timeline can state exactly how far it was restored,
 * which is only possible because the server issues a monotonic seq (R-1 §3).
 * A heal that brought in nothing new from anyone else — an empty gap, only my
 * own lines, or lines the timeline already held — records no marker: there is
 * nothing to state, and the marker row would slide the list for 12 seconds and
 * back. The judgement is core's (`judgeRecoveryMarker`, #4328), shared with the
 * phone; this hook only keeps the ids it has held and the replay window.
 */
export interface UseTimelineOptions {
  /**
   * 이 대화의 읽기 하한(ADR-0177 증보 2026-11-14 D18·D22, #5825). 하한 아래 seq 의 실시간 발행물(새 글 · 고침 · 지움 · 반응 · 고정 ·
   * 링크 카드 - 모두 대상 메시지의 seq 를 싣는다)은 그리지 않는다. 이벤트가 온 순간 부른다(의존으로 두지 않는다).
   */
  historyFloorOf?: (channelId: string) => number | null;
  /**
   * 이 대화가 에이전트와 단둘인 1:1이면 그 에이전트의 id(#8126). 그 방에서는 답이 서는 그 그리기에서 부른 글의 👀를 함께 뗀다. 여럿이 있는
   * 방에서는 👀 자리에 ✅가 이어 서므로 떼지 않는다. 이벤트가 온 순간 부른다(의존으로 두지 않는다).
   */
  oneToOneAgentOf?: (channelId: string) => string | null;
}

/** 답과 함께 뗀 👀를 서버의 알림이 뒷받침하기를 기다리는 시간. 넘으면 서버에는 아직 서 있는 것이라(같은 글로 하는 다른 일) 도로 세운다. */
const EYE_CONFIRM_MS = 2_000;

export function useTimeline(
  realtime: RealtimeHandle | null,
  workspaceId: string,
  channelId: string | null,
  authorMemberId: string,
  options: UseTimelineOptions = {}
): UseTimelineResult {
  const projectNews = useMemo(
    () => authorMemberId && channelId && realtime ? projectNewsFor(workspaceId, channelId) : undefined,
    [workspaceId, channelId, authorMemberId, realtime],
  );
  // 하한을 읽는 손. 렌더마다 바뀌어도 구독을 다시 세우지 않게 ref 로 든다.
  const historyFloorOfRef = useRef(options.historyFloorOf);
  historyFloorOfRef.current = options.historyFloorOf;
  const oneToOneAgentOfRef = useRef(options.oneToOneAgentOf);
  oneToOneAgentOfRef.current = options.oneToOneAgentOf;
  const [state, setState] = useState<TimelineState>(emptyTimeline);
  const stateRef = useRef<TimelineState>(state);
  stateRef.current = state;
  const [status, setStatus] = useState<UseTimelineResult["status"]>("loading");
  // 지금 `state`·`status` 가 어느 대화의 것인가(#5678). 대화를 바꾼 첫 렌더는 아래 읽기 효과가 비우기 **전**이라 앞 대화의 것을 들고 있다 —
  // 그대로 내주면 새 대화의 머리 아래 앞 대화의 줄, 또는 앞 대화가 비었으면 「…님과의 대화를 시작하세요」 빈 안내가 한 프레임 그려진다
  // (화소 실측: 누른 뒤 35~60ms 빈 안내). 그 렌더에서는 효과가 곧 만들 모양(비운 목록 · 읽는 중)을 미리 내준다(아래 `switching`).
  const [stateChannelId, setStateChannelId] = useState(channelId);
  const [loadCause, setLoadCause] = useState<ConnectionCause | null>(null);
  const [resume, setResume] = useState<ResumeInfo>({
    lastRecovered: null,
    lastBackfillCount: 0,
    resubscribeCount: 0,
  });
  const [recoveryMarkers, setRecoveryMarkers] = useState<RecoveryMarker[]>([]);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  // #5624 — 에코였던 확정본이 묶음에 이어 쓸 에코의 시각(코어 `pinSettledEchoes`). 확정본이 들어오는 문(`applyBatch`)에서 적는다.
  const [echoPins, setEchoPins] = useState<EchoPins>(() => new Map());
  const echoPinsRef = useRef<EchoPins>(echoPins);
  // 서버 시계와 이 기기 시계의 차이(코어 `serverClock.ts`). 에코의 묶음·시각 글자가 이 값을 더해 서버 시각의 확정본과 견준다. 상태로
  // 두어 값이 바뀌면 화면이 다시 묶는다. ref는 「직전 렌더가 쓴 값」이다 — 장부는 그 값으로 적는다.
  const [serverOffsetMs, setServerOffsetMs] = useState(serverClockOffsetNowMs);
  const serverOffsetRef = useRef(serverOffsetMs);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [reachedStart, setReachedStart] = useState(false);
  const reachedStartRef = useRef(reachedStart);
  reachedStartRef.current = reachedStart;
  const [olderFailed, setOlderFailed] = useState(false);
  // 옛 쪽을 읽고 있는 대화(#5662). 상태(`loadingOlder`)의 클로저로 막으면 같은 틱의 두 부름(맨 위 닿음 · 다시 시도)이 둘 다 지나간다.
  const olderFlightRef = useRef<number | null>(null);
  // 방문 번호(#5662): 받아 둔 글을 비우고 대화를 새로 읽을 때마다 오른다. 옛 쪽 읽기는 낸 방문에서만 합치고, 읽는 중 막기도 방문별이다 —
  // 대화 id 만 보면 A → B → A 로 돌아온 A 에 앞 방문의 늦은 응답이 합쳐져 가운데가 비고, 돌아온 A 의 닿음은 그 읽기에 막힌다.
  const olderVisitRef = useRef(0);
  // 이어진 옛 쪽 실패 수와 마지막 실패 시각 — 맨 위 닿음으로 다시 읽을 때의 간격(`olderRetryGapMs`).
  const olderFailuresRef = useRef({ count: 0, atMs: 0 });
  // 이 방문에서 마지막으로 합친 옛 쪽의 다음 읽을 자리. 합친 쪽이 `state.oldestSeq` 에 비치는 것은 다음 렌더라, 읽기가 끝난 뒤 그 렌더
  // 전에 오는 부름(타이머로 나가는 맨 위 닿음 · 가상 목록 `startReached`)은 앞 렌더의 `readOlder` 로 같은 쪽을 한 번 더 읽는다.
  const olderCursorRef = useRef<{ visit: number; before: number | null } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  // B11. Kept beside the messages rather than inside them: a reaction changes
  // far more often than the message it annotates, and folding it into the row
  // would make every 👍 replace a `Message` object the virtualiser then has to
  // re-render in full.
  const [reactions, setReactions] = useState<ReactionMap>(emptyReactions);
  // Read by the optimistic toggle, which must know the current direction
  // without depending on the state it is about to change (that dependency would
  // rebuild every row's click handler on every reaction in the channel).
  const reactionsRef = useRef<ReactionMap>(reactions);
  // 이슈 #1112. Same shape and the same reason as `reactions` above: a pin is an
  // annotation on a message, not a field of it.
  const [pins, setPins] = useState<PinMap>(emptyPins);
  const pinsRef = useRef<PinMap>(pins);
  const applyPins = useCallback((next: PinMap) => {
    pinsRef.current = next;
    setPins(next);
  }, []);
  // 이슈 #1146 M2. The map alone cannot tell "nobody pinned anything" from
  // "we never found out", and the header list was printing the first sentence
  // for both.
  const [pinsStatus, setPinsStatus] = useState<PinListStatus>("loading");
  // ADR-0170. Absence and an explicit empty list differ while a cold request is
  // racing realtime: the latter is a live/remove tombstone and must win.
  const [unfurls, setUnfurls] = useState<UnfurlMap>(emptyUnfurls);
  const unfurlsRef = useRef<UnfurlMap>(unfurls);
  const unfurlReadsRef = useRef<Set<string>>(new Set());
  const applyUnfurls = useCallback((next: UnfurlMap) => {
    unfurlsRef.current = next;
    setUnfurls(next);
  }, []);
  // Which read owns the answer. A channel switch and a retry both bump it, so a
  // slow reply from the channel you just left cannot write over the one you are
  // in — the same hazard the `cancelled` flag guards in the effect, held in a
  // ref because the retry is called from outside that effect's closure.
  const pinReadRef = useRef(0);
  // 재연결 뒤 다시 읽기(#5885, 코어 `reconnectResync`). 구독 효과가 대화마다 하나 만든다. 프레임 · 내 낙관 적용이 바꾼 글은 `touch` 로
  // 알려서, 읽는 동안 바뀐 글을 읽은 답(더 옛것)이 덮지 않게 한다.
  const resyncRef = useRef<ReconnectResync | null>(null);
  const touchResync = useCallback((messageId: string) => {
    resyncRef.current?.touch(messageId);
  }, []);
  // 화면에 그려진 줄의 seq 범위(`Timeline` 이 알린다). 렌더를 일으키지 않게 ref 로 든다.
  const visibleRangeRef = useRef<VisibleSeqRange | null>(null);
  const noteVisibleRange = useCallback((range: VisibleSeqRange | null) => {
    visibleRangeRef.current = range;
  }, []);
  const loadPins = useCallback(
    (channel: string) => {
      const read = ++pinReadRef.current;
      setPinsStatus("loading");
      fetchChannelPins(workspaceId, channel)
        .then((wire) => {
          if (pinReadRef.current !== read) return;
          // Merge with the live map on the same side as the reaction snapshot:
          // a `message.pinned` that arrived while this was in flight wins, since
          // it is strictly newer than the read it raced.
          applyPins({ ...normalizePinList(wire), ...pinsRef.current });
          setPinsStatus("ready");
        })
        .catch(() => {
          if (pinReadRef.current !== read) return;
          // The channel stays fully usable — that judgement has not changed.
          // What changes is that the list now says so instead of claiming the
          // channel has no pins.
          setPinsStatus("failed");
        });
    },
    [workspaceId, applyPins]
  );
  // 반응 지도를 바꾸는 문(#6847). `source` 는 그 변화가 어디서 왔는지다: 실시간 프레임(`live`)과 이 화면의 내 누름(`mine`)만 칩의
  // 움직임 장부에 적히고(`reactionChipMotion.ts`), 나머지(실패한 누름의 되돌림 등)는 끝 상태만 맞춘다.
  const applyReaction = useCallback(
    (change: ReactionChange, source: ReactionChangeSource, occurredAtMs?: number) => {
      touchResync(change.messageId);
      reactionsRef.current = ingestReactionChange(reactionsRef.current, change, source, occurredAtMs);
      setReactions(reactionsRef.current);
    },
    [touchResync]
  );

  // Authoritative newest-seq cursor, updated at merge time rather than at
  // render time, so a resubscribe firing between renders still reads truth.
  const newestSeqRef = useRef<number | null>(null);
  // 레일 없이 기록만 읽은 채널. 레일이 뒤늦게 와서 효과가 다시 돌 때 화면의 기록을 지우지 않는다.
  const restOnlyChannelRef = useRef<string | null>(null);
  // 지금 대화를 여는 머리 · 반응 읽기(#6708). 레일만 늦게 와 효과가 다시 돌 때 이 읽기를 끊지 않고 이어 쓴다. `key` 는 그 읽기를 연 대화 ·
  // 계정 · 다시 읽기 차례, `failed` 는 머리 읽기가 실패했는가.
  const coldReadRef = useRef<{ key: string | null; cancelled: boolean; failed: boolean } | null>(null);
  useEffect(
    () => () => {
      if (coldReadRef.current) coldReadRef.current.cancelled = true;
      coldReadRef.current = null;
    },
    []
  );
  // 받아 둔 글이 있으면(= 머리 읽기가 실패했어도 레일이 글을 줬다) 다시 읽기가 그 글을 비우지 않는다. 비우면 「받아 둔 글은
  // 유지」가 다시 시도를 누르는 순간 깨진다.
  const keepOnReloadRef = useRef(false);
  const firstSubscribeRef = useRef(true);
  const markerCounterRef = useRef(0);
  // 이 채널 방문에서 타임라인에 든 줄 id(접은 열쇠, `messageIdKey`). 줄을 들이는 길은 `applyBatch` 하나라
  // 위로 더 읽은 쪽·내 전송 확정·실시간·꼬리 읽기가 전부 여기에 등록된다. 도착 연출(`alreadyHeld`)과 복구
  // 표지의 「이미 든 줄」(#4328)이 같은 집합을 쓴다.
  const heldIdsRef = useRef(new Set<string>());
  // 복구 표지는 「복구가 **남의 새 메시지**를 들였다」는 말이다(#4328, 폰 #4292). 레일이 끊긴 구간을 되쏘는 동안
  // (`subscribed` 직후 동기 flush ~ 그 뒤 마이크로태스크)에는 되쏜 줄도 실시간 줄과 같은 문(`applyBatch`)을
  // 지나므로, 그 문이 코어 판정(`judgeRecoveryMarker`)을 이어 받는다. null 이면 세지 않는다.
  const replayWatchRef = useRef<{ verdict: RecoveryMarkerVerdict } | null>(null);
  const consumedArrivalIdsRef = useRef(new Set<string>());
  const playOnMountRef = useRef(new Set<string>());
  const pendingRef = useRef<PendingMessage[]>([]);

  const isPlayEntrance = useCallback(
    (messageId: string) => playOnMountRef.current.has(messageId.toLowerCase()),
    []
  );
  const consumeEntrance = useCallback((messageId: string) => {
    playOnMountRef.current.delete(messageId.toLowerCase());
  }, []);
  const applyThreadRead = useCallback((rootId: string, read: ThreadReadState) => {
    setState((s) => applyThreadReadState(s, rootId, read));
  }, []);
  const capUnmountedArrivals = useCallback(() => {
    capArrivalSet(playOnMountRef.current, MAX_PENDING_ARRIVAL_GRANTS);
  }, []);

  const applyBatch = useCallback(
    (
      batch: Message[],
      meta: {
        provenance: MessageArrivalProvenance;
        eventType: ArrivalEventType;
      } = { provenance: "rest", eventType: "rest" }
    ) => {
      if (batch.length === 0) return;
      // 복구 표지의 판정은 **병합 전에** 묻는다 — 아래 루프가 이 줄들의 id 를 든 줄로 등록하면 「새것」이
      // 사라진다.
      const watch = replayWatchRef.current;
      if (watch !== null) {
        watch.verdict = judgeRecoveryMarker(
          batch,
          heldIdsRef.current,
          authorMemberId,
          watch.verdict
        );
      }
      const reducedMotion = prefersReducedMotion();
      for (const message of batch) {
        if (
          newestSeqRef.current === null ||
          message.seq > newestSeqRef.current
        ) {
          newestSeqRef.current = message.seq;
        }
        const key = messageIdKey(message.id);
        const play = takeArrivalPlay(consumedArrivalIdsRef.current, {
          messageId: message.id,
          authorMemberId: message.authorMemberId,
          selfMemberId: authorMemberId,
          provenance: meta.provenance,
          eventType: meta.eventType,
          alreadyHeld: heldIdsRef.current.has(key),
          reducedMotion,
        });
        if (play === 1) {
          playOnMountRef.current.add(key);
          // 큰 이모지의 튐(R-9)도 같은 도착에서만 허락한다. 줄 등장의 상한(동시 3)과 따로 세고, 1초 안에 처음 그려질 때만 쓴다.
          grantBigEmojiPop(message.id);
        }
        heldIdsRef.current.add(key);
      }
      // Same-tick Centrifugo bursts call applyBatch once per publication
      // before React commits. Cap only live `message.new` batches — REST
      // head / load-more / backfill / own-send never issue grants (an edit
      // does not come through here at all: `applyEdited`, #4450) and must
      // not touch the grant set. Do not use
      // MAX_PENDING_ARRIVAL_GRANTS (1) here: that is the scrolled-up
      // leftover sweep. Consume evicts a grant on mount; Timeline sweeps
      // leftovers when the reader is scrolled up.
      const liveNew =
        meta.provenance === "live" && meta.eventType === "message.new";
      if (liveNew) {
        capArrivalSet(playOnMountRef.current, MAX_SIMULTANEOUS_ARRIVALS);
      }
      // N-1 / N-5: heldIdsRef is uncapped per channel visit and alreadyHeld
      // short-circuits takeArrivalPlay before this ledger is read. Replay
      // does not appear at MAX_CONSUMED_ARRIVAL_IDS 4, 1, or 0. The call
      // stays as a belt behind that lock; the constant is not the door.
      capArrivalSet(consumedArrivalIdsRef.current, MAX_CONSUMED_ARRIVAL_IDS);
      // #1166 — 종결 기록의 씨앗을 **머지 자리에서** 심는다. 페이지를 긷는 곳은
      // 셋(첫 화면·위로 더 읽기·재연결 백필)이고, 그 셋이 전부 이 문을 지난다.
      // 호출부마다 심게 두면 언젠가 한 곳이 빠지고, 그 한 곳으로 들어온 반쪽 답만
      // 조용히 완결 행세를 한다. 실시간으로 온 행은 `runEnded` 를 달고 오지
      // 않으므로 여기서 아무것도 내놓지 않는다.
      seedEndedRuns(endedStreamRunIds(batch));
      // #5624 — 이 배치가 정착시키는 에코의 시각을 확정본에 잇는다. 보내기 응답과 실시간 프레임 중 어느 쪽이 먼저 와도 이 문을
      // 지나므로, 확정본을 처음 그리는 렌더가 이미 장부를 본다(같은 틱의 두 상태 갱신은 한 렌더로 묶인다).
      const shownOffset = serverOffsetRef.current;
      const pinned = pinSettledEchoes(echoPinsRef.current, batch, pendingRef.current, shownOffset);
      if (pinned.pins !== echoPinsRef.current) {
        echoPinsRef.current = pinned.pins;
        setEchoPins(pinned.pins);
      }
      // 이은 짝마다 서버 시계를 잰다: 에코를 보낸 기기 시각과 지금 사이에 서버가 확정본을 찍었다(보내기 응답·실시간 프레임 모두).
      // 다시 보낸 글은 창이 첫 시도부터라 넓어지고, 너무 넓은 창은 코어가 버린다.
      const receivedAtMs = Date.now();
      for (const { message, pending: row } of pinned.settled) {
        observeServerClock({ sentAtMs: row.createdAtMs, receivedAtMs, serverAtMs: message.createdAtMs });
      }
      const measuredOffset = serverClockOffsetNowMs();
      if (measuredOffset !== shownOffset) {
        serverOffsetRef.current = measuredOffset;
        setServerOffsetMs(measuredOffset);
      }
      // 장부 ref 는 updater 밖에서 맞춘다 (`updatePending` 과 같은 이유:
      // React 는 updater 를 돌리고 결과를 버릴 수 있다).
      setState((s) => reconcileMessages(s, batch));
      // 복구 표지는 더 새로운 메시지가 오면 걷힌다(#4016). 표지는 배치 **뒤**에 서므로 방금 선 표지는 남는다.
      setRecoveryMarkers((markers) => pruneRecoveryMarkers(markers, batch));
    },
    [authorMemberId]
  );

  // 편집 투영(`message.edited` 프레임·PATCH 응답)은 도착이 아니다(#4450). 이미 든 줄을 다시
  // 투영할 뿐 줄을 들이지 않으므로 `applyBatch` 의 도착 장부(`newestSeqRef` 커서·든 줄 id·도착
  // 연출·복구 표지 판정)를 지나지 않는다. 지나면 못 찾은 줄의 편집이 꼬리 커서를 앞세우고 「든
  // 줄」로 등록된다. 든 줄에 대한 장부는 모두 이미 되어 있다. 판정은 코어 한 곳이다.
  const applyEdited = useCallback((edited: Message) => {
    touchResync(edited.id);
    setState((s) => applyEditedMessage(s, edited));
  }, [touchResync]);

  const markerTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const addMarker = useCallback((source: RecoveryMarker["source"]) => {
    const seq = newestSeqRef.current;
    if (seq === null) return;
    markerCounterRef.current += 1;
    const id = `recovery-${markerCounterRef.current}`;
    setRecoveryMarkers((markers) => [...markers, { id, seq, source }]);
    // 새 메시지가 오지 않아도 일정 시간 뒤 스스로 걷힌다(#4016).
    const timer = setTimeout(() => {
      markerTimersRef.current.delete(timer);
      setRecoveryMarkers((markers) => markers.filter((m) => m.id !== id));
    }, RECOVERY_MARKER_TTL_MS);
    markerTimersRef.current.add(timer);
  }, []);
  useEffect(() => {
    const timers = markerTimersRef.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // ---- optimistic send (M10) ------------------------------------------------
  // 보내기 · 다시 보내기 · 모두 다시 보내기 · 지우기는 세션의 보내기 줄(`sendLine.ts` → 코어 실행기 #6720) 하나를 지난다(#6804). 다시 보낼지 ·
  // 언제 · 몇 번 · 언제 실패로 둘지는 코어가 정하고, 줄은 세션에 하나라 채널을 옮겨도 이어 보낸다. 이 훅은 자기 채널의 행을 읽기만 한다
  // (`pending` · `failureKinds`). 스스로 다시 보내는 동안 행은 보내는 중 모양 그대로이고, 실패 모양은 끝에 한 번 선다.
  // The pending list is mirrored in a ref so the merge gate (`applyBatch`) and the settle sweep read it without depending on the list.
  const [failureKinds, setFailureKinds] = useState<ReadonlyMap<string, SendFailureKind>>(
    () => new Map()
  );
  const [sendEntries, setSendEntries] = useState<ReadonlyMap<string, SendEntry>>(() => NO_SEND_ENTRIES);
  const [discardableCount, setDiscardableCount] = useState(0);
  /** 기록의 `inFlightElsewhere`를 마지막으로 읽은 값(#6920). 기록 객체는 그대로인 채 값만 바뀌므로 따로 견준다. */
  const elsewhereRef = useRef("");
  // 이 타임라인이 마운트된 계정 칸. 보내기 줄과 이 기기의 저장본은 이 칸의 것이다(ADR-0227 D4 · I-3 · #6368).
  const [accountSlot] = useState(getCurrentSlot);
  const lineRef = useRef<SendLine | null>(null);

  // Which channel the hook is currently showing, read by in-flight sends that
  // resolved after the user moved on. Without it a POST for channel A could
  // merge its row into channel B's timeline.
  const channelRef = useRef<string | null>(null);

  /**
   * Accessory reads never hold up message history. Unsupported routes, server
   * off, and individual fetch failures all resolve to quiet absence; a later
   * live frame may still replace that local tombstone.
   */
  const hydrateUnfurls = useCallback(
    (messages: readonly Message[], channel: string) => {
      const candidates = messages.filter((message) => {
        const folded = message.id.toLowerCase();
        // ADR-0235 D3 · D7 (#7468): 신호 글은 링크 미리보기 요청 자체를 보내지 않는다.
        if (isSignalMessage(message)) return false;
        if (!messageMayHaveUnfurls(message.body)) return false;
        if (unfurlReadsRef.current.has(folded)) return false;
        unfurlReadsRef.current.add(folded);
        return true;
      });
      void Promise.all(
        candidates.map(async (message) => {
          let rows: MessageUnfurl[] = [];
          try {
            rows = await fetchMessageUnfurls(workspaceId, message.id);
          } catch {
            // Server disabled/old/unreachable means no accessory, not an error
            // state on a readable message (ADR-0170 D4/D5).
          }
          if (channelRef.current !== channel) return;
          applyUnfurls(
            mergeColdMessageUnfurls(unfurlsRef.current, message.id, rows)
          );
        })
      );
    },
    [workspaceId, applyUnfurls]
  );

  const { store: expressionStore } = useExpressions();

  /** 줄에서 이 채널의 행과 실패 이유를 다시 읽는다. 바뀌지 않았으면 그리지 않는다. */
  const syncPending = useCallback(() => {
    const line = lineRef.current;
    const channel = channelRef.current;
    const next = line === null || channel === null ? NO_PENDING : line.rowsFor(channel);
    if (!samePendingRows(next, pendingRef.current)) {
      pendingRef.current = next;
      setPending(next);
    }
    const kinds = line === null ? NO_FAILURE_KINDS : line.failureKinds();
    setFailureKinds((previous) => (sameFailureKinds(previous, kinds) ? previous : new Map(kinds)));
    // 줄의 기록(#6852): 스스로 다시 보내는 동안 행은 그대로라도 단계 · 시도 수가 바뀐다 - 점은 그것을 읽는다.
    const entries = new Map<string, SendEntry>();
    if (line !== null) {
      for (const row of pendingRef.current) {
        const entry = line.entryFor(row.clientMsgId);
        if (entry !== undefined) entries.set(row.clientMsgId, entry);
      }
    }
    // 다른 창이 보내는 중(#6920)은 같은 기록 객체의 값만 바뀐다: 그 값이 바뀌면 새 지도로 다시 그린다.
    const elsewhere = [...entries].filter(([, entry]) => entry.inFlightElsewhere === true).map(([id]) => id).join("\n");
    const elsewhereChanged = elsewhere !== elsewhereRef.current;
    elsewhereRef.current = elsewhere;
    setSendEntries((previous) => (!elsewhereChanged && sameSendEntries(previous, entries) ? previous : entries));
    setDiscardableCount(line === null || channel === null ? 0 : line.discardableCount(channel));
  }, []);

  // 서버가 확정한 글: 응답이 곧 확정본이라(seq) 실시간 프레임과 같은 문으로 들인다. 떠난 채널의 글은 들이지 않는다(그 채널을 다시 열면 읽힌다).
  // 행을 줄에서 빼기 **전에** 들여서(`applyBatch`가 `pendingRef`의 에코를 본다) 에코의 시각이 확정본으로 이어진다(#5624).
  const onConfirmedRef = useRef<(message: Message, row: PendingMessage | null) => void>(() => undefined);
  onConfirmedRef.current = (message, row) => {
    // 확정으로 내려가는 대기 줄의 시계는 제자리에서 흐리게 사라진다(#6852).
    if (row !== null) noteSendConfirmed(row.clientMsgId);
    if (row !== null) expressionStore?.recordSuccess(row.body, message.id);
    const channel = row?.channelId ?? message.channelId;
    // 나가기 전 글의 늦은 성공이 나간 뒤의 화면에 되살아나지 않게: 하한 아래 seq 는 그리지 않는다(`historyFloorOf`).
    if (
      channelRef.current === channel &&
      !isBelowHistoryFloor(message.seq, historyFloorOfRef.current?.(channel) ?? null)
    ) {
      applyBatch([message]);
    }
  };

  // 세션의 보내기 줄(로그인한 셸이 쥔다 - `useSessionSendLine`)을 이 화면도 잡는다. 셸 없이 뜬 화면(하네스 · 시험)에서는 이 화면이 줄의 주인이다.
  // 대화가 없는 화면(스트레스 도구 - `channelId` null)은 줄을 잡지 않는다: 남은 글을 몰래 이어 보내 재는 값에 네트워크가 섞이지 않게.
  const wantsLine = channelId !== null;
  useEffect(() => {
    if (!wantsLine) return;
    const handle = acquireSendLine({ workspaceId, memberId: authorMemberId, slot: accountSlot });
    const line = handle.line;
    lineRef.current = line;
    const unsubscribe = line.subscribe((event) => {
      if (event.type === "confirmed") onConfirmedRef.current(event.message, event.row);
      syncPending();
    });
    syncPending();
    return () => {
      unsubscribe();
      if (lineRef.current === line) lineRef.current = null;
      handle.release();
    };
  }, [wantsLine, workspaceId, authorMemberId, accountSlot, syncPending]);

  const send = useCallback(
    async (body: string, options?: TimelineSendOptions) => {
      const channel = channelId;
      // 파일만 보내는 메시지는 본문이 빈 문자열이다. 서버는 그것을 받고
      // (`SendMessageRequest.body` 는 필수가 아니다), mac 도 같은 문을 연다
      // (`guard !trimmed.isEmpty || !attachments.isEmpty`). 여기서 빈 본문을
      // 되돌려 보내면 사진 한 장만 붙이고 누른 전송이 아무 일도 하지 않는다.
      const attachments = options?.attachments ?? [];
      const expression = options?.expression ?? null;
      if (channel === null || (expression === null && body === "" && attachments.length === 0)) return;
      // 이모티콘과 글을 한 번에(#5453): 표현 메시지 → 글 메시지. 표현이 없으면 메시지 하나이고 아래 행은 예전과 한 글자도 다르지 않다.
      const bundle = expression === null ? null : planSendBundle({ expression, text: body, hasAttachments: attachments.length > 0, newId: () => crypto.randomUUID() });
      if (bundle !== null && !bundle.ok) return;
      // 인용·첨부·링크 미리보기 끄기는 마지막 메시지(글)가 나른다. 표현 메시지는 `:이름:` 하나뿐이다(코어 `bundleCarriesOptions`).
      const makeRow = (clientMsgId: string, rowBody: string, carries: boolean, after?: string): PendingMessage => ({
        clientMsgId,
        channelId: channel,
        authorMemberId,
        body: rowBody,
        ...(carries && attachments.length > 0 ? { attachments } : {}),
        // ADR-0148 - the echo renders its own quote block from this, and a retry
        // must re-send the SAME request under the same idempotency key.
        ...(carries && options?.replyToId !== undefined ? { replyToId: options.replyToId } : {}),
        ...(carries && options?.suppressUnfurl === true ? { suppressUnfurl: true } : {}),
        ...(after === undefined ? {} : { after }),
        // Local clock. The timers compare it with this device's `Date.now()`;
        // grouping and the label add the server offset (#5624, `echoAtMs`).
        // Ordering still waits for seq.
        createdAtMs: Date.now(),
        sinceSeq: newestSeqRef.current,
        status: "sending",
      });
      const rows =
        bundle === null
          ? [makeRow(crypto.randomUUID(), body, true)]
          : bundle.messages.map((message, index) =>
              makeRow(message.clientMsgId, message.body, bundleCarriesOptions(bundle.messages, index), message.after)
            );
      const line = lineRef.current;
      if (line === null) return;
      if (options?.editorDraft) line.consent.remember(rows, options.editorDraft);
      if (options?.beforeSend) return options.beforeSend(rows, line);
      await line.send(rows, options?.personalCall);
    },
    [channelId, authorMemberId]
  );

  const resend = useCallback(async (clientMsgId: string) => {
    // 같은 열쇠 · 같은 본문, 새 5분. 묶음의 뒤 메시지에서 눌러도 앞 메시지부터다(코어 `resendSend` · `bundleHead`).
    await lineRef.current?.resend(clientMsgId);
  }, []);

  const resendAll = useCallback(async () => {
    // 이 채널의 실패한 글을 보낸 차례로 다시 세운다. 한 대화에 한 줄이라 앞 글이 끝나기 전에 뒤 글은 나가지 않고, 거절된 글 뒤의 글은 이어 나간다.
    const channel = channelRef.current;
    if (channel !== null) await lineRef.current?.resendAll(channel);
  }, []);

  const discard = useCallback(
    (clientMsgId: string): PendingMessage | null => {
      // 날아가는 중인 글(이 창이든 다른 창이든)은 지우지 않는다: 서버가 받았을 수 있다.
      const discarded = lineRef.current?.discard(clientMsgId) ?? null;
      syncPending();
      return discarded;
    },
    [syncPending]
  );

  const discardAll = useCallback((): number => {
    const channel = channelRef.current;
    const gone = channel === null ? 0 : (lineRef.current?.discardAll(channel) ?? 0);
    syncPending();
    return gone;
  }, [syncPending]);

  const backfillAfter = useCallback(
    async (channel: string, stillCurrent: () => boolean) => {
      let after = newestSeqRef.current ?? 0;
      let total = 0;
      // 이 읽기가 **새로** 들인 남의 줄에 대한 코어 판정(#4328). 읽는 사이 이미 들어온 줄(내 REST 응답,
      // 레일)과 내 줄은 복구한 것이 아니다 — 페이지마다 **병합 전에** 묻는다.
      let verdict = NO_RECOVERY;
      // Loop ascending pages until the server returns fewer than requested.
      for (;;) {
        const page = await fetchMessages(workspaceId, channel, {
          after,
          limit: PAGE_LIMIT,
        });
        // 답이 돌아온 **뒤에** 묻는다(#4438). 읽는 사이 채널을 옮겼다면(효과 정리) 이 페이지는 떠난 채널의 것이다 — 병합 문은 seq 로만
        // 맞추므로 들이면 옛 채널의 줄이 새 목록에 서거나 같은 seq 의 새 채널 줄을 갈아 끼우고, `newestSeqRef` 가 옛 채널의 값으로
        // 올라가 새 채널의 다음 꼬리 읽기가 그 아래 행을 건너뛴다. 읽기를 보내기 전이나 병합 뒤에 물으면 늦다. 폰
        // (`conversation/useTimeline.ts`)의 같은 가드와 같은 자리·같은 뜻이다. 인자가 필수인 것은 일부러다 — 빼먹을 수 있는 가드는
        // 가드가 아니다.
        if (!stillCurrent()) break;
        if (page.messages.length === 0) break;
        total += page.messages.length;
        verdict = judgeRecoveryMarker(
          page.messages,
          heldIdsRef.current,
          authorMemberId,
          verdict
        );
        applyBatch(page.messages);
        hydrateUnfurls(page.messages, channel);
        const maxSeq = page.messages.reduce((m, x) => Math.max(m, x.seq), after);
        if (maxSeq <= after) break;
        after = maxSeq;
        if (page.messages.length < PAGE_LIMIT) break;
      }
      return { fetched: total, verdict };
    },
    [workspaceId, applyBatch, hydrateUnfurls, authorMemberId]
  );

  useEffect(() => {
    channelRef.current = channelId;
  }, [channelId]);

  // Drop echoes whose confirmed twin has landed in the seq stream, even when
  // the POST that created them never resolved. That case is real: if the write
  // committed but the response was lost, the realtime frame delivers the row
  // and the echo is settled by content, while the request may hang forever.
  // The render fold already hides such a row; without this the entry would sit
  // in state for the rest of the session and be reported as still sending.
  useEffect(() => {
    const open = unsettledPending(state.messages, pendingRef.current);
    if (open.length !== pendingRef.current.length) {
      // 정착한 행은 보내기 줄에서도 뺀다(날아가는 요청이 없으면 저장본까지 - 되살아난 실패 행이 사실은 서버에 있던 글인 경우가 이것이다).
      const keep = new Set(open.map((p) => p.clientMsgId));
      for (const row of pendingRef.current) {
        if (keep.has(row.clientMsgId)) continue;
        noteSendConfirmed(row.clientMsgId);
        lineRef.current?.settled(row.clientMsgId);
      }
      syncPending();
    }
  }, [state.messages, syncPending]);

  useEffect(() => {
    setStateChannelId(channelId);
    // #6708: 레일만 늦게 온 같은 대화의 재실행이면 머리 · 반응 · 고정을 다시 읽지 않고 구독만 붙인다. 앞 실행의 읽기가 끝났거나
    // 아직 날아가는 중이면 그 답을 그대로 쓴다(그래서 그 읽기는 효과 정리가 아니라 다음 「여는」 실행 · 언마운트가 끊는다). 앞 읽기가
    // 실패했으면 지금처럼 레일이 온 김에 다시 읽는다. 구독과 머리 읽기 사이에 온 글은 첫 구독의 꼬리 읽기(`backfillAfter`)가 메운다.
    const readKey = channelId ? [accountSlot, workspaceId, channelId, authorMemberId, reloadNonce].join("\u0000") : null;
    const prevRead = coldReadRef.current;
    const railArrived =
      realtime !== null &&
      restOnlyChannelRef.current === channelId &&
      prevRead !== null &&
      prevRead.key === readKey &&
      !prevRead.failed;
    if (!railArrived && prevRead !== null) {
      prevRead.cancelled = true;
      coldReadRef.current = null;
    }
    if (!channelId) return;
    let cancelled = false;
    // #3676: 기록(REST 머리)은 실시간 레일과 무관하게 읽을 수 있다. 레일이 아직 없거나 끝내 안 와도
    // 타임라인이 스켈레톤에 머물지 않고 ready/error 로 끝나야 한다. 레일이 나중에 오면 이 효과가
    // 다시 돌며 구독을 붙이는데, 그때 이미 화면에 있는 기록을 스켈레톤으로 되돌리지 않는다.
    // 다시 읽기(`reload`)가 받아 둔 글이 있는 채로 불렸다면 그 글을 비우지 않고 머리만 다시 읽는다(#5221).
    const keepLoaded = restOnlyChannelRef.current === channelId || keepOnReloadRef.current;
    keepOnReloadRef.current = false;
    restOnlyChannelRef.current = realtime ? null : channelId;
    // 이 채널의 행은 세션의 보내기 줄이 든다(#6804): 떠났다 돌아와도 그 줄에서 읽고, 이 기기가 남겨 둔 이 채널의 글 중 줄에 없는 것을 들인다
    // (5분 안이고 거절이 아니면 이어 보내고, 넘었으면 실패 줄 - 코어 `restoreDecision`). 레일만 늦게 온 재실행(`railArrived`)에서도 돈다.
    lineRef.current?.restoreChannel(channelId);
    syncPending();
    if (!railArrived) {
      const openRead = { key: readKey, cancelled: false, failed: false };
      coldReadRef.current = openRead;
      setLoadCause(null);
      firstSubscribeRef.current = true;
      newestSeqRef.current = null;
      markerCounterRef.current = 0;
      heldIdsRef.current = new Set();
      replayWatchRef.current = null;
      consumedArrivalIdsRef.current = new Set();
      playOnMountRef.current = new Set();
      if (!keepLoaded) {
        setState(emptyTimeline());
        setStatus("loading");
        setReachedStart(false);
        setOlderFailed(false);
        olderFailuresRef.current = { count: 0, atMs: 0 };
        olderVisitRef.current += 1;
        olderCursorRef.current = null;
      }
      setRecoveryMarkers([]);
      setResume({ lastRecovered: null, lastBackfillCount: 0, resubscribeCount: 0 });
      reactionsRef.current = emptyReactions();
      setReactions(reactionsRef.current);
      applyPins(emptyPins());
      unfurlReadsRef.current = new Set();
      applyUnfurls(emptyUnfurls());
      visibleRangeRef.current = null;

      // 1) REST head (descending page; merge is order-agnostic).
      fetchMessages(workspaceId, channelId, { limit: HEAD_LIMIT })
        .then((page) => {
          if (openRead.cancelled) return;
          applyBatch(page.messages);
          hydrateUnfurls(page.messages, channelId);
          setReachedStart(page.nextBefore === undefined);
          setStatus("ready");
        })
        .catch((error: unknown) => {
          if (openRead.cancelled) return;
          openRead.failed = true;
          setLoadCause(causeOfFailure(error, deviceOnlineNow()));
          setStatus("error");
        });

      // 1b) The channel's reaction map, in parallel and deliberately not fatal.
      // A channel whose messages loaded but whose chips did not is a channel you
      // can still read and still send in; turning that into the error state would
      // trade the whole surface for an annotation.
      fetchReactionSnapshot(workspaceId, channelId)
        .then((wire) => {
          if (openRead.cancelled) return;
          // Merge rather than replace: a reaction that arrived on the realtime
          // rail while this request was in flight would otherwise be erased by an
          // older snapshot.
          const cold = normalizeReactionSnapshot(wire);
          reactionsRef.current = { ...cold, ...reactionsRef.current };
          setReactions(reactionsRef.current);
        })
        .catch(() => {
          /* chips stay empty; the channel is still fully usable */
        });

      // 1c) The channel's pins, on the same terms as the snapshot above: in
      // parallel, and not fatal. A header list that failed to load is an absent
      // accessory; a channel that refuses to open because of one is a broken app.
      // 이슈 #1146 M2 — "absent" is now something the list can say out loud.
      loadPins(channelId);
    }

    // 2) Realtime rail with resume healing.
    if (!realtime) {
      return () => {
        cancelled = true;
      };
    }
    const replayGate = createReplayGate();
    // 하한 아래 발행물은 그리지 않는다(위 `historyFloorOf`). 대상 메시지의 seq 가 하한보다 작으면 버린다.
    const belowFloor = (seq: number | undefined): boolean =>
      isBelowHistoryFloor(seq, historyFloorOfRef.current?.(channelId) ?? null);
    // 재연결 뒤 다시 읽기(#5885, ADR-0177 증보 D17 「보관하지 않아요」 · D22 한계 5). 개인 채널로 돌려진 프레임은 복구로 다시 오지 않으므로,
    // 다시 붙으면(복구 여부와 무관하게) 화면에 든 구간의 이력 · 반응 · 고정을 한 번 읽어 **든 줄만** 맞춘다. 같으면 같은 객체라 그리기 0,
    // 실패는 조용히(코어 `readOpenConversation`). 언제 · 몇 번은 코어 `createReconnectResync` 가 정한다. 복구되지 않았으면(`whole`) 든 줄을
    // 모두 읽는다(#8175, 코어 `readHeldRows`).
    const fetchPage = (query: MessageQuery) => fetchMessages(workspaceId, channelId, query);
    const resync = createReconnectResync(async (whole) => {
      const applyRows = (messages: Message[]): boolean => {
        if (cancelled) return false;
        const skip = resync.touched();
        const rows = messages.filter((m) => !belowFloor(m.seq));
        setState((s) => reprojectHeldRows(s, rows, skip));
        for (const m of rows) {
          if (m.state !== "deleted" || skip.has(m.id.toLowerCase())) continue;
          const cleared = clearMessageUnfurls(unfurlsRef.current, m.id);
          if (cleared !== unfurlsRef.current) applyUnfurls(cleared);
        }
        return true;
      };
      const held = whole ? stateRef.current.messages.map((m) => m.seq) : [];
      const [readAll, read] = await Promise.all([
        readHeldRows(held, fetchPage, applyRows),
        readOpenConversation({
          query: whole ? null : resyncHistoryQuery(newestSeqRef.current, visibleRangeRef.current),
          fetchMessages: fetchPage,
          fetchReactions: () => fetchReactionSnapshot(workspaceId, channelId),
          fetchPins: () => fetchChannelPins(workspaceId, channelId),
        }),
      ]);
      if (cancelled) return false;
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
    // 1:1에서 답과 함께 뗀 👀(#8126). 서버는 답과 👀 뗌을 한 트랜잭션에 적지만 알림은 둘로 와서, 따로 그리면 부른 글이 올라갔다가 한 번 더
    // 내려온다. 답을 그리는 그때 함께 떼고, 뒤에 오는 알림은 이미 뗀 것이라 아무것도 움직이지 않는다.
    const eyesOff = new Map<string, ReturnType<typeof setTimeout>>();
    const settleEye = (messageId: string) => {
      const key = messageId.toLowerCase();
      clearTimeout(eyesOff.get(key));
      eyesOff.delete(key);
    };
    const takeEyeOffWith = (answer: Message) => {
      const messageId = settledCallId(answer);
      const memberId = answer.authorMemberId.toLowerCase();
      if (messageId === null || oneToOneAgentOfRef.current?.(channelId)?.toLowerCase() !== memberId) return;
      if (!reactionsRef.current[messageId]?.[AGENT_STATUS_EYE]?.includes(memberId)) return;
      const eye = { messageId, memberId, emoji: AGENT_STATUS_EYE };
      applyReaction({ ...eye, action: "removed" }, "resync");
      settleEye(messageId);
      eyesOff.set(messageId, setTimeout(() => {
        eyesOff.delete(messageId);
        applyReaction({ ...eye, action: "added" }, "resync");
      }, EYE_CONFIRM_MS));
    };
    // 이 구독에서 첫 `subscribed` 를 지났는가(또는 이미 살아 있는 구독에 붙었는가). 그 뒤의 `subscribed` 는 모두 재연결이다. 첫 구독은 위
    // 머리 · 반응 · 고정 읽기가 이미 읽는다.
    let resyncArmed = false;
    const unsub = realtime.subscribeChannel(workspaceId, channelId, {
      onInterrupted: () => projectNews?.disconnect(),
      onSubscribed: (ctx) => {
        if (cancelled) return;
        projectNews?.connect();
        replayGate.onSubscribed(ctx);
        const recovered = ctx.recovered === true;
        const isFirst = firstSubscribeRef.current;
        firstSubscribeRef.current = false;
        // 끊긴 사이의 👀는 되쏜 알림이나 다시 읽은 반응이 말한다.
        for (const messageId of [...eyesOff.keys()]) settleEye(messageId);
        if (resyncArmed) resync.reconnected(recovered);
        resyncArmed = true;
        setResume((r) => ({
          ...r,
          lastRecovered: recovered,
          resubscribeCount: r.resubscribeCount + (isFirst ? 0 : 1),
        }));
        if (!recovered) {
          // A non-recovered (re)subscribe may have missed publications: pull
          // the authoritative tail from PG. (Also safe on first subscribe.)
          backfillAfter(channelId, () => !cancelled).then(({ fetched, verdict }) => {
            if (cancelled || isFirst) return;
            setResume((r) => ({ ...r, lastBackfillCount: fetched }));
            // 표지는 「끊겼던 구간이 있었고, 다른 사람(또는 에이전트)의 새 메시지로 그것을 메웠다」는 말이다
            // (#4328). 꼬리를 읽었더니 빈손이거나 온 것이 전부 이미 든 줄·내 줄이면 메운 것이 없으므로 할 말도
            // 없다 — 읽어 온 수(`lastBackfillCount`)는 그대로 센다.
            if (verdict.show) addMarker("backfill");
          });
        } else if (!isFirst) {
          // The transport replayed the gap. Let the recovered publications
          // land, then state how far the timeline was restored.
          //
          // 되쏜 것이 **다른 사람(또는 에이전트)의 새 메시지**를 들여왔을 때만 선다(#4328). `recovered: true` 는
          // 「끊긴 구간을 이을 수 있었다」일 뿐 그 구간에 무엇이 있었다는 말이 아니다 — 비어 있던 구간의 복구에도
          // 참이다. centrifuge-js 는 되쏜 publication 을 `subscribed` 직후 **동기로** 흘리므로(`createReplayGate`
          // 와 같은 근거) 창은 다음 마이크로태스크까지다: 되쏜 줄만 덮고, 그 뒤에 닿는 실시간 줄은 덮지 않는다.
          const watch = { verdict: NO_RECOVERY };
          replayWatchRef.current = watch;
          queueMicrotask(() => {
            if (replayWatchRef.current === watch) replayWatchRef.current = null;
            if (!cancelled && watch.verdict.show) addMarker("replay");
          });
        }
      },
      onMessage: (event) => {
        if (cancelled || belowFloor(event.payload.seq)) return;
        const message = payloadToMessage(event.payload);
        // 편집 투영은 든 줄만 갱신한다(#4450): `applyEdited` 가 코어 판정을 지난다.
        if (event.type === "message.edited") {
          projectNews?.edited(message.id);
          applyEdited(message);
          takeEyeOffWith(message);
          return;
        }
        // 새 글이 이 방에 서면 같은 프레임에서 그 사람의 「작성 중」을 걷는다.
        clearTyping(message.channelId, message.authorMemberId, message.createdAtMs);
        applyBatch([message], {
          provenance: replayGate.isReplaying() ? "replay" : "live",
          eventType: "message.new",
        });
        takeEyeOffWith(message);
      },
      // B11 — a tombstone marks the row it names in place. It cannot go through
      // `applyBatch`: the frame carries only an id (by design, so a delete
      // never re-broadcasts the body it erased), and the row must keep its seq.
      onMessageDeleted: (event) => {
        if (cancelled || belowFloor(event.seq)) return;
        const messageId = event.payload.message_id;
        touchResync(messageId);
        setState((s) => applyTombstone(s, messageId, event.ts));
        // The server deleted the rows with the message; drop the chips so they
        // do not report counts for a body nobody can read.
        reactionsRef.current = clearMessageReactions(
          reactionsRef.current,
          messageId
        );
        setReactions(reactionsRef.current);
        // …and its pin, which the server swept with the message. No
        // `message.unpinned` is published for a delete, so this is the only
        // place the header list learns about it.
        applyPins(removePin(pinsRef.current, messageId));
        applyUnfurls(clearMessageUnfurls(unfurlsRef.current, messageId));
      },
      onReaction: (event) => {
        if (cancelled || belowFloor(event.seq)) return;
        if (event.payload.emoji === AGENT_STATUS_EYE) settleEye(event.payload.message_id);
        // Idempotent both ways, which is what lets the echo of my own optimistic
        // click land harmlessly on top of it.
        // 일어난 때는 서버 시각에서 시계 차를 뺀 이 기기 시각이다: 다시 붙으며 되받은 지난 프레임은 1초가 지나 움직이지 않는다.
        applyReaction(
          {
            messageId: event.payload.message_id,
            memberId: event.payload.member_id,
            emoji: event.payload.emoji,
            action: event.payload.action,
          },
          "live",
          Number.isFinite(event.ts) && event.ts > 0 ? event.ts - serverOffsetRef.current : undefined
        );
      },
      // 이슈 #1112 — the header list stays live off these two frames alone. The
      // `message.pinned` payload IS the list entry, so nothing here re-reads
      // the list to find out what was pinned.
      onPin: (event) => {
        if (cancelled || belowFloor(event.type === "message.pinned" ? event.payload.seq : event.seq)) return;
        touchResync(event.payload.message_id);
        if (event.type === "message.pinned") {
          applyPins(
            applyPinned(pinsRef.current, pinnedPayloadToWire(event.payload))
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
      onUnfurl: (event) => {
        if (cancelled || belowFloor(event.seq)) return;
        const messageId = event.payload.message_id;
        unfurlReadsRef.current.add(messageId.toLowerCase());
        applyUnfurls(
          event.type === "message.unfurl"
            ? replaceMessageUnfurls(
                unfurlsRef.current,
                messageId,
                event.payload.unfurls
              )
            : clearMessageUnfurls(unfurlsRef.current, messageId)
        );
      },
    });

    return () => {
      cancelled = true;
      for (const messageId of [...eyesOff.keys()]) settleEye(messageId);
      resync.dispose();
      if (resyncRef.current === resync) resyncRef.current = null;
      projectNews?.disconnect();
      unsub();
    };
  }, [
    projectNews,
    accountSlot,
    realtime,
    workspaceId,
    channelId,
    backfillAfter,
    applyBatch,
    applyEdited,
    applyReaction,
    applyPins,
    applyUnfurls,
    hydrateUnfurls,
    loadPins,
    addMarker,
    syncPending,
    authorMemberId,
    reloadNonce,
    touchResync,
  ]);

  /**
   * Design-capture seam. The lane injects a live message through applyBatch,
   * the same path as message.new. Release builds skip this listener.
   */
  useEffect(() => {
    if (!(import.meta.env.DEV || import.meta.env.MODE === "design")) return;
    if (!channelId) return;
    const onCapture = (event: Event) => {
      const detail = (event as CustomEvent<Message>).detail;
      if (!detail || typeof detail !== "object") return;
      if (typeof detail.id !== "string") return;
      if (detail.channelId && !uuidEq(detail.channelId, channelId)) return;
      applyBatch([detail], { provenance: "live", eventType: "message.new" });
    };
    window.addEventListener("oort.capture.message.new", onCapture);
    return () => {
      window.removeEventListener("oort.capture.message.new", onCapture);
    };
  }, [channelId, applyBatch]);

  /**
   * Read the list again (이슈 #1146 M2).
   *
   * Deliberately *not* `reload()`. That one re-runs the whole channel — history,
   * rail, subscription — and the person pressing this button is answering one
   * sentence about one accessory. Rebuilding the conversation under them to
   * refill a header list is the kind of over-reaction that loses their scroll
   * position.
   */
  const reloadPins = useCallback(() => {
    if (channelId) loadPins(channelId);
  }, [channelId, loadPins]);

  // 옛 쪽 읽기(#5662). 전에는 `catch` 가 없어 실패가 처리 안 된 거부로 사라지고 화면은 아무 말도 안 했다 — 그리고 가상 목록의
  // `startReached` 는 같은 첫 줄 번호로는 다시 나가지 않으므로 그 대화에서는 다시 읽지 않았다. 지금은 실패를 `olderFailed` 로
  // 알리고(목록 위 한 줄 + 「다시 시도」), 다시 맨 위에 닿으면(`Timeline` 의 닿음 확인) 다시 읽는다. 실패가 이어지면 닿을 때마다
  // 바로 내지 않고 간격을 둔다(망이 끊긴 채 맨 위에서 흔들리는 손가락이 읽기를 쏟아내지 않게). 「다시 시도」(`manual`)는 간격을 넘는다.
  const readOlder = useCallback(
    async (manual: boolean) => {
      const visit = olderVisitRef.current;
      if (!channelId || reachedStart || olderFlightRef.current === visit) return;
      let oldest = state.oldestSeq;
      if (oldest === null) return;
      const cursor = olderCursorRef.current;
      if (cursor !== null && cursor.visit === visit) {
        // 더 읽을 쪽이 없다는 답을 합친 뒤(`reachedStart` 가 아직 렌더 전)에는 읽지 않는다.
        if (cursor.before === null) return;
        oldest = Math.min(oldest, cursor.before);
      }
      const failures = olderFailuresRef.current;
      if (!manual && failures.count > 0 && Date.now() - failures.atMs < olderRetryGapMs(failures.count)) return;
      olderFlightRef.current = visit;
      setLoadingOlder(true);
      try {
        const page = await fetchMessages(workspaceId, channelId, {
          before: oldest,
          limit: PAGE_LIMIT,
        });
        // 떠난 대화의 쪽은 지금 대화에 합치지 않는다(합치면 앞 대화 줄이 섞이고, 가장 옛 줄이 내려가 지금 대화의 그 사이를 건너뛴다).
        if (channelRef.current !== channelId || olderVisitRef.current !== visit) return;
        applyBatch(page.messages);
        olderCursorRef.current = { visit, before: page.nextBefore ?? null };
        hydrateUnfurls(page.messages, channelId);
        if (page.nextBefore === undefined) setReachedStart(true);
        if (channelRef.current === channelId) {
          olderFailuresRef.current = { count: 0, atMs: 0 };
          setOlderFailed(false);
        }
      } catch {
        // 떠난 대화 · 지난 방문의 실패는 지금 대화에 말하지 않는다.
        if (channelRef.current === channelId && olderVisitRef.current === visit) {
          olderFailuresRef.current = { count: olderFailuresRef.current.count + 1, atMs: Date.now() };
          setOlderFailed(true);
        }
      } finally {
        if (olderFlightRef.current === visit) olderFlightRef.current = null;
        setLoadingOlder(false);
      }
    },
    [workspaceId, channelId, state.oldestSeq, reachedStart, applyBatch, hydrateUnfurls]
  );
  // 가상 목록이 `startReached(index)` 로 부르므로 인자는 받지 않는다.
  const loadOlder = useCallback(() => readOlder(false), [readOlder]);
  const retryOlder = useCallback(() => {
    void readOlder(true);
  }, [readOlder]);

  const seekMessageAnchor = useCallback(
    async (
      messageId: string,
      targetSeq?: number | null,
      options?: { pageLimit?: number; isCancelled?: () => boolean }
    ): Promise<LoadUntilMessageOutcome> => {
      if (!channelId) return "missing";
      const visit = olderVisitRef.current;
      const loaded = stateRef.current.messages.find((m) => uuidEq(m.id, messageId));
      if (loaded !== undefined) {
        return loaded.state === "deleted" ? "deleted" : "found";
      }
      let before = stateRef.current.oldestSeq;
      const cursor = olderCursorRef.current;
      if (cursor !== null && cursor.visit === visit) {
        if (cursor.before === null) return "missing";
        if (before === null || cursor.before < before) before = cursor.before;
      }
      if (before === null || reachedStartRef.current) return "missing";
      const hasTargetSeq =
        targetSeq !== null &&
        targetSeq !== undefined &&
        Number.isFinite(targetSeq);
      if (hasTargetSeq && targetSeq >= before) {
        return "missing";
      }

      for (let pageIndex = 0; pageIndex < JUMP_OLDER_PAGE_LIMIT; pageIndex += 1) {
        try {
          const page = await fetchMessages(workspaceId, channelId, {
            before,
            limit: options?.pageLimit ?? PAGE_LIMIT,
          });
          if (channelRef.current !== channelId || olderVisitRef.current !== visit) {
            return "failed";
          }
          applyBatch(page.messages);
          olderCursorRef.current = { visit, before: page.nextBefore ?? null };
          hydrateUnfurls(page.messages, channelId);
          if (page.nextBefore === undefined) setReachedStart(true);

          const matched = page.messages.find((m) => uuidEq(m.id, messageId));
          if (matched !== undefined) {
            return matched.state === "deleted" ? "deleted" : "found";
          }
          if (
            page.nextBefore === undefined ||
            page.nextBefore >= before ||
            page.messages.length === 0
          ) {
            return "missing";
          }
          if (hasTargetSeq && page.nextBefore <= targetSeq) {
            return "missing";
          }
          if (options?.isCancelled?.()) return "older";
          before = page.nextBefore;
        } catch {
          return "failed";
        }
      }
      // 조회 한도(JUMP_OLDER_PAGE_LIMIT)에 닿았는데 다음 옛 쪽이 남아 있다:
      // 순번이 없거나 아직 목표 순번에 닿지 않았으면 실제 삭제·유실이 아니라 조회 한도 초과("older")다.
      if (!hasTargetSeq || before > targetSeq) {
        return "older";
      }
      return "missing";
    },
    [workspaceId, channelId, applyBatch, hydrateUnfurls]
  );

  const reload = useCallback(() => {
    keepOnReloadRef.current = newestSeqRef.current !== null;
    setReloadNonce((n) => n + 1);
  }, []);

  // ---- message actions (B11) ------------------------------------------------

  /**
   * Toggle my reaction, optimistically.
   *
   * The direction is *derived* from the current map rather than passed in, so
   * the local update and the request can never disagree about which way the
   * toggle was going — a mismatch there is how a chip ends up showing the
   * opposite of what the server stored.
   *
   * On failure the optimistic change is reverted with its own inverse, which is
   * safe because `applyReactionDelta` is idempotent: if the realtime echo of a
   * *successful* twin already landed, the revert is a no-op rather than a second
   * wrong write.
   */
  const toggleReaction = useCallback(
    async (message: Message, emoji: string) => {
      const action = toggleDirection(
        reactionsRef.current,
        message.id,
        authorMemberId,
        emoji
      );
      const change = {
        messageId: message.id,
        memberId: authorMemberId,
        emoji,
        action,
      };
      applyReaction(change, "mine");
      try {
        await setReaction(workspaceId, message.id, emoji, action);
        // 다시 읽기가 이 요청보다 먼저 읽기 시작했으면 그 답에는 이 반응이 없다 — 그 답이 덮지 않게 한 번 더 알린다(#5885).
        touchResync(message.id);
        if (action === "added") expressionStore?.recordSuccess(emoji, crypto.randomUUID());
      } catch (error) {
        // 되돌림은 끝 상태만 맞춘다(움직임 0): 실패는 칩 줄 아래의 오류 문장이 말한다.
        applyReaction(
          {
            ...change,
            action: action === "added" ? "removed" : "added",
          },
          "resync"
        );
        throw error;
      }
    },
    [workspaceId, authorMemberId, applyReaction, expressionStore, touchResync]
  );

  /**
   * Rewrite my own message. **Not optimistic**, unlike a reaction: the server
   * stamps `edited_at` and decides the resulting `state`, and showing the new
   * text before it is stored would leave the row claiming an edit that a 403
   * then took back. The round trip here is one request, and the editor says
   * "저장 중…" while it runs.
   */
  const editMessage = useCallback(
    async (message: Message, body: string) => {
      const updated = await editMessageRequest(workspaceId, message.id, body);
      // 응답은 편집 투영이다(롤업·풀린 인용·첨부가 없다). 든 줄만 갱신한다 — 방을 옮긴 뒤 도착한
      // 응답이 지금 방의 타임라인에 끼지 않는다(#4450).
      applyEdited(updated);
    },
    [workspaceId, applyEdited]
  );

  /** Soft-delete my own message; the returned tombstone replaces the row. */
  const deleteMessage = useCallback(
    async (message: Message) => {
      const tombstone = await deleteMessageRequest(workspaceId, message.id);
      touchResync(message.id);
      applyBatch([tombstone]);
      reactionsRef.current = clearMessageReactions(
        reactionsRef.current,
        message.id
      );
      setReactions(reactionsRef.current);
      applyPins(removePin(pinsRef.current, message.id));
      applyUnfurls(clearMessageUnfurls(unfurlsRef.current, message.id));
    },
    [workspaceId, applyBatch, applyPins, applyUnfurls, touchResync]
  );

  const removeUnfurls = useCallback(
    async (message: Message) => {
      await removeMessageUnfurls(workspaceId, message.id);
      applyUnfurls(clearMessageUnfurls(unfurlsRef.current, message.id));
    },
    [workspaceId, applyUnfurls]
  );

  /**
   * Pin or unpin one message (이슈 #1112).
   *
   * **Asymmetrically optimistic, and the asymmetry is the design.** An unpin is
   * applied immediately: the entry to remove is already in hand, so a revert is
   * exact. A pin is not, because the row a header list draws is the server's
   * projection — `pinnedAtMs` in particular is what the list sorts on, and a
   * locally invented one would put the entry in the wrong place until a reload,
   * which is a worse lie than a half-second wait. So the pin direction takes
   * the delta the server answers with, exactly as `editMessage` takes the row.
   *
   * Both directions are idempotent underneath, so the realtime echo of one's own
   * click lands harmlessly on top of whichever happened first.
   */
  const togglePin = useCallback(
    async (message: Message) => {
      touchResync(message.id);
      if (isPinned(pinsRef.current, message.id)) {
        const previous = pinsRef.current;
        applyPins(removePin(previous, message.id));
        try {
          await setPin(workspaceId, message.id, "unpinned");
        } catch (error) {
          applyPins(previous);
          throw error;
        }
        touchResync(message.id);
        return;
      }
      const delta = await setPin(workspaceId, message.id, "pinned");
      touchResync(message.id);
      if (delta.pinned) applyPins(applyPinned(pinsRef.current, delta.pinned));
    },
    [workspaceId, applyPins, touchResync]
  );

  // 대화를 바꾼 첫 렌더(#5678 — 위 `stateChannelId`): 효과가 비우기 전의 앞 대화 상태를 내주지 않는다. 같은 대화에서 효과만 다시 도는
  // 때(레일이 늦게 옴 · 다시 읽기)는 대화가 그대로라 여기에 걸리지 않는다 — 그때는 받아 둔 글을 지키는 길(`keepLoaded`)이 그대로다.
  const switching = channelId !== null && channelId !== stateChannelId;
  return {
    projectNews,
    state: switching ? SWITCHING_STATE : state,
    status: switching ? "loading" : status,
    loadCause: switching ? null : loadCause,
    resume,
    recoveryMarkers: switching ? NO_MARKERS : recoveryMarkers,
    pending: switching ? pending.filter((row) => row.channelId === channelId) : pending,
    echoPins,
    serverOffsetMs,
    send,
    resend,
    discard,
    resendAll,
    failureKinds,
    sendEntries,
    discardAll,
    discardableCount,
    loadOlder,
    loadUntilMessage: seekMessageAnchor,
    reload,
    loadingOlder,
    reachedStart: switching ? false : reachedStart,
    olderFailed: switching ? false : olderFailed,
    retryOlder,
    reactions,
    toggleReaction,
    pins,
    pinsStatus,
    reloadPins,
    noteVisibleRange,
    togglePin,
    editMessage,
    deleteMessage,
    unfurls,
    removeUnfurls,
    isPlayEntrance,
    consumeEntrance,
    applyThreadRead,
    capUnmountedArrivals,
  };
}
