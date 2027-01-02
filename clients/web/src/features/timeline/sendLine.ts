import { consentLine, type ConsentLine } from "@/features/aiConsent/consentLine";
import { useEffect, useState } from "react";
import { sendMessage, sendThreadReply, type Message, type SendMessageOptions, type ThreadReplyOptions } from "@momo/core/lib/api";
import { NetworkError, REQUEST_TIMEOUT_MS } from "@momo/core/lib/http";
import { sessionStamp } from "@momo/core/lib/sessionStamp";
import {
  startSendQueue,
  type SendQueueRunner,
  type SendRunnerDeps,
  type SendRunnerEvent,
  type SendStore,
} from "@momo/core/features/connection/sendQueueRunner";
import {
  countDiscardableSends,
  dueSends,
  findSend,
  isActiveStage,
  isInFlightStage,
  pendingStatusOf,
  type SendEntry,
} from "@momo/core/features/connection/sendQueue";
import { sendFailureKindOfReason } from "@momo/core/features/connection/sendVerdict";
import {
  BROWSER_OFFLINE_EVENT,
  BROWSER_ONLINE_EVENT,
  type SendFailureKind,
} from "@momo/core/features/connection/sendFailure";
import type { StoredFailedSend } from "@momo/core/features/connection/failedSendRecord";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { deviceOnlineNow } from "@/lib/deviceOnline";
import { forgetFailedSend, readStoredSend, readStoredSends, writeStoredSend } from "@/features/chat/draftStore";
import { runPersonalAgentCall, type PersonalCallSpec } from "@/features/work/personalAgentCalling";
import { getCurrentSlot } from "@/lib/session";

// =============================================================================
// 웹 · 데스크탑의 보내기 줄 — 세션에 하나 (#6804, 코어 실행기 #6720에 잇는 배선).
//
// 채널 화면(`useTimeline`)은 보내기 · 다시 보내기 · 모두 다시 보내기 · 지우기를 모두 여기로 넘기고, 자기 채널의 줄을 읽기만 한다. 다시 보낼지 ·
// 언제 · 몇 번 · 언제 실패로 둘지는 코어(`sendQueue.ts` · `sendVerdict.ts` · `sendQueueRunner.ts`) 한 곳이 정한다. 여기서는 그 실행기에
// 이 앱의 손을 물린다:
//
//   요청        `sendMessage` 하나(같은 행 = 같은 열쇠 · 같은 본문). 마감은 지금 보내기 요청의 마감(`REQUEST_TIMEOUT_MS`) 그대로를 밖에서 한 번 더
//               건다: 토큰 돌리기 자물쇠처럼 `fetch` 앞에서 매달리는 일이 그 대화의 줄을 막지 않게.
//   저장소      `draftStore`의 「보내지 못한 글」 자리. 보낸 때부터 남기고 규칙은 그대로다(기한 · 개수 · 비밀 값 · 로그아웃 · 계정 칸). 개인 에이전트를
//               부른 글은 남기지 않는다(기억에서만).
//   신호        브라우저의 온라인 · 오프라인 사건, 소켓의 붙음 · 끊김(화면이 알린다), 다른 REST 요청의 결과(코어의 기본 구독).
//   주인 id     탭에 묶인 저장소(`sessionStorage`): 같은 탭을 새로 고친 것은 같은 주인이다.
//
// 줄은 (계정 칸, 워크스페이스, 사람)마다 하나이고 로그인한 셸(`AppShell` - `useSessionSendLine`)이 쥔다: 채널을 옮기거나 설정 · 다른 화면으로
// 가도 같은 줄이라 떠난 채널의 글을 이어 보낸다. 채널 화면(`useTimeline`)은 같은 줄을 함께 잡는다. 셸이 내려가면(로그아웃 · 다른 사람) 멈추고,
// 저장된 사람 · 서버가 바뀐 뒤에는 다음 요청을 내지 않는다.
// =============================================================================

/** 보내기 줄을 가르는 열쇠. */
export interface SendLineKey {
  readonly workspaceId: string;
  readonly memberId: string;
  readonly slot: number;
}

