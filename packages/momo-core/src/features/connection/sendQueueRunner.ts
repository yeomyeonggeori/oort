import { blockedWords } from "../moderation/wordFilter";
import { subscribeRestOutcome as subscribeRealRestOutcome, type RestOutcome } from "../../lib/http";
import { isConsentConflict } from "../aiConsent/api";
import type { PendingMessage } from "../timeline/model";
import type { SendMark, StoredFailedSend } from "./failedSendRecord";
import { isLateWakeOutcome, isUnreachableOutcome } from "./restSignal";
import { isServerAnswer, type SendFailureKind } from "./sendFailure";
import {
  EMPTY_SEND_QUEUE,
  adoptSendRecord,
  bundleFollowers,
  discardSend,
  dueSends,
  enqueueFailedSend,
  enqueueSend,
  expireSends,
  failSend,
  findSend,
  forgetSend,
  isActiveStage,
  isInFlightStage,
  markSending,
  pendingStatusOf,
  pullSends,
  resendSend,
  restoreDecision,
  sendDeadline,
  settleSend,
  type DiscardSendRefusal,
  type SendEntry,
  type SendOutcome,
  type SendQueue,
  type SendStage,
} from "./sendQueue";
import {
  isSendRequestOutcome,
  judgeSendFailure,
  sendFailureKindOfReason,
  type SendFailReason,
} from "./sendVerdict";
import { SEND_OWNER_HEARTBEAT_MS, SEND_OWNER_STALE_MS } from "./thresholds";

// =============================================================================
// 스스로 다시 보내는 줄의 실행기 (#6720, 설계 3.2 · 3.5).
//
// 모형(`sendQueue.ts`)은 순수하고, 여기가 시계 · 난수 · 요청 · 저장을 쥔다. 모두 인자로 받는다: 시험은 가짜 시계와 가짜 요청을 물리고,
// 웹 · 폰은 자기 저장소와 자기 「기기 온라인」 사실을 물린다. 실행기는 **세션에 하나**다(채널 화면이 아니라 세션이 쥔다).
//
// 다시 보내는 계기는 둘이다:
//   ① 시계: 모형이 정한 간격(사다리, 429면 서버가 말한 초)이 끝났다.
//   ② 「연결이 돌아왔다」 신호: 기기가 다시 온라인(`deviceOnlineChanged(true)`) · 다른 요청에 서버가 5xx 아닌 답을 줌(REST 결과 구독) ·
//      소켓이 다시 붙음(`socketChanged(true)`). 남은 간격을 버리고 곧바로 보낸다.
// 신호의 울타리:
//   - 보내기 길(`POST …/channels/{id}/messages`)의 결과는 신호가 아니고 「닿지 못함」의 증거도 아니다. 보내기 길만 502인 동안 다른 요청이
//     오갈 때마다 줄을 당기면 요청 수 상한이 깨진다.
//   - 당기는 것은 「닿지 못함 → 닿음」으로 바뀐 때 한 번이다. 닿지 못함은 기기 오프라인 · 소켓 끊김 · 다른 요청의 「닿지 못함」이 세운다.
//   - 서버가 말한 기다림(429)은 줄이지 않고, 당긴 시도 사이에는 틈을 둔다(`pullSends`).
// 기기가 오프라인이면 요청을 하나도 내지 않는다. 5분 시계는 멈추지 않는다.
//
// 주인 표지(창이 여럿인 웹): 저장된 글마다 「어느 실행기의 것인가 · 마지막으로 살아 있던 때」(`SendMark.owner` · `aliveAt`)가 있다.
// 매 시도 전에 저장본을 다시 읽는다: 저장본이 사라졌으면(다른 창이 지웠거나 확정했다) 멈추고, 다른 주인이 20초 안에 살아 있었으면 보내지
// 않고 기다리며, 그보다 오래 소식이 없으면 이어받는다(이어받으려 쓴 표지는 다시 읽어 확인하고, 그새 다른 표지가 섰으면 물러난다).
// 주인은 날아갈 글이 있는 동안 5초마다 살아 있음을 적는다.
// 저장소가 글을 받지 않으면(비밀 키 모양 · 개인 에이전트 호출) 그 글은 이 실행기의 기억에서만 다시 보낸다.
// =============================================================================

/**
 * 보내기 줄이 쓰는 저장소. 열쇠는 `clientMsgId`이고 한 건의 꼴은 `failedSendRecord.ts`다. 계정 칸 · 수명 · 정원 · 비밀 키 거부 ·
 * 로그아웃 지우기는 저장소 구현(웹 `draftStore.ts` · 폰 `failedSends.ts`)의 규칙 그대로다.
 */
