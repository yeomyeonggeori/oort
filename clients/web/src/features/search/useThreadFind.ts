import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { uuidEq, type Message } from "@momo/core/lib/api";
import type { SearchPhase } from "@momo/core/features/search/searchModel";
import { useHiddenVerdict } from "@/features/moderation/hiddenContext";
import { findPosition, findThreadMatches } from "./conversationFindModel";
import type { FindController } from "./findController";

// =============================================================================
// 스레드 안에서 찾기 (#6676).
//
// 서버 검색에는 스레드로 좁히는 길이 없다. 그래서 이 스레드의 루트와 답글만 이 자리에서 찾는다(읽을 수 있는가는 답글을 준
// 서버가 이미 판정했다). 답글이 여러 쪽이면 여는 순간 나머지를 마저 읽게 하고(`onOpen`), 다 올 때까지는 찾는 중이다: 덜 온
// 채로 「결과 없음」이나 틀린 총수를 말하지 않는다.
// =============================================================================

export function useThreadFind({
  root,
  replies,
  loading,
  partial,
  failed,
  onOpen,
  onRetry,
  onJump,
  onClosed,
}: {
  root: Message;
  replies: readonly Message[];
  /** 답글을 읽는 중이고 아직 전부가 아니다. */
  loading: boolean;
  /** 상한까지 읽었는데 답글이 더 남았다. */
  partial: boolean;
  failed: boolean;
  onOpen: () => void;
  onRetry: () => void;
  onJump: (messageId: string) => void;
  onClosed: () => void;
}): FindController {
  const [openFor, setOpenFor] = useState<string | null>(null);
  const isOpen = openFor === root.id;
  const [focusNonce, setFocusNonce] = useState(0);
  const [raw, setRaw] = useState("");
  // 번호가 아니라 글을 기억한다: 찾는 동안 새 답글이 오면 번호는 밀리지만 서 있던 글은 그대로다.
  const [pickedId, setPickedId] = useState<string | null>(null);

  useEffect(() => {
    setOpenFor(null);
    setRaw("");
    setPickedId(null);
  }, [root.id]);

  const query = raw.trim();
  // 가린 글은 찾지 않는다(ADR-0241 D5): 찾은 줄에 서는 것만으로 그 말이 들어 있다는 것이 비친다.
  const verdictOf = useHiddenVerdict();
  const matches = useMemo(
    () => (isOpen && query !== "" ? findThreadMatches([root, ...replies].filter((message) => verdictOf(message.id, message) === null), query) : []),
    [isOpen, query, root, replies, verdictOf]
  );

  const phase: SearchPhase =
    !isOpen || query === ""
      ? "idle"
      : loading
        ? "searching"
        : failed
          ? "error"
          : matches.length === 0
            ? "empty"
            : "results";
  const ready = phase === "results";
  const index = Math.max(
    0,
    matches.findIndex((message) => pickedId !== null && uuidEq(message.id, pickedId))
  );
  const activeId = ready ? matches[index].id : null;

  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  useEffect(() => {
    if (activeId === null) return;
    setPickedId(activeId);
    onJumpRef.current(activeId);
  }, [activeId]);

  const open = useCallback(() => {
    setOpenFor(root.id);
    setFocusNonce((nonce) => nonce + 1);
    onOpen();
  }, [root.id, onOpen]);

  const canOlder = ready && index + 1 < matches.length;
  const canNewer = ready && index > 0;

  return {
    isOpen,
    open,
    close: () => {
      setOpenFor(null);
      setRaw("");
      setPickedId(null);
      onClosed();
    },
    focusNonce,
    query: raw,
    setQuery: (next) => {
      setRaw(next);
      setPickedId(null);
    },
    phase,
    position: ready ? findPosition(index, matches.length, partial, null) : null,
    highlight: useMemo(
      () => (ready ? { query, activeMessageId: activeId } : null),
      [ready, query, activeId]
    ),
    canOlder,
    canNewer,
    older: () => {
      if (canOlder) setPickedId(matches[index + 1].id);
    },
    newer: () => {
      if (canNewer) setPickedId(matches[index - 1].id);
    },
    moving: false,
    trouble: phase === "error" ? "error" : null,
    retry: onRetry,
  };
}
