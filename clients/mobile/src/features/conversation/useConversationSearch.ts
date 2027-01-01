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
import {useHiddenVerdict} from '../moderation/hiddenContext';
import {
  filterMessagesAsHits,
  filterSearchHits,
  hasPassedDateFilter,
  newerIndex,
  olderIndex,
  resolveDateFilterBounds,
  searchDateFilterKey,
  searchPosition,
  searchTermOf,
  type SearchDateFilter,
  type SearchPosition,
} from './conversationSearchModel';

// =============================================================================
// 대화 안 검색의 배선 (#5364 · #6028).
//
// 홈의 메시지 검색(`features/search/useMessageSearch.ts`)과 같은 서버 배선(`useSearchWiring`) 위에서 **이 대화 하나로 좁혀** 찾는다.
//
// ## 네 모습 (#8126, 시안 4판 A)
//
//   off    검색을 안 연 대화.
//   idle   검색은 열었지만 아직 찾을 조건이 없다(또는 첫 답이 오기 전). 대화는 그대로 보인다.
//   list   접힌 대화 — 찾은 말풍선만 남고 사이가 접힌다.
//   hit    고른 말풍선의 앞뒤가 펼쳐진 대화. 넘기기 알약이 선다.
//
// 조건을 바꾸면 언제나 `list` 로 돌아온다(답을 받은 열쇠와 펼친 열쇠가 다르면 펼친 것이 아니다 — 효과로 되돌리지 않고 그 자리에서 셈한다).
// 새 조건의 답이 오는 동안에는 앞 답을 그대로 세워 둔다: 한 글자마다 접힌 대화가 비었다 차면 읽을 수 없다.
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
const EMPTY_HITS: readonly MessageSearchHit[] = [];

/** 다시 접은 뒤, 방금 보던 말풍선의 표시를 거두기까지. */
export const REFOLD_MARK_MS = 900;

export type ConversationSearchView = 'off' | 'idle' | 'list' | 'hit';

/** 접힌 대화가 비었을 때 가운데에 서는 한마디. */
export type ConversationSearchNote = 'empty' | 'continue' | 'error' | 'offline';

