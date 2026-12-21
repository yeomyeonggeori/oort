import {fetchMessages, uuidEq, type Message, type MessageSearchHit} from '@momo/core/lib/api';
import {isSearchable, normalizeQuery, type SearchPhase} from '@momo/core/features/search/searchModel';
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
  hasPassedDateFilter,
  newerIndex,
  olderIndex,
  resolveDateFilterBounds,
  searchDateFilterKey,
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
// 낱말 없이 사람 · 날짜만 골랐을 때는 라이브 타임라인에서 시작해 `before=` 이력을 훑는다.
// 자동 조회는 한 번에 최대 `MAX_AUTO_FILTER_PAGES`(5쪽)까지 진행하고, 뒤쪽 커서(또는 더 오래된 이력)가 남아 있으면
// ‘결과 없음’으로 닫지 않고 사용자가 「계속 찾기」나 ▲로 이어 찾을 수 있게 열어 둔다.
//
// ## 선택 번호는 실제 착지 뒤에 확정한다
//
// `onJump` 가 호출된 직후에 번호를 먼저 바꾸지 않는다 — 범위 밖 결과를 읽다가 취소·실패하면 번호와 화면이 어긋난다.
// 타임라인이 목적지 줄에 실제로 착지해 `confirmJump(messageId)` 를 부를 때만 선택을 확정한다.
// =============================================================================

/** 필터를 걸었을 때 빈 쪽을 건너뛰며 한 번에 자동으로 더 불러올 최대 쪽 수. */
export const MAX_AUTO_FILTER_PAGES = 5;