export type SendLineEvent =
  /** 서버가 확정했다. `row`는 줄이 들고 있던 행(다른 창이 지운 뒤 확정되면 없다). */
  | { readonly type: "confirmed"; readonly message: Message; readonly row: PendingMessage | null }
  /** 줄의 행 · 실패 이유가 바뀌었다. */
  | { readonly type: "changed" };

export interface SendLine {
  readonly consent: ConsentLine;
  /** 새 글(묶음이면 앞 · 뒤 행)을 줄에 세운다. 첫 답이 오거나 기다리기 시작하면 풀린다(5분을 기다리지 않는다). */
  send(rows: readonly PendingMessage[], personalCall?: PersonalCallSpec): Promise<void>;
  /** 손으로 다시 보낸다(같은 열쇠, 새 5분). */
  resend(clientMsgId: string): Promise<void>;
  /** 이 대화의 실패한 글을 보낸 차례로 다시 세운다. 거절된 글은 다시 보내도 같은 답이라 세우지 않는다(#6852 알약의 M과 같은 수). */
  resendAll(channelId: string): Promise<void>;
  /** 이 대화의 실패한 글(거절 포함)을 모두 이 기기에서 지운다(#6852 알약의 「모두 지우기」 — 확인은 부르는 쪽이 받는다). 지운 수. */
  discardAll(channelId: string): number;
  /**
   * 「모두 지우기」가 지금 지울 글의 수(#6920). `discardAll`과 같은 글을 같은 판정으로 센다: 다른 창이 보내는 중인 글(코어 줄 기록의
   * `inFlightElsewhere`)은 빠진다. 확인 창은 이 수를 말한다.
   */
  discardableCount(channelId: string): number;
  /**
   * 줄이 든 이 글의 기록(단계 · 이번 5분이 시작된 때 · 시도 수 · 이유, #6852). 줄이 모르는 글이면 `undefined`. 글 옆의 표시(시계 · 점 ·
   * 실패 아이콘 · 연필)가 이것만 읽는다 - 행의 `status`는 스스로 다시 보내는 동안 내내 보내는 중이다.
   */
  entryFor(clientMsgId: string): SendEntry | undefined;
  /** 지운다. 날아가는 중이면(이 창이든 다른 창이든) 지우지 않고 `null`. */
  discard(clientMsgId: string): PendingMessage | null;
  /** 확정본이 실시간으로 먼저 들어왔다: 날아가는 요청이 없으면 줄에서 빼고, 화면에서는 곧바로 감춘다. */
  settled(clientMsgId: string): void;
  /** 이 기기에 남은 이 대화의 글을 줄에 들인다(이미 있는 글은 건너뛴다). */
  restoreChannel(channelId: string): void;
  /**
   * 이 대화의 행, 보낸 차례대로. 상태는 줄의 단계를 두 값으로 접은 것이다. 바뀌지 않았으면 같은 객체다. 스레드 답글(`rootId`가 있는 행)은
   * 들지 않는다(#6897): 같은 줄을 타지만 대화 화면에 서지 않는다.
   */
  rowsFor(channelId: string): PendingMessage[];
  /** 한 스레드의 답글 행, 보낸 차례대로(#6910 W-10). 스레드 패널이 대화와 같은 대기 · 실패 줄(`PendingRow`)로 그린다. */
  rowsForThread(channelId: string, rootId: string): PendingMessage[];
  /**
   * 이 글이 줄에서 어디쯤인가(#6897, 스레드 입력창이 읽는다). 날아가거나 다시 나갈 글은 `active`, 실패로 남은 글은 `failed` · `rejected`,
   * 줄이 모르는 글(확정 · 지움 · 사라짐)은 `null`.
   */
  stateOf(clientMsgId: string): "active" | "failed" | "rejected" | null;
  /** 이 글의 마지막 요청이 던진 오류 그대로(#6897). 스레드 입력창의 실패 문장이 상태 코드로 고른다. 없으면 `undefined`. */
  lastError(clientMsgId: string): unknown;
  /** 줄이 멈췄나. 멈춘 줄은 새 요청을 내지 않는다. */
  stopped(): boolean;
  /** 실패로 끝난 글의 원인 한 줄 종류. 알 수 없는 오류는 항목이 없다. */
  failureKinds(): ReadonlyMap<string, SendFailureKind>;
  socketChanged(connected: boolean): void;
  subscribe(listener: (event: SendLineEvent) => void): () => void;
}

