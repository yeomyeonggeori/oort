import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { MemberBlock } from "@momo/core/features/moderation/blocks";
import { hiddenSubjectOf, hiddenVerdict, type HiddenBook, type HiddenRequesters, type HiddenSubject, type HiddenVerdict } from "@momo/core/features/moderation/hidden";
import type { HiddenRun } from "@momo/core/features/moderation/hiddenRuns";
import type { OriginRefMessageShape } from "@momo/core/features/timeline/originRef";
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
  /** 이 글의 신고 창(또는 쓴 사람의 차단 확인)을 연다. */
  report(request: ReportRequest): void;
  /** 이 서버에 차단이 있다. 옛 서버(404)와 아직 모르는 동안은 거짓이다. */
  canBlock: boolean;
  /** 내가 차단한 사람, 새것부터. */
  blocks: readonly MemberBlock[];
  /** 서버가 답한 뒤에 부른다. 목록을 다시 읽기 전에 바로 가리거나 연다. */
  setBlock(memberId: string, block: MemberBlock | null): void;
  /** 「○○ 님 요청」 글을 부탁한 사람. 차단한 사람이 있을 때만 묻는다. */
  requesters: HiddenRequesters;
  askRequester(messageId: string): void;
}

export const NOTHING_HIDDEN: HiddenBook = { reported: new Set() };
export const NO_REQUESTERS: HiddenRequesters = new Map();

export const NO_HIDING: HiddenReports = {
  book: NOTHING_HIDDEN,
  canReport: false,
  hide() {},
  report() {},
  canBlock: false,
  blocks: [],
  setBlock() {},
  requesters: NO_REQUESTERS,
  askRequester() {},
};

export const HiddenContext = createContext<HiddenReports>(NO_HIDING);

export const useHidden = (): HiddenReports => useContext(HiddenContext);

/** 자리가 글에 대해 아는 것. 글 · 인용 · 고정 · 검색의 답을 그대로 넣어도 되고, 실행처럼 시킨 사람만 알면 그것만 넣는다. */
export interface Said extends Pick<HiddenSubject, "authorMemberId" | "requesterMemberId">, Pick<OriginRefMessageShape, "state" | "refs" | "resolvedRefs"> {
  type?: string;
}

export type HiddenVerdictOf = (messageId: string | null | undefined, said?: Said) => HiddenVerdict;

/** 가릴지 묻는 문. 목록이 바뀌기 전에는 같은 함수다(목록을 다시 접지 않는다). 부탁한 사람을 모르는 글이면 물어 두고 「모름」으로 답한다. */
export function useHiddenVerdict(): HiddenVerdictOf {
  const { book, requesters, askRequester } = useHidden();
  return useCallback(
    (messageId, said) => {
      const { authorMemberId } = said ?? {};
      if (!authorMemberId || !messageId || !book?.blocked?.size) return hiddenVerdict(book, { messageId, authorMemberId, requesterMemberId: said?.requesterMemberId });
      const found = hiddenSubjectOf({ ...said, id: messageId, authorMemberId }, requesters);
      const subject = said?.requesterMemberId ? { ...found, requesterMemberId: said.requesterMemberId } : found;
      const verdict = hiddenVerdict(book, subject);
      if (verdict === "unknown") askRequester(messageId);
      return verdict;
    },
    [book, requesters, askRequester]
  );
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
export function soleRun({ id, seq }: { id: string; seq: number }, reveal: Reveal, mark: HiddenRun["mark"] = "reported"): HiddenRun {
  return { mark, ids: [id], seqs: [seq], open: reveal.isOpen(id), last: true };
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
