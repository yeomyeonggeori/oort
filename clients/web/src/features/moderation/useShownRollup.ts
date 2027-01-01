import { useCallback, useContext, useLayoutEffect, useMemo, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { withoutHiddenFaces } from "@momo/core/features/moderation/hiddenFaces";
import type { Message, ThreadRollup } from "@momo/core/lib/api";
import { useHidden, useHiddenVerdict } from "./hiddenContext";

const NO_THREADS: ReadonlyMap<unknown, readonly Message[]> = new Map();

/**
 * 스레드 요약에서 가린 답글을 쓴 사람의 얼굴을 뺀다(ADR-0241 D5). 요약에는 얼굴이 어느 글에서 왔는지가 없어서, 앱이 든 답글로만 안다: 대화가 든
 * 것(`held`, 답글도 채널의 쪽에 함께 실려 온다)과, 열어 본 스레드의 것(`ThreadPanel`의 읽기, `["thread", 공간, 채널, 뿌리]`). 어디에서도 못 찾은
 * 신고한 글은 코어가 때로 가른다. 차단한 사람의 얼굴은 어느 답글에서 왔는지와 상관없이 뺀다. 가릴 것이
 * 하나도 없으면 아무것도 듣지 않는다.
 */
export function useShownRollup(
  held: ReadonlyMap<string, Message>
): (root: Message, rollup: ThreadRollup | null, replies: readonly Message[]) => ThreadRollup | null {
  // 공급자가 없는 자리(부품 시험)에서는 대화가 든 답글만 본다.
  const threads = useContext(QueryClientContext)?.getQueryCache();
  const verdictOf = useHiddenVerdict();
  const book = useHidden().book;
  const reported = book?.reported;
  const blocked = book?.blocked;
  const active = (reported?.size ?? 0) > 0 || (blocked?.size ?? 0) > 0;
  const [read, setRead] = useState(NO_THREADS);
  useLayoutEffect(() => {
    if (!active || !threads) return;
    const collect = () =>
      setRead(
        new Map(
          threads
            .findAll({ queryKey: ["thread"] })
            .map(({ queryKey, state }) => [queryKey[3], (state.data as { messages?: Message[] } | undefined)?.messages ?? []])
        )
      );
    collect();
    return threads.subscribe((event) => {
      if (event.type === "updated" && event.action.type === "success" && event.query.queryKey[0] === "thread") collect();
    });
  }, [active, threads]);
  const unfound = useMemo(() => {
    const seen = new Set([...read.values()].flatMap((messages) => messages.map(({ id }) => id.toLowerCase())));
    return [...(reported ?? [])].filter((id) => !held.has(id) && !seen.has(id));
  }, [reported, held, read]);
  return useCallback(
    (root, rollup, replies) =>
      active && rollup?.participantIds?.length
        ? withoutHiddenFaces(root, rollup, [...replies, ...(read.get(root.id) ?? [])], verdictOf, unfound, blocked)
        : rollup,
    [active, read, verdictOf, unfound, blocked]
  );
}
