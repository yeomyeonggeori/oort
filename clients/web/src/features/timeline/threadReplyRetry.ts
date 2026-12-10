import type { SendBundleMessage } from "@momo/core/features/expressions/sendBundle";
import { judgeSendFailure } from "@momo/core/features/connection/sendVerdict";
import { sendRetryDelayMs } from "@momo/core/features/connection/sendQueue";
import { SEND_QUIET_MS, SEND_SERVER_ERROR_MAX } from "@momo/core/features/connection/thresholds";
import { deviceOnlineNow } from "@/lib/deviceOnline";
import { withSendDeadline } from "./sendLine";

// =============================================================================
// 스레드 답글의 보내기 (#6804, 배선 칸 - 모양은 지금 그대로).
//
// 웹의 스레드 입력창에는 대기 줄이 없다(실패하면 글을 입력창에 남기고 이유 한 줄만 선다). 그래서 두 가지만 한다:
//
//   ① 같은 열쇠: 실패한 뒤 글을 고치지 않고 다시 누르면 실패한 그 열쇠로 나간다(`retryPlan`). 서버가 받고 답만 잃었던 답글이 두 번 서지 않는다.
//      글 · 표현 · 첨부 · 링크 미리보기 끄기 중 하나라도 바뀌면 새 글이라 새 열쇠다.
//   ② 조용한 기간: 입력창이 붙들고 있는 동안(처음 보낸 때부터 10초, `SEND_QUIET_MS`) 다시 보내도 되는 실패는 스스로 다시 보낸다(`sendQuietly`).
//      다시 보낼지 · 간격 · 5xx 세 번은 채널의 보내기 줄과 같은 코어 판정이다(`judgeSendFailure` · `sendRetryDelayMs`). 10초 안에 끝나지 않으면
//      지금처럼 이유 한 줄로 끝난다.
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

export interface QuietRetryDeps {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly random: () => number;
  readonly deviceOnline: () => boolean | null;
}

const realDeps: QuietRetryDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: () => Math.random(),
  deviceOnline: deviceOnlineNow,
};

/**
 * 요청 하나(같은 열쇠)를 조용한 기간 동안 다시 보낸다. 마감은 지금 보내기 요청의 것 그대로다. 다시 보내지 않을 실패이거나 다음 시도가
 * 조용한 기간 밖이면 마지막 실패를 던진다.
 */
export async function sendQuietly<T>(attempt: () => Promise<T>, deps: QuietRetryDeps = realDeps): Promise<T> {
  const startedAt = deps.now();
  let attempts = 0;
  let serverErrors = 0;
  for (;;) {
    attempts += 1;
    try {
      return await withSendDeadline(attempt());
    } catch (error: unknown) {
      const verdict = judgeSendFailure(error, deps.deviceOnline());
      let waitMs: number;
      if (verdict.action === "retry") waitMs = sendRetryDelayMs(attempts, deps.random());
      else if (verdict.action === "retryAfter") waitMs = Math.max(verdict.waitMs, sendRetryDelayMs(attempts, deps.random()));
      else if (verdict.action === "retryLimited") {
        serverErrors += 1;
        if (serverErrors >= SEND_SERVER_ERROR_MAX) throw error;
        waitMs = sendRetryDelayMs(attempts, deps.random());
      } else throw error;
      if (deps.now() + waitMs - startedAt >= SEND_QUIET_MS) throw error;
      await deps.sleep(waitMs);
    }
  }
}