export interface SendStore {
  read(clientMsgId: string): StoredFailedSend | null;
  /** 받지 않으면(남기지 않는 글) `false`. */
  write(entry: StoredFailedSend): boolean;
  remove(clientMsgId: string): void;
}

export type SendRunnerEvent =
  /** 단계가 바뀌었다(줄 서는 중 · 보내는 중 · 기다리는 중). */
  | { readonly type: "stage"; readonly clientMsgId: string; readonly stage: SendStage }
  /** 서버가 확정했다. `result`는 `post`가 돌려준 값이다. */
  | { readonly type: "confirmed"; readonly clientMsgId: string; readonly result: unknown }
  /** 실패 줄 없이 조용히 지웠다(나가기 전 대화의 글). */
  | { readonly type: "dropped"; readonly clientMsgId: string }
  /** 실패로 남았다. */
  | {
      readonly type: "failed";
      readonly clientMsgId: string;
      readonly stage: "failed" | "rejected";
      readonly reason: SendFailReason | null;
    }
  /** 저장본이 사라져 멈췄다(다른 실행기가 지웠거나 확정했다). */
  | { readonly type: "gone"; readonly clientMsgId: string };

export interface SendRunnerDeps {
  /** 이 실행기의 id(웹은 탭에 묶인 저장소에 둔다 - 같은 탭을 새로 고치면 같은 주인이다). */
  readonly ownerId: string;
  readonly now: () => number;
  /** [0, 1). 간격 흔들기. */
  readonly random: () => number;
  readonly setTimer: (run: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  /** 요청 하나. 확정되면 풀리고, 실패하면 던진다(`NetworkError` · `ApiError`). 같은 행을 그대로 보낸다(같은 열쇠 · 같은 본문). */
  readonly post: (row: PendingMessage) => Promise<unknown>;
  /** 지금 기기가 아는 온라인 사실(모르면 `null`). */
  readonly deviceOnline: () => boolean | null;
  readonly store?: SendStore | null;
  /** REST 결과 구독. 없으면 `lib/http.ts`의 실제 구독이다. */
  readonly subscribeRestOutcome?: (observer: (outcome: RestOutcome) => void) => () => void;
  /** Opt in only when the host can restore the composer snapshot for these rows. */
  readonly onWordBlocked?: (rows: readonly PendingMessage[], error: unknown) => void;
  readonly onConsentRequired?: (rows: readonly PendingMessage[], error: unknown) => void;
  readonly onEvent?: (event: SendRunnerEvent) => void;
}

type RunnerEntry = SendEntry & { readonly inFlightElsewhere: boolean };
type RunnerQueue = { readonly entries: readonly RunnerEntry[] };

export interface SendQueueRunner {
  /** 새 글을 줄에 세우고, 나갈 차례면 곧바로 보낸다. */
  send(row: PendingMessage): void;
  /** 이 기기에 남은 글을 되살린다(`restoreDecision`). 이미 줄에 있는 글은 건너뛴다. */
  restore(stored: readonly StoredFailedSend[]): void;
  /** 손으로 다시 보낸다(실패한 글만). 새 5분이다. */
  resend(clientMsgId: string): boolean;
  /** 지운다. 보내는 중인 글은 지우지 않는다. 지운 뒤 그 글의 요청은 0건이다. */
  discard(clientMsgId: string): { discarded: boolean; refused?: DiscardSendRefusal };
  deviceOnlineChanged(online: boolean): void;
  socketChanged(connected: boolean): void;
  /** 지금의 줄(읽기만). */
  queue(): RunnerQueue;
  /** 타이머와 구독을 거둔다. 날아가 있는 요청의 답은 버린다. */
  stop(): void;
}

function reasonOfKind(kind: SendFailureKind | null): SendFailReason | null {
  return kind === null ? null : kind;
}

export function startSendQueue(deps: SendRunnerDeps): SendQueueRunner {
  const store = deps.store ?? null;
  let queue: SendQueue = EMPTY_SEND_QUEUE;
  const rows = new Map<string, PendingMessage>();
  /** 저장소가 받은 글. 이 글들만 매 시도 전에 저장본을 다시 읽는다. */
  const persisted = new Set<string>();
  /** 이 실행기가 주인인 글. 저장본에 쓰는 것은 이 글들뿐이다. */
  const owned = new Set<string>();
  /** 다른 주인이 살아 있어 기다리는 글 → 다시 볼 때. */
  const heldUntil = new Map<string, number>();
  let timer: unknown = null;
  let stopped = false;
  let lastBeat = Number.NEGATIVE_INFINITY;
  let reachDown = deps.deviceOnline() === false;

  const emit = (event: SendRunnerEvent): void => {
    try {
      deps.onEvent?.(event);
    } catch {
      // 듣는 쪽의 오류가 줄을 멈추지 않는다.
    }
  };

  function markOf(entry: SendEntry, now: number): SendMark {
    return {
      firstSentAt: entry.firstSentAt,
      attempts: entry.attempts,
      serverErrors: entry.serverErrors,
      state: isActiveStage(entry.stage) ? "active" : entry.stage === "rejected" ? "rejected" : "failed",
      reason: entry.reason,
      owner: deps.ownerId,
      aliveAt: now,
      // #6804: 요청이 날아가는 동안은 표지에 적는다 - 다른 창이 그 사이에 지우지 않게(`discard`).
      ...(isInFlightStage(entry.stage) ? { inFlight: true } : {}),
    };
  }

  /**
   * 다른 창(실행기)이 이 글을 쥐고 아직 살아 있나(#6804). 저장본이 없거나 주인이 이 실행기거나 주인이 20초 넘게 소식이 없으면 `null`.
   * 이 실행기의 줄에 같은 글이 실패로 남아 있어도 저장본의 주인이 앞선다.
   */
  function liveOtherMark(clientMsgId: string, now: number): SendMark | null {
    if (store === null || !persisted.has(clientMsgId)) return null;
    const mark = store.read(clientMsgId)?.send;
    if (mark === undefined || mark.owner === deps.ownerId || !ownerAlive(mark, now)) return null;
    return mark;
  }

  function inFlightElsewhere(clientMsgId: string): boolean {
    return liveOtherMark(clientMsgId, deps.now())?.inFlight === true;
  }

  // 화면은 기록의 참조를 비교한다. 그대로인 글은 같은 객체를 주되, 다른 창의 표지는 이 줄이 멈춰 있어도 바뀐다.
  const views = new WeakMap<SendEntry, RunnerEntry>();
  function viewOf(entry: SendEntry): RunnerEntry {
    const known = views.get(entry);
    if (known !== undefined) return known;
    const view = {
      ...entry,
      get inFlightElsewhere() {
        return inFlightElsewhere(entry.clientMsgId);
      },
    };
    views.set(entry, view);
    return view;
  }

  // 한 번 갱신할 때 화면이 글마다 queue()를 다시 읽어도 목록은 한 번만 만든다.
  let lastView: { source: SendQueue; value: RunnerQueue } | undefined;
  function queueView(): RunnerQueue {
    if (lastView?.source !== queue) lastView = { source: queue, value: { entries: queue.entries.map(viewOf) } };
    return lastView.value;
  }

  function recordOf(entry: SendEntry, now: number): StoredFailedSend | null {
    const row = rows.get(entry.clientMsgId);
    if (row === undefined) return null;
    return {
      row: { ...row, status: pendingStatusOf(entry.stage) },
      kind: entry.reason === null ? null : sendFailureKindOfReason(entry.reason),
      atMs: now,
      send: markOf(entry, now),
    };
  }

  /** 저장본에 지금의 기록을 적는다(주인일 때만). 저장본이 사라졌으면 다시 만들지 않고 멈춘다. */
  function persist(clientMsgId: string, now: number): void {
    if (store === null || !persisted.has(clientMsgId) || !owned.has(clientMsgId)) return;
    const entry = findSend(queue, clientMsgId);
    if (entry === undefined) return;
    const stored = store.read(clientMsgId);
    if (stored === null) {
      if (entry.stage !== "sending") vanish(clientMsgId);
      return;
    }
    if (stored.send !== undefined && stored.send.owner !== deps.ownerId) {
      // 그사이 다른 실행기가 이어받았다(이 실행기의 시계가 잠들어 늦었다): 표지를 덮지 않고 물러난다. 다음 시도 전 `claim`이 기다리게 한다.
      owned.delete(clientMsgId);
      return;
    }
    const record = recordOf(entry, now);
    if (record !== null) store.write(record);
  }

  function release(clientMsgId: string): void {
    rows.delete(clientMsgId);
    persisted.delete(clientMsgId);
    owned.delete(clientMsgId);
    heldUntil.delete(clientMsgId);
  }

  /** 저장본이 사라졌다: 이 실행기의 줄에서도 빼고 더 보내지 않는다. */
  function vanish(clientMsgId: string): void {
    queue = forgetSend(queue, clientMsgId);
    release(clientMsgId);
    emit({ type: "gone", clientMsgId });
  }

  /** 줄을 바꾸고 바뀐 단계를 알린다. 새로 실패한 글은 저장본에도 적는다. */
  function setQueue(next: SendQueue, now: number): void {
    const before = queue;
    queue = next;
    if (before === next) return;
    for (const entry of next.entries) {
      const previous = before.entries.find((one) => one.clientMsgId === entry.clientMsgId);
      if (previous !== undefined && previous.stage === entry.stage) continue;
      if (entry.stage === "failed" || entry.stage === "rejected") {
        persist(entry.clientMsgId, now);
        emit({ type: "failed", clientMsgId: entry.clientMsgId, stage: entry.stage, reason: entry.reason });
      } else {
        emit({ type: "stage", clientMsgId: entry.clientMsgId, stage: entry.stage });
      }
    }
  }

  /**
   * 다른 주인이 아직 살아 있나(마지막 살아 있음이 20초 안). 살아 있음 시각이 지금보다 뒤(기기 시계가 뒤로 갔다)면 낡은 것으로 본다:
   * 창들은 같은 시계를 보므로 미래 값은 시계가 돌아간 뒤로 주인이 한 번도 적지 않았다는 뜻이고, 0으로 자르면 그 값이 남아 있는 동안 이어받기가 내내 미뤄진다.
   */
  function ownerAlive(mark: SendMark, now: number): boolean {
    return mark.aliveAt <= now && now - mark.aliveAt <= SEND_OWNER_STALE_MS;
  }

  /** 다른 주인의 글: 보내지 않고 그 주인이 낡을 때 다시 본다. */
  function holdFor(clientMsgId: string, mark: SendMark, now: number): void {
    owned.delete(clientMsgId);
    heldUntil.set(clientMsgId, Math.min(mark.aliveAt, now) + SEND_OWNER_STALE_MS + 1);
  }

  /**
   * 보내기 전에 저장본을 다시 읽는다. 보내도 되면 참. 사라졌으면 멈추고, 다른 주인이 살아 있으면 기다리고, 주인이 20초 넘게 소식이 없으면
   * 그 기록을 이어받는다.
   */
  function claim(clientMsgId: string, now: number): boolean {
    if (store === null || !persisted.has(clientMsgId)) return true;
    const stored = store.read(clientMsgId);
    if (stored === null) {
      vanish(clientMsgId);
      return false;
    }
    const mark = stored.send;
    if (mark !== undefined && mark.owner !== deps.ownerId) {
      if (mark.state !== "active") {
        owned.delete(clientMsgId);
        setQueue(failSend(queue, clientMsgId, mark.state, mark.reason ?? reasonOfKind(stored.kind) ?? "server"), now);
        return false;
      }
      // 저장본을 읽은 뒤의 시각으로 잰다: 이 차례가 시작된 때(`now`)와 읽은 때 사이에 산 주인이 적은 살아 있음이 미래로 보이지 않게.
      if (ownerAlive(mark, Math.max(now, deps.now()))) {
        holdFor(clientMsgId, mark, now);
        return false;
      }
      queue = adoptSendRecord(queue, clientMsgId, mark);
      const adopted = findSend(queue, clientMsgId);
      if (adopted !== undefined && now >= sendDeadline(adopted)) {
        owned.add(clientMsgId);
        setQueue(expireSends(queue, now, deps.deviceOnline()), now);
        return false;
      }
      // 이어받는다: 주인 표지를 곧바로 이 실행기로 바꿔 적는다(옛 주인이 늦게 깨어나도 자기 표지가 아님을 보고 물러난다).
      owned.add(clientMsgId);
      const entry = findSend(queue, clientMsgId);
      const record = entry === undefined ? null : recordOf(entry, now);
      if (record !== null) store.write(record);
      // 쓴 뒤 한 번 더 읽는다: 같은 때 낡은 표지를 본 다른 실행기가 그 뒤에 자기 표지를 적었으면 그쪽이 주인이고 이쪽은 물러난다.
      const after = store.read(clientMsgId);
      if (after === null) {
        vanish(clientMsgId);
        return false;
      }
      if (after.send !== undefined && after.send.owner !== deps.ownerId) {
        holdFor(clientMsgId, after.send, now);
        return false;
      }
    }
    heldUntil.delete(clientMsgId);
    owned.add(clientMsgId);
    return true;
  }

  function attempt(clientMsgId: string, now: number): void {
    const row = rows.get(clientMsgId);
    if (row === undefined) return;
    setQueue(markSending(queue, clientMsgId, now), now);
    persist(clientMsgId, now);
    let sent: Promise<unknown>;
    try {
      sent = Promise.resolve(deps.post(row));
    } catch (error) {
      sent = Promise.reject(error);
    }
    sent.then(
      (result) => settle(clientMsgId, { ok: true }, result),
      (error: unknown) => {
        if (stopped) return;
        const restore = blockedWords(error) ? deps.onWordBlocked
          : isConsentConflict(error, "required") ? deps.onConsentRequired : undefined;
        if (restore) {
          // Detach the entire unsent chain before tick can post the next part.
          const ids = [clientMsgId, ...bundleFollowers(queue, clientMsgId).map(entry => entry.clientMsgId)];
          const pending = ids.flatMap(id => rows.get(id) ?? []);
          for (const id of ids) {
            queue = forgetSend(queue, id);
            if (persisted.has(id)) store?.remove(id);
            release(id);
          }
          try {
            restore(pending, error);
          } finally {
            for (const id of ids) emit({ type: "dropped", clientMsgId: id });
            tick();
          }
          return;
        }
        settle(clientMsgId, { ok: false, verdict: judgeSendFailure(error, deps.deviceOnline()) }, undefined);
      }
    );
  }

  function settle(clientMsgId: string, outcome: SendOutcome, result: unknown): void {
    if (stopped) return;
    const now = deps.now();
    const settled = settleSend(queue, clientMsgId, outcome, now, deps.random());
    if (settled.result === "gone") {
      // 그사이 다른 실행기가 지웠다. 서버가 받았다면 그 글은 확정본으로 들어온다.
      if (outcome.ok) emit({ type: "confirmed", clientMsgId, result });
      return;
    }
    setQueue(settled.queue, now);
    if (settled.result === "confirmed" || settled.result === "dropped") {
      if (store !== null && persisted.has(clientMsgId)) store.remove(clientMsgId);
      release(clientMsgId);
      emit(settled.result === "confirmed" ? { type: "confirmed", clientMsgId, result } : { type: "dropped", clientMsgId });
    } else if (settled.result === "waiting") {
      persist(clientMsgId, now);
    }
    tick();
  }

  function heartbeat(now: number): void {
    if (now - lastBeat < SEND_OWNER_HEARTBEAT_MS) return;
    lastBeat = now;
    for (const entry of queue.entries) {
      if (isActiveStage(entry.stage) && owned.has(entry.clientMsgId)) persist(entry.clientMsgId, now);
    }
  }

  function schedule(now: number): void {
    if (timer !== null) {
      deps.clearTimer(timer);
      timer = null;
    }
    if (stopped) return;
    const online = deps.deviceOnline() !== false;
    let wake = Number.POSITIVE_INFINITY;
    let ownsActive = false;
    for (const entry of queue.entries) {
      if (!isActiveStage(entry.stage)) continue;
      if (owned.has(entry.clientMsgId) && persisted.has(entry.clientMsgId)) ownsActive = true;
      if (entry.stage === "sending") continue;
      wake = Math.min(wake, sendDeadline(entry));
      const held = heldUntil.get(entry.clientMsgId);
      if (held !== undefined && held > now) {
        wake = Math.min(wake, held);
        continue;
      }
      if (entry.stage === "waiting" && online && entry.nextAt !== null && entry.nextAt > now) wake = Math.min(wake, entry.nextAt);
    }
    if (ownsActive) wake = Math.min(wake, lastBeat + SEND_OWNER_HEARTBEAT_MS);
    if (!Number.isFinite(wake)) return;
    timer = deps.setTimer(tick, Math.max(1, wake - now));
  }

  function tick(): void {
    if (timer !== null) {
      deps.clearTimer(timer);
      timer = null;
    }
    if (stopped) return;
    const now = deps.now();
    setQueue(expireSends(queue, now, deps.deviceOnline()), now);
    heartbeat(now);
    for (const clientMsgId of dueSends(queue, now, deps.deviceOnline())) {
      if (claim(clientMsgId, now)) attempt(clientMsgId, now);
    }
    schedule(now);
  }

  /** 다음 차례에 곧바로 돈다(구독 콜백 안에서 요청을 내지 않게). */
  function tickSoon(): void {
    if (stopped) return;
    if (timer !== null) deps.clearTimer(timer);
    timer = deps.setTimer(tick, 0);
  }

  /** 「닿지 못함 → 닿음」: 한 번 당긴다. */
  function recovered(): void {
    if (!reachDown) return;
    reachDown = false;
    const now = deps.now();
    setQueue(pullSends(queue, now), now);
    tickSoon();
  }

  function onRest(outcome: RestOutcome): void {
    if (stopped) return;
    if (isSendRequestOutcome(outcome)) return;
    if (isLateWakeOutcome(outcome)) return;
    if (isUnreachableOutcome(outcome)) {
      reachDown = true;
      return;
    }
    if (isServerAnswer(outcome)) recovered();
  }

  const unsubscribe = (deps.subscribeRestOutcome ?? subscribeRealRestOutcome)(onRest);

  return {
    send(row) {
      if (stopped || rows.has(row.clientMsgId)) return;
      const now = deps.now();
      rows.set(row.clientMsgId, row);
      const next = enqueueSend(
        queue,
        { clientMsgId: row.clientMsgId, channelId: row.channelId, ...(row.after === undefined ? {} : { after: row.after }) },
        now
      );
      setQueue(next, now);
      const entry = findSend(queue, row.clientMsgId);
      if (store !== null && entry !== undefined) {
        const record = recordOf(entry, now);
        if (record !== null && store.write(record)) {
          persisted.add(row.clientMsgId);
          owned.add(row.clientMsgId);
        }
      }
      tick();
    },
    restore(stored) {
      if (stopped) return;
      const now = deps.now();
      let next = queue;
      for (const one of stored) {
        const row = one.row;
        if (rows.has(row.clientMsgId)) continue;
        const item = { clientMsgId: row.clientMsgId, channelId: row.channelId, ...(row.after === undefined ? {} : { after: row.after }) };
        const mark = one.send;
        if (restoreDecision(one, now) === "resume" && mark !== undefined) {
          rows.set(row.clientMsgId, { ...row, status: "sending" });
          next = enqueueSend(next, item, now, mark);
        } else {
          rows.set(row.clientMsgId, { ...row, status: "failed" });
          const stage = mark?.state === "rejected" ? "rejected" : "failed";
          next = enqueueFailedSend(next, item, stage, mark?.reason ?? reasonOfKind(one.kind), mark?.firstSentAt ?? row.createdAtMs);
        }
        if (store !== null) persisted.add(row.clientMsgId);
      }
      setQueue(next, now);
      tick();
    },
    resend(clientMsgId) {
      if (stopped) return false;
      const entry = findSend(queue, clientMsgId);
      if (entry === undefined || isActiveStage(entry.stage)) return false;
      const now = deps.now();
      // #6804: 다른 창이 이미 다시 보내고 있는 글이면 표지를 가로채지 않는다(한 글의 요청은 한 창에서만).
      if (liveOtherMark(clientMsgId, now)?.state === "active") return false;
      const next = resendSend(queue, clientMsgId, now);
      setQueue(next, now);
      for (const one of next.entries) {
        if (one.stage !== "queued" || one.firstSentAt !== now) continue;
        owned.add(one.clientMsgId);
        heldUntil.delete(one.clientMsgId);
        if (store !== null && persisted.has(one.clientMsgId)) {
          const record = recordOf(one, now);
          if (record !== null) store.write(record);
        }
      }
      tick();
      return true;
    },
    discard(clientMsgId) {
      // #6804: 다른 창의 요청이 날아가는 중인 글은 지우지 않는다. 지우면 그 요청이 서버에 닿아 지운 글이 확정본으로 선다.
      if (inFlightElsewhere(clientMsgId)) return { discarded: false, refused: "sending" };
      const result = discardSend(queue, clientMsgId);
      if (!result.discarded) return { discarded: false, ...(result.refused === undefined ? {} : { refused: result.refused }) };
      queue = result.queue;
      if (store !== null && persisted.has(clientMsgId)) store.remove(clientMsgId);
      release(clientMsgId);
      if (!stopped) tick();
      return { discarded: true };
    },
    deviceOnlineChanged(online) {
      if (stopped) return;
      if (online) recovered();
      else reachDown = true;
      tickSoon();
    },
    socketChanged(connected) {
      if (stopped) return;
      if (connected) recovered();
      else reachDown = true;
    },
    queue: queueView,
    stop() {
      stopped = true;
      if (timer !== null) {
        deps.clearTimer(timer);
        timer = null;
      }
      unsubscribe();
    },
  };
}
