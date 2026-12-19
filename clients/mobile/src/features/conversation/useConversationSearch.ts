import {type Message, type MessageSearchHit} from '@momo/core/lib/api';
import {isSearchable, type SearchPhase} from '@momo/core/features/search/searchModel';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Keyboard} from 'react-native';

import {
  forgetSearches,
  recentsScope,
  rememberSearch,
  useSearchRecents,
  type RecentSearch,
} from '../search/searchRecents';
import {useSearchWiring} from '../search/useSearchWiring';
import {
  filterMessagesAsHits,
  filterSearchHits,
  newerIndex,
  olderIndex,
  searchPosition,
  type SearchDateFilter,
  type SearchPosition,
} from './conversationSearchModel';

// =============================================================================
// 대화 안 검색의 배선 (#5364 · #6028).
//
// 홈의 메시지 검색(`features/search/useMessageSearch.ts`)과 같은 서버 배선(`useSearchWiring`) 위에서 **이 대화 하나로 좁혀** 찾는다.
// #6028 부터는 별도 결과 목록 면으로 대화를 덮지 않고, 낱말을 치거나 사람 · 날짜를 고르면 **대화 안에서 가장 새 결과로 바로 이동해 강조**하고
// 키보드 위 띠의 ▲▼로 앞뒤 결과를 오간다.
//
// ## 서버 검색과 클라이언트 좁히기
//
// 서버(`GET /v1/workspaces/{ws}/search/messages`)는 현재 `q=`(2자 이상) · `channel=` · `limit=` · `cursor=` 만 받는다.
// 글쓴이(`author`) · 날짜 범위 · 총 건수(`totalCount`)는 아직 엔진 측 미지원이라, 낱말이 있으면 서버 결과를 클라이언트에서 사람 · 날짜로 좁히고
// (첫 쪽에 맞는 글이 없고 다음 쪽이 있으면 최대 5쪽까지 자동으로 더 불러온다), 낱말 없이 사람 · 날짜만 골랐을 때는 이미 불러온 타임라인 줄에서 찾는다.
// =============================================================================

/** 필터를 걸었을 때 빈 쪽을 건너뛰며 자동으로 더 불러올 최대 쪽 수. */
const MAX_AUTO_FILTER_PAGES = 5;

const EMPTY_MESSAGES: readonly Message[] = [];

