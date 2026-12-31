import {consentLine, type EditorDraft} from '../aiConsent/consentLine';
import {
  sendMessage,
  sendThreadReply,
  uuidEq,
  type Message,
} from '@momo/core/lib/api';
import type {StoredFailedSend} from '@momo/core/features/connection/failedSendRecord';
import {
  findSend,
  pendingStatusOf,
  type SendEntry,
} from '@momo/core/features/connection/sendQueue';
import {
  startSendQueue,
  type SendQueueRunner,
  type SendRunnerEvent,
  type SendStore,
} from '@momo/core/features/connection/sendQueueRunner';
import {sendFailureKindOfReason} from '@momo/core/features/connection/sendVerdict';
import type {SendFailureKind} from '@momo/core/features/connection/sendFailure';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import type {RealtimeStatus} from '@momo/core/lib/realtimeEvents';
import type {DisplayEvent} from '../../realtime/connectionDisplay';
import {getPersistedSession} from '../../storage/secureSession';
import {deviceOnlineNow} from '../connection/deviceOnline';
import {failedSendsClosed, keepSendOfAuthor, readStoredSend, removeStoredSend, writeStoredSend} from './failedSends';
import type {SendFailure} from './sendMark';

// =============================================================================
// 폰의 보내기 줄 — 세션에 하나 (#6805, 코어 #6720 `sendQueueRunner.ts` 의 폰 배선).
//
// 대화 · 스레드의 보내기 · 다시 보내기 · 모두 다시 보내기가 모두 이 줄 하나를 지난다. 잠깐 끊긴 사이에 보낸 글은 곧바로 실패 줄이 되지 않고,
// 줄이 같은 열쇠(`client_msg_id`) · 같은 본문으로 스스로 다시 보낸다. 실패 줄은 처음 보낸 때로부터 5분이 지나거나 서버가 거절했을 때만 선다.
// 언제 · 몇 번 · 무엇을 실패로 보는지는 코어(`sendQueue.ts` · `sendVerdict.ts` · `thresholds.ts`)가 정하고, 여기는 그 실행기에 폰의 것을 물린다.
//
//   요청      `sendMessage` · `sendThreadReply`(행의 `rootId`로 가른다). 둘 다 `fetchWithDeadline` 의 마감을 지난다 — 답이 끝내 오지 않는 요청이 대화의 줄을
//             막지 않는다.
//   시계      벽시계(`Date.now`). 앱이 뒤에 있다 돌아오면 `rejudgeSendLine` 이 한 번 돌려 5분을 벽시계로 다시 잰다.
//   기기      `deviceOnlineNow()`(연결 공급자가 NetInfo 에서 옮겨 적는 값). 바뀜은 공급자가 `sendLineDeviceOnline` 으로 알린다.
//   소켓      공급자가 받는 소켓 사건(`sendLineSocketEvent`).
//   저장소    `failedSends.ts` 의 같은 지도(글은 보낸 때부터 이 기기에 남는다 — 저장 규칙은 그대로다).
//
// 화면에 들고 있지 않아도 줄은 돈다: 글을 보내고 다른 대화로 가도 이어 보낸다. 대화 화면(`useTimeline`)은 `listenSendLine` 으로 사건을 받아 자기 행의
// 모양만 바꾼다. 세션이 끝나면(로그아웃 · 계정이 바뀜) `stopSendLine` 이 줄을 거둔다. 다음 보내기가 새 줄을 세운다.
//
// 요청에는 지금 보는 계정의 토큰이 실린다. 그래서 쓴 사람이 그 사람일 때만 낸다(#4289, ADR-0227 I-2): 줄에 세울 때와, 요청을 낼 때마다 본다. 1:1 을 여는 답을
// 기다리는 사이 계정을 옮기면 글은 옮긴 뒤에 넘어온다. 그 글은 쓴 사람의 자리에 적혀 있다가 그 사람으로 돌아오면 이어 나간다.
// =============================================================================

const SOCKET_UP: RealtimeStatus = 'connected';

/** 이 앱의 줄. 창이 여럿인 웹과 달리 폰은 한 앱에 줄 하나라 주인 표지가 늘 같다(다시 켜도 지난 표지를 기다리지 않고 이어받는다). */
const PHONE_SEND_OWNER = 'phone';

