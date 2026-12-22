import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { fetchMessages, openDirectMessage, type Channel, type RosterMember } from "@momo/core/lib/api";
import { openDmErrorMessage, upsertChannel } from "@momo/core/features/directory/model";
import { unreadFor } from "@momo/core/features/workspace/directory";
import { useSession } from "@/app/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { getCurrentSlot } from "@/lib/session";
import { acquireSendLine } from "@/features/timeline/sendLine";
import { useReadStates } from "@/features/workspace/useWorkspace";

// =============================================================================
// 바로 시키기의 보내기 (#8125).
//
// 새 길은 없다: 메인 에이전트와의 1:1을 열고(있으면 그 대화) 보통 메시지를 세션의 보내기 줄에 세운다. 그래서 다시 보내기 ·
// 오프라인 · 같은 열쇠의 멱등성이 대화와 같고, 칸을 닫아도 줄은 셸이 쥐고 있어 글이 사라지지 않는다.
//
// 이 훅은 칸이 아니라 늘 떠 있는 팔레트가 쥔다. 대화를 여는 요청이 날아가는 사이 칸이 닫혀도 글은 그대로 나간다.
// =============================================================================

export interface AskSession {
  readonly agent: RosterMember;
  /** 1:1 대화. 여는 중이면 `null`. */
  readonly channelId: string | null;
  /** 이 칸이 보여 줄 첫 글의 바로 앞. 그 앞의 옛 대화는 여기 서지 않는다. */
  readonly floorSeq: number;
  /** 시키기 전에 이 대화에 안 읽은 글이 있었다. 그러면 칸이 읽음을 앞으로 옮기지 않는다: 여기 보이지 않는 글이다. */
  readonly hadUnread: boolean;
  /** 이 칸에서 시킨 말, 차례대로. */
  readonly asks: readonly string[];
  /** 그 말들의 보내기 열쇠. 이 대화에 남아 있던 옛 못 보낸 글과 가른다. */
  readonly sendIds: readonly string[];
}

export interface QuickAsk {
  readonly session: AskSession | null;
  /** 대화를 열지 못했다. 쓴 말은 입력칸으로 돌아간다. */
  readonly error: string | null;
  /** 보낸다. 대화를 열지 못하면 거짓이다. */
  ask: (agent: RosterMember, text: string) => Promise<boolean>;
  /** 칸이 지금까지 본 가장 새 글. 다음 글의 메아리를 옛 같은 말과 가른다. */
  noteNewest: (seq: number) => void;
  /** 처음으로. 보낸 글과 답은 대화에 남는다. */
  reset: () => void;
}

export function useQuickAsk(): QuickAsk {
  const { workspaceId, session } = useSession();
  const memberId = session.member.id;
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const reads = useReadStates(workspaceId);
  const readsRef = useRef(reads.byChannel);
  readsRef.current = reads.byChannel;
  const [current, setCurrent] = useState<AskSession | null>(null);
  const currentRef = useRef<AskSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const newestRef = useRef(0);
  const visitRef = useRef(0);

  const put = useCallback((next: AskSession | null) => {
    currentRef.current = next;
    setCurrent(next);
  }, []);

  const post = useCallback(
    (clientMsgId: string, channelId: string, body: string, sinceSeq: number) => {
      const handle = acquireSendLine({ workspaceId, memberId, slot: getCurrentSlot() });
      void handle.line
        .send([
          {
            clientMsgId,
            channelId,
            authorMemberId: memberId,
            body,
            createdAtMs: Date.now(),
            sinceSeq,
            status: "sending",
          },
        ])
        .finally(() => handle.release());
    },
    [workspaceId, memberId]
  );

  const ask = useCallback(
    async (agent: RosterMember, text: string): Promise<boolean> => {
      const body = text.trim();
      const open = currentRef.current;
      if (body === "") return false;
      setError(null);
      const sendId = crypto.randomUUID();
      if (open !== null) {
        // 대화를 여는 중에는 두 번째 글을 받지 않는다. 부르는 쪽이 글을 그대로 둔다.
        if (open.channelId === null) return false;
        put({ ...open, asks: [...open.asks, body], sendIds: [...open.sendIds, sendId] });
        post(sendId, open.channelId, body, newestRef.current);
        return true;
      }
      const visit = ++visitRef.current;
      const first: AskSession = { agent, channelId: null, floorSeq: 0, hadUnread: false, asks: [body], sendIds: [sendId] };
      put(first);
      try {
        const { channel } = await openDirectMessage(workspaceId, agent.id);
        client.setQueryData<Channel[]>(["channels", workspaceId], (known) =>
          known ? upsertChannel(known, channel) : known
        );
        void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
        const read = unreadFor(readsRef.current, channel.id);
        const newest = await fetchMessages(workspaceId, channel.id, { limit: 1 }).then(
          (page) => page.messages.reduce((top, message) => Math.max(top, message.seq), 0),
          () => 0
        );
        const floorSeq = Math.max(newest, read?.latestSeq ?? 0);
        post(sendId, channel.id, body, floorSeq);
        if (visit === visitRef.current) {
          newestRef.current = floorSeq;
          // 읽음 기록이 없거나 방금 읽은 글보다 뒤처졌으면 모르는 것이다: 안 읽은 글이 있었다고 본다.
          const hadUnread = (read?.unreadCount ?? 0) > 0 || newest > (read?.latestSeq ?? 0);
          put({ ...first, channelId: channel.id, floorSeq, hadUnread });
        }
        return true;
      } catch (failure) {
        if (visit === visitRef.current) {
          put(null);
          setError(openDmErrorMessage(formatMessage, failure, agent.displayName));
        }
        return false;
      }
    },
    [client, formatMessage, post, put, workspaceId]
  );

  const noteNewest = useCallback((seq: number) => {
    newestRef.current = Math.max(newestRef.current, seq);
  }, []);

  const reset = useCallback(() => {
    visitRef.current += 1;
    put(null);
    setError(null);
  }, [put]);

  return { session: current, error, ask, noteNewest, reset };
}