export interface SendLineHandle {
  readonly line: SendLine;
  /** 이 줄을 잡은 화면이 내려간다. 마지막 화면이면 줄이 멈춘다(남긴 글은 다음 화면이 되살린다). */
  release(): void;
}

/** 시험이 바꿔 끼우는 손(시계 · 난수 · 주인 id). 없으면 이 앱의 것이다. */
export interface SendLineOptions {
  readonly ownerId?: string;
  readonly random?: () => number;
}

const OWNER_KEY = "momo.send-owner.v1";

/** 다른 창이 보내는 중인 글이 있는 동안 코어의 값을 다시 읽는 간격(#6920). 저장소 사건이 없는 끝(다른 창이 사라짐)을 이 안에 알아챈다. */
const ELSEWHERE_RECHECK_MS = 1_000;

function randomId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id !== undefined) return id;
  } catch {
    // 아래 값을 쓴다.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** 이 탭의 주인 id. 탭에 묶인 저장소에 두어 같은 탭을 새로 고쳐도 같다. 저장소가 막혔으면 이 문서의 수명만큼이다. */
let memoryOwnerId: string | null = null;
export function tabOwnerId(): string {
  try {
    const have = sessionStorage.getItem(OWNER_KEY);
    if (have !== null && have !== "") return have;
    const id = randomId();
    sessionStorage.setItem(OWNER_KEY, id);
    return id;
  } catch {
    memoryOwnerId ??= randomId();
    return memoryOwnerId;
  }
}

/**
 * 요청 하나에 마감을 건다(지금 보내기 요청의 마감 그대로). 그 안에 답이 없으면 `NetworkError`(시간 초과)로 끝난다 - 코어 판정은 이것을
 * 「다시 보낸다」로 읽는다. 늦게 온 답은 버린다(같은 열쇠의 다음 시도가 같은 글을 돌려받는다).
 */
export function withSendDeadline<T>(request: Promise<T>, ms: number = REQUEST_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new NetworkError("timeout", ms)), ms);
    request.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * 세션이 바뀌어 줄이 멈췄다. 날아가던 요청의 이 실패는 아무 데도 적히지 않는다(멈춘 실행기는 답을 버린다). 멈춘 뒤에 보낸 글은 이 오류로
 * 실패 행이 된다(#6897).
 */
class SendLineStopped extends Error {}

/** 저장된 사람 · 서버가 이 줄을 만든 때와 같은가. */
function sameSessionAs(stamp: ReturnType<typeof sessionStamp>): boolean {
  const now = sessionStamp();
  return now.member === stamp.member && now.server === stamp.server;
}

/** 행이 든 선택을 요청으로 옮긴다. 다시 보낼 때도 같은 요청이다(첨부 id · 인용 · 링크 미리보기 끄기). */
function sendOptions(row: PendingMessage): SendMessageOptions {
  return {
    ...(row.replyToId === undefined ? {} : { replyToId: row.replyToId }),
    // ADR-0151 - 재시도가 같은 파일들을 다시 묶는다(같은 멱등 열쇠의 재전송은 첫 요청이 만든 메시지를 그대로 돌려준다).
    ...(row.attachments === undefined || row.attachments.length === 0
      ? {}
      : { attachmentIds: row.attachments.map((a) => a.id) }),
    // #5005 - ✕로 끈 채 보낸 글의 재시도도 같은 요청이다.
    ...(row.suppressUnfurl === true ? { suppressUnfurl: true } : {}),
  };
}

/** 스레드 답글의 요청 선택(#6897). 지금 스레드 입력창이 싣는 것 그대로다: 첨부 id · 링크 미리보기 끄기(켠 때만 키가 간다). */
function threadReplyOptions(row: PendingMessage): ThreadReplyOptions {
  return {
    ...(row.attachments === undefined || row.attachments.length === 0
      ? {}
      : { attachmentIds: row.attachments.map((a) => a.id) }),
    ...(row.suppressUnfurl === true ? { suppressUnfurl: true } : {}),
  };
}

export function createSendLine(key: SendLineKey, options: SendLineOptions = {}): SendLine & { stop(): void } {
  const stamp = sessionStamp();
  /** 개인 에이전트를 부른 글. 부름은 기기에 남길 수 없어 돌아온 글도 적지 않는다(아래 `store`와 같다). */
  const called = new Set<string>();
  const consent = consentLine({
    keep(row) {
      if (!called.has(row.clientMsgId)) writeStoredSend(key.workspaceId, { row, kind: null, atMs: Date.now() }, key.slot);
    },
    forget: (row) => forgetFailedSend(key.workspaceId, row.channelId, row.clientMsgId, key.slot),
  });
  /** 줄이 든 행(상태는 줄의 단계로 맞춘다). 확정 · 지움 · 사라짐이면 뺀다. */
  const rows = new Map<string, PendingMessage>();
  const channelOf = new Map<string, string>();
  const specs = new Map<string, PersonalCallSpec>();
  const calls = new Map<string, Promise<void>>();
  const kinds = new Map<string, SendFailureKind>();
  /** 글마다 마지막 요청이 던진 오류(#6897). */
  const errors = new Map<string, unknown>();
  /** 확정본이 먼저 들어와 화면에서 감춘 행. */
  const hidden = new Set<string>();
  const listeners = new Set<(event: SendLineEvent) => void>();
  const waiters = new Set<{ readonly ids: readonly string[]; readonly resolve: () => void }>();
  let stopped = false;

  const store: SendStore = {
    read(clientMsgId) {
      const channelId = channelOf.get(clientMsgId);
      return channelId === undefined ? null : readStoredSend(key.workspaceId, channelId, clientMsgId, Date.now(), key.slot);
    },
    write(record) {
      const clientMsgId = record.row.clientMsgId;
      // 개인 에이전트 호출은 함수를 든 계획이라 남길 수 없다: 지금처럼 기억에서만 다시 보낸다.
      if (specs.has(clientMsgId)) return false;
      channelOf.set(clientMsgId, record.row.channelId);
      return writeStoredSend(key.workspaceId, record, key.slot);
    },
    remove(clientMsgId) {
      const channelId = channelOf.get(clientMsgId);
      if (channelId !== undefined) forgetFailedSend(key.workspaceId, channelId, clientMsgId, key.slot);
    },
  };

  function emit(event: SendLineEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // 듣는 쪽의 오류가 줄을 멈추지 않는다.
      }
    }
  }

  function forget(clientMsgId: string): void {
    rows.delete(clientMsgId);
    kinds.delete(clientMsgId);
    errors.delete(clientMsgId);
    specs.delete(clientMsgId);
    hidden.delete(clientMsgId);
  }

  /** 행의 상태를 줄의 단계에 맞춘다(바뀐 행만 새 객체). */
  function restatus(clientMsgId: string): void {
    const row = rows.get(clientMsgId);
    const entry = findSend(runner.queue(), clientMsgId);
    if (row === undefined || entry === undefined) return;
    const status = pendingStatusOf(entry.stage);
    if (row.status !== status) rows.set(clientMsgId, { ...row, status });
  }

  /** 부른 쪽이 기다릴 것이 남았나: 이 글들 중 지금 날아가거나 곧바로 나갈 글, 또는 날아가는 글 뒤에 줄 선 글이 있다. */
  function waiting(ids: readonly string[]): boolean {
    if (stopped) return false;
    const queue = runner.queue();
    const due = new Set(dueSends(queue, Date.now(), deviceOnlineNow()));
    for (const id of ids) {
      const entry = findSend(queue, id);
      if (entry === undefined || !isActiveStage(entry.stage)) continue;
      if (due.has(id) || isInFlightStage(entry.stage)) return true;
      if (queue.entries.some((one) => one.channelId === entry.channelId && isInFlightStage(one.stage))) return true;
    }
    return false;
  }

  function wakeWaiters(): void {
    for (const waiter of [...waiters]) {
      if (waiting(waiter.ids)) continue;
      waiters.delete(waiter);
      waiter.resolve();
    }
  }

  function waitFor(ids: readonly string[]): Promise<void> {
    const settled = new Promise<void>((resolve) => {
      if (!waiting(ids)) {
        resolve();
        return;
      }
      waiters.add({ ids, resolve });
    });
    // 개인 에이전트 호출은 메시지가 확정된 뒤 줄 밖에서 돈다(서명 창이 그 대화의 줄을 막지 않게). 부른 쪽은 그 끝까지 기다린다(지금과 같다).
    return settled.then(() => Promise.all(ids.map((id) => calls.get(id))).then(() => undefined));
  }

  function activeIdsIn(channelId: string): string[] {
    return runner
      .queue()
      .entries.filter((entry) => entry.channelId === channelId && isActiveStage(entry.stage))
      .map((entry) => entry.clientMsgId);
  }

  function runCall(row: PendingMessage, spec: PersonalCallSpec, message: Message): void {
    const call = runPersonalAgentCall({
      workspaceId: key.workspaceId,
      channelId: row.channelId,
      clientMsgId: row.clientMsgId,
      text: row.body,
      spec,
      // 메시지는 이미 확정됐다: 호출은 그 확정본을 받아 서명만 한다(요청을 다시 내지 않는다).
      deliver: async () => message,
    }).then(
      (result) => {
        spec.onResult(result);
      },
      () => undefined
    );
    calls.set(row.clientMsgId, call);
    void call.finally(() => {
      if (calls.get(row.clientMsgId) === call) calls.delete(row.clientMsgId);
    });
  }

  function onEvent(event: SendRunnerEvent): void {
    const id = event.clientMsgId;
    // 확정본이 먼저 들어와 감춘 글의 요청이 확정 없이 끝났다(실패 · 기다림): 서버에 이미 있는 글이라 더 보내지 않고 줄에서 뺀다 - 그 대화의 뒤 글을
    // 막지 않게.
    if (hidden.has(id) && (event.type === "failed" || (event.type === "stage" && !isInFlightStage(event.stage)))) {
      if (runner.discard(id).discarded) {
        forget(id);
        emit({ type: "changed" });
        wakeWaiters();
        return;
      }
    }
    switch (event.type) {
      case "confirmed": {
        const row = rows.get(id) ?? null;
        const spec = specs.get(id);
        forget(id);
        const message = event.result as Message;
        consent.confirmed(id, message);
        if (row !== null && spec !== undefined) runCall(row, spec, message);
        emit({ type: "confirmed", message, row });
        break;
      }
      case "dropped":
      case "gone":
        consent.failed(id, errors.get(id));
        forget(id);
        break;
      case "failed": {
        consent.failed(id, errors.get(id));
        restatus(id);
        const kind = event.reason === null ? null : sendFailureKindOfReason(event.reason);
        if (kind === null) kinds.delete(id);
        else kinds.set(id, kind);
        break;
      }
      case "stage":
        restatus(id);
        kinds.delete(id);
        break;
    }
    emit({ type: "changed" });
    wakeWaiters();
    recheckElsewhere();
  }

  const deps: SendRunnerDeps = {
    ownerId: options.ownerId ?? tabOwnerId(),
    now: () => Date.now(),
    random: options.random ?? (() => Math.random()),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    onWordBlocked: consent.required,
    onConsentRequired: consent.required,
    post: async (row) => {
      const check = consent.beforePost(row.clientMsgId);
      if (check) await check;
      // 다른 사람 · 다른 서버로 바뀐 세션의 토큰으로 앞 사람의 글을 내지 않는다(ADR-0227 I-3). 같은 사람의 다시 로그인(세대만 오름)은 이어 간다.
      if (!sameSessionAs(stamp)) {
        stop();
        return Promise.reject(new SendLineStopped());
      }
      // 스레드 답글(#6897)은 같은 보내기 길에 루트를 실어 보낸다(`sendThreadReply`): 같은 열쇠 · 같은 첨부 · 같은 링크 미리보기 끄기.
      const request =
        row.rootId === undefined
          ? sendMessage(key.workspaceId, row.channelId, row.clientMsgId, row.body, sendOptions(row))
          : sendThreadReply(key.workspaceId, row.channelId, row.rootId, row.clientMsgId, row.body, threadReplyOptions(row));
      return withSendDeadline(request).then(
        (message) => {
          errors.delete(row.clientMsgId);
          return message;
        },
        (error: unknown) => {
          errors.set(row.clientMsgId, error);
          throw error;
        }
      );
    },
    deviceOnline: deviceOnlineNow,
    store,
    onEvent,
  };
  const runner: SendQueueRunner = startSendQueue(deps);

  // 다른 창이 보내는 중인 글(#6920): 코어 줄 기록의 `inFlightElsewhere`는 읽을 때마다 저장소를 보는 값이라 이 줄에는 사건이 없다. 다른 창이
  // 요청을 내거나 끝내면 저장소 사건이 오고, 다른 창이 사라지면(표지의 수명이 다하면) 사건이 없다. 그래서 저장소 사건마다, 그리고 켜진 글이
  // 있는 동안만 짧게 다시 읽고, 값이 바뀌면 화면에 알린다. 판정은 코어의 값 그대로다(화면이 수명을 셈하지 않는다).
  let elsewhere = "";
  let elsewhereTimer: ReturnType<typeof setTimeout> | null = null;
  function recheckElsewhere(): void {
    if (elsewhereTimer !== null) {
      clearTimeout(elsewhereTimer);
      elsewhereTimer = null;
    }
    if (stopped) return;
    const next = runner
      .queue()
      .entries.filter((entry) => entry.inFlightElsewhere === true)
      .map((entry) => entry.clientMsgId)
      .join("\n");
    if (next !== "") elsewhereTimer = setTimeout(recheckElsewhere, ELSEWHERE_RECHECK_MS);
    if (next === elsewhere) return;
    elsewhere = next;
    emit({ type: "changed" });
  }
  const onStorage = (): void => recheckElsewhere();

  // 기기의 온라인이 바뀌면 화면도 다시 읽는다(#6852): 오프라인이면 점 대신 시계만 선다.
  const onOnline = (): void => {
    runner.deviceOnlineChanged(true);
    emit({ type: "changed" });
  };
  const onOffline = (): void => {
    runner.deviceOnlineChanged(false);
    emit({ type: "changed" });
  };
  if (typeof window !== "undefined") {
    window.addEventListener(BROWSER_ONLINE_EVENT, onOnline);
    window.addEventListener(BROWSER_OFFLINE_EVENT, onOffline);
    window.addEventListener("storage", onStorage);
  }
  let socket: boolean | null = null;

  function restore(list: readonly StoredFailedSend[]): void {
    const fresh = list.filter(({ row }) => !rows.has(row.clientMsgId) && !consent.holds(row.clientMsgId));
    if (fresh.length === 0) return;
    for (const one of fresh) {
      rows.set(one.row.clientMsgId, one.row);
      channelOf.set(one.row.clientMsgId, one.row.channelId);
    }
    runner.restore(fresh);
    for (const one of fresh) restatus(one.row.clientMsgId);
    emit({ type: "changed" });
    recheckElsewhere();
  }

  function rowsFor(channelId: string): PendingMessage[] {
    const out: PendingMessage[] = [];
    for (const row of rows.values()) {
      if (row.channelId === channelId && row.rootId === undefined && !hidden.has(row.clientMsgId)) out.push(row);
    }
    // 보낸 시각 차례(같은 시각이면 들인 차례 그대로) - 되살린 글이 지금 글 사이 제자리에 선다.
    return out.sort((a, b) => a.createdAtMs - b.createdAtMs);
  }

  function rowsForThread(channelId: string, rootId: string): PendingMessage[] {
    const root = rootId.toLowerCase();
    const out: PendingMessage[] = [];
    for (const row of rows.values()) {
      if (row.channelId === channelId && row.rootId?.toLowerCase() === root && !hidden.has(row.clientMsgId)) out.push(row);
    }
    return out.sort((a, b) => a.createdAtMs - b.createdAtMs);
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    runner.stop();
    consent.stop();
    if (typeof window !== "undefined") {
      window.removeEventListener(BROWSER_ONLINE_EVENT, onOnline);
      window.removeEventListener(BROWSER_OFFLINE_EVENT, onOffline);
      window.removeEventListener("storage", onStorage);
    }
    if (elsewhereTimer !== null) {
      clearTimeout(elsewhereTimer);
      elsewhereTimer = null;
    }
    for (const waiter of waiters) waiter.resolve();
    waiters.clear();
  }

  // 이 기기에 남은 이 사람의 글을 처음에 모두 들인다: 새로 고친 탭이 열지 않은 대화의 글도 5분 안이면 이어 보낸다.
  restore(readStoredSends(key.workspaceId, key.memberId, Date.now(), key.slot));

  return {
    consent,
    send(sent, personalCall) {
      if (sent.length === 0) return Promise.resolve();
      if (stopped) {
        // 멈춘 줄(세션이 바뀌었다)은 요청을 내지 않는다(ADR-0227 I-3). 그래도 보낸 글이 행도 오류도 없이 사라지지 않게 이 기억에 실패 행으로
        // 세운다(#6897): 화면은 실패 줄을, 스레드 입력창은 오류 한 줄을 본다. 이 기기에는 남기지 않는다(지금 칸의 사람이 쓴 글이 아닐 수 있다).
        for (const row of sent) {
          if (rows.has(row.clientMsgId)) continue;
          rows.set(row.clientMsgId, { ...row, status: "failed" });
          channelOf.set(row.clientMsgId, row.channelId);
          errors.set(row.clientMsgId, new SendLineStopped());
        }
        emit({ type: "changed" });
        return Promise.resolve();
      }
      if (personalCall !== undefined) {
        specs.set(sent[sent.length - 1].clientMsgId, personalCall);
        for (const row of sent) called.add(row.clientMsgId);
      }
      for (const row of sent) {
        rows.set(row.clientMsgId, row);
        channelOf.set(row.clientMsgId, row.channelId);
        runner.send(row);
      }
      return waitFor(sent.map((row) => row.clientMsgId));
    },
    resend(clientMsgId) {
      const row = rows.get(clientMsgId);
      if (stopped || row === undefined) return Promise.resolve();
      runner.resend(clientMsgId);
      return waitFor(activeIdsIn(row.channelId));
    },
    resendAll(channelId) {
      if (stopped) return Promise.resolve();
      for (const row of rowsFor(channelId)) {
        const entry = findSend(runner.queue(), row.clientMsgId);
        // 거절된 글은 건너뛴다(#6852): 다시 보내도 같은 답이고, 알약이 센 수(M)와 보내는 수가 같아야 한다.
        if (entry !== undefined && !isActiveStage(entry.stage) && entry.stage !== "rejected") runner.resend(row.clientMsgId);
      }
      return waitFor(activeIdsIn(channelId));
    },
    discardAll(channelId) {
      let gone = 0;
      for (const row of rowsFor(channelId)) {
        const entry = findSend(runner.queue(), row.clientMsgId);
        if (entry === undefined) {
          // 멈춘 줄이 세운 실패 행(#6897)은 줄의 기록이 없다: 하나씩 지울 때(`discard`)와 같이 기억에서만 뺀다(#6910).
          if (stopped && row.status === "failed") {
            forget(row.clientMsgId);
            gone += 1;
          }
          continue;
        }
        if (isActiveStage(entry.stage)) continue;
        if (!runner.discard(row.clientMsgId).discarded) continue;
        forget(row.clientMsgId);
        gone += 1;
      }
      if (gone > 0) {
        emit({ type: "changed" });
        wakeWaiters();
      }
      return gone;
    },
    discardableCount(channelId) {
      // `discardAll`과 같은 글(이 대화의 행 · 스레드 답글과 감춘 행은 빠짐)을 걷는다. 줄의 기록이 있는 글은 코어의 셈(`countDiscardableSends`)이다.
      let orphans = 0;
      const entries: SendEntry[] = [];
      for (const row of rowsFor(channelId)) {
        const entry = findSend(runner.queue(), row.clientMsgId);
        if (entry !== undefined) entries.push(entry);
        else if (stopped && row.status === "failed") orphans += 1;
      }
      return orphans + countDiscardableSends(entries);
    },
    entryFor(clientMsgId) {
      return findSend(runner.queue(), clientMsgId);
    },
    discard(clientMsgId) {
      const row = rows.get(clientMsgId);
      if (row === undefined) return null;
      if (stopped && findSend(runner.queue(), clientMsgId) === undefined) {
        // 멈춘 뒤에 세운 실패 행: 줄의 기록이 없으니 기억에서만 뺀다.
        forget(clientMsgId);
        emit({ type: "changed" });
        return row;
      }
      const result = runner.discard(clientMsgId);
      if (!result.discarded) return null;
      forget(clientMsgId);
      emit({ type: "changed" });
      wakeWaiters();
      return row;
    },
    settled(clientMsgId) {
      if (!rows.has(clientMsgId)) return;
      const entry = findSend(runner.queue(), clientMsgId);
      if (entry !== undefined && !isInFlightStage(entry.stage) && runner.discard(clientMsgId).discarded) {
        forget(clientMsgId);
      } else {
        // 날아가는 요청은 같은 열쇠라 같은 글을 돌려받고 끝난다. 그때까지 화면에서만 감춘다.
        hidden.add(clientMsgId);
      }
      emit({ type: "changed" });
    },
    restoreChannel(channelId) {
      if (stopped) return;
      restore(readStoredSends(key.workspaceId, key.memberId, Date.now(), key.slot, channelId));
    },
    rowsFor,
    rowsForThread,
    stateOf(clientMsgId) {
      const entry = findSend(runner.queue(), clientMsgId);
      if (entry !== undefined) return isActiveStage(entry.stage) ? "active" : entry.stage === "rejected" ? "rejected" : "failed";
      return rows.get(clientMsgId)?.status === "failed" ? "failed" : null;
    },
    lastError: (clientMsgId) => errors.get(clientMsgId),
    failureKinds: () => kinds,
    socketChanged(connected) {
      if (stopped || socket === connected) return;
      socket = connected;
      runner.socketChanged(connected);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop,
    stopped: () => stopped,
  };
}

