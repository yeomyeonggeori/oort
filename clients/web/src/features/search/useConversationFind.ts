import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { uuidEq, type Message } from "@momo/core/lib/api";
import {
  isChannelScopeRefusal,
  isSearchable,
  type SearchChannelContext,
} from "@momo/core/features/search/searchModel";
import type { UseTimelineResult } from "@/features/timeline/useTimeline";
import { FIND_PAGE_LIMIT, findPosition } from "./conversationFindModel";
import type { FindController } from "./findController";
import { useMessageSearch } from "./useMessageSearch";

// =============================================================================
// 대화 안에서 찾기 (#6676, QA 시안 12-09 Q3 ①).
//
// 찾는 일은 검색 표면과 같은 배선(`useMessageSearch`)이 한다: 이 대화로 좁힌 서버 검색, 멈춘 뒤에만, 두 글자부터. 읽을 수
// 있는가는 서버가 판정하고 여기서는 그 답만 그린다. 이 훅이 더하는 것은 **결과 하나에 서는 일**이다: 목록에 있으면 바로
// 옮기고, 아직 안 불러온 옛 글이면 거슬러 불러온 뒤 그 줄이 그려진 커밋에서 옮긴다.
// =============================================================================

/** 옛 글까지 거슬러 읽는 묶음 수(한 묶음 = 200줄 × 20쪽). 넘으면 멈추고, 다시 시도가 그 자리에서 이어 읽는다. */
const SEEK_ROUNDS = 3;

type Seek = "idle" | "seeking" | "failed" | "notInList";

export function useConversationFind({
  channelId,
  isDirect,
  messages,
  loadUntilMessage,
  bringIntoView,
  onClosed,
}: {
  /** `null`이면 찾을 대화가 없다. */
  channelId: string | null;
  isDirect: boolean;
  messages: readonly Message[];
  loadUntilMessage: UseTimelineResult["loadUntilMessage"];
  /** 목록을 이 글로 옮긴다. 목록에 서지 않는 글이면 `false`. */
  bringIntoView: (messageId: string) => boolean;
  onClosed: () => void;
}): FindController {
  const [openFor, setOpenFor] = useState<string | null>(null);
  const isOpen = channelId !== null && openFor === channelId;
  const [focusNonce, setFocusNonce] = useState(0);

  const context = useMemo<SearchChannelContext | null>(
    () => (channelId === null ? null : { channelId, label: null, isDirect, peer: null }),
    [channelId, isDirect]
  );
  const search = useMessageSearch("", context, "channel", isOpen);
  const { raw, setRaw, query, hasMore, isLoadingMore, loadMore } = search;
  // 가린 글은 찾지 않는다(ADR-0241 D5): 찾은 줄에 서는 것만으로 그 말이 들어 있다는 것이 비친다.
  const hits = useMemo(() => search.hits.filter((hit) => !hit.hidden), [search.hits]);
  const unseen = search.hits.length - hits.length;

  // 대화를 옮기면 찾기는 그 대화의 것이 아니다.
  useEffect(() => {
    setOpenFor(null);
    setRaw("");
  }, [channelId, setRaw]);

  const phase = !isOpen
    ? "idle"
    : search.settling
      ? isSearchable(raw)
        ? "searching"
        : "tooShort"
      : search.phase === "results" && hits.length === 0
        ? "empty"
        : search.phase;
  const ready = phase === "results";

  // 고른 번호는 질의에 딸린다: 질의가 바뀌면 다시 가장 최근 결과다.
  const [picked, setPicked] = useState({ query: "", index: 0 });
  const index = picked.query === query ? Math.min(picked.index, hits.length - 1) : 0;
  const active = ready ? (hits[index] ?? null) : null;

  // 불러온 끝에서 누른 ↑ 는 다음 쪽이 오면 이어서 옮긴다.
  const olderWaiting = useRef(false);
  useEffect(() => {
    if (!olderWaiting.current || isLoadingMore) return;
    olderWaiting.current = false;
    if (index + 1 < hits.length) setPicked({ query, index: index + 1 });
  }, [hits.length, isLoadingMore, index, query]);

  const older = () => {
    if (!ready) return;
    if (index + 1 < hits.length) setPicked({ query, index: index + 1 });
    else if (hasMore && !isLoadingMore) {
      olderWaiting.current = true;
      loadMore();
    }
  };
  const newer = () => {
    olderWaiting.current = false;
    if (ready && index > 0) setPicked({ query, index: index - 1 });
  };

  // ---- 고른 결과에 서기 ----------------------------------------------------

  const [seek, setSeek] = useState<Seek>("idle");
  const [seekNonce, setSeekNonce] = useState(0);
  /** 불러왔지만 아직 그려지지 않은 목적지. */
  const [landing, setLanding] = useState<string | null>(null);
  const latest = useRef({ messages, loadUntilMessage, bringIntoView });
  latest.current = { messages, loadUntilMessage, bringIntoView };
  const activeId = active?.messageId ?? null;
  const activeSeq = active?.seq ?? null;
  const loaded = messages.length > 0;

  useEffect(() => {
    setLanding(null);
    setSeek("idle");
    if (activeId === null || !loaded) return;
    if (latest.current.messages.some((message) => uuidEq(message.id, activeId))) {
      if (!latest.current.bringIntoView(activeId)) setSeek("notInList");
      return;
    }
    let cancelled = false;
    setSeek("seeking");
    void (async () => {
      let outcome: string | undefined;
      for (let round = 0; round < SEEK_ROUNDS && !cancelled; round += 1) {
        outcome = await latest.current.loadUntilMessage?.(activeId, activeSeq, {
          pageLimit: FIND_PAGE_LIMIT,
          isCancelled: () => cancelled,
        });
        if (outcome !== "older") break;
      }
      if (cancelled) return;
      if (outcome === "found") setLanding(activeId);
      else setSeek(outcome === "older" || outcome === "failed" ? "failed" : "notInList");
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, activeSeq, loaded, seekNonce]);

  useEffect(() => {
    if (landing === null || !messages.some((message) => uuidEq(message.id, landing))) return;
    setLanding(null);
    setSeek(latest.current.bringIntoView(landing) ? "idle" : "notInList");
  }, [landing, messages]);

  // ---- 열고 닫기 -----------------------------------------------------------

  const open = useCallback(() => {
    if (channelId === null) return;
    setOpenFor(channelId);
    setFocusNonce((nonce) => nonce + 1);
  }, [channelId]);

  const close = () => {
    olderWaiting.current = false;
    setOpenFor(null);
    setRaw("");
    onClosed();
  };

  const trouble =
    phase === "error"
      ? isChannelScopeRefusal(search.error, "channel", context)
        ? "refused"
        : "error"
      : seek === "failed"
        ? "seekFailed"
        : seek === "notInList"
          ? "notInList"
          : null;

  return {
    isOpen,
    open,
    close,
    focusNonce,
    query: raw,
    setQuery: setRaw,
    phase,
    position: ready ? findPosition(index, hits.length, hasMore, search.totalCount === null ? null : search.totalCount - unseen) : null,
    highlight: useMemo(
      () => (ready ? { query, activeMessageId: activeId } : null),
      [ready, query, activeId]
    ),
    canOlder: ready && (index + 1 < hits.length || hasMore),
    canNewer: ready && index > 0,
    older,
    newer,
    moving: isLoadingMore || seek === "seeking",
    trouble,
    retry: () => {
      if (trouble === "seekFailed") setSeekNonce((nonce) => nonce + 1);
      else search.retry();
    },
  };
}