/** 낱말 없이 사람 · 날짜만 골랐을 때 이력 한 쪽에 읽는 줄 수(서버 최대). */
const HISTORY_SCAN_LIMIT = 200;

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
  /** 자동 조회 한도 뒤에도 확인할 쪽·이력이 남았는가 — 「계속 찾기」 단추를 세운다. */
  canContinueSearch: boolean;
  /** 자동 조회 한도 뒤 이어서 다음 묶음을 찾는다. */
  continueSearch: () => void;
  retry: () => void;
  /** 최근 검색 — 홈 검색과 한 목록. */
  recent: readonly RecentSearch[];
  pickRecent: (saved: RecentSearch) => void;
  clearRecent: () => void;
  /** 고른 사람(멤버 id) 필터. 없으면 `null`. */
  authorMemberId: string | null;
  setAuthorMemberId: (memberId: string | null) => void;
  /** 고른 날짜/기간 필터. 없으면 `null`. */
  dateFilter: SearchDateFilter | null;
  setDateFilter: (date: SearchDateFilter | null) => void;
  /** 사람 · 날짜 두 조건만 한 번에 풀고 검색어는 남긴다(#7515). */
  clearFilters: () => void;
  /** 사람 · 날짜 필터 중 하나라도 걸려 있는가. */
  hasFilter: boolean;
  /** 서버가 알려 준 조건별 전체 건수(나27 계약). 없으면 `null`. */
  totalCount: number | null;
  /** 착지가 확정된 결과의 번호(0 = 가장 최근). 없으면 `null`. */
  selected: number | null;
  position: SearchPosition | null;
  /** 타임라인이 해당 메시지에 실제로 착지했음을 알린다 — 그때만 선택 번호를 확정한다. */
  confirmJump: (messageId: string) => void;
  /** 진행 중이던 검색 점프가 취소·실패했음을 알린다 — 이전 선택을 유지한다. */
  failJump: (messageId: string | null) => void;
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
  oldestSeq = null,
  reachedStart = true,
  nowMs,
  onJump,
  onCancelJump,
}: {
  workspaceId: string;
  /** 최근 검색 목록의 주인(열쇠 `작업공간:멤버`) — 같은 폰의 다른 계정에게 앞 사람의 말이 비치지 않게 한다. */
  memberId: string;
  channelId: string;
  /** 라이브 타임라인이 이미 들고 있는 대화 줄 — 검색어 없이 사람 · 날짜만으로 찾을 때 첫 창이다. */
  messages?: readonly Message[];
  /** 라이브 타임라인이 든 가장 오래된 seq — 낱말 없는 이력 스캔의 시작 커서다. */
  oldestSeq?: number | null;
  /** 라이브 타임라인이 채널의 처음까지 다 읽었는가. */
  reachedStart?: boolean;
  /** 빠른 날짜 선택(오늘·어제·지난 7일·지난 30일)의 기준 시각(ms). 생략하면 현재 시각. */
  nowMs?: number;
  /** 결과 하나로 간다. 대화 화면의 점프 문(`requestJump('search', …)`)이다. */
  onJump: (hit: MessageSearchHit) => void;
  /** 진행 중인 검색 점프(읽기·대기)를 취소한다. */
  onCancelJump?: () => void;
}): ConversationSearch {
  const [active, setActive] = useState(false);
  const [authorMemberId, setAuthorMemberIdState] = useState<string | null>(null);
  const [dateFilter, setDateFilterState] = useState<SearchDateFilter | null>(null);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null);
  const [autoPages, setAutoPages] = useState(0);

  // 낱말 없이 사람 · 날짜만 골랐을 때 라이브 창보다 옛쪽을 훑어 모은 줄.
  const [extraMessages, setExtraMessages] = useState<Message[]>([]);
  const [scanCursor, setScanCursor] = useState<number | null>(null);
  const [scanReachedStart, setScanReachedStart] = useState(false);
  const [scanLoading, setScanLoading] = useState(false);
  const [scanError, setScanError] = useState(false);

  const activeRef = useRef(active);
  activeRef.current = active;
  const pendingJumpRef = useRef<string | null>(null);
  const pendingOlder = useRef(false);
  const lastAutoJumpedKeyRef = useRef<string | null>(null);
  const scanRunRef = useRef(0);
  const scanLoadingRef = useRef(false);

  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  const onCancelJumpRef = useRef(onCancelJump);
  onCancelJumpRef.current = onCancelJump;

  const effectiveNowMs = nowMs ?? Date.now();
  const dateBounds = useMemo(
    () => (dateFilter === null ? null : resolveDateFilterBounds(dateFilter, effectiveNowMs)),
    [dateFilter, effectiveNowMs],
  );
  const fromMs = dateBounds?.fromMs;
  const toMs = dateBounds?.toMs;

  const wiring = useSearchWiring({
    workspaceId,
    channelId,
    authorMemberId: authorMemberId ?? undefined,
    fromMs,
    toMs,
    enabled: active,
  });
  const {
    setQuery: setWiringQuery,
    setQueryNow,
    hits: rawHits,
    totalCount: wiringTotalCount,
    hasMore: rawHasMore,
    loadingMore: wiringLoadingMore,
    loadMore: wiringLoadMore,
    retry: wiringRetry,
  } = wiring;

  const hasFilter = authorMemberId !== null || dateFilter !== null;
  const normalizedInput = normalizeQuery(wiring.query);
  const querySearchable = isSearchable(wiring.settledQuery);
  // 빈 입력일 때만 필터 전용으로 동작한다 — 한 글자는 두 글자 이상 안내(`tooShort`)를 유지한다.
  const filterOnly = normalizedInput === '' && wiring.settledQuery === '' && hasFilter;

  const scannedMessages = useMemo(() => {
    if (extraMessages.length === 0) return messages;
    const seen = new Set(messages.map(m => m.id.toLowerCase()));
    const combined = [...messages];
    for (const msg of extraMessages) {
      const key = msg.id.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        combined.push(msg);
      }
    }
    return combined;
  }, [messages, extraMessages]);

  const oldestScannedMessage = useMemo(() => {
    let oldest: Message | null = null;
    for (const msg of scannedMessages) {
      if (oldest === null || msg.seq < oldest.seq) oldest = msg;
    }
    return oldest;
  }, [scannedMessages]);

  const effectiveReachedStart = reachedStart || scanReachedStart;
  const effectiveCursor =
    scanCursor !== null && oldestSeq !== null
      ? Math.min(scanCursor, oldestSeq)
      : (scanCursor ?? oldestSeq);
  const effectiveCursorRef = useRef(effectiveCursor);
  effectiveCursorRef.current = effectiveCursor;

  const passedDateCutoff =
    dateFilter !== null &&
    oldestScannedMessage !== null &&
    hasPassedDateFilter(oldestScannedMessage.createdAtMs, dateFilter, effectiveNowMs);

  const filterOnlyHasMore =
    !effectiveReachedStart && effectiveCursor !== null && !passedDateCutoff;

  const hits = useMemo(() => {
    if (querySearchable) {
      return filterSearchHits(rawHits, {
        authorMemberId,
        date: dateFilter,
        nowMs: effectiveNowMs,
      });
    }
    if (filterOnly) {
      return filterMessagesAsHits(scannedMessages, channelId, {
        authorMemberId,
        date: dateFilter,
        nowMs: effectiveNowMs,
      });
    }
    return [];
  }, [
    querySearchable,
    rawHits,
    filterOnly,
    scannedMessages,
    channelId,
    authorMemberId,
    dateFilter,
    effectiveNowMs,
  ]);

  const hitsRef = useRef(hits);
  hitsRef.current = hits;

  const selected = useMemo(() => {
    if (selectedMessageId === null) return null;
    const index = hits.findIndex(hit => uuidEq(hit.messageId, selectedMessageId));
    return index >= 0 ? index : null;
  }, [hits, selectedMessageId]);

  const hasMore = querySearchable ? rawHasMore : filterOnly ? filterOnlyHasMore : false;
  const loadingMore = querySearchable ? wiringLoadingMore : filterOnly ? scanLoading : false;
  const hasError = querySearchable ? wiring.phase === 'error' : filterOnly ? scanError : false;

  const searchKey = `${channelId}|${wiring.settledQuery}|${authorMemberId ?? ''}|${searchDateFilterKey(dateFilter)}|${fromMs ?? ''}|${toMs ?? ''}`;

  const resetHistoryScan = useCallback(() => {
    scanRunRef.current += 1;
    scanLoadingRef.current = false;
    setExtraMessages([]);
    setScanCursor(null);
    setScanReachedStart(false);
    setScanLoading(false);
    setScanError(false);
  }, []);

  const loadMoreHistory = useCallback((): boolean => {
    if (!activeRef.current || !filterOnly || !filterOnlyHasMore || scanLoadingRef.current) {
      return false;
    }
    const cursor = effectiveCursorRef.current;
    if (cursor === null) return false;
    const run = scanRunRef.current;
    scanLoadingRef.current = true;
    setScanLoading(true);
    setScanError(false);
    void fetchMessages(workspaceId, channelId, {before: cursor, limit: HISTORY_SCAN_LIMIT})
      .then(page => {
        if (scanRunRef.current !== run) return;
        scanLoadingRef.current = false;
        setScanLoading(false);
        if (page.messages.length > 0) {
          setExtraMessages(prev => [...prev, ...page.messages]);
        }
        if (page.nextBefore === undefined) {
          setScanReachedStart(true);
        } else {
          setScanCursor(prev =>
            prev === null ? page.nextBefore! : Math.min(prev, page.nextBefore!),
          );
        }
      })
      .catch(() => {
        if (scanRunRef.current !== run) return;
        scanLoadingRef.current = false;
        setScanLoading(false);
        setScanError(true);
      });
    return true;
  }, [filterOnly, filterOnlyHasMore, workspaceId, channelId]);

  const triggerLoadMore = useCallback((): boolean => {
    if (querySearchable) return wiringLoadMore();
    if (filterOnly) return loadMoreHistory();
    return false;
  }, [querySearchable, filterOnly, wiringLoadMore, loadMoreHistory]);

  const requestHitJump = useCallback((hit: MessageSearchHit) => {
    pendingJumpRef.current = hit.messageId;
    setPendingJumpId(hit.messageId);
    onJumpRef.current(hit);
  }, []);

  // 한 목록: 홈 검색과 같은 저장을 읽는다.
  const recentScope = recentsScope(workspaceId, memberId);
  const recent = useSearchRecents(recentScope).searches;

  // 대화가 바뀌면 앞 대화의 검색은 이 화면의 사실이 아니다.
  useEffect(() => {
    setActive(false);
    setAuthorMemberIdState(null);
    setDateFilterState(null);
    setQueryNow('');
    setSelectedMessageId(null);
    pendingJumpRef.current = null;
    setPendingJumpId(null);
    pendingOlder.current = false;
    setAutoPages(0);
    lastAutoJumpedKeyRef.current = null;
    resetHistoryScan();
  }, [workspaceId, channelId, setQueryNow, resetHistoryScan]);

  // 언마운트 시 진행 중인 이력 스캔 응답을 버린다.
  useEffect(
    () => () => {
      scanRunRef.current += 1;
    },
    [],
  );

  // 조건(검색어 · 사람 · 날짜)이 바뀌면 선택 · 대기 점프 · 자동 페이징 카운터를 초기화한다.
  useEffect(() => {
    setSelectedMessageId(null);
    pendingJumpRef.current = null;
    setPendingJumpId(null);
    pendingOlder.current = false;
    setAutoPages(0);
    setScanError(false);
    lastAutoJumpedKeyRef.current = null;
    if (activeRef.current) onCancelJumpRef.current?.();
  }, [searchKey]);

  const rememberTerm = useCallback(
    (term: string) => {
      if (isSearchable(term)) rememberSearch(recentScope, term, channelId);
    },
    [recentScope, channelId],
  );

  // 낱말을 치거나 필터를 고르면 가장 새 결과(0번)로 이동을 요청한다(#6028). 번호 확정은 착지 후 `confirmJump` 가 맡는다.
  useEffect(() => {
    if (!active) return;
    if (hits.length === 0) return;
    if (lastAutoJumpedKeyRef.current === searchKey) return;
    lastAutoJumpedKeyRef.current = searchKey;
    requestHitJump(hits[0]!);
  }, [active, hits, searchKey, requestHitJump]);

  // 현재 불러온 쪽(또는 이력)에 일치하는 글이 없고 뒤쪽이 남아 있으면 한 번에 MAX_AUTO_FILTER_PAGES 까지 자동으로 더 불러온다.
  useEffect(() => {
    if (!active) return;
    const shouldAutoScan = querySearchable || filterOnly;
    if (!shouldAutoScan) return;
    if (hits.length > 0 || !hasMore || loadingMore || hasError) return;
    if (autoPages >= MAX_AUTO_FILTER_PAGES) return;
    if (triggerLoadMore()) {
      setAutoPages(n => n + 1);
    }
  }, [active, querySearchable, filterOnly, hits.length, hasMore, loadingMore, hasError, autoPages, triggerLoadMore]);

  // 불러온 끝에서 누른 ▲ 가 기다리던 새 결과가 도착했다.
  useEffect(() => {
    if (!pendingOlder.current || selected === null) return;
    if (hits.length > selected + 1) {
      pendingOlder.current = false;
      requestHitJump(hits[selected + 1]!);
    } else if (!loadingMore) {
      if (hasMore && !hasError && autoPages < MAX_AUTO_FILTER_PAGES && triggerLoadMore()) {
        setAutoPages(n => n + 1);
      } else {
        pendingOlder.current = false;
      }
    }
  }, [hits, loadingMore, selected, hasMore, hasError, autoPages, triggerLoadMore, requestHitJump]);

  const confirmJump = useCallback((messageId: string) => {
    if (!activeRef.current) return;
    const matched = hitsRef.current.find(hit => uuidEq(hit.messageId, messageId));
    if (matched === undefined) return;
    if (pendingJumpRef.current !== null && uuidEq(pendingJumpRef.current, messageId)) {
      pendingJumpRef.current = null;
      setPendingJumpId(null);
    }
    setSelectedMessageId(matched.messageId);
  }, []);

  const failJump = useCallback((messageId: string | null) => {
    if (
      messageId === null ||
      (pendingJumpRef.current !== null && uuidEq(pendingJumpRef.current, messageId))
    ) {
      pendingJumpRef.current = null;
      setPendingJumpId(null);
    }
  }, []);

  const open = useCallback(() => {
    setQueryNow('');
    setAuthorMemberIdState(null);
    setDateFilterState(null);
    setSelectedMessageId(null);
    pendingJumpRef.current = null;
    setPendingJumpId(null);
    pendingOlder.current = false;
    setAutoPages(0);
    lastAutoJumpedKeyRef.current = null;
    resetHistoryScan();
    setActive(true);
  }, [setQueryNow, resetHistoryScan]);

  const close = useCallback(() => {
    pendingJumpRef.current = null;
    setPendingJumpId(null);
    pendingOlder.current = false;
    setAutoPages(0);
    lastAutoJumpedKeyRef.current = null;
    resetHistoryScan();
    onCancelJumpRef.current?.();
    // #6028: 검색 입력칸이 언마운트되기 전에 키보드를 명시적으로 내려 네이티브 리프트가 0으로 돌아오게 한다.
    Keyboard.dismiss();
    setActive(false);
    setAuthorMemberIdState(null);
    setDateFilterState(null);
    setQueryNow('');
    setSelectedMessageId(null);
  }, [setQueryNow, resetHistoryScan]);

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

  const clearFilters = useCallback(() => {
    pendingOlder.current = false;
    setAuthorMemberIdState(null);
    setDateFilterState(null);
  }, []);

  const submit = useCallback(() => {
    rememberTerm(wiring.query);
    if (hitsRef.current.length > 0 && selected === null) {
      requestHitJump(hitsRef.current[0]!);
    }
  }, [rememberTerm, wiring.query, selected, requestHitJump]);

  const pickRecent = useCallback(
    (saved: RecentSearch) => {
      pendingOlder.current = false;
      setQueryNow(saved.query);
    },
    [setQueryNow],
  );

  const clearRecent = useCallback(() => forgetSearches(recentScope), [recentScope]);

  const continueSearch = useCallback(() => {
    if (!activeRef.current || !hasMore || loadingMore) return;
    setScanError(false);
    if (triggerLoadMore()) {
      setAutoPages(1);
    }
  }, [hasMore, loadingMore, triggerLoadMore]);

  const retry = useCallback(() => {
    if (filterOnly) {
      setScanError(false);
      if (loadMoreHistory()) setAutoPages(1);
      return;
    }
    if (querySearchable && rawHits.length > 0 && rawHasMore) {
      if (wiringLoadMore()) setAutoPages(1);
      return;
    }
    wiringRetry();
  }, [filterOnly, loadMoreHistory, querySearchable, rawHits.length, rawHasMore, wiringLoadMore, wiringRetry]);

  const older = useCallback(() => {
    if (selected === null) {
      if (hitsRef.current.length > 0) {
        pendingOlder.current = false;
        requestHitJump(hitsRef.current[0]!);
        return;
      }
      if (hasMore && !loadingMore) {
        continueSearch();
      }
      return;
    }
    const next = olderIndex(selected, hitsRef.current.length);
    if (next !== null) {
      pendingOlder.current = false;
      requestHitJump(hitsRef.current[next]!);
      return;
    }
    if (hasMore && !loadingMore && triggerLoadMore()) {
      setAutoPages(1);
      pendingOlder.current = true;
    }
  }, [selected, hasMore, loadingMore, requestHitJump, continueSearch, triggerLoadMore]);

  const newer = useCallback(() => {
    if (selected === null) return;
    const next = newerIndex(selected);
    if (next !== null) {
      pendingOlder.current = false;
      requestHitJump(hitsRef.current[next]!);
    }
  }, [selected, requestHitJump]);

  const canContinueSearch =
    active &&
    (querySearchable || filterOnly) &&
    hits.length === 0 &&
    hasMore &&
    !loadingMore &&
    !hasError &&
    autoPages >= MAX_AUTO_FILTER_PAGES;

  const phase: SearchPhase = useMemo(() => {
    if (filterOnly) {
      if (hits.length > 0) {
        return pendingJumpId !== null && selected === null ? 'searching' : 'results';
      }
      if (scanLoading) return 'searching';
      if (scanError) return 'error';
      if (!effectiveReachedStart && effectiveCursor === null) return 'searching';
      if (filterOnlyHasMore) {
        return autoPages < MAX_AUTO_FILTER_PAGES ? 'searching' : 'results';
      }
      return 'empty';
    }
    if (querySearchable) {
      if (hits.length > 0) {
        return pendingJumpId !== null && selected === null ? 'searching' : 'results';
      }
      if (wiring.phase === 'searching' || loadingMore) return 'searching';
      if (wiring.phase === 'error') return 'error';
      if (rawHasMore) {
        return autoPages < MAX_AUTO_FILTER_PAGES ? 'searching' : 'results';
      }
      return 'empty';
    }
    return wiring.phase;
  }, [
    filterOnly,
    querySearchable,
    hits.length,
    pendingJumpId,
    selected,
    scanLoading,
    scanError,
    effectiveReachedStart,
    effectiveCursor,
    filterOnlyHasMore,
    autoPages,
    wiring.phase,
    loadingMore,
    rawHasMore,
  ]);

  const serverTotalCount = querySearchable ? wiringTotalCount : null;

  const canOlder =
    selected !== null
      ? olderIndex(selected, hits.length) !== null || hasMore
      : hits.length > 0 || canContinueSearch;

  return {
    active,
    open,
    close,
    query: wiring.query,
    setQuery,
    submit,
    phase,
    settledQuery: querySearchable ? wiring.settledQuery : '',
    hits,
    hasMore,
    loadingMore,
    loadMore: triggerLoadMore,
    canContinueSearch,
    continueSearch,
    retry,
    recent,
    pickRecent,
    clearRecent,
    authorMemberId,
    setAuthorMemberId,
    dateFilter,
    setDateFilter,
    clearFilters,
    hasFilter,
    totalCount: serverTotalCount,
    selected,
    position: searchPosition(selected, hits.length, hasMore, serverTotalCount),
    confirmJump,
    failJump,
    older,
    newer,
    canOlder,
    canNewer: selected !== null && newerIndex(selected) !== null,
  };
}
