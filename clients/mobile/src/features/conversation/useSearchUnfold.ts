import type {MessageSearchHit} from '@momo/core/lib/api';
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {Keyboard} from 'react-native';
import {landingTop} from './conversationSearchModel';
import {spreadAnchor, spreadContentHeight, spreadFrame, spreadKeyOf, type SpreadList, type SpreadSwap} from './searchSpread';
import {UNDER_DOCK, type TimelineJump} from './Timeline';
import type {ConversationSearch} from './useConversationSearch';

// =============================================================================
// 접힌 대화와 펼친 대화를 언제 바꿔 세우는가 (#8126, 확정 시안 4판 A)
//
//   접기       조건이 서면(`view === 'list'`) 그 커밋에 접힌 대화가 선다.
//   펼치기     말풍선을 누르면 가려진 대화가 먼저 그 글로 가서 **누른 높이에** 앉고, 앉은 뒤에(`confirmJump`) 바뀌어 선다.
//   되돌리기   접힌 채 검색을 끝내거나 조건을 비우면 대화가 검색 전 자리로 돌아간 뒤에 바뀌어 선다.
//
// 자판이 올라온 채 누르면 자판의 몫을 그 커밋에 걷고(`holdDown`) 줄을 새 자리에 맞춘 다음 자판을 내린다 — 줄과 자판이 따로 움직이지 않는다.
// =============================================================================

/** 머리 밑과 넘기기 알약 위로 남기는 틈. */
const AREA_GAP = 14;
/** 끝에서 이만큼 안이면 「끝을 보고 있었다」. */
const END_SLACK = 60;

/** 검색 전에 보던 자리. */
export type SearchPlace = {messageId: string; top: number} | 'end';

const areaOf = (topInset: number, list: SpreadList) => ({top: topInset + AREA_GAP, bottom: list.height() - AREA_GAP});

const NO_HITS: readonly MessageSearchHit[] = [];

export interface SearchUnfold {
  /** 접힌 대화를 붙여 두는가. 펼친 동안에도 붙어 있다 — 다시 접을 때 그 자리에서 접힌다. */
  mounted: boolean;
  /** 접힌 대화에 세울 결과. 접힌 대화가 물러나는 동안에는 마지막 결과다. */
  hits: readonly MessageSearchHit[];
  query: string;
  /** 대화를 들어 올린 자판의 몫을 걷어 두는가. */
  holdDown: boolean;
  /** 결과 하나로 옮겨 가기 직전에 부른다. 접힌 대화에서 고른 것이면 앉힐 자리를 답한다. */
  landingFor: (messageId: string) => TimelineJump['landing'];
}

export function useSearchUnfold({
  search,
  spread,
  conversationKey,
  lift,
  topInset,
  onRestore,
}: {
  search: ConversationSearch;
  spread: SpreadSwap;
  /** 어느 대화인가. 바뀌면 움직임 없이 새 대화가 선다. */
  conversationKey: string;
  /** 자판이 지금 대화를 들어 올린 높이. */
  lift: number;
  /** 목록 위에서 머리가 덮은 높이. */
  topInset: number;
  /** 대화를 이 자리로 되돌려 달라. 돌아가면 `search.restored()` 를 부른다. */
  onRestore: (place: SearchPlace) => void;
}): SearchUnfold {
  const {view, currentId, needsRestore} = search;
  const {stages, swap} = spread;
  const [holdDown, setHoldDown] = useState(false);
  const place = useRef<SearchPlace | null>(null);

  const facts = useRef({view, lift, topInset, onRestore});
  facts.current = {view, lift, topInset, onRestore};

  const landingFor = useCallback<SearchUnfold['landingFor']>(
    messageId => {
      const {timeline, fold} = stages;
      if (place.current === null) {
        const height = spreadContentHeight(timeline);
        const list = timeline.list.current;
        const toEnd = height === null || list === null ? 0 : height - list.offset() - list.height() - UNDER_DOCK;
        const anchor = toEnd < END_SLACK ? null : spreadAnchor(timeline, facts.current.topInset);
        place.current = anchor === null ? 'end' : {messageId: anchor.key, top: anchor.top};
      }
      const list = fold.list.current;
      if (facts.current.view !== 'list' || list === null || spreadContentHeight(fold) === null) return undefined;
      const frame = spreadFrame(fold, spreadKeyOf(messageId));
      const pressed = frame === null ? null : frame.top - list.offset() - facts.current.lift;
      return {top: landingTop(pressed, frame?.height ?? 0, areaOf(facts.current.topInset, list)), focus: true};
    },
    [stages],
  );

  const stood = useRef(conversationKey);
  useLayoutEffect(() => {
    const moved = stood.current !== conversationKey;
    stood.current = conversationKey;
    const anchorKey = currentId === null ? null : spreadKeyOf(currentId);
    if (view === 'hit') {
      const lifted = facts.current.lift;
      swap('timeline', {anchorKey, lift: lifted});
      if (lifted > 0) setHoldDown(true);
      return;
    }
    setHoldDown(false);
    if (view === 'list') {
      const list = stages.fold.list.current;
      swap('fold', {anchorKey, area: list === null ? undefined : areaOf(facts.current.topInset, list)});
    } else if (!needsRestore) swap('timeline', {still: moved});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 모습이 바뀐 커밋에만 돈다. 넘기기는 목록이 스스로 민다.
  }, [view, needsRestore, conversationKey, stages, swap]);

  // 줄이 새 자리에 선 커밋 다음에 내린다.
  useEffect(() => {
    if (view === 'hit') Keyboard.dismiss();
  }, [view]);
  useEffect(() => {
    if (holdDown && lift === 0) setHoldDown(false);
  }, [holdDown, lift]);

  const resting = view === 'off' || view === 'idle';
  useEffect(() => {
    if (!resting) return;
    if (needsRestore) facts.current.onRestore(place.current ?? 'end');
    else place.current = null;
  }, [resting, needsRestore, conversationKey]);

  const last = useRef<{hits: readonly MessageSearchHit[]; query: string}>({hits: NO_HITS, query: ''});
  if (!resting) last.current = {hits: search.hits, query: search.settledQuery};
  const mounted = !resting || spread.shown === 'fold' || spread.leave !== null;
  return {mounted, hits: last.current.hits, query: last.current.query, holdDown, landingFor};
}