// ---- 세션에 하나 ------------------------------------------------------------------------------------------------------------
//
// 「세션」은 로그인한 셸이다: 셸이 줄을 잡고(`useSessionSendLine`), 채널 화면은 같은 줄을 한 번 더 잡는다. 마지막으로 놓는 쪽이 줄을 멈춘다.

const lines = new Map<string, { line: ReturnType<typeof createSendLine>; refs: number }>();

function lineName(key: SendLineKey): string {
  return `${key.slot}|${key.workspaceId.toLowerCase()}|${key.memberId.toLowerCase()}`;
}

/** 이 세션의 보내기 줄을 잡는다(없거나 멈췄으면 새로 만든다). 화면이 내려갈 때 `release`를 부른다. */
export function acquireSendLine(key: SendLineKey): SendLineHandle {
  const name = lineName(key);
  let held = lines.get(name);
  if (held === undefined || held.line.stopped()) {
    held = { line: createSendLine(key), refs: 0 };
    lines.set(name, held);
  }
  const entry = held;
  entry.refs += 1;
  let released = false;
  return {
    line: entry.line,
    release() {
      if (released) return;
      released = true;
      entry.refs -= 1;
      if (entry.refs > 0) return;
      entry.line.stop();
      if (lines.get(name) === entry) lines.delete(name);
    },
  };
}

/**
 * 로그인한 셸이 세션의 보내기 줄을 쥔다(#6804): 채널 화면이 내려가도(설정 · 다른 화면) 줄은 산다. 소켓의 붙음 · 끊김을 줄에 알린다 -
 * 「끊김 → 붙음」에 기다리던 글을 곧바로 보낸다(코어 `socketChanged`). `enabled`가 거짓이면(스트레스 도구) 잡지 않는다.
 */
export function useSessionSendLine(input: {
  readonly workspaceId: string;
  readonly memberId: string;
  readonly connected: boolean;
  readonly enabled?: boolean;
}): void {
  const { workspaceId, memberId, connected, enabled = true } = input;
  const [line, setLine] = useState<SendLine | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const handle = acquireSendLine({ workspaceId, memberId, slot: getCurrentSlot() });
    setLine(handle.line);
    return () => {
      setLine(null);
      handle.release();
    };
  }, [workspaceId, memberId, enabled]);
  useEffect(() => {
    line?.socketChanged(connected);
  }, [line, connected]);
}