export type SendLineEvent = SendRunnerEvent & {
  /** 그 글의 행(줄이 아는 동안). 모양(`status`)은 읽지 않는다 - 단계가 정한다(`sendLineRows`). */
  readonly row: PendingMessage | null;
};

type Listener = (event: SendLineEvent) => void;

interface Held {
  /** 서버가 409로 돌려보낼 때만 쓴다. 저장하거나 요청에 싣지 않는다. */
  readonly editorDraft?: EditorDraft;
  restored?: boolean;
  readonly workspaceId: string;
  readonly row: PendingMessage;
}

let runner: SendQueueRunner | null = null;
const held = new Map<string, Held>();
const listeners = new Set<Listener>();
/** 기기 온라인이 바뀐 것을 듣는 화면(말풍선 옆 표시 — 오프라인이면 점 대신 시계만, #6838). */
const onlineListeners = new Set<() => void>();
/** 줄이 서기 전에 받은 마지막 소켓 상태. 끊긴 사이에 줄이 서면 다시 붙는 순간을 「돌아왔다」로 읽게 넘긴다. */
let socketUp: boolean | null = null;

/** 쓴 사람이 지금 보는 사람인가. 로그인이 서 있지 않으면 실릴 토큰도 없다: 로그아웃한 뒤만 아니면 된다. */
function authorIsHere({authorMemberId}: PendingMessage): boolean {
  const here = getPersistedSession()?.member.id;
  return here === undefined ? !failedSendsClosed() : uuidEq(here, authorMemberId);
}

/** 행 하나를 서버로 보낸다. 같은 행은 같은 요청이다(입력칸 ✕로 끈 링크 미리보기 · 인용 · 첨부를 행이 들고 다닌다). */
function postRow(workspaceId: string, row: PendingMessage): Promise<Message> {
  const attachmentIds = row.attachments?.map(attachment => attachment.id);
  // 입력칸 ✕로 끈 채 보낸 메시지의 재시도도 **같은 요청**이다(#5016). 켠 때만 키가 간다.
  const suppress = row.suppressUnfurl === true ? {suppressUnfurl: true as const} : {};
  const attached =
    attachmentIds === undefined || attachmentIds.length === 0 ? {} : {attachmentIds};
  if (row.rootId === undefined) {
    return sendMessage(workspaceId, row.channelId, row.clientMsgId, row.body, {
      ...(row.replyToId === undefined ? {} : {replyToId: row.replyToId}),
      ...attached,
      ...suppress,
    });
  }
  const replyOptions = {...attached, ...suppress};
  // 아무것도 싣지 않는 답글은 예전과 같은 호출(옵션 자리가 비어 있음)이다.
  return sendThreadReply(
    workspaceId,
    row.channelId,
    row.rootId,
    row.clientMsgId,
    row.body,
    Object.keys(replyOptions).length === 0 ? undefined : replyOptions,
  );
}

const store: SendStore = {
  read: clientMsgId => readStoredSend(clientMsgId),
  write: entry => {
    const workspaceId = held.get(entry.row.clientMsgId)?.workspaceId;
    return workspaceId !== undefined && writeStoredSend(workspaceId, entry);
  },
  remove: clientMsgId => removeStoredSend(clientMsgId),
};

function emit(event: SendRunnerEvent): void {
  const one = held.get(event.clientMsgId);
  if (event.type === 'confirmed') consentLine.confirmed(event.clientMsgId, event.result as Message);
  if (event.type === 'failed' || event.type === 'gone' || event.type === 'dropped') {
    if (one && event.type === 'failed' && consentLine.confirmation(event.clientMsgId)) one.restored = true;
    consentLine.failed(event.clientMsgId);
  }
  const out: SendLineEvent = {...event, row: one?.row ?? null};
  if (event.type === 'confirmed' || event.type === 'dropped' || event.type === 'gone') {
    held.delete(event.clientMsgId);
  }
  for (const listener of [...listeners]) {
    try {
      listener(out);
    } catch {
      // 듣는 쪽의 오류가 줄을 멈추지 않는다.
    }
  }
}

