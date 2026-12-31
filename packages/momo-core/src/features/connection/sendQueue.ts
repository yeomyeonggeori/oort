import type { PendingMessage } from "../timeline/model";
import type { StoredFailedSend } from "./failedSendRecord";
import { bundleHead, bundleMayPost } from "../expressions/sendBundle";
import type { SendFailReason, SendVerdict } from "./sendVerdict";
import {
  SEND_GIVE_UP_MS,
  SEND_ONE_AT_A_TIME_PER_CHANNEL,
  SEND_PULL_GAP_FROM_ANY_ATTEMPT,
  SEND_PULL_MAX_PER_SEND,
  SEND_PULL_MIN_GAP_MS,
  SEND_QUIET_MS,
  SEND_RETRY_JITTER,
  SEND_RETRY_LADDER_MS,
  SEND_SERVER_ERROR_MAX,
} from "./thresholds";

// =============================================================================
// 스스로 다시 보내는 줄 — 순수한 모형 (#6720, 설계 3.1 · 3.4).
//
// 보낸 글은 실패해도 곧바로 실패 줄이 되지 않는다. 다시 보낼 수 있는 실패면 간격을 두고 같은 열쇠 · 같은 본문으로 다시 보내고,
// 처음 보낸 때부터 5분이 지나거나 서버가 「이 글은 안 된다」고 답했을 때만 실패로 둔다.
//
//   [줄 서는 중] → [보내는 중] → 성공: 줄에서 빠짐(확정본이 대신 선다)
//                        ├→ 다시 보낼 수 있는 실패, 5분 안 → [기다리는 중] → 간격이 끝남 · 연결이 돌아옴 → [보내는 중]
//                        ├→ 거절 → [실패 · 거절]
//                        └→ 5분이 지남 · 서버 5xx 세 번 → [실패]
//
// - **한 대화에 한 줄**: 한 채널 안에서는 한 번에 한 글만 서버로 간다. 앞 글이 확정되거나 실패로 빠질 때까지 뒤 글은 줄을 선다
//   (`SEND_ONE_AT_A_TIME_PER_CHANNEL`). 실패로 남은 글은 줄에서 빠져 새 글을 막지 않는다.
// - 앞 글이 **거절**되면 뒤 글이 이어서 나간다(서버에는 닿았다). 앞 글이 **5분을 다 쓰고** 실패하면 그 채널에 줄 선 뒤 글도 함께 실패한다.
// - 「이모티콘 + 글」 묶음(`expressions/sendBundle.ts`)의 규칙은 그대로다: 앞 메시지(`after`)가 목록에 남아 있는 동안 뒤 메시지는 나가지
//   않고, 앞 메시지가 어떤 이유로든 실패하면 뒤 메시지도 함께 실패로 둔다(`failBundleTail`과 같다).
// - 대기 줄의 `status`(`sending` · `failed`)는 그대로 두고, 세부 단계는 이 기록(`SendEntry`)에 둔다(`pendingStatusOf`).
//
// 순수하다: 시계(`now`)와 난수(`random`)는 인자이고 타이머 · 저장 · 요청이 없다. 그것들은 실행기(`sendQueueRunner.ts`)가 쥔다.
// =============================================================================

/** 글 하나의 단계. */
export type SendStage =
  /** 앞 글이 끝나기를 기다린다. 아직 이번 5분 안의 요청이 없다. */
  | "queued"
  /** 요청이 날아가는 중이다. 지울 수 없다(서버가 받았을 수 있다). */
  | "sending"
  /** 다음 시도까지 쉬는 중이다. 날아가는 요청이 없어 지울 수 있다. */
  | "waiting"
  /** 실패, 다시 보낼 수 있음(5분이 지났다 · 서버 5xx 세 번 · 알 수 없는 오류). */
  | "failed"
  /** 실패, 거절(다시 보내도 같은 답이다). */
  | "rejected";

