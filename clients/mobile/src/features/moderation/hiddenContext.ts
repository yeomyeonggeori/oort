import {createContext, useCallback, useContext, useMemo, useState} from 'react';
import type {MemberBlock} from '@momo/core/features/moderation/blocks';
import {
  hiddenSubjectOf,
  hiddenVerdict,
  type HiddenBook,
  type HiddenRequesters,
  type HiddenSubject,
  type HiddenVerdict,
} from '@momo/core/features/moderation/hidden';
import type {HiddenRun} from '@momo/core/features/moderation/hiddenRuns';
import type {OriginRefMessageShape} from '@momo/core/features/timeline/originRef';
import {uuidEq} from '@momo/core/lib/api';

// =============================================================================
// 가린 글을 읽는 문 (ADR-0241 D5). 값은 셸의 `HiddenProvider`가 하나 세우고, 글이 실려 오는 자리는 모두 여기서 읽는다.
//
// 공급자가 없는 곳(부품 시험 · 캡처 하네스 · 로그인 전)의 기본값은 「가릴 것이 없다」이다. 앱 안에서는 셸이 반드시 세운다.
// =============================================================================

export interface HiddenReports {
  /** 가리기의 재료. 기기에 둔 목록이 없는 채로 앱을 켜면 답이 올 때까지(길어도 1초) `null`이고, 그동안 글을 그리지 않는다. */
  book: HiddenBook | null;
  /** 이 서버에 신고가 있다. 옛 서버(404)와 아직 모르는 동안은 거짓이다. */
  canReport: boolean;
  /** 방금 신고한 글. 서버의 목록을 다시 읽기 전에 바로 가린다. */
  hide(messageId: string): void;
  /**
   * 신고 · 차단 한 장이 붙잡은 글. 그 줄이 한 장을 들고 있어서, 가린 줄로 바뀌면 한 장도 함께 사라진다. 닫힐 때까지 그 줄만 그대로 두고, 닫으면
   * (`null`) 바로 가린다. 기기에는 붙잡은 동안에도 적는다.
   */
  hold(message: HeldMessage | null): void;
  /** 붙잡혀 아직 가리지 않은 글의 번호(소문자). 가릴 글이 되기 전에는 비어 있다. */
  spared: string | null;
  /** 나. 공급자 밖에서는 비어 있고, 그때는 차단을 내밀지 않는다. */
  me: string;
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

export const NOTHING_HIDDEN: HiddenBook = {reported: new Set()};
export const NO_REQUESTERS: HiddenRequesters = new Map();
export const NO_HIDING: HiddenReports = {
  book: NOTHING_HIDDEN,
  canReport: false,
  hide() {},
  hold() {},
  spared: null,
  me: '',
  canBlock: false,
  blocks: [],
  setBlock() {},
  requesters: NO_REQUESTERS,
  askRequester() {},
};

export const HiddenContext = createContext<HiddenReports>(NO_HIDING);

export const useHidden = (): HiddenReports => useContext(HiddenContext);

/** 자리가 글에 대해 아는 것. 글 · 인용 · 고정 · 검색의 답을 그대로 넣어도 되고, 실행처럼 시킨 사람만 알면 그것만 넣는다. */
export interface Said extends Pick<HiddenSubject, 'authorMemberId' | 'requesterMemberId'>, Pick<OriginRefMessageShape, 'state' | 'refs' | 'resolvedRefs'> {
  type?: string;
}
export type HeldMessage = Said & {id: string};

/** 아는 것을 모두 모아 묻는다. 부탁한 사람을 모르는 글이면 물음(`asking`)으로 답한다. */
export function subjectOf(messageId: string | null | undefined, said: Said | null, requesters: HiddenRequesters): HiddenSubject {
  const {authorMemberId, requesterMemberId} = said ?? {};
  if (!said || !authorMemberId || !messageId) return {messageId, authorMemberId, requesterMemberId};
  const found = hiddenSubjectOf({...said, id: messageId, authorMemberId}, requesters);
  return requesterMemberId ? {...found, requesterMemberId} : found;
}

/** `said`는 그 글에 대해 아는 것이고, 정말 번호뿐인 자리만 `null`을 넣는다. 빠뜨리면 차단한 사람의 글이 샌다. */
export type HiddenVerdictOf = (messageId: string | null | undefined, said: Said | null) => HiddenVerdict;

/** 가릴지 묻는 문. 목록이 바뀌기 전에는 같은 함수다. 부탁한 사람을 모르는 글이면 물어 두고 「모름」으로 답한다. */
export function useHiddenVerdict(): HiddenVerdictOf {
  const {book, spared, requesters, askRequester} = useHidden();
  return useCallback(
    (messageId, said) => {
      if (spared !== null && messageId?.toLowerCase() === spared) return null;
      const verdict = hiddenVerdict(book, subjectOf(messageId, said, requesters));
      if (verdict === 'unknown' && book !== null && messageId) askRequester(messageId);
      return verdict;
    },
    [book, spared, requesters, askRequester],
  );
}

/** 이 사람을 내가 차단했는가. 방에 상관없이 목록 그대로다. */
export const isBlocked = (blocks: readonly MemberBlock[], memberId: string | null | undefined): boolean => blocks.some(block => uuidEq(block.memberId, memberId ?? undefined));

/** 펼친 가린 글. 기기에 적지 않는다: 방을 다시 열면 가려져 있다. */
export interface Reveal {
  isOpen(messageId: string): boolean;
  /** 방금 펼쳤다: 글이 무늬에서 걷힌다. 목록이 줄을 다시 세울 때마다 되풀이하지 않게 잠깐만 참이다. */
  isFresh(messageId: string): boolean;
  /** 방금 다시 가렸다. */
  wasClosed(messageId: string): boolean;
  set(messageIds: readonly string[], open: boolean): void;
}

const FRESH_MS = 320;

/** 겹치지 않고 하나씩 서는 자리(찾은 글 · 바로 시키기)에서 가린 글 하나의 묶음. */
export function soleRun({id, seq}: {id: string; seq: number}, reveal: Reveal, mark: HiddenRun['mark']): HiddenRun {
  return {mark, ids: [id], seqs: [seq], open: reveal.isOpen(id), last: true};
}

/** 늘 가려진 글. 방금 신고해 떠 있는 글의 사본이 쓴다. */
export const SHUT: Reveal = {isOpen: () => false, isFresh: () => false, wasClosed: () => false, set() {}};

/** 방(대화 · 스레드) 하나의 펼친 글. 가상 목록이 줄을 내렸다 다시 올려도 펼친 채이도록 목록 위에 둔다. */
export function useReveal(room: string): Reveal {
  const [state, setState] = useState<{room: string; ids: readonly string[]; last?: {ids: readonly string[]; open: boolean; atMs: number}}>({room, ids: []});
  // 방을 옮기는 그 그림에서 비운다. 남겨 두면 그 방으로 돌아왔을 때 펼쳐진 채다.
  if (state.room !== room) setState({room, ids: []});
  return useMemo(() => {
    const just = (id: string, open: boolean) =>
      state.last?.open === open && state.last.ids.includes(id) && Date.now() - state.last.atMs < FRESH_MS;
    return {
      isOpen: id => state.room === room && state.ids.includes(id),
      isFresh: id => just(id, true),
      wasClosed: id => just(id, false),
      set: (ids, open) =>
        setState(now => ({
          room,
          ids: [...now.ids.filter(id => !ids.includes(id)), ...(open ? ids : [])],
          last: {ids, open, atMs: Date.now()},
        })),
    };
  }, [state, room]);
}
