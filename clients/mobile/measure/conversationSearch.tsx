import type {ReactionMap} from '@momo/core/features/timeline/reactions';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {uuidEq, type Message, type RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Dimensions, StyleSheet, useWindowDimensions, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {Screen} from '../src/design/atoms';
import {AppBackground} from '../src/design/background/AppBackground';
import {usePalette, useStyles} from '../src/design/theme';
import type {Palette} from '../src/design/tokens';
import {conversationFloor} from '../src/features/conversation/bubble';
import {Composer} from '../src/features/conversation/Composer';
import {CONV} from '../src/features/conversation/convDesign';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {ConversationLayout, keyboardPaneLift} from '../src/features/conversation/ConversationLayout';
import {COMPOSER_HIDDEN, ConversationSearchBar, ConversationSearchNotePill} from '../src/features/conversation/ConversationSearchBar';
import {ConversationSearchDateSheet, ConversationSearchPersonSheet, datePresetLabelKey} from '../src/features/conversation/ConversationSearchFilterSheets';
import {ConversationSearchFold} from '../src/features/conversation/ConversationSearchFold';
import {foundIn} from '../src/features/conversation/conversationSearchModel';
import {ConversationSearchRow} from '../src/features/conversation/ConversationSearchRow';
import {SpreadPane, useSpreadSwap} from '../src/features/conversation/searchSpread';
import {Timeline, type TimelineJump} from '../src/features/conversation/Timeline';
import {conversationTailHeight} from '../src/features/conversation/TypingBar';
import {useConversationSearch, type ConversationSearch} from '../src/features/conversation/useConversationSearch';
import {useSearchUnfold, type SearchPlace, type SearchUnfold} from '../src/features/conversation/useSearchUnfold';
import {recentsScope, rememberSearch} from '../src/features/search/searchRecents';
import {useFormatMessage} from '../src/i18n/useFormatMessage';
import {useKeyboardHeight} from '../src/lib/useKeyboardHeight';
import {useReduceMotionRef} from '../src/lib/useReduceMotion';
import {photoStubBase} from './conversationInfoPage';
import {usePinnedServerBase} from './stubServerBase';

// =============================================================================
// 대화 안 찾기의 캡처 표면 (#5364 · #8126) — 서버 없이, 손으로 누른다.
//
//   -momoMeasure CONVSEARCH-<장면>   (라이트: LIGHT-CONVSEARCH-<장면>)
//
// 배송되는 훅(`useConversationSearch` · `useSearchUnfold` · `useSpreadSwap`)과 부품을 `ConversationScreen` 과 같은 순서로 세우고, 서버의 답만 아래 `fetch`
// 스텁이 대신한다. 그래서 접힘 · 펼침 · 자판 · 되돌아오기가 진짜로 돈다. 이력을 거슬러 읽는 점프(`jumpSeek`)만 여기 없다 — 대화가 통째로 들어 있다.
//
//   live            열지 않은 대화. 돋보기부터 손으로 누른다
//   idle · results · hit · refold · person · filters · empty · empty-filters · short · searching · error · offline · person-sheet · date-sheet
//                   그 장면까지 스스로 간다(`SCENES`)
//   entry · entry-channel   돋보기가 선 머리
//
// 장면 뒤에 붙이는 말: `-ch` 채널 · `-agent` 에이전트 DM · `-360` 폭 360 · `+back` 배경 사진
// =============================================================================

const WS = '00000000-0000-7000-8000-000000005364';
const CHANNEL = '00000000-0000-7000-8000-0000000053c1';
const ME = '00000000-0000-7000-8000-000000005301';
const SEOYEON = '00000000-0000-7000-8000-000000005302';
const MINSU = '00000000-0000-7000-8000-000000005303';
const INTERN = '00000000-0000-7000-8000-000000005304';

function person(id: string, displayName: string, handle: string, over: Partial<RosterMember> = {}): RosterMember {
  return {
    workspaceId: WS,
    id,
    kind: 'human',
    status: 'active',
    displayName,
    handle,
    role: 'member',
    channelCount: 1,
    channelIds: [CHANNEL],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const DIRECTORY = makeDirectory([
  person(ME, '이도현', 'dohyun', {role: 'owner'}),
  person(SEOYEON, '박서연', 'seoyeon'),
  person(MINSU, '최민수', 'minsu'),
  person(INTERN, '김인턴', 'intern', {kind: 'agent'}),
]);

/** 오늘 09:41 — 날짜 낱말(오늘 · 어제)이 언제 찍어도 같다. */
const NOW = new Date().setHours(9, 41, 0, 0);
const at = (daysAgo: number, clock: string): number => {
  const [hours, minutes] = clock.split(':').map(Number) as [number, number];
  const day = new Date(NOW);
  day.setDate(day.getDate() - daysAgo);
  return day.setHours(hours, minutes, 0, 0);
};

type Line = [who: string, daysAgo: number, clock: string, body: string, more?: {photos?: string[]; reaction?: string; replies?: number}];

const LINES: Line[] = [
  [SEOYEON, 14, '10:12', '공개 준비 배너 얘기 잠깐 해도 될까요?'],
  [ME, 14, '10:13', '네, 지금 괜찮아요'],
  [SEOYEON, 14, '10:15', '첫 화면 배너가 너무 넓어서 글자가 작아 보여요'],
  [SEOYEON, 14, '10:15', '폰에서는 더 그래요'],
  [ME, 14, '10:18', '배너 높이를 줄이고 글자를 키워 볼게요'],
  [ME, 14, '11:40', '이런 느낌은 어때요?', {photos: ['photo-a']}],
  [SEOYEON, 14, '11:43', '훨씬 좋아요! 그림이 글자에 앉은 게 귀여워요', {reaction: '🎉'}],
  [ME, 11, '09:20', '밤 버전도 만들었어요', {photos: ['photo-b']}],
  [SEOYEON, 11, '09:26', '밤이 더 마음에 들어요'],
  [SEOYEON, 11, '09:27', '배너 두 장을 낮과 밤으로 나눠서 쓰면 되겠네요', {photos: ['photo-a', 'photo-b']}],
  [ME, 11, '09:30', '네, 폰 설정을 따라가게 할게요', {reaction: '👍'}],
  [MINSU, 11, '14:02', '앱 화면도 넣으면 어때요?'],
  [MINSU, 11, '14:03', '두 장 골라 봤어요', {photos: ['photo-d', 'photo-h']}],
  [ME, 11, '14:10', '좋아요. 앱 화면은 진짜 화면만 쓸게요'],
  [SEOYEON, 5, '13:05', '배너 문구 정했어요?'],
  [ME, 5, '13:07', '「사람과 에이전트가 같이 쓰는 메신저」로 갈까 해요'],
  [SEOYEON, 5, '13:08', '짧고 좋네요'],
  [SEOYEON, 5, '13:08', '배너 아래에 받기 단추 하나만 두면 끝이에요', {reaction: '👀', replies: 2}],
  [ME, 5, '13:20', '오늘 안에 올릴게요. PR도 같이 열어 둘게요'],
  [ME, 5, '18:42', '올렸어요! 확인 부탁드려요'],
  [SEOYEON, 5, '18:55', '퇴근길에 봤는데 배너가 바로 눈에 들어와요', {reaction: '🙏'}],
  [SEOYEON, 1, '09:12', '월요일 회의에서 배너 칭찬 많이 받았어요 👏'],
  [ME, 1, '09:14', '다행이에요. 다음은 손 흔드는 그림이에요'],
  [ME, 1, '09:15', '초안이에요', {photos: ['photo-solo']}],
  [SEOYEON, 1, '09:16', '와 이거 움직이는 거죠?'],
  [ME, 1, '09:17', '네, 2.7초짜리예요. 받기 단추 위에 서 있어요'],
  [MINSU, 1, '14:20', '받기 페이지 문장도 다듬어 두었어요'],
  [SEOYEON, 1, '16:30', '결제 화면에서 가끔 오류가 난대요. 쿠폰 칸을 비웠을 때 같아요'],
  [ME, 1, '16:32', '김인턴한테 맡겨 둘게요'],
  [INTERN, 1, '17:05', '원인을 찾았어요. 빈 칸을 0원으로 읽고 있었어요. PR 올려 두었어요', {reaction: '👍'}],
  [SEOYEON, 1, '17:06', '빠르다'],
  [SEOYEON, 0, '09:02', '좋은 아침이에요'],
  [SEOYEON, 0, '09:02', '오늘 공개 전에 확인할 것 세 가지만 정리해 주실 수 있어요?'],
  [ME, 0, '09:05', '네! 배너, 받기 단추, 폰 글자 크기요'],
  [ME, 0, '09:06', '배너는 낮과 밤 둘 다 봤고요, 받기 단추는 맥 두 종류에서 눌러 봤어요. 폰 글자 크기만 남았어요'],
  [SEOYEON, 0, '09:08', '폰은 제가 볼게요'],
  [ME, 0, '09:08', '고마워요'],
  [SEOYEON, 0, '09:24', '글자 크게 해도 안 잘려요. 배너도 그대로고요'],
  [ME, 0, '09:25', '그럼 오늘 다섯 시에 공개해요'],
  [SEOYEON, 0, '09:26', '좋아요, 공지는 제가 쓸게요'],
];

const idOf = (seq: number) => `00000000-0000-7000-8000-00000000e${String(seq).padStart(3, '0')}`;
const REACTIONS: ReactionMap = {};
const MESSAGES: Message[] = LINES.map(([authorMemberId, daysAgo, clock, body, more], index) => {
  const seq = index + 1;
  const id = idOf(seq);
  const createdAtMs = at(daysAgo, clock) + index;
  if (more?.reaction !== undefined) REACTIONS[id] = {[more.reaction]: [authorMemberId === ME ? SEOYEON : ME]};
  return {
    id,
    channelId: CHANNEL,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId,
    type: 'text',
    body,
    state: 'sent',
    createdAtMs,
    ...(more?.photos === undefined
      ? null
      : {attachments: more.photos.map(photo => ({id: photo, name: `${photo}.png`, mime: 'image/png', sizeBytes: 240_000}))}),
    ...(more?.replies === undefined
      ? null
      : {thread: {reply_count: more.replies, last_reply_seq: seq, last_reply_at: createdAtMs + 60_000, participant_ids: [SEOYEON, ME], participant_count: 2}}),
  } as Message;
});

type Server = 'answers' | 'silent' | 'refuses';

/** 이 표면이 부르는 두 길(검색 · 이력)에만 답한다. 사진 바이트는 `photo-stub.mjs` 로 흘려보낸다. */
function answerFrom(mode: {current: Server}): void {
  const original = globalThis.fetch;
  const reply = (status: number, body: unknown) => ({status, ok: status < 300, text: async () => JSON.stringify(body)}) as unknown as Response;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes('/search/messages') && !/\/messages(\?|$)/.test(url)) return url.includes('/attachments/') ? original(input, init) : reply(404, {});
    if (mode.current === 'silent') return new Promise<Response>(() => {});
    await new Promise(resolve => setTimeout(resolve, 220));
    if (mode.current === 'refuses') return reply(500, {error: {code: 'internal'}});
    if (!url.includes('/search/messages')) return reply(200, {messages: [], nextBefore: null});
    const asked = new Map(
      url
        .slice(url.indexOf('?') + 1)
        .split('&')
        .map(pair => pair.split('=').map(part => decodeURIComponent(part.replace(/\+/g, ' '))) as [string, string]),
    );
    const term = (asked.get('q') ?? '').toLowerCase();
    const hits = MESSAGES.filter(message => {
      const author = asked.get('author');
      return (
        (message.body ?? '').toLowerCase().includes(term) &&
        (author === undefined || uuidEq(author, message.authorMemberId)) &&
        message.createdAtMs >= Number(asked.get('from') ?? 0) &&
        message.createdAtMs < Number(asked.get('to') ?? Number.MAX_SAFE_INTEGER)
      );
    })
      .reverse()
      .map(({id, seq, authorMemberId, createdAtMs, body}) => ({
        channelId: CHANNEL,
        messageId: id,
        seq,
        authorMemberId,
        createdAtMs,
        snippet: body ?? '',
        matchOffset: Array.from((body ?? '').slice(0, (body ?? '').toLowerCase().indexOf(term))).length,
      }));
    return reply(200, {hits, totalCount: hits.length});
  }) as typeof fetch;
}