export interface SendEntry {
  /** 실행기에서 받은 기록은 읽을 때마다 다른 창의 요청이 아직 진행 중인지 알려 준다. */
  readonly inFlightElsewhere?: boolean;
  readonly clientMsgId: string;
  readonly channelId: string;
  /** 묶음의 앞 메시지 열쇠(`PendingMessage.after`). */
  readonly after?: string;
  readonly stage: SendStage;
  /** 이번 5분이 시작된 때(epoch ms, 벽시계): 처음 보낸 때, 손으로 다시 보냈으면 그때. */
  readonly firstSentAt: number;
  /** 이번 5분 안에 서버로 낸 요청 수. */
  readonly attempts: number;
  /** 이번 5분 안에 받은 「서버가 직접 낸 5xx」 수. */
  readonly serverErrors: number;
  /** 마지막 요청을 낸 때. */
  readonly lastAttemptAt: number | null;
  /** 마지막으로 신호가 당겨 보낸 때. */
  readonly lastPullAt: number | null;
  /** 이번 5분 안에 신호가 당겨 보낸 횟수(`SEND_PULL_MAX_PER_SEND`까지). */
  readonly pulls: number;
  /** `waiting`일 때 다음 시도를 낼 수 있는 가장 이른 때. */
  readonly nextAt: number | null;
  /** `nextAt`이 서버가 말한 기다림(429)이다. 신호로도 당기지 않는다. */
  readonly serverWait: boolean;
  /** 마지막 실패의 이유. 실패로 끝나면 화면이 이것으로 문구를 고른다. 아직 실패가 없으면 `null`. */
  readonly reason: SendFailReason | null;
}

export interface SendQueue {
  /** 보낸 차례 그대로(채널을 가리지 않고 한 목록). */
  readonly entries: readonly SendEntry[];
}

export const EMPTY_SEND_QUEUE: SendQueue = { entries: [] };

/** 날아가거나 다시 나갈 글인가(실패로 빠지지 않았다). */
export function isActiveStage(stage: SendStage): boolean {
  return stage === "queued" || stage === "sending" || stage === "waiting";
}

/** 요청이 날아가는 중인가(#6804). 화면 쪽이 단계 낱말을 직접 적지 않게 한다. */
export function isInFlightStage(stage: SendStage): boolean {
  return stage === "sending";
}

/** 현재 보이는 글 중 모두 지우기에 들어가는 실패 · 거절만 센다. */
export function countDiscardableSends(entries: Iterable<SendEntry>): number {
  let count = 0;
  for (const entry of entries) {
    if (!isActiveStage(entry.stage) && !entry.inFlightElsewhere) count += 1;
  }
  return count;
}

/** 대기 줄의 `status` 두 값으로 접는다. 실패 둘만 `failed`이고 나머지는 `sending`이다. */
export function pendingStatusOf(stage: SendStage): PendingMessage["status"] {
  return isActiveStage(stage) ? "sending" : "failed";
}

/** 이 글의 5분이 끝나는 때. */
export function sendDeadline(entry: Pick<SendEntry, "firstSentAt">): number {
  return entry.firstSentAt + SEND_GIVE_UP_MS;
}

export interface EnqueueSend {
  readonly clientMsgId: string;
  readonly channelId: string;
  readonly after?: string;
}

/** 되살린 글이 들고 오는 지난 시도의 기록. */
export interface SendResume {
  readonly firstSentAt: number;
  readonly attempts: number;
  readonly serverErrors: number;
}

function freshEntry(item: EnqueueSend, now: number, resume?: SendResume): SendEntry {
  return {
    clientMsgId: item.clientMsgId,
    channelId: item.channelId,
    ...(item.after === undefined ? {} : { after: item.after }),
    stage: "queued",
    firstSentAt: resume?.firstSentAt ?? now,
    attempts: resume?.attempts ?? 0,
    serverErrors: resume?.serverErrors ?? 0,
    lastAttemptAt: null,
    lastPullAt: null,
    pulls: 0,
    nextAt: null,
    serverWait: false,
    reason: null,
  };
}

/** 새 글을 줄 끝에 세운다. 같은 열쇠가 이미 있으면 그대로 돌려준다(한 글은 한 번만 선다). */
export function enqueueSend(queue: SendQueue, item: EnqueueSend, now: number, resume?: SendResume): SendQueue {
  if (queue.entries.some((entry) => entry.clientMsgId === item.clientMsgId)) return queue;
  return { entries: [...queue.entries, freshEntry(item, now, resume)] };
}

/** 되살린 글을 실패로 줄에 둔다(5분이 지났거나 거절이었거나 옛 저장 꼴). 요청은 나가지 않는다. */
export function enqueueFailedSend(
  queue: SendQueue,
  item: EnqueueSend,
  stage: "failed" | "rejected",
  reason: SendFailReason | null,
  firstSentAt: number
): SendQueue {
  if (queue.entries.some((entry) => entry.clientMsgId === item.clientMsgId)) return queue;
  const entry: SendEntry = { ...freshEntry(item, firstSentAt), stage, reason };
  return { entries: [...queue.entries, entry] };
}

