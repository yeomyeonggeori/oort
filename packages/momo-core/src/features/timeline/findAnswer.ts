import { fetchMessages, uuidEq, type Message } from "../../lib/api";

export interface FoundAnswer {
  message: Message;
  /** 답글이면 그 스레드의 뿌리예요. 채널에 선 글이면 `null` 이에요. */
  root: Message | null;
}

/** 이만큼만 거슬러 올라가요. 없는 글을 찾아 기록 전체를 걷지 않아요. */
const PAGES = 8;
const PAGE_LIMIT = 200;

/**
 * 글의 id 하나로 그 글이 서 있는 자리를 찾아요 (#8126). 업무 줄의 「답 보기」는 답의 id만 알아요. 채널에서 부른 일의 답은 스레드 답글이라 채널 목록에는
 * 없고, 글 하나를 읽는 서버 길도 없어요. 채널 기록은 답글도 `rootId` 와 함께 돌려주므로 거기서 답과 뿌리를 함께 찾아요. 뿌리는 답보다 늘 앞의 글이에요.
 *
 * 답이나 뿌리를 범위 안에서 찾지 못하면 `null` 이에요. 읽기 실패는 던져요.
 */
export async function findAnswer(workspaceId: string, channelId: string, messageId: string): Promise<FoundAnswer | null> {
  let message: Message | undefined;
  let before: number | undefined;
  for (let page = 0; page < PAGES; page += 1) {
    const { messages, nextBefore } = await fetchMessages(workspaceId, channelId, {
      limit: PAGE_LIMIT,
      ...(before === undefined ? {} : { before }),
    });
    message ??= messages.find((each) => uuidEq(each.id, messageId));
    if (message !== undefined) {
      const { rootId } = message;
      if (rootId === undefined) return { message, root: null };
      const root = messages.find((each) => uuidEq(each.id, rootId));
      if (root !== undefined) return { message, root };
    }
    if (messages.length === 0 || nextBefore === undefined || nextBefore === before) return null;
    before = nextBefore;
  }
  return null;
}