type Step = (search: ConversationSearch) => void;
const open: Step = search => search.open();
const type = (query: string): Step => search => search.setQuery(query);
const pickNth = (nth: number): Step => search => {
  const hit = search.hits[nth];
  if (hit !== undefined) search.pick(hit.messageId);
};
const LAST_WEEK: Step = search => search.setDateFilter({kind: 'preset', preset: 'last7Days'});

/** 장면마다 차례로 하는 일. 한 걸음 사이는 `STEP_MS` 다. */
const SCENES: Record<string, {steps: Step[]; server?: Server; online?: boolean; sheet?: 'person' | 'date'}> = {
  live: {steps: []},
  entry: {steps: []},
  'entry-channel': {steps: []},
  idle: {steps: [open]},
  results: {steps: [open, type('배너')]},
  hit: {steps: [open, type('배너'), pickNth(3)]},
  refold: {steps: [open, type('배너'), pickNth(3), search => search.refold()]},
  person: {steps: [open, search => search.setAuthorMemberId(SEOYEON)]},
  filters: {steps: [open, type('배너'), search => search.setAuthorMemberId(SEOYEON), LAST_WEEK]},
  empty: {steps: [open, type('영수증')]},
  'empty-filters': {steps: [open, type('영수증'), LAST_WEEK]},
  short: {steps: [open, type('배')]},
  searching: {steps: [open, type('배너')], server: 'silent'},
  error: {steps: [open, type('배너')], server: 'refuses'},
  offline: {steps: [open, type('배너')], server: 'silent', online: false},
  'person-sheet': {steps: [open], sheet: 'person'},
  'date-sheet': {steps: [open], sheet: 'date'},
};
const STEP_MS = 1400;

