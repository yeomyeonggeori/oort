import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { hiddenVerdict, type HiddenBook, type HiddenVerdict } from "@momo/core/features/moderation/hidden";
import type { HiddenRun } from "@momo/core/features/moderation/hiddenRuns";
import type { ReportRequest } from "./ReportCard";

// =============================================================================
// 가린 글을 읽는 문 (ADR-0241 D5). 값은 셸의 `HiddenProvider`가 하나 세우고, 글이 실려 오는 자리는 모두 여기서 읽는다.
//
// 공급자가 없는 곳(부품 시험 · 갤러리 · 로그인 전)의 기본값은 「가릴 것이 없다」이다. 앱 안에서는 셸이 반드시 세운다: 답을 기다리는 동안
// 글이 비치지 않는지는 셸을 통째로 그리는 시험이 본다.
// =============================================================================

export interface HiddenReports {
  /** 가리기의 재료. 기기에 둔 목록이 없는 채로 앱을 켜면 답이 올 때까지(길어도 1초) `null`이고, 그동안 글을 그리지 않는다. */
  book: HiddenBook | null;
  /** 이 서버에 신고가 있다. 옛 서버(404)와 아직 모르는 동안은 거짓이다. */
  canReport: boolean;
  /** 방금 신고한 글. 서버의 목록을 다시 읽기 전에 바로 가린다. */
  hide(messageId: string): void;
  /** 이 글의 신고 창을 연다. */
  report(request: ReportRequest): void;
}

export const NOTHING_HIDDEN: HiddenBook = { reported: new Set() };

export const HiddenContext = createContext<HiddenReports>({
  book: NOTHING_HIDDEN,
  canReport: false,
  hide() {},
  report() {},
});

export const useHidden = (): HiddenReports => useContext(HiddenContext);

/** 글의 번호로 묻는 문. 목록이 바뀌기 전에는 같은 함수다(목록을 다시 접지 않는다). */
export function useHiddenVerdict(): (messageId: string | null | undefined) => HiddenVerdict {
  const { book } = useHidden();
  return useCallback((messageId) => hiddenVerdict(book, { messageId }), [book]);
}

/** 펼친 가린 글. 기기에 적지 않는다: 방을 다시 열면 가려져 있다. */
export interface Reveal {
  isOpen(messageId: string): boolean;
  /** 방금 펼쳤다: 글이 무늬에서 걷힌다. 목록이 줄을 다시 세울 때마다 되풀이하지 않게 잠깐만 참이다. */
  isFresh(messageId: string): boolean;
  set(messageIds: readonly string[], open: boolean): void;
}

const FRESH_MS = 320;

/** 겹치지 않고 하나씩 서는 자리(받은함의 앞뒤 글 · 바로 시키기)에서 가린 글 하나의 묶음. */
export function soleRun({ id, seq }: { id: string; seq: number }, reveal: Reveal): HiddenRun {
  return { mark: "reported", ids: [id], seqs: [seq], open: reveal.isOpen(id), last: true };
}

/** 방(대화 · 스레드) 하나의 펼친 글. 가상 목록이 줄을 내렸다 다시 올려도 펼친 채이도록 목록 위에 둔다. */
export function useReveal(room: string | null): Reveal {
  const [state, setState] = useState<{ room: string | null; ids: readonly string[]; last?: { ids: readonly string[]; atMs: number } }>({ room, ids: [] });
  // 방을 옮기는 그 그림에서 비운다. 남겨 두면 그 방으로 돌아왔을 때 펼쳐진 채다.
  if (state.room !== room) setState({ room, ids: [] });
  return useMemo(
    () => ({
      isOpen: (id) => state.room === room && state.ids.includes(id),
      isFresh: (id) => state.last?.ids.includes(id) === true && performance.now() - state.last.atMs < FRESH_MS,
      set: (ids, open) =>
        setState((now) => ({
          room,
          ids: [...now.ids.filter((id) => !ids.includes(id)), ...(open ? ids : [])],
          last: open ? { ids, atMs: performance.now() } : undefined,
        })),
    }),
    [state, room]
  );
}