function line(): SendQueueRunner {
  if (runner !== null) return runner;
  runner = startSendQueue({
    ownerId: PHONE_SEND_OWNER,
    now: () => Date.now(),
    random: () => Math.random(),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    post: row => {
      const one = held.get(row.clientMsgId);
      if (one === undefined || !authorIsHere(row)) return Promise.reject(new Error());
      const check = consentLine.beforePost(one.workspaceId, row, !!one.restored);
      if (!check) return postRow(one.workspaceId, row);
      return check.then(() => {
        if (one !== held.get(row.clientMsgId) || !authorIsHere(row)) throw new Error();
        return postRow(one.workspaceId, row);
      });
    },
    deviceOnline: deviceOnlineNow,
    store,
    onEvent: emit,
    onConsentRequired: (rows, error) => {
      consentLine.required(rows, error, held.get(rows[0].clientMsgId)?.editorDraft);
    },
  });
  if (socketUp === false) runner.socketChanged(false);
  return runner;
}

/**
 * 새 글을 줄에 세운다. 나갈 차례면 곧바로 요청이 나간다. 같은 열쇠의 글이 이미 줄에 있으면 아무것도 하지 않는다. 쓴 사람을 보고 있지 않으면 줄에 세우지 않고 그 사람의
 * 자리에 보내던 글로 적는다.
 */
export function sendLineSend(workspaceId: string, row: PendingMessage, editorDraft?: EditorDraft): void {
  if (held.has(row.clientMsgId)) return;
  if (!authorIsHere(row)) {
    const now = Date.now();
    keepSendOfAuthor(workspaceId, row, {
      firstSentAt: now, attempts: 0, serverErrors: 0, state: 'active', reason: null, owner: PHONE_SEND_OWNER, aliveAt: now,
    });
    return;
  }
  held.set(row.clientMsgId, {workspaceId, editorDraft, row: {...row, status: 'sending'}});
  line().send({...row, status: 'sending'});
}

/** 이 기기에 남은 글을 줄에 되살린다(이미 줄에 있는 글은 건너뛴다). 5분 안 · 날아갈 글이면 이어 보내고, 아니면 실패 줄이다(코어 `restoreDecision`). */
export function restoreSendLine(workspaceId: string, stored: readonly StoredFailedSend[]): void {
  const fresh = stored.filter(one => !held.has(one.row.clientMsgId));
  if (fresh.length === 0) return;
  for (const one of fresh) held.set(one.row.clientMsgId, {workspaceId, row: one.row, restored: true});
  line().restore(fresh);
}

/** 손으로 다시 보낸다(실패한 글만, 새 5분). 묶음의 뒤 메시지에서 눌러도 앞 메시지부터다(코어 `resendSend`). */
export function sendLineResend(clientMsgId: string): boolean {
  return runner !== null && runner.resend(clientMsgId);
}

/** 지운다. 보내는 중인 글은 지우지 않는다(같은 열쇠의 요청이 날아가 있다). */
export function sendLineDiscard(clientMsgId: string): boolean {
  if (runner === null) {
    held.delete(clientMsgId);
    return true;
  }
  const result = runner.discard(clientMsgId);
  if (result.discarded) emit({type: 'dropped', clientMsgId});
  else if (result.refused === 'gone') held.delete(clientMsgId);
  return result.discarded || result.refused === 'gone';
}

/** 이 채널의 글을 줄에서 모두 지운다(1:1 대화에서 나갔다). 보내는 중인 글은 그 요청이 끝난 뒤 저장본이 없어 멈춘다. */
export function sendLineDiscardChannel(workspaceId: string, channelId: string): void {
  for (const [clientMsgId, one] of [...held]) {
    if (one.workspaceId.toLowerCase() !== workspaceId.toLowerCase()) continue;
    if (one.row.channelId.toLowerCase() !== channelId.toLowerCase()) continue;
    sendLineDiscard(clientMsgId);
  }
}

/** 줄이 아는 이 글의 기록. */
export function sendLineEntry(clientMsgId: string): SendEntry | undefined {
  return runner === null ? undefined : findSend(runner.queue(), clientMsgId);
}