const noop = () => {};
const NO_TOP = {paddingTop: 0} as const;

export function ConversationSearchSurface({which}: {which: string}): React.JSX.Element {
  const tags = which.replace('+back', '').split('-');
  const has = (tag: string) => tags.includes(tag);
  const name = tags.filter(tag => !['ch', 'agent', '360'].includes(tag)).join('-');
  const scene = SCENES[name] ?? SCENES.live!;
  const [client] = useState(() => new QueryClient());
  const server = useRef<Server>(scene.server ?? 'answers');
  useState(() => {
    answerFrom(server);
    rememberSearch(recentsScope(WS, ME), '공개', CHANNEL);
    rememberSearch(recentsScope(WS, ME), '배너', CHANNEL);
    return null;
  });
  usePinnedServerBase(photoStubBase());
  // 폭 360 인 기기는 시뮬레이터에 없다. 말풍선은 창 폭으로 제 폭을 정하므로 창이 답하는 값도 함께 줄인다.
  useState(() => {
    if (has('360')) Dimensions.set({window: {...Dimensions.get('window'), width: NARROW}, screen: Dimensions.get('screen')});
    return null;
  });
  const conversation = (
    <Conversation scene={scene} kind={has('ch') || name === 'entry-channel' ? 'public' : 'dm'} peerId={has('agent') || name === 'entry' ? INTERN : SEOYEON} />
  );
  return <QueryClientProvider client={client}>{has('360') ? <View style={frame.narrow}>{conversation}</View> : conversation}</QueryClientProvider>;
}