export function findSend(queue: SendQueue, clientMsgId: string): SendEntry | undefined {
  return queue.entries.find((entry) => entry.clientMsgId === clientMsgId);
}

function replace(queue: SendQueue, clientMsgId: string, patch: (entry: SendEntry) => SendEntry): SendQueue {
  return { entries: queue.entries.map((entry) => (entry.clientMsgId === clientMsgId ? patch(entry) : entry)) };
}

function without(queue: SendQueue, ids: ReadonlySet<string>): SendQueue {
  return { entries: queue.entries.filter((entry) => !ids.has(entry.clientMsgId)) };
}

/**
 * 지금 서버로 보낼 글의 열쇠, 보낸 차례대로. 기기가 꺼져 있으면(`deviceOnline === false`) 하나도 없다.
 *
 * 한 채널에서는 맨 앞의 날아갈 글(줄 서는 중 · 보내는 중 · 기다리는 중) 하나만 본다: 그 글이 보내는 중이거나 아직 기다릴 때면 그 채널은
 * 아무것도 내지 않는다. 5분이 다 된 글은 내지 않는다(`expireSends`가 실패로 바꾼다). 묶음의 뒤 메시지는 앞 메시지가 목록에 있는 동안 나가지 않는다.
 */
export function dueSends(queue: SendQueue, now: number, deviceOnline: boolean | null): string[] {
  if (deviceOnline === false) return [];
  const seenChannels = new Set<string>();
  const due: string[] = [];
  for (const entry of queue.entries) {
    if (!isActiveStage(entry.stage)) continue;
    if (SEND_ONE_AT_A_TIME_PER_CHANNEL) {
      if (seenChannels.has(entry.channelId)) continue;
      seenChannels.add(entry.channelId);
    }
    if (entry.stage === "sending") continue;
    if (now >= sendDeadline(entry)) continue;
    if (entry.stage === "waiting" && (entry.nextAt ?? now) > now) continue;
    if (!bundleMayPost(entry, queue.entries)) continue;
    due.push(entry.clientMsgId);
  }
  return due;
}

/** 요청 하나를 낸다. 그 글은 보내는 중이 된다. */
export function markSending(queue: SendQueue, clientMsgId: string, now: number): SendQueue {
  return replace(queue, clientMsgId, (entry) => ({
    ...entry,
    stage: "sending",
    attempts: entry.attempts + 1,
    lastAttemptAt: now,
    nextAt: null,
    serverWait: false,
  }));
}

/**
 * `attempts`번 요청한 뒤의 기다림(ms). 사다리 값에 ±20%를 흔든다. `random`은 [0, 1)이고 0이면 가장 짧게(-20%), 1에 가까우면 가장
 * 길게(+20%) 기다린다.
 */
export function sendRetryDelayMs(attempts: number, random: number): number {
  const ladder = SEND_RETRY_LADDER_MS;
  const base = ladder[Math.min(Math.max(0, attempts - 1), ladder.length - 1)];
  const r = Math.min(Math.max(random, 0), 1);
  return Math.round(base * (1 - SEND_RETRY_JITTER + 2 * SEND_RETRY_JITTER * r));
}

/** 이 글과, 이 글을 앞으로 둔 묶음의 뒤 메시지들(날아갈 것만). */
export function bundleFollowers(queue: SendQueue, headId: string): SendEntry[] {
  const ids = new Set<string>([headId]);
  const out: SendEntry[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const entry of queue.entries) {
      if (entry.after !== undefined && ids.has(entry.after) && !ids.has(entry.clientMsgId)) {
        ids.add(entry.clientMsgId);
        if (isActiveStage(entry.stage)) out.push(entry);
        grew = true;
      }
    }
  }
  return out;
}

/** 같은 채널에서 이 글 뒤에 선 날아갈 글들(보내는 중은 빼고 — 한 줄이면 없다). */
function lineBehind(queue: SendQueue, entry: SendEntry): SendEntry[] {
  const index = queue.entries.findIndex((one) => one.clientMsgId === entry.clientMsgId);
  return queue.entries
    .slice(index + 1)
    .filter((one) => one.channelId === entry.channelId && isActiveStage(one.stage) && one.stage !== "sending");
}

