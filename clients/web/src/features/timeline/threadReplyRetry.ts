import type { Message } from "@momo/core/lib/api";
import type { SendBundleMessage } from "@momo/core/features/expressions/sendBundle";
import { SEND_QUIET_MS } from "@momo/core/features/connection/thresholds";
import type { SendLine } from "./sendLine";

// =============================================================================
// 스레드 답글의 보내기 (#6804 → #6897, 배선 칸 - 모양은 지금 그대로).
//
// 답글은 대화의 글과 **같은 보내기 줄**(`sendLine.ts` → 코어 실행기)을 탄다: 같은 열쇠로 다시 보냄 · 한 대화 한 줄의 차례 · 5분 한도 · 마감 있는
// 요청 · 다시 보낼지와 간격은 모두 코어 판정이다. 입력창이 내려가도(패널을 닫거나 다른 스레드로 옮겨도) 줄은 이어서 보낸다.
//
// 웹의 스레드 패널에는 아직 대기 줄이 없다(실패하면 글을 입력창에 남기고 이유 한 줄만 선다 - 대기 · 실패 줄의 모양은 다음 조각). 그래서 입력창은
// 줄을 지켜보기만 한다(`watchThreadReply`):
//
//   ① 같은 열쇠: 실패한 뒤 글을 고치지 않고 다시 누르면 실패한 그 열쇠로 나간다(`retryPlan`). 서버가 받고 답만 잃었던 답글이 두 번 서지 않는다.
//      글 · 표현 · 첨부 · 링크 미리보기 끄기 중 하나라도 바뀌면 새 글이라 새 열쇠다.
//   ② 조용한 기간: 처음 보낸 때부터 10초(`SEND_QUIET_MS`) 안에 확정도 실패도 아니면 입력창은 지금처럼 이유 한 줄로 끝내고 풀린다. 줄은 그 뒤에도
//      5분 안에서 같은 열쇠로 이어 보낸다(다시 눌러도 같은 열쇠라 두 번 서지 않는다).
//   ③ 입력창이 내려간 뒤: 이 스레드의 저장소(답글 초안 · 첨부 트레이)만 정리하고, 입력창의 상태(글 · 오류 · 보내는 중)는 만지지 않는다(`detach`).
// =============================================================================

/** 실패로 끝난 답글의 남은 통과, 그때의 선택. */
export interface FailedThreadReply {
  /** 어느 대화 · 어느 스레드의 답글이었나. 다른 스레드의 같은 글은 새 글이다. */
  readonly channelId: string;
  readonly rootId: string;
  readonly messages: readonly SendBundleMessage[];
  readonly attachmentIds: readonly string[];
  readonly suppressUnfurl: boolean;
}

/**
 * 새로 짠 답글(`planned`)이 실패한 답글과 같은 글인가. 같으면 실패한 열쇠들을 돌려주고(같은 차례 · 같은 본문), 다르면 짠 그대로다.
 */
export function retryPlan(
  planned: readonly SendBundleMessage[],
  failed: FailedThreadReply | null,
  where: { readonly channelId: string; readonly rootId: string },
  attachmentIds: readonly string[],
  suppressUnfurl: boolean
): readonly SendBundleMessage[] {
  if (failed === null) return planned;
  const same =
    failed.channelId === where.channelId &&
    failed.rootId === where.rootId &&
    failed.suppressUnfurl === suppressUnfurl &&
    failed.attachmentIds.length === attachmentIds.length &&
    failed.attachmentIds.every((id, index) => id === attachmentIds[index]) &&
    failed.messages.length === planned.length &&
    failed.messages.every((message, index) => message.body === planned[index]?.body && message.role === planned[index]?.role);
  return same ? failed.messages : planned;
}

/** 지켜보는 답글의 끝. `index`는 확정되지 않은 첫 통의 차례(묶음이면 0 또는 1)이고 `cause`는 그 통의 마지막 오류다(없으면 `undefined`). */
export type ThreadReplyEnd =
  | { readonly type: "sent" }
  | { readonly type: "failed"; readonly index: number; readonly cause: unknown }
  /** 조용한 기간이 끝났다. 줄은 이어서 보낸다. */
  | { readonly type: "quiet"; readonly index: number; readonly cause: unknown };