function Conversation({scene, kind, peerId}: {scene: (typeof SCENES)[string]; kind: 'dm' | 'public'; peerId: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const {fontScale} = useWindowDimensions();
  const [headerHeight, setHeaderHeight] = useState<number>(CONV.headHeight);
  const [sheet, setSheet] = useState<'person' | 'date' | null>(null);
  const [jump, setJump] = useState<TimelineJump | null>(null);
  const jumpRef = useRef(jump);
  jumpRef.current = jump;
  const restoring = useRef(false);
  const topInset = insets.top + headerHeight;
  const tailGap = conversationTailHeight(fontScale);

  const landingFor = useRef<SearchUnfold['landingFor']>(() => undefined);
  const fire = useCallback((next: Omit<TimelineJump, 'token'>) => setJump(current => ({...next, token: (current?.token ?? 0) + 1})), []);
  const onJump = useCallback(
    (hit: {messageId: string; seq: number}) => {
      restoring.current = false;
      fire({messageId: hit.messageId, seq: hit.seq, search: true, landing: landingFor.current(hit.messageId)});
    },
    [fire],
  );
  const search = useConversationSearch({
    workspaceId: WS,
    memberId: ME,
    channelId: CHANNEL,
    messages: MESSAGES,
    oldestSeq: 1,
    reachedStart: true,
    nowMs: NOW,
    online: scene.online ?? true,
    onJump,
  });
  const searchRef = useRef(search);
  searchRef.current = search;
  const onRestore = useCallback(
    (place: SearchPlace) => {
      restoring.current = true;
      fire({messageId: place === 'end' ? '' : place.messageId, seq: null, landing: place === 'end' ? 'end' : {top: place.top}});
    },
    [fire],
  );
  const onLanded = useCallback(() => {
    if (restoring.current) {
      restoring.current = false;
      setJump(null);
      searchRef.current.restored();
    } else if (jumpRef.current !== null) searchRef.current.confirmJump(jumpRef.current.messageId);
  }, []);
  const spread = useSpreadSwap(useReduceMotionRef());
  const keyboardHeight = useKeyboardHeight();
  const unfold = useSearchUnfold({
    search,
    spread,
    conversationKey: CHANNEL,
    lift: keyboardHeight === 0 ? 0 : keyboardPaneLift(keyboardHeight, insets.bottom),
    topInset,
    onRestore,
  });
  landingFor.current = unfold.landingFor;

  useEffect(() => {
    const timers = scene.steps.map((step, index) => setTimeout(() => step(searchRef.current), STEP_MS * (index + 1)));
    if (scene.sheet !== undefined) timers.push(setTimeout(() => setSheet(scene.sheet!), STEP_MS * 2));
    return () => timers.forEach(clearTimeout);
  }, [scene]);

  const {view, currentId, settledQuery, authorMemberId, dateFilter} = search;
  const highlight = useMemo(
    () => (view !== 'hit' ? null : {query: settledQuery, currentId, shows: foundIn({query: settledQuery, authorMemberId, date: dateFilter, nowMs: NOW})}),
    [view, settledQuery, currentId, authorMemberId, dateFilter],
  );
  const people = (kind === 'dm' ? [ME, peerId] : [ME, SEOYEON, MINSU, INTERN]).map(memberId => ({
    memberId,
    isSelf: memberId === ME,
    name: memberId === ME ? formatMessage('mobile.convSearch.authorSelf') : DIRECTORY.byId.get(memberId)?.displayName ?? '',
  }));
  const personLabel = people.find(one => authorMemberId !== null && uuidEq(one.memberId, authorMemberId))?.name ?? null;
  const dateLabel = dateFilter?.kind === 'preset' ? formatMessage(datePresetLabelKey(dateFilter.preset)) : null;

  return (
    <Screen style={[NO_TOP, styles.screen]}>
      <AppBackground />
      <View collapsable={false} style={styles.fill}>
        <View pointerEvents="box-none" style={styles.header} onLayout={event => setHeaderHeight(event.nativeEvent.layout.height - insets.top)}>
          <ConversationHeader
            title={kind === 'dm' ? DIRECTORY.byId.get(peerId)?.displayName ?? '' : '릴리스'}
            memberCount={kind === 'dm' ? undefined : '6명'}
            kind={kind}
            peerId={kind === 'dm' ? peerId : null}
            peerStatusTone={kind === 'dm' ? 'ok' : null}
            directory={DIRECTORY}
            onBack={noop}
            onOpenMenu={noop}
            onOpenInfo={noop}
            onOpenSearch={search.open}
            searchRow={
              search.active ? (
                <ConversationSearchRow
                  query={search.query}
                  onChangeQuery={search.setQuery}
                  onSubmit={search.submit}
                  onFocus={search.refold}
                  onClose={search.close}
                  onWipe={search.wipe}
                  isDm={kind === 'dm'}
                  directory={DIRECTORY}
                  personId={authorMemberId}
                  personLabel={personLabel}
                  dateLabel={dateLabel}
                  onClearPerson={() => search.setAuthorMemberId(null)}
                  onClearDate={() => search.setDateFilter(null)}
                  searching={search.searching}
                  tooShort={search.tooShort}
                  count={view === 'list' ? search.count : null}
                />
              ) : undefined
            }
          />
        </View>
        <ConversationLayout
          resetPanel={search.active}
          holdDown={unfold.holdDown}
          floor={palette.backdrop === 'canvas' && !search.active ? conversationFloor(palette) : undefined}
          list={
            <>
              <SpreadPane side="timeline" spread={spread}>
                <Timeline
                  messages={MESSAGES}
                  reactions={REACTIONS}
                  directory={DIRECTORY}
                  status="ready"
                  channelKind={kind}
                  myMemberId={ME}
                  nowMs={NOW}
                  channelId={CHANNEL}
                  reachedStart
                  tailGap={tailGap}
                  contentTopInset={topInset}
                  topPillInset={topInset}
                  jumpPills
                  hideJumpLatest={view === 'hit' || view === 'list'}
                  jumpTarget={jump ?? undefined}
                  onJumpLanded={onLanded}
                  searchHighlight={highlight}
                />
              </SpreadPane>
              {unfold.mounted ? (
                <SpreadPane side="fold" spread={spread} over>
                  <ConversationSearchFold
                    hits={unfold.hits}
                    query={unfold.query}
                    messages={MESSAGES}
                    directory={DIRECTORY}
                    myMemberId={ME}
                    channelKind={kind}
                    nowMs={NOW}
                    topInset={topInset}
                    tailGap={tailGap}
                    currentId={currentId}
                    shown={spread.shown === 'fold'}
                    hasMore={search.hasMore}
                    loadingMore={search.loadingMore}
                    moreFailed={search.moreFailed}
                    onLoadMore={search.loadMore}
                    onRetryMore={search.retry}
                    onPick={search.pick}
                    onReflow={spread.reflow}
                  />
                </SpreadPane>
              ) : null}
            </>
          }
          composer={
            <>
              {search.active ? (
                <ConversationSearchBar
                  open={view === 'hit'}
                  position={search.position}
                  canOlder={search.canOlder}
                  canNewer={search.canNewer}
                  loadingMore={search.loadingMore}
                  onOlder={search.older}
                  onNewer={search.newer}
                  onRefold={search.refold}
                  directory={DIRECTORY}
                  people={people}
                  personId={authorMemberId}
                  personLabel={personLabel}
                  dateLabel={dateLabel}
                  onPickPerson={search.setAuthorMemberId}
                  onPickDate={search.setDateFilter}
                  onOpenSheet={setSheet}
                  recents={search.query === '' && !search.hasFilter ? search.recent : []}
                  onPickRecent={search.pickRecent}
                />
              ) : null}
              <View style={search.active ? COMPOSER_HIDDEN : undefined}>
                <Composer
                  recipient={kind === 'dm' ? 'person' : 'place'}
                  channelLabel={kind === 'dm' ? '박서연' : '릴리스'}
                  directory={DIRECTORY}
                  draftKey="measure:conv-search"
                  attachmentTarget={{workspaceId: WS, channelId: CHANNEL}}
                  onSend={noop}
                />
              </View>
            </>
          }
        />
        {search.note !== null ? (
          <ConversationSearchNotePill
            note={search.note}
            filtered={search.hasFilter}
            onClearFilters={search.clearFilters}
            onContinue={search.continueSearch}
            onRetry={search.retry}
          />
        ) : null}
      </View>
      {sheet === 'person' ? (
        <ConversationSearchPersonSheet
          memberIds={people.map(one => one.memberId)}
          directory={DIRECTORY}
          selfMemberId={ME}
          selectedMemberId={authorMemberId}
          onPick={search.setAuthorMemberId}
          onClose={() => setSheet(null)}
        />
      ) : null}
      {sheet === 'date' ? (
        <ConversationSearchDateSheet selectedDate={dateFilter} nowMs={NOW} onPick={search.setDateFilter} onClose={() => setSheet(null)} />
      ) : null}
    </Screen>
  );
}

const NARROW = 360;
const frame = StyleSheet.create({narrow: {flex: 1, width: NARROW, alignSelf: 'center', overflow: 'hidden'}});

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    fill: {flex: 1},
    header: {position: 'absolute', top: 0, left: 0, right: 0, zIndex: 1},
    // `ConversationScreen` 의 `screen` 과 같은 바닥이다.
    screen:
      color.backdrop === 'image'
        ? {backgroundColor: color.bg}
        : {experimental_backgroundImage: `linear-gradient(180deg, ${color.canvasTop} 0%, ${conversationFloor(color)} 25%)`},
  });