function failMany(
  queue: SendQueue,
  ids: readonly string[],
  stage: "failed" | "rejected",
  reason: SendFailReason
): SendQueue {
  const set = new Set(ids);
  return {
    entries: queue.entries.map((entry) =>
      set.has(entry.clientMsgId) ? { ...entry, stage, reason, nextAt: null, serverWait: false } : entry
    ),
  };
}

/** 이 글만 실패로 둔다(묶음의 뒤 메시지는 함께). 같은 채널의 다른 뒤 글은 이어서 나간다. */
function failOne(queue: SendQueue, entry: SendEntry, stage: "failed" | "rejected", reason: SendFailReason): SendQueue {
  const ids = [entry.clientMsgId, ...bundleFollowers(queue, entry.clientMsgId).map((one) => one.clientMsgId)];
  return failMany(queue, ids, stage, reason);
}

/** 5분을 다 썼다: 이 글과 같은 채널에 줄 선 뒤 글이 함께 실패한다(뒤 글만 두드려도 같은 실패다). */
function failWindow(queue: SendQueue, entry: SendEntry, reason: SendFailReason): SendQueue {
  const ids = new Set<string>([entry.clientMsgId]);
  for (const one of bundleFollowers(queue, entry.clientMsgId)) ids.add(one.clientMsgId);
  if (SEND_ONE_AT_A_TIME_PER_CHANNEL) for (const one of lineBehind(queue, entry)) ids.add(one.clientMsgId);
  return failMany(queue, [...ids], "failed", reason);
}

export type SendOutcome = { readonly ok: true } | { readonly ok: false; readonly verdict: SendVerdict };

export type SendSettleResult =
  /** 서버가 확정했다. 줄에서 빠졌다. */
  | "confirmed"
  /** 실패 줄 없이 조용히 지웠다(나가기 전 대화의 글). */
  | "dropped"
  /** 다시 보낸다. 기다리는 중이다. */
  | "waiting"
  /** 실패로 남았다. */
  | "failed"
  /** 그 글이 줄에 없다(그사이 지워졌다). */
  | "gone";

/**
 * 요청 하나가 끝났다. 판정(`judgeSendFailure`)에 따라 다음 단계를 정한다.
 *
 *   다시 보냄       5분 안이면 사다리 간격 뒤에(그 간격이 5분을 넘어도 기다린다 - 실패는 `expireSends`가 정확히 5분에 세운다).
 *                   이미 5분이 지났으면 곧바로 실패다.
 *   서버가 말한 기다림  그만큼 뒤에, 다만 사다리 간격보다 짧게는 기다리지 않는다(「0초 뒤에 다시」가 와도 답마다 곧바로 두드리지 않게).
 *                   서버가 말한 때가 5분을 넘으면 그 자리에서 실패다(사다리 바닥 때문에 넘는 것은 `expireSends`가 정확히 5분에 세운다).
 *   세 번까지만     세 번째 5xx면 실패(뒤 글은 이어서 나간다), 아니면 사다리 간격 뒤에.
 *   거절            곧바로 실패 · 거절(뒤 글은 이어서 나간다).
 *   조용히 지움     줄에서 뺀다.
 */
export function settleSend(
  queue: SendQueue,
  clientMsgId: string,
  outcome: SendOutcome,
  now: number,
  random: number
): { queue: SendQueue; result: SendSettleResult } {
  const entry = findSend(queue, clientMsgId);
  if (entry === undefined) return { queue, result: "gone" };
  if (outcome.ok) return { queue: without(queue, new Set([clientMsgId])), result: "confirmed" };
  const verdict = outcome.verdict;
  const deadline = sendDeadline(entry);
  const wait = (patch: Partial<SendEntry>): { queue: SendQueue; result: SendSettleResult } => ({
    queue: replace(queue, clientMsgId, (one) => ({ ...one, stage: "waiting", serverWait: false, ...patch })),
    result: "waiting",
  });
  switch (verdict.action) {
    case "drop":
      return { queue: without(queue, new Set([clientMsgId])), result: "dropped" };
    case "reject":
      return { queue: failOne(queue, entry, "rejected", verdict.reason), result: "failed" };
    case "fail":
      return { queue: failOne(queue, entry, "failed", "unknown"), result: "failed" };
    case "retryLimited": {
      const serverErrors = entry.serverErrors + 1;
      const counted = replace(queue, clientMsgId, (one) => ({ ...one, serverErrors }));
      if (serverErrors >= SEND_SERVER_ERROR_MAX) {
        return { queue: failOne(counted, { ...entry, serverErrors }, "failed", "serverError"), result: "failed" };
      }
      if (now >= deadline) return { queue: failWindow(counted, entry, "serverError"), result: "failed" };
      return {
        queue: replace(counted, clientMsgId, (one) => ({
          ...one,
          stage: "waiting",
          serverWait: false,
          reason: "serverError",
          nextAt: now + sendRetryDelayMs(entry.attempts, random),
        })),
        result: "waiting",
      };
    }
    case "retryAfter": {
      if (now >= deadline || now + verdict.waitMs > deadline) return { queue: failWindow(queue, entry, "busy"), result: "failed" };
      const floorMs = sendRetryDelayMs(entry.attempts, random);
      return wait({ nextAt: now + Math.max(verdict.waitMs, floorMs), serverWait: true, reason: "busy" });
    }
    case "retry": {
      if (now >= deadline) return { queue: failWindow(queue, entry, verdict.reason), result: "failed" };
      return wait({ nextAt: now + sendRetryDelayMs(entry.attempts, random), reason: verdict.reason });
    }
  }
}