export interface ThreadReplyWatch {
  /** 입력창이 내려갔다: 그 뒤로는 `view`를 부르지 않는다(저장소 정리 `store`는 끝까지 간다). */
  detach(): void;
}

export interface ThreadReplyHandlers {
  /** 입력창이 붙어 있을 때만 부른다. 한 통이 확정될 때마다(`last`는 마지막 통) · 끝날 때 한 번. */
  readonly view: {
    readonly confirmed: (index: number, message: Message, last: boolean) => void;
    readonly ended: (end: ThreadReplyEnd) => void;
  };
  /**
   * 입력창이 내려가도 부른다(이 스레드의 저장소 정리). 한 통이 확정될 때마다. `held`는 입력창이 아직 붙어 있는데 그쪽의 끝(조용한 기간 · 실패)이
   * 이미 났다는 뜻이다: 입력창이 글을 쥐고 있으니 저장소를 비우지 않는다(다시 누르면 같은 열쇠라 서버가 같은 글을 돌려준다).
   */
  readonly store: (index: number, message: Message, last: boolean, held: boolean) => void;
}

export interface ThreadReplyWatchOptions {
  readonly quietMs?: number;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/**
 * 줄에 올린 답글(`ids`, 보낸 차례)을 끝날 때까지 지켜본다. 모든 통이 확정되면 `sent`, 한 통이라도 실패로 남거나(거절 포함) 확정 없이 줄에서
 * 사라지면 `failed`, 조용한 기간 안에 끝나지 않으면 `quiet`. 끝나면 줄 구독을 거둔다. 조용한 기간이 끝난 뒤의 확정도 `store`로 받는다.
 */
export function watchThreadReply(
  line: SendLine,
  ids: readonly string[],
  handlers: ThreadReplyHandlers,
  options: ThreadReplyWatchOptions = {}
): ThreadReplyWatch {
  const quietMs = options.quietMs ?? SEND_QUIET_MS;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const confirmed = new Set<number>();
  let attached = true;
  /** 입력창 쪽의 끝이 났다(그 뒤로 `view`를 부르지 않는다). */
  let viewDone = false;
  let finished = false;
  let timer: unknown = null;

  const firstOpen = (): number => ids.findIndex((_, index) => !confirmed.has(index));
  const endView = (end: ThreadReplyEnd): void => {
    if (viewDone) return;
    viewDone = true;
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (attached) handlers.view.ended(end);
  };
  const finish = (): void => {
    finished = true;
    unsubscribe();
  };

  const check = (): void => {
    if (finished) return;
    for (const [index, id] of ids.entries()) {
      if (confirmed.has(index)) continue;
      const state = line.stateOf(id);
      if (state === "active") return;
      // 실패로 남았거나(거절 포함) 확정 없이 줄에서 사라졌다: 뒤 통은 나가지 않는다(묶음은 함께 실패한다).
      endView({ type: "failed", index, cause: line.lastError(id) });
      finish();
      return;
    }
    endView({ type: "sent" });
    finish();
  };

  const unsubscribe = line.subscribe((event) => {
    if (finished) return;
    if (event.type === "confirmed") {
      const index = event.row === null ? -1 : ids.indexOf(event.row.clientMsgId);
      if (index >= 0 && !confirmed.has(index)) {
        confirmed.add(index);
        const last = confirmed.size === ids.length;
        handlers.store(index, event.message, last, attached && viewDone);
        if (attached && !viewDone) handlers.view.confirmed(index, event.message, last);
      }
    }
    check();
  });
  timer = setTimer(() => {
    timer = null;
    if (finished || viewDone) return;
    const index = Math.max(0, firstOpen());
    endView({ type: "quiet", index, cause: line.lastError(ids[index] ?? "") });
  }, quietMs);
  check();

  return {
    detach() {
      attached = false;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}
