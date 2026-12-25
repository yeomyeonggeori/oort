import type {Channel, MessageSearchHit, RosterMember} from '@momo/core/lib/api';
import {makeDirectory, memberNameParts} from '@momo/core/features/workspace/directory';
import React from 'react';
import {ScrollView, StyleSheet, Text, useWindowDimensions} from 'react-native';
import {Screen, STACK_PILL_SCALE} from '../src/design/atoms';
import {feedChannelSource, FeedListRow, FeedWell} from '../src/design/feedRowParts';
import {useStyles} from '../src/design/theme';
import {font, line, space, type Palette} from '../src/design/tokens';
import {useFormatMessage} from '../src/i18n/useFormatMessage';
import {ConversationPickerSheet, type PickerItem} from '../src/features/search/ConversationPickerSheet';
import {
  highlightParts,
  matchChannels,
  matchPeople,
  suggestChannels,
  suggestPeople,
  type MatchRanges,
  type SearchKind,
} from '../src/features/search/localSearch';
import {ResultRow, type RecentSearchRow, type RecentTile} from '../src/features/search/SearchRows';
import type {MessageSearch} from '../src/features/search/useMessageSearch';
import {SearchView} from '../src/screens/SearchScreen';
import type {SearchPhase} from '@momo/core/features/search/searchModel';

// =============================================================================
// 검색 탭의 캡처 표면 (#5365 · #7513 IFS-3). 서버 없이 **배송되는 `SearchView` 와 `ConversationPickerSheet`** 에 장면을 건넨다 — 옛 `SearchBody` 하네스와
// 같은 방법이다(서버가 주지 않는 빈 결과·오류·찬 최근 목록·제안·한 대화 0건을 사진으로 남긴다). 사람·채널은 지어낸 이름이다.
//
//   -momoMeasure SEARCH-HOME | SEARCH-SUGGEST | SEARCH-ALL | SEARCH-MESSAGES | SEARCH-SCOPED-EMPTY | SEARCH-SCOPED-LONG | SEARCH-PICKER | SEARCH-S4
//   (라이트: LIGHT-SEARCH-…)
//   (옛 이름 SEARCH-IDLE · SEARCH-SEARCHING · SEARCH-EMPTY · SEARCH-ERROR · SEARCH-RESULTS 는 같은 화면의 해당 상태다)
// =============================================================================

const WS = '00000000-0000-7000-8000-0000000fe001';
const SELF_ID = '00000000-0000-7000-8000-0000000fe0aa';

