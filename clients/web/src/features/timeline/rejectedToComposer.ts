import type { Message } from "@momo/core/lib/api";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { seedComposerText, seedThreadComposerText } from "@/features/chat/draftStore";
import { adoptSentAttachments, surfaceKey } from "@/features/attachments/draftStore";

// =============================================================================
// 거절된 글의 연필 「입력창으로」 (#6852 W-7): 글 · 인용 · 첨부를 그 대화의 입력창으로 돌리고 줄을 지운다.
//
// 입력창에 쓰던 것(글 · 첨부 · 인용)이 있으면 덮지 않는다 — 연필은 그동안 흐리게 막히고(`occupied`), 지우기는 그대로 눌린다. 돌려놓는 일이 다
// 받아들여진 **뒤에만** 줄을 지운다: 하나라도 못 돌려놓으면 글을 잃지 않게 줄이 남는다. 첨부는 이미 서버에 올라가 있고 거절된 글에 묶이지 않아서
// 같은 id 로 다시 실린다(`adoptSentAttachments`). 인용은 그 글이 지금 화면에 있을 때만 다시 건다(없으면 글 · 첨부만).
// =============================================================================

export interface RejectedToComposerDeps {
  readonly workspaceId: string;
  /** 입력창에 쓰던 글 · 첨부 · 인용이 있다. */
  readonly occupied: boolean;
  /** 답하려던 글을 지금 화면의 글에서 찾는다. */
  readonly findQuoted: (messageId: string) => Message | undefined;
  readonly setQuote: (message: Message) => void;
  /** 이 기기에서 줄을 지운다(보내기 줄). */
  readonly discard: (clientMsgId: string) => unknown;
}

/** 돌려놓고 줄을 지웠으면 `true`. 입력창이 차 있거나 돌려놓지 못했으면 아무것도 지우지 않고 `false`. */
export function returnRejectedToComposer(row: PendingMessage, deps: RejectedToComposerDeps): boolean {
  if (deps.occupied) return false;
  if (!adoptSentAttachments(surfaceKey(deps.workspaceId, row.channelId), row.attachments ?? [])) return false;
  if (row.body.trim() !== "" && !seedComposerText(deps.workspaceId, row.channelId, row.body)) return false;
  const quoted = row.replyToId === undefined ? undefined : deps.findQuoted(row.replyToId);
  if (quoted !== undefined) deps.setQuote(quoted);
  deps.discard(row.clientMsgId);
  return true;
}

/**
 * 스레드 패널의 거절된 답글(답하려던 글이 그사이 없어짐, #6910 W-10 ②): 글 · 첨부를 **그 스레드의 입력창**으로 돌리고 줄을 지운다. 규칙은 위와
 * 같다 - 입력창에 쓰던 것이 있으면 덮지 않고, 다 받아들여진 뒤에만 지운다. 첨부 트레이는 스레드의 열쇠(뿌리까지)다.
 */
export function returnRejectedReplyToThreadComposer(
  row: PendingMessage,
  deps: { readonly workspaceId: string; readonly rootId: string; readonly slot: number; readonly occupied: boolean; readonly discard: (clientMsgId: string) => unknown }
): boolean {
  if (deps.occupied) return false;
  if (!adoptSentAttachments(surfaceKey(deps.workspaceId, row.channelId, deps.rootId, deps.slot), row.attachments ?? [])) return false;
  if (row.body.trim() !== "" && !seedThreadComposerText(deps.rootId, row.body).accepted) return false;
  deps.discard(row.clientMsgId);
  return true;
}