/**
 * 5분이 다 된 글을 실패로 바꾼다(보내는 중인 글은 그 요청이 끝날 때 `settleSend`가 정한다). 그 채널에 줄 선 뒤 글도 함께다.
 * 이유는 기기가 지금 꺼져 있으면 오프라인, 아니면 마지막 실패의 이유(한 번도 실패하지 않았으면 서버에 닿지 못함)다. 줄만 섰던 뒤 글은 앞
 * 글의 이유를 받는다. 바뀐 글이 없으면 받은 줄을 그대로 돌려준다.
 */
export function expireSends(queue: SendQueue, now: number, deviceOnline: boolean | null = null): SendQueue {
  let next = queue;
  for (const original of queue.entries) {
    const entry = findSend(next, original.clientMsgId);
    if (entry === undefined || !isActiveStage(entry.stage) || entry.stage === "sending") continue;
    if (now < sendDeadline(entry)) continue;
    next = failWindow(next, entry, deviceOnline === false ? "offline" : (entry.reason ?? "server"));
  }
  return next;
}

/**
 * 「연결이 돌아왔다」: 기다리는 글의 남은 간격을 버리고 곧바로 보내게 한다. 서버가 말한 기다림(429)은 줄이지 않는다.
 * 당겨 보낸 시도 사이에는 `SEND_PULL_MIN_GAP_MS`의 틈을 두고, 한 글을 이번 5분 안에 `SEND_PULL_MAX_PER_SEND`번까지만 당긴다(그 뒤로는 사다리).
 * 「닿지 못함 → 닿음」으로 바뀐 때에만 부르는 것은 실행기의 몫이다.
 */
export function pullSends(queue: SendQueue, now: number): SendQueue {
  let changed = false;
  const entries = queue.entries.map((entry) => {
    if (entry.stage !== "waiting" || entry.serverWait) return entry;
    if (entry.nextAt !== null && entry.nextAt <= now) return entry;
    const since = SEND_PULL_GAP_FROM_ANY_ATTEMPT ? entry.lastAttemptAt : entry.lastPullAt;
    if (since !== null && now - since < SEND_PULL_MIN_GAP_MS) return entry;
    if (entry.pulls >= SEND_PULL_MAX_PER_SEND) return entry;
    changed = true;
    return { ...entry, nextAt: now, lastPullAt: now, pulls: entry.pulls + 1 };
  });
  return changed ? { entries } : queue;
}

export type DiscardSendRefusal = "sending" | "gone";

/**
 * 글을 지운다. 기다리는 중 · 줄 서는 중 · 실패인 글만 지울 수 있다(날아가는 요청이 없다). 보내는 중인 글은 지우지 않는다: 같은 열쇠의
 * 요청이 날아가 서버가 받았을 수 있다(`timeline/model.ts` `discardPending`과 같은 규칙).
 */
export function discardSend(
  queue: SendQueue,
  clientMsgId: string
): { queue: SendQueue; discarded: boolean; refused?: DiscardSendRefusal } {
  const entry = findSend(queue, clientMsgId);
  if (entry === undefined) return { queue, discarded: false, refused: "gone" };
  if (entry.stage === "sending") return { queue, discarded: false, refused: "sending" };
  return { queue: without(queue, new Set([clientMsgId])), discarded: true };
}