function person(
  index: number,
  displayName: string,
  handle: string,
  kind: 'human' | 'agent' = 'human',
): RosterMember {
  return {
    id: `00000000-0000-7000-8000-0000000fe0${index.toString(16).padStart(2, '0')}`,
    workspaceId: WS,
    kind,
    status: 'active',
    displayName,
    handle,
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

const ME: RosterMember = {...person(0xaa, '나', 'me'), id: SELF_ID};
const INTERN = person(1, '김인턴', 'kim-intern', 'agent');
const HARU = person(2, '하루', 'haru');
const DAON = person(3, '다온', 'daon');
const SAEBOM = person(4, '새봄', 'saebom');
const LUNA = person(5, '루나', 'luna');
const LUNA_HELPER = person(6, '루나 도우미', 'luna-helper', 'agent');
const ROSTER = [ME, INTERN, HARU, DAON, SAEBOM, LUNA, LUNA_HELPER];
const DIRECTORY = makeDirectory(ROSTER);

function channel(index: number, name: string, kind: 'public' | 'private'): Channel {
  return {
    id: `00000000-0000-7000-8000-0000000fc0${index.toString(16).padStart(2, '0')}`,
    workspaceId: WS,
    kind,
    name,
    muted: false,
  };
}

function dm(index: number, peer: RosterMember): Channel {
  return {
    id: `00000000-0000-7000-8000-0000000fd0${index.toString(16).padStart(2, '0')}`,
    workspaceId: WS,
    kind: 'dm',
    memberIds: [SELF_ID, peer.id],
    muted: false,
  };
}

const LAUNCH = channel(1, '출시-준비', 'public');
const LUNA_PROJECT = channel(2, '루나-프로젝트', 'public');
const LUNA_DESIGN = channel(3, '루나-디자인', 'private');
const LUNCH = channel(4, '점심', 'public');
const LONG_SCOPE = channel(5, '루나-design-system-릴리스-노트-자동화-검토-채널', 'public');
const CHANNELS = [LAUNCH, LUNA_PROJECT, LUNA_DESIGN, LUNCH];
const DMS = [dm(1, INTERN), dm(2, HARU), dm(3, DAON)];

const RECENT_TILES: RecentTile[] = [
  {channelId: DMS[0].id, title: '김인턴', kind: 'dm', faceId: INTERN.id},
  {channelId: DMS[1].id, title: '하루', kind: 'dm', faceId: HARU.id},
  {channelId: LAUNCH.id, title: LAUNCH.name ?? '', kind: 'channel', faceId: null},
  {channelId: DMS[2].id, title: '다온', kind: 'dm', faceId: DAON.id},
  {channelId: LUNA_PROJECT.id, title: LUNA_PROJECT.name ?? '', kind: 'channel', faceId: null},
  {channelId: LUNCH.id, title: LUNCH.name ?? '', kind: 'channel', faceId: null},
];
// 최근 검색은 대화 안 검색과 한 목록이다(#5384): 한 대화 안에서 찾은 줄은 범위 칩과 함께 선다.
const RECENT_SEARCHES: RecentSearchRow[] = [
  {query: '배포 일정', channelId: LAUNCH.id, scope: {title: LAUNCH.name ?? '', isPrivate: false}},
  {query: '루나', channelId: null, scope: null},
  {query: '롤백 계획', channelId: LUNA_PROJECT.id, scope: {title: LUNA_PROJECT.name ?? '', isPrivate: false}},
  {query: '점심 메뉴', channelId: null, scope: null},
];

const NOW = 1_730_800_000_000;
const DAY = 86_400_000;
function hit(
  index: number,
  channelId: string,
  author: RosterMember,
  ageDays: number,
  snippet: string,
): MessageSearchHit {
  return {
    channelId,
    messageId: `measure-search-m-${index}`,
    seq: 100 + index,
    authorMemberId: author.id,
    createdAtMs: NOW - ageDays * DAY,
    snippet,
    matchOffset: Array.from(snippet).indexOf('루'),
  };
}
const HITS: MessageSearchHit[] = [
  hit(1, LAUNCH.id, HARU, 0, '루나 쪽 배포는 내일 오전으로 잡았어요. 확인 부탁해요.'),
  hit(2, LUNA_PROJECT.id, DAON, 1, '루나 시안 새 버전 올렸어요. 색만 한 번 더 봐 주세요.'),
  hit(3, DMS[0].id, INTERN, 2, '말씀하신 루나 일정표를 정리해서 보내 드렸어요.'),
  hit(4, LUNCH.id, SAEBOM, 2, '루나 근처에 새로 생긴 식당 같이 가 볼래요?'),
  hit(5, LUNA_PROJECT.id, HARU, 3, '다음 주 루나 데모 준비는 제가 맡을게요.'),
];

const ALL_CHANNELS = [...CHANNELS, ...DMS];

function messageSearch(
  query: string,
  phase: SearchPhase,
  hits: MessageSearchHit[] = [],
): MessageSearch {
  return {
    query,
    setQuery: () => {},
    setQueryNow: () => {},
    phase,
    settledQuery: query,
    hits,
    hasMore: hits.length > 0,
    loadingMore: false,
    loadMore: () => {},
    retry: () => {},
  };
}

const PICKER_ITEMS: PickerItem[] = [
  ...CHANNELS.map(c => ({
    id: c.id,
    title: c.name ?? '',
    subtitle: c.kind === 'private' ? '비공개 채널' : '공개 채널',
    kind: c.kind === 'private' ? ('private' as const) : ('channel' as const),
    faceId: null,
  })),
  {id: DMS[0].id, title: '김인턴', subtitle: '에이전트', kind: 'dm', faceId: INTERN.id},
  {id: DMS[1].id, title: '하루', subtitle: '다이렉트 메시지', kind: 'dm', faceId: HARU.id},
  {id: DMS[2].id, title: '다온', subtitle: '다이렉트 메시지', kind: 'dm', faceId: DAON.id},
];

export type SearchSurfaceWhich =
  | 'home'
  | 'suggest'
  | 'all'
  | 'messages'
  | 'scoped-empty'
  | 'scoped-long'
  | 'picker'
  | 'searching'
  | 'empty'
  | 'error'
  | 's4';

/**
 * S4 파일 결과 시험·캡처 전용 틀(#7513 AC6 · Q13).
 *
 * 서버에 파일 검색 경로가 없으므로(ADR-0201) 실제 검색 탭(`SearchScreen`)에는 파일 칩·파일 결과·파일 요청을 두지 않고
 * 표본 하네스와 계약 시험에서만 이 틀을 확인한다.
 */
export function SearchFileSpecimen({
  fileName = '루나-일정표.pdf',
  ranges = [[0, 2]],
  source = '다온 · #루나-프로젝트',
  date = '2026. 11. 4.',
  meta = 'PDF · 2.4MB',
}: {
  fileName?: string;
  ranges?: MatchRanges;
  source?: string;
  date?: string;
  meta?: string;
} = {}): React.JSX.Element {
  const styles = useStyles(buildSpecimenStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  const parts = highlightParts(fileName, ranges);
  return (
    <FeedWell testID="search-s4-specimen-card">
      <FeedListRow
        lead={{kind: 'tile', icon: 'file', tone: 'neutral'}}
        title={
          <Text
            lineBreakStrategyIOS="hangul-word"
            numberOfLines={largeType ? 2 : 1}
            style={styles.fileTitle}>
            {parts.map((part, index) =>
              part.match ? (
                <Text key={index} style={styles.fileMatch} testID="search-s4-match">
                  {part.text}
                </Text>
              ) : (
                part.text
              ),
            )}
          </Text>
        }
        source={source}
        time={date}
        preview={meta}
        accessibilityLabel={formatMessage('search.row.fileLabel', {
          name: fileName,
          source,
          date,
          meta,
        })}
        onPress={() => {}}
        testID="search-s4-specimen"
      />
    </FeedWell>
  );
}

/** `which` 장면 하나. 어느 것이든 같은 `SearchView` 를 그린다 — 다른 것은 데이터뿐이다. */
export function SearchSurface({which}: {which: SearchSurfaceWhich}): React.JSX.Element {
  const styles = useStyles(buildSpecimenStyles);
  const formatMessage = useFormatMessage();
  if (which === 's4') {
    return (
      <Screen>
        <ScrollView contentContainerStyle={styles.s4Scroll} testID="search-s4-surface">
          <SearchFileSpecimen />
        </ScrollView>
      </Screen>
    );
  }
  const home = which === 'home' || which === 'suggest';
  const scopedEmpty = which === 'scoped-empty';
  const scopedLong = which === 'scoped-long';
  const query = home
    ? ''
    : scopedEmpty
      ? '회의록2'
      : scopedLong
        ? '루나'
        : which === 'empty'
          ? '없는말'
          : '루나';
  const kind: SearchKind | null =
    which === 'messages' || which === 'picker' || scopedEmpty || scopedLong ? 'messages' : null;
  const phase: SearchPhase =
    which === 'searching'
      ? 'searching'
      : which === 'empty' || scopedEmpty
        ? 'empty'
        : which === 'error'
          ? 'error'
          : home
            ? 'idle'
            : 'results';
  const hits = phase === 'results' ? HITS : [];
  const search = messageSearch(query, phase, hits);
  const showsLocal = which !== 'empty' && !scopedEmpty && !scopedLong && !home;
  const scope = scopedEmpty
    ? {id: LAUNCH.id, title: LAUNCH.name ?? '', isPrivate: false}
    : scopedLong
      ? {id: LONG_SCOPE.id, title: LONG_SCOPE.name ?? '', isPrivate: false}
      : null;
  return (
    <>
      <Screen>
        <SearchView
          search={search}
          directory={DIRECTORY}
          kind={kind}
          onKind={() => {}}
          onExit={() => {}}
          onSubmit={() => {}}
          inputLabel="measure"
          scope={scope}
          onPickScope={() => {}}
          onClearScope={() => {}}
          channels={showsLocal ? matchChannels(CHANNELS, query, 'ko-KR') : []}
          people={showsLocal ? matchPeople(ROSTER, SELF_ID, query) : []}
          suggestedChannels={suggestChannels(CHANNELS)}
          suggestedPeople={suggestPeople(ROSTER, SELF_ID)}
          localPending={false}
          recentTiles={which === 'suggest' ? [] : RECENT_TILES}
          recentSearches={which === 'suggest' ? [] : RECENT_SEARCHES}
          onOpenRecent={() => {}}
          onPickRecentSearch={() => {}}
          onRemoveRecentSearch={() => {}}
          onClearRecentSearches={() => {}}
          onOpenChannel={() => {}}
          onOpenPerson={() => {}}
          onOpenSuggestedChannel={() => {}}
          onOpenSuggestedPerson={() => {}}
          renderMessage={item => (
            <ResultRow
              key={item.messageId}
              hit={item}
              query={query}
              channelTitle={feedChannelSource({
                channel: ALL_CHANNELS.find(c => c.id === item.channelId),
                formatMessage,
              })}
              authorName={memberNameParts(DIRECTORY, item.authorMemberId, '').name}
              directory={DIRECTORY}
              onPress={() => {}}
            />
          )}
          dmFailure={null}
          clearance={0}
        />
      </Screen>
      {which === 'picker' ? (
        <ConversationPickerSheet
          items={PICKER_ITEMS}
          directory={DIRECTORY}
          selectedId={null}
          onPick={() => {}}
          onClose={() => {}}
        />
      ) : null}
    </>
  );
}

const buildSpecimenStyles = (color: Palette) =>
  StyleSheet.create({
    s4Scroll: {
      paddingVertical: space.lg,
    },
    fileTitle: {
      flexShrink: 1,
      fontSize: font.body,
      lineHeight: line.heading,
      fontWeight: '600',
      color: color.text,
    },
    fileMatch: {
      color: color.text,
      fontWeight: '700',
      backgroundColor: color.accentSurfaceStrong,
    },
  });