/** 실패로 남은 글의 원인 한 줄 종류(지금 화면의 문구 셋). 실패가 아니거나 원인을 모르면 `null`. */
export function sendLineFailureKind(clientMsgId: string): SendFailureKind | null {
  const entry = sendLineEntry(clientMsgId);
  if (entry === undefined || entry.reason === null) return null;
  if (pendingStatusOf(entry.stage) !== 'failed') return null;
  return sendFailureKindOfReason(entry.reason);
}

/**
 * 실패로 남은 글의 사실(#6838): 이유 여덟 가운데 하나와 거절 판정. 연필(「입력창으로」)은 `rejected` 에만 선다 — 이유를 접은 원인 한 줄
 * (`sendLineFailureKind`)로 가르면 서버 5xx 세 번의 실패도 「서버가 받지 못했어요」로 접혀 연필이 선다. 실패가 아니면 `null`.
 */
export function sendLineFailure(clientMsgId: string): SendFailure | null {
  const entry = sendLineEntry(clientMsgId);
  if (entry === undefined || pendingStatusOf(entry.stage) !== 'failed') return null;
  return {reason: entry.reason, rejected: entry.stage === 'rejected'};
}

/** 기기 온라인이 바뀌는 것을 듣는다. 돌려주는 함수가 듣기를 그친다. */
export function listenSendLineOnline(listener: () => void): () => void {
  onlineListeners.add(listener);
  return () => {
    onlineListeners.delete(listener);
  };
}

/** 줄이 아는 이 채널 · 이 사람의 글, 쓴 차례대로. 모양(`status`)은 줄의 단계에서 온다: 스스로 다시 보내는 동안은 보내는 모양이다. */
export function sendLineRows(
  workspaceId: string,
  channelId: string,
  authorMemberId: string,
): PendingMessage[] {
  const out: PendingMessage[] = [];
  for (const [clientMsgId, one] of held) {
    if (one.workspaceId.toLowerCase() !== workspaceId.toLowerCase()) continue;
    if (one.row.channelId.toLowerCase() !== channelId.toLowerCase()) continue;
    if (one.row.authorMemberId.toLowerCase() !== authorMemberId.toLowerCase()) continue;
    const entry = sendLineEntry(clientMsgId);
    if (entry === undefined) continue;
    out.push({...one.row, status: pendingStatusOf(entry.stage)});
  }
  return out.sort((a, b) => a.createdAtMs - b.createdAtMs);
}

/** 줄의 사건을 듣는다. 돌려주는 함수가 듣기를 그친다. */
export function listenSendLine(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 기기 온라인이 바뀌었다(연결 공급자의 NetInfo 보고). 꺼지면 요청을 하나도 내지 않고, 켜지면 기다리는 글을 곧바로 보낸다. */
export function sendLineDeviceOnline(online: boolean): void {
  if (!online) consentLine.reconnect();
  runner?.deviceOnlineChanged(online);
  for (const listener of [...onlineListeners]) listener();
}

/** 소켓의 사건(연결 공급자가 받는 것). 다시 붙으면 기다리는 글을 곧바로 보내고, 끊기면 다음에 붙을 때를 기다린다. */
export function sendLineSocketEvent(event: DisplayEvent): void {
  let up: boolean;
  if (event.kind === 'raw') up = event.status === SOCKET_UP;
  else if (event.kind === 'terminal') up = false;
  else return;
  socketUp = up;
  runner?.socketChanged(up);
}

/**
 * 벽시계로 다시 잰다(앱이 앞으로 돌아왔다). 뒤에 있던 동안 타이머는 멈춰 있었을 수 있다: 처음 보낸 때로부터 5분 안이면 이어 보내고, 넘었으면 실패 줄이다.
 * 되살릴 글 없이 한 번 돌리는 것이 줄의 차례 하나다(`restore([])`).
 */
export function rejudgeSendLine(): void {
  runner?.restore([]);
}

/** 세션이 끝났다(로그아웃 · 계정이 바뀜 · 시험 사이). 줄을 거두고 들고 있던 행을 놓는다. 날아가 있는 요청의 답은 버린다. */
export function stopSendLine(): void {
  runner?.stop();
  consentLine.stop();
  runner = null;
  held.clear();
  socketUp = null;
}