/** 이 글(과 묶음의 뒤 메시지)을 실패로 둔다. 다른 실행기가 이미 실패로 끝낸 글을 따라 적을 때 쓴다. */
export function failSend(
  queue: SendQueue,
  clientMsgId: string,
  stage: "failed" | "rejected",
  reason: SendFailReason
): SendQueue {
  const entry = findSend(queue, clientMsgId);
  return entry === undefined ? queue : failOne(queue, entry, stage, reason);
}

/** 줄에서 뺀다(다른 실행기가 지웠거나 확정했다). 날아가는 요청이 있어도 뺀다: 그 답은 `settleSend`가 `gone`으로 받는다. */
export function forgetSend(queue: SendQueue, clientMsgId: string): SendQueue {
  return findSend(queue, clientMsgId) === undefined ? queue : without(queue, new Set([clientMsgId]));
}

/**
 * 손으로 다시 보낸다: 실패한 글(과 묶음의 뒤 메시지)을 줄 끝에 다시 세우고 새 5분을 시작한다. 실패가 아닌 글이면 그대로 돌려준다.
 * 실패한 글을 나중에 다시 보내면 그때의 맨 뒤에 선다(서버의 seq는 실제로 쓰인 때의 자리다).
 */
export function resendSend(queue: SendQueue, clientMsgId: string, now: number): SendQueue {
  const entry = findSend(queue, clientMsgId);
  if (entry === undefined || isActiveStage(entry.stage)) return queue;
  // 묶음의 뒤 메시지에서 눌러도 실패로 남은 앞 메시지부터 다시 보낸다(`bundleHead`): 앞이 목록에 남은 채 뒤만 줄에 서면 영영 나가지 못하고 그 채널을 막는다.
  const head = bundleHead(queue.entries, entry);
  const start = isActiveStage(head.stage) ? entry : head;
  const ids = new Set<string>([start.clientMsgId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const one of queue.entries) {
      if (one.after !== undefined && ids.has(one.after) && !ids.has(one.clientMsgId) && !isActiveStage(one.stage)) {
        ids.add(one.clientMsgId);
        grew = true;
      }
    }
  }
  const moved = queue.entries
    .filter((one) => ids.has(one.clientMsgId))
    .map((one) => freshEntry(one, now));
  return { entries: [...queue.entries.filter((one) => !ids.has(one.clientMsgId)), ...moved] };
}

/** 지난 시도의 기록을 다른 실행기가 남긴 것으로 맞춘다(이어받을 때). 5분의 시작과 센 수는 줄지 않는다. */
export function adoptSendRecord(queue: SendQueue, clientMsgId: string, record: SendResume): SendQueue {
  return replace(queue, clientMsgId, (entry) => ({
    ...entry,
    firstSentAt: Math.min(entry.firstSentAt, record.firstSentAt),
    attempts: Math.max(entry.attempts, record.attempts),
    serverErrors: Math.max(entry.serverErrors, record.serverErrors),
  }));
}

/**
 * 이 기기에 남은 글을 되살릴 때: 처음 보낸 때로부터 5분 안이고 아직 날아갈 글로 적혀 있으면 이어 보낸다(`resume`). 5분이 지났거나 실패 ·
 * 거절로 끝났거나 보내기 줄 기록이 없는 옛 꼴이면 실패 줄이다(`failed`, 요청 0건).
 */
export function restoreDecision(stored: Pick<StoredFailedSend, "send">, now: number): "resume" | "failed" {
  const mark = stored.send;
  if (mark === undefined || mark.state !== "active") return "failed";
  return now - mark.firstSentAt < SEND_GIVE_UP_MS ? "resume" : "failed";
}

/**
 * 조용한 기간(10초)이 지난 날아갈 글의 사실 한 줄. 조용한 기간 안이거나 실패로 끝난 글이면 `null`.
 *   waitingOnline  기기가 꺼져 있다.
 *   retrying       한 번 이상 실패해 다시 보내는 중이다.
 *   sending        첫 요청이 아직 답을 기다리거나, 앞 글 뒤에 줄 서 있다.
 */
export type SendNotice = "waitingOnline" | "retrying" | "sending";

export function sendNotice(entry: SendEntry, now: number, deviceOnline: boolean | null): SendNotice | null {
  if (!isActiveStage(entry.stage)) return null;
  if (now - entry.firstSentAt < SEND_QUIET_MS) return null;
  if (deviceOnline === false) return "waitingOnline";
  if (entry.attempts >= 2 || entry.stage === "waiting") return "retrying";
  return "sending";
}