export interface ConversationSearch {
  active: boolean;
  open: () => void;
  close: () => void;
  /** 입력창이 그대로 되읽는 값. 동기. */
  query: string;
  setQuery: (next: string) => void;
  /** 키보드의 「검색」 — 서버가 받아 줄 말이면 최근 검색에 남긴다. */
  submit: () => void;
  /** 지금 화면이 어느 모습인가(머리말의 네 모습). */
  view: ConversationSearchView;
  /** 새 조건의 답을 기다리는 중인가 — 건수 자리에 돌림표가 선다. */
  searching: boolean;
  /** 두 글자가 안 되고 다른 조건도 없어 찾지 못하는가. */
  tooShort: boolean;
  note: ConversationSearchNote | null;
  /** 이 결과가 어떤 질의에 대한 것인지 — 말풍선 강조가 인용할 값. */
  settledQuery: string;
  /** 현재 필터(사람 · 날짜)가 적용된 결과 목록(최근 순). 새 답을 기다리는 동안은 앞 답이다. */
  hits: readonly MessageSearchHit[];
  /** 접힌 대화가 센 결과 수. 답을 기다리거나 결과가 없으면 `null`. */
  count: {total: number; more: boolean} | null;
  hasMore: boolean;
  loadingMore: boolean;
  /** 결과는 있는데 더 옛 쪽을 읽지 못했다. */
  moreFailed: boolean;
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
  /** 찾을 말과 두 조건을 한 번에 비운다 — 검색은 열린 채다. */
  wipe: () => void;
  /** 사람 · 날짜 필터 중 하나라도 걸려 있는가. */
  hasFilter: boolean;
  /** 접힌 대화에서 말풍선 하나를 고른다. 착지하면(`confirmJump`) 앞뒤가 펼쳐진다. */
  pick: (messageId: string) => void;
  /** 펼친 대화를 다시 접는다. */
  refold: () => void;
  /** 지금 보는 말풍선(펼친 동안, 그리고 다시 접은 직후 잠깐). */
  currentId: string | null;
  /** 펼친 결과의 자리. */
  position: SearchPosition | null;
  /** 결과로 옮겨 갔던 대화를 검색 전 자리로 되돌려야 하는가(접힌 채 검색을 끝냈거나 조건을 비웠다). */
  needsRestore: boolean;
  /** 되돌렸다. */
  restored: () => void;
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
  online = true,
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
  /** 기기가 네트워크에 붙어 있는가. 끊겨 있으면 서버 질의는 멈춘 채 기다리므로 「찾는 중」이 끝나지 않는다. */
  online?: boolean;
  /** 결과 하나로 간다. 대화 화면의 점프 문(`requestJump('search', …)`)이다. */
  onJump: (hit: MessageSearchHit) => void;
  /** 진행 중인 검색 점프(읽기·대기)를 취소한다. */
  onCancelJump?: () => void;
}): ConversationSearch {
  const [active, setActive] = useState(false);
  const [authorMemberId, setAuthorMemberIdState] = useState<string | null>(null);
  const [dateFilter, setDateFilterState] = useState<SearchDateFilter | null>(null);
  /** 입력창의 글자 그대로(치는 중인 낱자까지). 찾는 말은 `searchTermOf` 가 다듬어 배선에 넘긴다. */
  const [input, setInput] = useState('');
  /** 착지한 결과와 그때의 조건. 조건이 달라지면 저절로 힘을 잃는다. */
  const [landed, setLanded] = useState<{key: string; messageId: string} | null>(null);
  const [folded, setFolded] = useState(true);
  const [markedId, setMarkedId] = useState<string | null>(null);
  /** 결과로 옮겨 가 검색 전 자리를 떠났는가. */
  const [displaced, setDisplaced] = useState(false);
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
  /** 새 답을 기다리는 동안 누른 말풍선. 답이 오면 그 글로 간다. */
  const queuedPick = useRef<string | null>(null);
  /** 마지막으로 받은 답 — 새 조건의 답이 올 때까지 접힌 대화에 서 있다. */
  const heldRef = useRef<{hits: readonly MessageSearchHit[]; term: string} | null>(null);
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
  const querySearchable = isSearchable(wiring.settledQuery);
  const settledTerm = querySearchable ? wiring.settledQuery : '';
  // 찾을 말이 아직 두 글자가 안 되면 사람 · 날짜만으로 찾는다 — 한 글자를 치는 사이에 그 사람의 글이 사라지지 않는다.
  const filterOnly = hasFilter && !querySearchable;
  const hasCondition = hasFilter || isSearchable(wiring.query);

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

  // 가린 글은 찾지 않는다(ADR-0241 D5): 찾은 줄에 서는 것만으로 그 말이 들어 있다는 것이 비친다.
  const verdictOf = useHiddenVerdict();
  const hits = useMemo(() => {
    if (querySearchable) {
      return filterSearchHits(rawHits.filter(hit => !hit.hidden), {
        authorMemberId,
        date: dateFilter,
        nowMs: effectiveNowMs,
      });
    }
    if (filterOnly) {
      return filterMessagesAsHits(scannedMessages.filter(message => verdictOf(message.id, message) === null), channelId, {
        authorMemberId,
        date: dateFilter,
        nowMs: effectiveNowMs,
      });
    }
    return [];
  }, [
    verdictOf,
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


  const hasMore = querySearchable ? rawHasMore : filterOnly ? filterOnlyHasMore : false;
  const loadingMore = querySearchable ? wiringLoadingMore : filterOnly ? scanLoading : false;
  const hasError = querySearchable ? wiring.phase === 'error' : filterOnly ? scanError : false;

  const searchKey = `${channelId}|${settledTerm}|${authorMemberId ?? ''}|${searchDateFilterKey(dateFilter)}|${fromMs ?? ''}|${toMs ?? ''}`;
  const searchKeyRef = useRef(searchKey);
  searchKeyRef.current = searchKey;

  const landedId = landed !== null && landed.key === searchKey ? landed.messageId : null;
  const selected = useMemo(() => {
    if (landedId === null) return null;
    const index = hits.findIndex(hit => uuidEq(hit.messageId, landedId));
    return index >= 0 ? index : null;
  }, [hits, landedId]);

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
    onJumpRef.current(hit);
  }, []);

  /** 찾던 것을 모두 비운다. 자리를 옮겼는지(`displaced`)는 부르는 쪽이 정한다. */
  const reset = useCallback(() => {
    pendingJumpRef.current = null;
    pendingOlder.current = false;
    queuedPick.current = null;
    heldRef.current = null;
    setInput('');
    setQueryNow('');
    setAuthorMemberIdState(null);
    setDateFilterState(null);
    setLanded(null);
    setFolded(true);
    setMarkedId(null);
    setAutoPages(0);
    resetHistoryScan();
  }, [setQueryNow, resetHistoryScan]);

  // 한 목록: 홈 검색과 같은 저장을 읽는다.
  const recentScope = recentsScope(workspaceId, memberId);
  const recent = useSearchRecents(recentScope).searches;

  // 대화가 바뀌면 앞 대화의 검색은 이 화면의 사실이 아니다.
  useEffect(() => {
    setActive(false);
    reset();
    setDisplaced(false);
  }, [workspaceId, channelId, reset]);

  // 언마운트 시 진행 중인 이력 스캔 응답을 버린다.
  useEffect(
    () => () => {
      scanRunRef.current += 1;
    },
    [],
  );

  // 조건(검색어 · 사람 · 날짜)이 바뀌면 선택 · 대기 점프 · 자동 페이징 카운터를 초기화한다.
  useEffect(() => {
    setLanded(null);
    setFolded(true);
    setMarkedId(null);
    pendingJumpRef.current = null;
    pendingOlder.current = false;
    queuedPick.current = null;
    setAutoPages(0);
    setScanError(false);
    if (activeRef.current) onCancelJumpRef.current?.();
  }, [searchKey]);

  const rememberTerm = useCallback(
    (term: string) => {
      if (isSearchable(term)) rememberSearch(recentScope, term, channelId);
    },
    [recentScope, channelId],
  );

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
    }
    setLanded({key: searchKeyRef.current, messageId: matched.messageId});
    setFolded(false);
    setMarkedId(null);
    setDisplaced(true);
  }, []);

  const failJump = useCallback((messageId: string | null) => {
    if (
      messageId === null ||
      (pendingJumpRef.current !== null && uuidEq(pendingJumpRef.current, messageId))
    ) {
      pendingJumpRef.current = null;
    }
  }, []);

  const phase: SearchPhase = useMemo(() => {
    if (!filterOnly && !querySearchable) return wiring.phase;
    if (hits.length > 0) return 'results';
    if (filterOnly) {
      if (scanLoading) return 'searching';
      if (scanError) return 'error';
      if (!effectiveReachedStart && effectiveCursor === null) return 'searching';
    } else {
      if (wiring.phase === 'searching' || loadingMore) return 'searching';
      if (wiring.phase === 'error') return 'error';
    }
    if (!hasMore) return 'empty';
    return autoPages < MAX_AUTO_FILTER_PAGES ? 'searching' : 'results';
  }, [
    filterOnly,
    querySearchable,
    hits.length,
    scanLoading,
    scanError,
    effectiveReachedStart,
    effectiveCursor,
    hasMore,
    autoPages,
    wiring.phase,
    loadingMore,
  ]);

  const canContinueSearch =
    active &&
    (querySearchable || filterOnly) &&
    hits.length === 0 &&
    hasMore &&
    !loadingMore &&
    !hasError &&
    autoPages >= MAX_AUTO_FILTER_PAGES;

  const stalled = !online && (phase === 'searching' || phase === 'error');
  const searching = hasCondition && phase === 'searching' && !stalled;
  const ending: ConversationSearchNote | null = !active || !hasCondition || hits.length > 0
    ? null
    : stalled
    ? 'offline'
    : phase === 'error'
    ? 'error'
    : phase === 'empty'
    ? 'empty'
    : canContinueSearch
    ? 'continue'
    : null;

  if (!active || !hasCondition) heldRef.current = null;
  else if (hits.length > 0) heldRef.current = {hits, term: settledTerm};
  // 「없음 · 계속 찾기 · 실패」까지 말한 뒤에는 앞 답이 되살아나지 않는다. 접힌 채 비워 두고 다음 답을 기다린다.
  else if (ending !== null) heldRef.current = {hits: EMPTY_HITS, term: settledTerm};
  const held = searching && hits.length === 0 ? heldRef.current : null;
  const heldHits = useMemo(
    () => (held === null ? EMPTY_HITS : filterSearchHits(held.hits.filter(hit => verdictOf(hit.messageId, hit) === null), {authorMemberId, date: dateFilter, nowMs: effectiveNowMs})),
    [held, authorMemberId, dateFilter, effectiveNowMs, verdictOf],
  );

  const view: ConversationSearchView = !active
    ? 'off'
    : !hasCondition || (hits.length === 0 && held === null && ending === null)
    ? 'idle'
    : selected !== null && !folded
    ? 'hit'
    : 'list';
  const viewRef = useRef(view);
  viewRef.current = view;

  /** 펼친 채 검색을 끝내거나 조건을 비우면 지금 자리가 곧 보던 자리다. 접힌 채면 검색 전 자리로 되돌린다. */
  const settlePlace = useCallback(() => {
    if (viewRef.current === 'hit') setDisplaced(false);
  }, []);

  const open = useCallback(() => {
    reset();
    setDisplaced(false);
    setActive(true);
  }, [reset]);

  const close = useCallback(() => {
    settlePlace();
    onCancelJumpRef.current?.();
    // #6028: 검색 입력칸이 언마운트되기 전에 키보드를 명시적으로 내려 네이티브 리프트가 0으로 돌아오게 한다.
    Keyboard.dismiss();
    setActive(false);
    reset();
  }, [settlePlace, reset]);

  const wipe = useCallback(() => {
    settlePlace();
    reset();
  }, [settlePlace, reset]);

  const setQuery = useCallback(
    (next: string) => {
      pendingOlder.current = false;
      queuedPick.current = null;
      setInput(next);
      setWiringQuery(searchTermOf(next));
    },
    [setWiringQuery],
  );

  const hasTerm = isSearchable(wiring.query);
  const setAuthorMemberId = useCallback(
    (next: string | null) => {
      pendingOlder.current = false;
      if (next === null && dateFilter === null && !hasTerm) settlePlace();
      setAuthorMemberIdState(next);
    },
    [dateFilter, hasTerm, settlePlace],
  );

  const setDateFilter = useCallback(
    (next: SearchDateFilter | null) => {
      pendingOlder.current = false;
      if (next === null && authorMemberId === null && !hasTerm) settlePlace();
      setDateFilterState(next);
    },
    [authorMemberId, hasTerm, settlePlace],
  );

  const clearFilters = useCallback(() => {
    pendingOlder.current = false;
    if (!hasTerm) settlePlace();
    setAuthorMemberIdState(null);
    setDateFilterState(null);
  }, [hasTerm, settlePlace]);

  const pick = useCallback(
    (messageId: string) => {
      const found = hitsRef.current.find(hit => uuidEq(hit.messageId, messageId));
      queuedPick.current = found === undefined ? messageId : null;
      if (found === undefined) return;
      pendingOlder.current = false;
      rememberTerm(wiring.query);
      requestHitJump(found);
    },
    [rememberTerm, wiring.query, requestHitJump],
  );
  // 답이 왔다: 누른 글이 있으면 그리로 가고, 없거나 끝까지 못 찾았으면 그 누름은 버린다.
  useEffect(() => {
    if (queuedPick.current === null || (hits.length === 0 && ending === null)) return;
    const wanted = queuedPick.current;
    queuedPick.current = null;
    if (hits.some(hit => uuidEq(hit.messageId, wanted))) pick(wanted);
  }, [hits, ending, pick]);

  const refold = useCallback(() => {
    if (viewRef.current !== 'hit') return;
    pendingOlder.current = false;
    pendingJumpRef.current = null;
    onCancelJumpRef.current?.();
    setFolded(true);
    setMarkedId(landedId);
  }, [landedId]);

  useEffect(() => {
    if (markedId === null) return undefined;
    const timer = setTimeout(() => setMarkedId(null), REFOLD_MARK_MS);
    return () => clearTimeout(timer);
  }, [markedId]);

  const restored = useCallback(() => setDisplaced(false), []);

  const submit = useCallback(() => {
    rememberTerm(wiring.query);
    if (viewRef.current === 'hit') return;
    // 아직 앞 말의 결과라면 고르지 않고 지금 친 말로 곧바로 찾는다.
    if (normalizeQuery(wiring.query) !== wiring.settledQuery) {
      setQueryNow(wiring.query);
      return;
    }
    if (hitsRef.current.length > 0) requestHitJump(hitsRef.current[0]!);
  }, [rememberTerm, wiring.query, wiring.settledQuery, setQueryNow, requestHitJump]);

  const pickRecent = useCallback(
    (saved: RecentSearch) => {
      pendingOlder.current = false;
      setInput(saved.query);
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
    if (selected === null) return;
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
  }, [selected, hasMore, loadingMore, requestHitJump, triggerLoadMore]);

  const newer = useCallback(() => {
    if (selected === null) return;
    const next = newerIndex(selected);
    if (next !== null) {
      pendingOlder.current = false;
      requestHitJump(hitsRef.current[next]!);
    }
  }, [selected, requestHitJump]);

  // 서버의 수에는 가린 글도 들어 있다. 받은 쪽에서 본 것만큼 뺀다.
  const serverTotalCount = querySearchable && wiringTotalCount !== null ? wiringTotalCount - rawHits.filter(hit => hit.hidden).length : null;
  const count =
    hits.length === 0 || searching
      ? null
      : serverTotalCount !== null
      ? {total: Math.max(serverTotalCount, hits.length), more: false}
      : {total: hits.length, more: hasMore};

  return {
    active,
    open,
    close,
    query: input,
    setQuery,
    submit,
    view,
    searching,
    tooShort: active && !hasCondition && normalizeQuery(input) !== '',
    note: ending,
    settledQuery: held === null ? settledTerm : held.term,
    hits: hits.length > 0 ? hits : heldHits,
    count,
    hasMore,
    loadingMore,
    moreFailed: hits.length > 0 && hasError,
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
    wipe,
    hasFilter,
    pick,
    refold,
    currentId: view === 'hit' ? landedId : view === 'list' ? markedId : null,
    position: view === 'hit' ? searchPosition(selected, hits.length, hasMore, serverTotalCount) : null,
    needsRestore: displaced && (view === 'off' || view === 'idle'),
    restored,
    confirmJump,
    failJump,
    older,
    newer,
    canOlder: selected !== null && (olderIndex(selected, hits.length) !== null || hasMore),
    canNewer: selected !== null && newerIndex(selected) !== null,
  };
}