export interface ConversationSearch {
  active: boolean;
  open: () => void;
  close: () => void;
  /** 입력창이 그대로 되읽는 값. 동기. */
  query: string;
  setQuery: (next: string) => void;
  /** 키보드의 「검색」 — 서버가 받아 줄 말이면 최근 검색에 남긴다. */
  submit: () => void;
  /** 화면이 보고 그리는 단 하나의 상태. */
  phase: SearchPhase;
  /** 이 결과가 어떤 질의에 대한 것인지 — 말풍선 강조가 인용할 값. */
  settledQuery: string;
  /** 현재 필터(사람 · 날짜)가 적용된 결과 목록(최근 순). */
  hits: MessageSearchHit[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  retry: () => void;
  /** 최근 검색 — 홈 검색과 한 목록. */
  recent: readonly RecentSearch[];
  pickRecent: (saved: RecentSearch) => void;
  clearRecent: () => void;
  /** 고른 사람(멤버 id) 필터. 없으면 `null`. */
  authorMemberId: string | null;
  setAuthorMemberId: (memberId: string | null) => void;
  /** 고른 날짜(현지 달력 하루) 필터. 없으면 `null`. */
  dateFilter: SearchDateFilter | null;
  setDateFilter: (date: SearchDateFilter | null) => void;
  /** 사람 · 날짜 필터 중 하나라도 걸려 있는가. */
  hasFilter: boolean;
  /** 고른 결과의 번호(0 = 가장 최근). 결과가 없으면 `null`. */
  selected: number | null;
  position: SearchPosition | null;
  /** ▲ — 더 오래된 결과. 불러온 끝이면 다음 쪽을 불러와 이어서 간다. */
  older: () => void;
  /** ▼ — 더 최근 결과. */
  newer: () => void;
  canOlder: boolean;
  canNewer: boolean;
}

export function useConversationSearch({
  workspaceId,
  memberId,
  channelId,
  messages = EMPTY_MESSAGES,
  onJump,
}: {
  workspaceId: string;
  /** 최근 검색 목록의 주인(열쇠 `작업공간:멤버`) — 같은 폰의 다른 계정에게 앞 사람의 말이 비치지 않게 한다. */
  memberId: string;
  channelId: string;
  /** 이미 불러온 대화 줄 — 검색어 없이 사람 · 날짜만으로 찾을 때 쓴다. */
  messages?: readonly Message[];
  /** 결과 하나로 간다. 대화 화면의 점프 문(`requestJump('search', …)`)이다. */
  onJump: (hit: MessageSearchHit) => void;
}): ConversationSearch {
  const [active, setActive] = useState(false);
  const [authorMemberId, setAuthorMemberIdState] = useState<string | null>(null);
  const [dateFilter, setDateFilterState] = useState<SearchDateFilter | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const pendingOlder = useRef(false);
  const autoPagesRef = useRef(0);
  const lastAutoJumpedKeyRef = useRef<string | null>(null);

  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;

  const wiring = useSearchWiring({workspaceId, channelId, enabled: active});
  const {
    setQuery: setWiringQuery,
    setQueryNow,
    hits: rawHits,
    hasMore: rawHasMore,
    loadingMore,
    loadMore,
  } = wiring;

  const hasFilter = authorMemberId !== null || dateFilter !== null;
  const querySearchable = isSearchable(wiring.settledQuery);

  const hits = useMemo(() => {
    if (querySearchable) {
      return filterSearchHits(rawHits, {authorMemberId, date: dateFilter});
    }
    if (hasFilter) {
      return filterMessagesAsHits(messages, channelId, {authorMemberId, date: dateFilter});
    }
    return [];
  }, [querySearchable, rawHits, hasFilter, messages, channelId, authorMemberId, dateFilter]);

  const hitsRef = useRef(hits);
  hitsRef.current = hits;

  const hasMore = querySearchable ? rawHasMore : false;

  const searchKey = `${channelId}|${wiring.settledQuery}|${authorMemberId ?? ''}|${
    dateFilter ? `${dateFilter.year}-${dateFilter.month}-${dateFilter.day}` : ''
  }`;

  // 한 목록: 홈 검색과 같은 저장을 읽는다.
  const recentScope = recentsScope(workspaceId, memberId);
  const recent = useSearchRecents(recentScope).searches;

  // 대화가 바뀌면 앞 대화의 검색은 이 화면의 사실이 아니다.
  useEffect(() => {
    setActive(false);
    setAuthorMemberIdState(null);
    setDateFilterState(null);
    setQueryNow('');
    setSelected(null);
    pendingOlder.current = false;
    autoPagesRef.current = 0;
    lastAutoJumpedKeyRef.current = null;
  }, [workspaceId, channelId, setQueryNow]);

  // 조건(검색어 · 사람 · 날짜)이 바뀌면 선택 번호와 자동 페이징 카운터를 초기화한다.
  useEffect(() => {
    setSelected(null);
    pendingOlder.current = false;
    autoPagesRef.current = 0;
    lastAutoJumpedKeyRef.current = null;
  }, [searchKey]);

  const rememberTerm = useCallback(
    (term: string) => {
      if (isSearchable(term)) rememberSearch(recentScope, term, channelId);
    },
    [recentScope, channelId],
  );

  // 낱말을 치거나 필터를 고르면 가장 새 결과(0번)로 바로 이동한다(#6028).
  useEffect(() => {
    if (!active) return;
    if (hits.length === 0) return;
    if (lastAutoJumpedKeyRef.current === searchKey) return;
    lastAutoJumpedKeyRef.current = searchKey;
    setSelected(0);
    if (querySearchable) rememberTerm(wiring.settledQuery);
    onJumpRef.current(hits[0]!);
  }, [active, hits, searchKey, querySearchable, rememberTerm, wiring.settledQuery]);

  // 사람 · 날짜 필터를 걸었는데 현재 쪽에 맞는 결과가 없고 다음 쪽이 있으면 최대 MAX_AUTO_FILTER_PAGES 까지 자동으로 더 불러온다.
  useEffect(() => {
    if (!active || !querySearchable || !hasFilter) return;
    if (hits.length > 0 || !rawHasMore || loadingMore) return;
    if (autoPagesRef.current >= MAX_AUTO_FILTER_PAGES) return;
    autoPagesRef.current += 1;
    loadMore();
  }, [active, querySearchable, hasFilter, hits.length, rawHasMore, loadingMore, loadMore]);

  // 불러온 끝에서 누른 ▲ 가 기다리던 새 결과가 도착했다.
  useEffect(() => {
    if (!pendingOlder.current || selected === null) return;
    if (hits.length > selected + 1) {
      pendingOlder.current = false;
      const next = selected + 1;
      setSelected(next);
      onJumpRef.current(hits[next]!);
    } else if (!loadingMore) {
      if (hasFilter && rawHasMore && autoPagesRef.current < MAX_AUTO_FILTER_PAGES) {
        autoPagesRef.current += 1;
        loadMore();
      } else {
        pendingOlder.current = false;
      }
    }
  }, [hits, loadingMore, selected, hasFilter, rawHasMore, loadMore]);

  const open = useCallback(() => {
    setQueryNow('');
    setAuthorMemberIdState(null);
    setDateFilterState(null);
    setSelected(null);
    pendingOlder.current = false;
    autoPagesRef.current = 0;
    lastAutoJumpedKeyRef.current = null;
    setActive(true);
  }, [setQueryNow]);

  const close = useCallback(() => {
    pendingOlder.current = false;
    autoPagesRef.current = 0;
    lastAutoJumpedKeyRef.current = null;
    // #6028: 검색 입력칸이 언마운트되기 전에 키보드를 명시적으로 내려 네이티브 리프트가 0으로 돌아오게 한다.
    Keyboard.dismiss();
    setActive(false);
    setAuthorMemberIdState(null);
    setDateFilterState(null);
    setQueryNow('');
    setSelected(null);
  }, [setQueryNow]);

  const setQuery = useCallback(
    (next: string) => {
      pendingOlder.current = false;
      setWiringQuery(next);
    },
    [setWiringQuery],
  );

  const setAuthorMemberId = useCallback((next: string | null) => {
    pendingOlder.current = false;
    setAuthorMemberIdState(next);
  }, []);

  const setDateFilter = useCallback((next: SearchDateFilter | null) => {
    pendingOlder.current = false;
    setDateFilterState(next);
  }, []);

  const submit = useCallback(() => {
    rememberTerm(wiring.query);
    if (hitsRef.current.length > 0 && selected === null) {
      setSelected(0);
      onJumpRef.current(hitsRef.current[0]!);
    }
  }, [rememberTerm, wiring.query, selected]);

  const pickRecent = useCallback(
    (saved: RecentSearch) => {
      pendingOlder.current = false;
      setQueryNow(saved.query);
    },
    [setQueryNow],
  );

  const clearRecent = useCallback(() => forgetSearches(recentScope), [recentScope]);

  const older = useCallback(() => {
    if (selected === null) return;
    const next = olderIndex(selected, hitsRef.current.length);
    if (next !== null) {
      pendingOlder.current = false;
      setSelected(next);
      onJumpRef.current(hitsRef.current[next]!);
      return;
    }
    if (hasMore && loadMore()) {
      pendingOlder.current = true;
    }
  }, [selected, hasMore, loadMore]);

  const newer = useCallback(() => {
    if (selected === null) return;
    const next = newerIndex(selected);
    if (next !== null) {
      pendingOlder.current = false;
      setSelected(next);
      onJumpRef.current(hitsRef.current[next]!);
    }
  }, [selected]);

  const phase: SearchPhase = useMemo(() => {
    if (!querySearchable && hasFilter) {
      return hits.length > 0 ? 'results' : 'empty';
    }
    if (wiring.phase === 'results' && hits.length === 0) {
      if (rawHasMore && (loadingMore || autoPagesRef.current < MAX_AUTO_FILTER_PAGES)) {
        return 'searching';
      }
      return 'empty';
    }
    return wiring.phase;
  }, [querySearchable, hasFilter, hits.length, wiring.phase, rawHasMore, loadingMore]);

  return {
    active,
    open,
    close,
    query: wiring.query,
    setQuery,
    submit,
    phase,
    settledQuery: wiring.settledQuery,
    hits,
    hasMore,
    loadingMore,
    loadMore: wiring.loadMore,
    retry: wiring.retry,
    recent,
    pickRecent,
    clearRecent,
    authorMemberId,
    setAuthorMemberId,
    dateFilter,
    setDateFilter,
    hasFilter,
    selected,
    position: searchPosition(selected, hits.length, hasMore),
    older,
    newer,
    canOlder: selected !== null && (olderIndex(selected, hits.length) !== null || hasMore),
    canNewer: selected !== null && newerIndex(selected) !== null,
  };
}
