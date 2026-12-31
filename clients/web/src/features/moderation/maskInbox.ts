import { useCallback, useMemo } from "react";
import type { MailboxEntry } from "@momo/core/features/inbox/mailbox";
import type { ServerInboxSignalItem } from "@momo/core/features/inbox/signalInbox";
import type { useMailbox } from "@/features/inbox/useMailbox";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useHiddenVerdict } from "./hiddenContext";

// 받은함의 줄에서 가린 글의 이름 · 얼굴 · 글 · 부탁한 사람을 비운다 (ADR-0241 D5). 줄의 자리 · 때 · 안 읽음은 그대로다.
//
// 그리는 자리마다 묻지 않고 줄을 만드는 곳에서 비운다: 줄 하나가 보이는 글 · 낭독 이름 · 오른쪽 패널 · 알림 띠로 네 번 쓰인다.

type Mailbox = ReturnType<typeof useMailbox>;

export function useMaskEntry(): (entry: MailboxEntry) => MailboxEntry {
  const verdictOf = useHiddenVerdict();
  const text = useFormatMessage()("moderation.hidden.text");
  return useCallback(
    (entry) => {
      // 처리할 일(승인 · 업무)은 차단해도 그대로다(D6). 신고한 카드의 줄만 비운다.
      const said = entry.kind === "task" ? undefined : { authorMemberId: entry.actorMemberId, refs: entry.refs };
      if (verdictOf(entry.saidInMessageId ?? entry.messageId, said) === null) return entry;
      const { actorMemberId: _face, requester: _asked, ...rest } = entry;
      return {
        ...rest,
        actor: text,
        actorIsAgent: false,
        // 줄은 언제나 세 줄이다: 빈 글이면 높이가 줄어 아래 줄이 올라온다.
        preview: "\u00a0",
        hidden: true,
        ...(rest.task && { task: { ...rest.task, detail: undefined, note: undefined, managedBy: undefined } }),
      };
    },
    [verdictOf, text]
  );
}

export function useMaskedMailbox(mailbox: Mailbox): Mailbox {
  const mask = useMaskEntry();
  const verdictOf = useHiddenVerdict();
  const { entries, mentionRenotify, signalItems } = mailbox;
  const masked = useMemo(() => entries.map(mask), [entries, mask]);
  const renotify = useMemo(
    () => mentionRenotify && { ...mentionRenotify, entry: mask(mentionRenotify.entry) },
    [mentionRenotify, mask]
  );
  const signals = useMemo(
    () => signalItems?.map((item: ServerInboxSignalItem) => (verdictOf(item.messageId) === null ? item : { ...item, summary: "" })),
    [signalItems, verdictOf]
  );
  return { ...mailbox, entries: masked, mentionRenotify: renotify, signalItems: signals };
}
