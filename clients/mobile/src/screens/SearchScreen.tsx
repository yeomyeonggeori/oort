import {canBrowseChannelsNow, type BrowseChannel} from '@momo/core/features/channels/browse';
import {isSearchable} from '@momo/core/features/search/searchModel';
import {rosterLoaded} from '@momo/core/features/sidebar/goneDm';
import {
  channelLabel,
  channelLabelParts,
  dmAgentNote,
  dmFace,
  dmPeer,
  idKey,
  labelName,
  labelSpoken,
  memberFor,
  memberNameParts,
  missingMemberLabelKey,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {
  openDirectMessage,
  uuidEq,
  type Channel,
  type MessageSearchHit,
  type RosterMember,
} from '@momo/core/lib/api';
import {useMutation} from '@tanstack/react-query';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  FlatList,
  Image,
  Keyboard,
  ScrollView,
  StyleSheet,
  View,
  type TextInput,
} from 'react-native';
import {
  ErrorState,
  FailureBanner,
  OutlineButton,
  Screen,
  Sentence,
} from '../design/atoms';
import {feedChannelSource, FeedSearchField, FeedWell} from '../design/feedRowParts';
import {CONV_ICONS} from '../design/icons';
import {LiftedPressable} from '../design/LiftedPress';
import {TopBandSpacer, useReportHeaderHeight} from '../design/topBandInset';
import {useStyles} from '../design/theme';
import {
  FEED_ROW,
  font,
  HOME_PANE,
  homeLook,
  line,
  PRESSED_OPACITY,
  radius,
  SAFE_GUTTER,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../design/tokens';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useLocaleService} from '../i18n/useLocaleService';
import {compareChannelNames} from '@momo/core/features/channels/nameCollation';
import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {notJoinedMatches, useHomeBrowseCandidates} from '../features/channelBrowse/useChannelBrowse';
import {LoadFailureBox} from '../features/connection/LoadFailureBox';
import {useReadFailureOf, type ReadFailure} from '../features/connection/readFailure';
import {HoldDimLayer} from '../features/conversation/holdDim';
import type {HomeRow} from '../features/home/latest/homeRows';
import type {HomeShelf} from '../features/home/latest/homeShelf';
import {ConversationPickerSheet, type PickerItem} from '../features/search/ConversationPickerSheet';
import {
  matchChannels,
  matchPeople,
  matchRooms,
  peopleHits,
  PREVIEW_COUNT,
  previewOf,
  suggestChannels,
  suggestPeople,
  type ChannelMatch,
  type PeopleHit,
  type PersonMatch,
  type RoomMatch,
  type SearchKind,
} from '../features/search/localSearch';
import {recentScopeOf} from '../features/search/recentScope';
import {
  forgetSearch,
  forgetSearches,
  recentsScope,
  rememberSearch,
  useSearchRecents,
} from '../features/search/searchRecents';
import {
  ChannelRow,
  GroupHeader,
  KindChips,
  NotJoinedChannels,
  PersonRow,
  RecentConversations,
  RecentSearches,
  ResultRow,
  RoomRow,
  SCOPE_CHIP_TOKEN,
  ScopeChips,
  SearchEmptyState,
  SkeletonRows,
  SuggestedChannels,
  SuggestedPeople,
  type RecentSearchRow,
  type RecentTile,
} from '../features/search/SearchRows';
import {ShelfRows, type ShelfKind} from '../features/search/ShelfRows';
import {useMessageSearch, type MessageSearch} from '../features/search/useMessageSearch';
import type {SearchHit} from '../features/search/useSearchWiring';
import {useChannels, useDirectory, useRememberOpenedDm} from '../features/workspace/queries';
import {useHomeShelf} from '../shell/HomeDock';
import {useTabBarClearance} from '../shell/ShellChrome';
import {useSession} from '../session/useSession';
import {HOME, HOME_TOP, openDmFailureCopy} from './SidebarScreen';

// =============================================================================
// 찾기 (#5365 · #8126). 대화와 사람 · 채널 · 메시지를 한 입력칸에서 찾는다. 홈의 찾기 단추가 연다.
//
// ## 무엇이 어디서 오는가
//
//   대화들      칩만 고르고 아직 치지 않았을 때 서는 홈의 줄. 홈이 내준다(`HomeShelf`) — 마지막 글을 여기서 따로 읽지 않는다.
//   채널·사람   폰이 이미 받아 둔 목록(`useChannels`·`useDirectory`)에서 글자마다 바로 거른다. 규칙은 순수 모듈 `localSearch`. 「사람」에는 사람의 줄로 닿지 않는
//               대화(셋 이상이 든 대화 · 상대가 나간 1:1, 숨긴 것도)가 함께 선다(`matchRooms`).
//   못 든 채널  참여하지 않은 공개 채널(`useHomeBrowseCandidates`). 결과 아래에 서고 누르면 채널 둘러보기가 열린다. 둘러볼 수 있는 사람에게만 있다.
//   메시지      서버(`useMessageSearch`, 250ms 뒤). 규칙·판정은 코어 `searchModel` 이다.
//   최근        이 기기에만 남긴다(`searchRecents`). 서버는 모른다. 최근 검색은 대화 안 검색과 **한 목록**이고, 한 대화 안에서 찾은 줄은 범위 칩과 함께 서며 누르면 그 범위로 다시 찾는다(#5384).
//
// 화면은 **상태를 조립하지 않는다.** 메시지 쪽 상태는 코어 `searchPhase` 가 돌려준 값 하나만 보고 그린다: 조건문을 화면에서
// 모으면 「로딩이면서 오류」 같은 조합이 생기고 그중 몇은 화면에서만 재현된다. 오류를 로딩보다 먼저 보지 않는 순서도 그 판정에
// 들어 있다.
//
// ## 입력값은 동기다
//
// `search.query` 는 키 입력마다 그 자리에서 바뀌어 그대로 `value` 로 돌아온다(`useMessageSearch` 머리말). 한글 조합이 이 값이
// 한 틱 늦어지는 순간 끊긴다. 채널·사람 걸러내기도 같은 값을 **동기로** 읽는다 — 네트워크도 디바운스도 없다.
//
// ## 머리와 칩 (#8126, 확정 시안 phone-home-3)
//
// 머리는 입력칸과 오른쪽 X 뿐이고 홈의 머리와 같은 줄에 선다. 칸 안 지우기는 검색어만, X 는 모두 비우고 홈으로 간다. 하단 줄의 홈을 눌러도 홈이고, 이때 친 말은 남는다.
// 칩(안 읽음 · 채널 · 사람 · 에이전트 · 메시지)은 하나만 고르고 다시 누르면 풀린다. 고르지 않으면 전부다.
//
// 열면 자판이 바로 뜬다. 말을 들고 열렸거나(예전 목록의 「메시지에서 찾기」) 결과에서 연 대화에서 돌아온 것이면 뜨지 않는다 — 결과를 덮는다.
//
// ## 결과를 누르면
//
// 메시지는 그 대화의 그 메시지로(채널 id·메시지 id·seq 를 함께 넘긴다 — 아직 안 불러온 글이면 대화가 그렇다고 말한다, B12 R2
// High-3), 채널은 그 채널로, 사람은 그 사람과의 DM 으로 간다(없으면 서버가 만든다). 누른 순간 지금 친 말을 최근 검색에 남긴다.
//
// 결과(사람·채널·메시지·최근 연 대화)를 누르면 **자판을 먼저 내린 뒤** 간다(#5418, 검증 6a). 검색은 탭이라 대화 층이 이 화면 위에 얹힐 뿐 이 화면은 사라지지
// 않는다: 입력칸이 포커스를 쥔 채 가면 자판이 대화 위에 그대로 남아 입력창과 그 위 도크(「찾는 중」·「더 위쪽에 있습니다」)를 덮는다. 열리는 쪽이 아니라 자판을
// 쥔 이 화면이 내린다. 사람은 DM 이 열리는 것을 기다리므로 누른 순간에 한 번, 도착해 이동하는 순간에 한 번 더 내린다(그 사이 입력칸을 다시 눌렀을 수 있다).
//
// ## 이 화면의 이름 (이슈 #1146 N4)
//
// 입력칸의 이름을 손으로 적지 않고 코어의 표면 판정표에서 든다. 이 화면은 사람이 **도착하는 곳**이고, 문을 여는 쪽(사이드바
// 헤더 액션·웹 사이드바 줄·⌘K 항목)과 같은 한 줄에서 이름이 나와야 낡을 때 한쪽만 남지 않는다.
//
// ## 목록은 정방향이다 — 뒤집지 않는다
//
// 검색 결과도 이 규칙에서 예외가 아니다. `__tests__/projectShape.test.ts` 가 `src/` 전체에서 그 단어를 막는데, 그 검사는
// 주석을 걷어내지 않는 **날것의 문자열 검색**이다. 그래서 이 레포는 주석에서도 그 단어를 쓰지 않는다.
// =============================================================================

/** 결과가 가리키는 글. 오래 기다리는 요청의 글은 차례 번호를 모른다. */
interface ResultAnchor {
  messageId: string;
  seq?: number;
}

export default function SearchScreen({
  initialQuery = '',
  active = true,
  visible = active,
  onOpenResult,
  onOpenChannelBrowse,
  onExit,
}: {
  /** What was already typed into the sidebar's filter. See `useMessageSearch`. */
  initialQuery?: string;
  /** 찾기가 열려 있다. 결과에서 연 대화가 덮고 있어도 참이다. */
  active?: boolean;
  /** 찾기가 눈에 보인다. */
  visible?: boolean;
  onOpenResult: (channelId: string, title: string, anchor?: ResultAnchor) => void;
  /** 이 이름으로 채널 둘러보기를 연다. 없으면 참여하지 않은 채널도 없다. */
  onOpenChannelBrowse?: (name: string) => void;
  /** 머리의 X. 셸 밖에서는 없다. */
  onExit?: () => void;
}): React.JSX.Element {
  const {workspaceId, member} = useSession();
  const formatMessage = useFormatMessage();
  const displayLocale = useLocaleService().context.messageLocale;
  const byChannelName = useMemo(() => compareChannelNames(displayLocale), [displayLocale]);
  const [kind, setKind] = useState<SearchKind | null>(null);
  const [scopeId, setScopeId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // 범위는 「메시지」 칩에서만 있다. 칩을 옮겨도 고른 대화는 남아 「메시지」로 돌아오면 그대로다.
  const search = useMessageSearch(workspaceId, initialQuery, {
    channelId: kind === 'messages' && scopeId !== null ? scopeId : undefined,
    enabled: kind === null || kind === 'messages',
  });
  const shelf = useHomeShelf(visible);
  const readFailureOf = useReadFailureOf();

  const input = useRef<TextInput>(null);
  const handedOver = useRef(initialQuery !== '');
  useEffect(() => {
    if (!active) return;
    if (handedOver.current) handedOver.current = false;
    else input.current?.focus();
  }, [active]);
  // 셸 안의 탭이면 바닥 위에 투명하게 서고, 목록 끝을 탭바만큼 비운다(ADR-0189 D1).
  const clearance = useTabBarClearance();
  const channelsQuery = useChannels(workspaceId);
  const {groups} = channelsQuery;
  const directoryQuery = useDirectory(workspaceId);
  const {directory} = directoryQuery;
  const scopeKey = recentsScope(workspaceId, member.id);
  const recents = useSearchRecents(scopeKey);
  const rememberOpenedDm = useRememberOpenedDm(workspaceId);

  const titleFor = useCallback(
    (channelId: string) => {
      const channel = [...groups.channels, ...groups.dms].find(candidate =>
        uuidEq(candidate.id, channelId),
      );
      return channel
        ? channelLabel(formatMessage, channel, directory, member.id)
        : formatMessage('search.row.fallbackTitle');
    },
    [groups, directory, member.id, formatMessage],
  );

  // 검색 결과 줄의 출처 낱말은 인박스와 같은 공용 줄 함수(`feedChannelSource`)로 만든다(#7511).
  const sourceFor = useCallback(
    (channelId: string) => {
      const channel = [...groups.channels, ...groups.dms].find(candidate =>
        uuidEq(candidate.id, channelId),
      );
      return feedChannelSource({channel, formatMessage});
    },
    [groups, formatMessage],
  );

  const trimmed = search.query.trim();
  const channelMatches = useMemo(
    () => (trimmed === '' ? [] : matchChannels(groups.channels, trimmed, displayLocale)),
    [groups.channels, trimmed, displayLocale],
  );
  const peopleMatches = useMemo(
    () => (trimmed === '' ? [] : matchPeople(directory.members, member.id, trimmed)),
    [directory.members, member.id, trimmed],
  );
  // 명부를 받기 전에는 1:1 의 상대도 모르는 사람이라 대화를 찾지 않는다.
  const rosterReady = rosterLoaded(directoryQuery) && directory.members.length > 0;
  const roomMatches = useMemo(
    () => (trimmed === '' || !rosterReady ? [] : matchRooms(formatMessage, groups.dms, directory, member.id, trimmed)),
    [formatMessage, groups.dms, directory, member.id, trimmed, rosterReady],
  );

  // 채널 이름을 찾는 동안만 한 번 읽고, 친 글자로는 여기서 거른다. 읽지 못하면 묶음이 없다.
  const mayBrowse =
    onOpenChannelBrowse !== undefined &&
    canBrowseChannelsNow(rosterLoaded(directoryQuery), memberFor(directory, member.id)?.role);
  const browse = useHomeBrowseCandidates(
    workspaceId,
    mayBrowse && active && trimmed !== '' && (kind === null || kind === 'channels'),
  );
  const notJoined = useMemo(
    () =>
      mayBrowse && browse.data !== undefined
        ? notJoinedMatches(browse.data.channels, new Set(groups.channels.map(channel => idKey(channel.id))), trimmed)
        : [],
    [mayBrowse, browse.data, groups.channels, trimmed],
  );

  // 대화의 이름과, 같은 사람과의 대화가 둘 이상일 때 붙는 옅은 에이전트 이름(#8126 증보 5). 낭독은 모두의 이름을 말한다.
  const namedRoom = useCallback(
    (channel: Channel): {title: string; agentNote?: string; spoken?: string} => {
      const label = channelLabelParts(formatMessage, channel, directory, member.id);
      const spoken = labelSpoken(formatMessage, label, directory);
      const agentNote =
        channel.kind === 'dm'
          ? dmAgentNote(formatMessage, channel, groups.dms, directory, member.id)
          : null;
      if (label.agents === undefined) return {title: spoken};
      return {
        title: labelName(label),
        ...(agentNote !== null ? {agentNote} : {}),
        ...(channel.kind === 'dm' ? {spoken} : {}),
      };
    },
    [formatMessage, groups.dms, directory, member.id],
  );
  const recentTiles = useMemo<RecentTile[]>(() => {
    const known = [...groups.channels, ...groups.dms];
    const tiles: RecentTile[] = [];
    for (const id of recents.conversations) {
      const channel = known.find(candidate => uuidEq(candidate.id, id));
      if (channel === undefined) continue;
      const {title, spoken} = namedRoom(channel);
      tiles.push({
        channelId: channel.id,
        title,
        ...(spoken !== undefined ? {spoken} : {}),
        kind: channel.kind === 'dm' ? 'dm' : channel.kind === 'private' ? 'private' : 'channel',
        faceId: dmFace(channel, directory, member.id)?.id ?? null,
      });
    }
    return tiles;
  }, [recents.conversations, groups, directory, member.id, namedRoom]);

  const pickerItems = useMemo<PickerItem[]>(() => {
    const channels: PickerItem[] = groups.channels
      .map(channel => ({
        id: channel.id,
        title: channel.name ?? formatMessage('search.row.fallbackTitle'),
        subtitle: formatMessage(
          channel.kind === 'private' ? 'search.picker.channelPrivate' : 'search.picker.channelPublic',
        ),
        kind: channel.kind === 'private' ? ('private' as const) : ('channel' as const),
        faceId: null,
      }))
      .sort((a, b) => byChannelName(a.title, b.title));
    const dms: PickerItem[] = groups.dms
      .map(dm => {
        const peer = dmPeer(dm, directory, member.id);
        return {
          id: dm.id,
          ...namedRoom(dm),
          subtitle: formatMessage(peer?.kind === 'agent' ? 'search.picker.agent' : 'search.picker.dm'),
          kind: 'dm' as const,
          faceId: dmFace(dm, directory, member.id)?.id ?? null,
        };
      })
      .sort((a, b) => a.title.localeCompare(b.title, 'ko'));
    return [...channels, ...dms];
  }, [groups, directory, member.id, formatMessage, byChannelName, namedRoom]);

  const scope = useMemo(() => {
    if (scopeId === null) return null;
    const item = pickerItems.find(candidate => uuidEq(candidate.id, scopeId));
    return {
      id: scopeId,
      title: item?.spoken ?? item?.title ?? titleFor(scopeId),
      isPrivate: item === undefined || item.kind === 'dm' ? null : item.kind === 'private',
    };
  }, [scopeId, pickerItems, titleFor]);

  // 지금 효과가 있는 범위: 「메시지」 칩에서 고른 대화 하나(칩을 옮기거나 풀면 고른 대화는 남아도 걸리지 않는다).
  const activeScopeId = kind === 'messages' && scopeId !== null ? scopeId : undefined;
  // 지금 친 말을 최근 검색에 남긴다. 서버가 받아 줄 수 있는 말(두 글자 이상)만 남고, 한 대화 안에서 찾은 말이면 그 범위와 함께 남는다.
  const remember = useCallback(() => {
    if (isSearchable(search.query)) rememberSearch(scopeKey, search.query, activeScopeId);
  }, [search.query, scopeKey, activeScopeId]);

  // 최근 검색 줄: 저장된 범위(대화 id)를 내가 든 목록에서 풀어 범위 칩의 이름을 만든다. 못 풀면(나간 대화) 범위 없는 말로 선다.
  const fallbackScopeTitle = formatMessage('search.row.fallbackTitle');
  const recentSearchRows = useMemo<RecentSearchRow[]>(
    () =>
      recents.searches.map(saved => {
        const scoped =
          saved.channelId === undefined
            ? null
            : recentScopeOf(formatMessage, groups, directory, member.id, saved.channelId, fallbackScopeTitle);
        return {
          query: saved.query,
          channelId: saved.channelId ?? null,
          scope: scoped === null ? null : {title: scoped.title, isPrivate: scoped.isPrivate},
        };
      }),
    [formatMessage, recents.searches, groups, directory, member.id, fallbackScopeTitle],
  );

  // 사람을 눌러 DM 이 열리는 동안 다른 곳을 눌렀다면, 늦게 도착한 DM 이 그 길을 가로채지 않는다(`NewMessageSheet` 가 시트가 걷혔는지 묻는 것과 같은 이유).
  // 다른 결과로 간 횟수를 세어 두고, DM 을 시작할 때의 값과 달라졌으면 도착해도 열지 않는다(채널 캐시에는 넣는다). 찾기가 눈앞에서 사라진 것(X · 하단 줄 ·
  // 위에 열린 층)도 떠난 것이다.
  const navigations = useRef(0);
  const dmStartedAt = useRef(0);
  useEffect(() => {
    if (!visible) return undefined;
    return () => {
      navigations.current += 1;
    };
  }, [visible]);

  // 결과로 가는 모든 길의 마지막 한 걸음: 자판을 내린 뒤 연다(#5418). 인자 수는 그대로 넘긴다 - 글을 가리키는 것만 앵커를 가진다.
  const openResult = useCallback(
    (channelId: string, title: string, anchor?: ResultAnchor) => {
      Keyboard.dismiss();
      if (anchor === undefined) onOpenResult(channelId, title);
      else onOpenResult(channelId, title, anchor);
    },
    [onOpenResult],
  );

  const openChannel = useCallback(
    (channelId: string, title: string) => {
      remember();
      navigations.current += 1;
      openResult(channelId, title);
    },
    [remember, openResult],
  );

  const openMessage = useCallback(
    (hit: MessageSearchHit) => {
      remember();
      navigations.current += 1;
      openResult(hit.channelId, titleFor(hit.channelId), {
        messageId: hit.messageId,
        seq: hit.seq,
      });
    },
    [remember, openResult, titleFor],
  );

  const suggestedChannels = useMemo(
    () => suggestChannels(groups.channels),
    [groups.channels],
  );
  const suggestedPeople = useMemo(
    () => suggestPeople(directory.members, member.id),
    [directory.members, member.id],
  );

  // 사람 → DM. 「새 DM」 시트와 같은 길이다: 서버가 그 둘의 DM 을 열어 주고(없으면 만든다) 채널 캐시에 먼저 넣어 첫 그림부터 DM 으로
  // 선다. 숨긴 DM 이었으면 열린 뒤에 홈이 푼다(`useReopenOpenedDm`).
  const openDm = useMutation({
    mutationFn: (memberId: string) => openDirectMessage(workspaceId, memberId),
    onSuccess: opened => {
      rememberOpenedDm(opened.channel);
      if (dmStartedAt.current !== navigations.current) return;
      openResult(opened.channel.id, channelLabel(formatMessage, opened.channel, directory, member.id));
    },
  });

  const {mutate: startDm, isPending: openingDm} = openDm;
  const openPersonById = useCallback(
    (memberId: string) => {
      // DM 이 열리길 기다리는 동안에도 자판은 이미 내려가 있다(도착했을 때 `openResult` 가 한 번 더 내린다).
      Keyboard.dismiss();
      // 열리는 중에 다른 사람을 또 누르면 DM 이 둘 열린다 — 한 번에 하나다.
      if (openingDm) return;
      remember();
      dmStartedAt.current = navigations.current;
      startDm(memberId);
    },
    [startDm, openingDm, remember],
  );

  // 칩이 고른 대화. 아무도 가져가지 않은 요청이 있으면 홈처럼 그 글로 간다. 아직 1:1 이 없는 에이전트는 사람을 누른 것과 같은 길이다.
  const openRow = useCallback(
    (row: HomeRow) => {
      if (row.row.kind === 'agent') {
        openPersonById(row.row.targetId);
        return;
      }
      remember();
      navigations.current += 1;
      const at = row.untaken?.messageId;
      openResult(row.row.targetId, row.row.title, at === undefined ? undefined : {messageId: at});
    },
    [openPersonById, remember, openResult],
  );

  const messageRow = useCallback(
    (hit: SearchHit) => (
      <ResultRow
        key={hit.messageId}
        hit={hit}
        query={search.settledQuery}
        channelTitle={sourceFor(hit.channelId)}
        authorName={
          memberNameParts(
            directory,
            hit.authorMemberId,
            formatMessage(missingMemberLabelKey(directory)),
          ).name
        }
        directory={directory}
        onPress={() => openMessage(hit)}
      />
    ),
    [search.settledQuery, sourceFor, directory, formatMessage, openMessage],
  );

  // 칩의 대화들은 홈이 내준다. 홈도 아직 못 받았으면 까닭을 말한다(받아 둔 것이 있으면 그것이 선다).
  const listsFailed = channelsQuery.isError || directoryQuery.isError;
  return (
    <Screen onCanvas={clearance > 0}>
      <SearchView
        inputRef={input}
        search={search}
        directory={directory}
        kind={kind}
        onKind={setKind}
        onExit={
          onExit === undefined
            ? undefined
            : () => {
                Keyboard.dismiss();
                onExit();
              }
        }
        // 찾기를 떠나면 칩의 목록을 걷는다: 읽어서 남겨 둔 줄과 굴린 자리는 다시 열 때 새로 시작한다. 대화가 덮은 동안은 그대로다.
        shelf={active ? shelf : null}
        visible={visible}
        onOpenRow={openRow}
        openingId={openingDm ? openDm.variables ?? null : null}
        listFailure={
          shelf === null && listsFailed
            ? {
                failure: readFailureOf(channelsQuery.error ?? directoryQuery.error),
                retry: () => {
                  void channelsQuery.refetch();
                  void directoryQuery.refetch();
                },
              }
            : null
        }
        onSubmit={remember}
        inputLabel={formatMessage('search.entry.phoneTitle')}
        scope={scope}
        onPickScope={() => setPickerOpen(true)}
        onClearScope={() => setScopeId(null)}
        channels={channelMatches}
        people={peopleMatches}
        rooms={roomMatches}
        onOpenRoom={match => openChannel(match.channel.id, match.title)}
        suggestedChannels={suggestedChannels}
        suggestedPeople={suggestedPeople}
        notJoined={notJoined}
        onOpenNotJoined={channel => {
          remember();
          Keyboard.dismiss();
          onOpenChannelBrowse?.(channel.name);
        }}
        localPending={channelsQuery.isPending || directoryQuery.isPending || browse.isLoading}
        recentTiles={recentTiles}
        recentSearches={recentSearchRows}
        onOpenRecent={tile => {
          navigations.current += 1;
          openResult(tile.channelId, tile.title);
        }}
        onPickRecentSearch={row => {
          // 이미 다 친 말이라 디바운스를 기다리지 않는다. 범위가 있는 줄은 「메시지」 칩 + 그 대화로 다시 찾는다(범위 칩이 말하던 그대로).
          // 열 때 뜬 자판은 내린다 — 더 칠 것이 없고 결과를 덮는다.
          Keyboard.dismiss();
          search.setQueryNow(row.query);
          const scoped = row.scope !== null && row.channelId !== null ? row.channelId : null;
          if (scoped !== null) {
            setKind('messages');
            setScopeId(scoped);
          } else {
            setScopeId(null);
          }
          rememberSearch(scopeKey, row.query, scoped ?? undefined);
        }}
        onRemoveRecentSearch={row =>
          forgetSearch(scopeKey, row.query, row.channelId ?? undefined)
        }
        onClearRecentSearches={() => forgetSearches(scopeKey)}
        onOpenChannel={match => openChannel(match.channel.id, match.name)}
        onOpenPerson={match => openPersonById(match.member.id)}
        onOpenSuggestedChannel={channel =>
          openChannel(channel.id, channel.name ?? formatMessage('search.row.fallbackTitle'))
        }
        onOpenSuggestedPerson={person => openPersonById(person.id)}
        renderMessage={messageRow}
        dmFailure={
          openDm.isError
            ? {
                message: openDmFailureCopy(formatMessage, openDm.error),
                retry:
                  openDm.variables === undefined
                    ? undefined
                    : () => startDm(openDm.variables as string),
              }
            : null
        }
        clearance={clearance}
      />
      {pickerOpen ? (
        <ConversationPickerSheet
          items={pickerItems}
          directory={directory}
          selectedId={scopeId}
          onPick={next => setScopeId(next)}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}
      <HoldDimLayer />
    </Screen>
  );
}

interface SearchViewProps {
  inputRef?: React.ComponentProps<typeof FeedSearchField>['inputRef'];
  search: MessageSearch;
  directory: Directory;
  /** 고른 칩. 없으면 전부다. */
  kind: SearchKind | null;
  onKind: (next: SearchKind | null) => void;
  /** 머리의 X. 없으면 서지 않는다. */
  onExit?: () => void;
  /** 칩이 고를 대화들. 홈이 아직 받지 못했으면 없다. */
  shelf?: HomeShelf | null;
  visible?: boolean;
  onOpenRow?: (row: HomeRow) => void;
  /** 1:1 을 여는 중인 사람이나 에이전트. */
  openingId?: string | null;
  listFailure?: {failure: ReadFailure; retry: () => void} | null;
  onSubmit: () => void;
  inputLabel: string;
  scope: {id: string; title: string; isPrivate: boolean | null} | null;
  onPickScope: () => void;
  onClearScope: () => void;
  channels: readonly ChannelMatch[];
  people: readonly PersonMatch[];
  /** 이름으로 찾은 대화. 「사람」 묶음에 함께 선다. */
  rooms?: readonly RoomMatch[];
  onOpenRoom?: (match: RoomMatch) => void;
  suggestedChannels?: readonly Channel[];
  suggestedPeople?: readonly RosterMember[];
  /** 이름이 맞는, 참여하지 않은 공개 채널. */
  notJoined?: readonly BrowseChannel[];
  onOpenNotJoined?: (channel: BrowseChannel) => void;
  /** 채널·사람 목록을 아직 못 받았다. 받기 전에 「없다」고 말하지 않는다. */
  localPending: boolean;
  recentTiles: readonly RecentTile[];
  recentSearches: readonly RecentSearchRow[];
  onOpenRecent: (tile: RecentTile) => void;
  onPickRecentSearch: (row: RecentSearchRow) => void;
  onRemoveRecentSearch?: (row: RecentSearchRow) => void;
  onClearRecentSearches: () => void;
  onOpenChannel: (match: ChannelMatch) => void;
  onOpenPerson: (match: PersonMatch) => void;
  onOpenSuggestedChannel?: (channel: Channel) => void;
  onOpenSuggestedPerson?: (member: RosterMember) => void;
  renderMessage: (hit: SearchHit) => React.JSX.Element;
  dmFailure: {message: string; retry?: () => void} | null;
  /** 목록 끝에 더할 여백(탭바 높이). 셸 밖에서는 0. */
  clearance: number;
}

/**
 * 머리(입력칸 · X)부터 아래 전부. 화면이 서버 없이는 못 보이는 상태(빈 결과·오류·최근/제안 첫 화면)를 `measure/surfaces.tsx` 가
 * 이 컴포넌트 그대로 찍을 수 있도록, 데이터는 모두 props 로 받는다 — 옛 `SearchBody` 가 하던 일이다.
 */
export function SearchView(view: SearchViewProps): React.JSX.Element {
  const {search, kind, onKind, inputLabel} = view;
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const trimmed = search.query.trim();
  const placeholder = formatMessage('search.input.placeholder');
  const kindLabels = {
    unread: formatMessage('mobile.home.unread'),
    channels: formatMessage('search.kind.channels'),
    people: formatMessage('search.kind.people'),
    agents: formatMessage('mobile.home.agents'),
    messages: formatMessage('search.kind.messages'),
  } satisfies Record<SearchKind, string>;
  const onTopRowLayout = useReportHeaderHeight(HOME.topPadTop + TOUCH_TARGET);
  // 치지 않았으면 칩이 고른 대화들이, 쳤으면 결과가 선다. 「안 읽음」은 친 뒤에도 그 대화들의 이름만 추린다.
  const rowsKind = kind !== null && kind !== 'messages' && (trimmed === '' || kind === 'unread') ? kind : null;

  return (
    <>
      <View style={styles.head} onLayout={onTopRowLayout}>
        <FeedSearchField
          inputRef={view.inputRef}
          // 동기. `useMessageSearch` 의 헤더 참조 — 늦는 것은 요청뿐이다.
          value={search.query}
          onChangeText={search.setQuery}
          placeholder={placeholder}
          // 이 밭의 이름도 이 표면의 이름이다 — 한 낱말을 두 군데 적으면 한쪽만 낡는다 (이슈 #1146 N4).
          accessibilityLabel={inputLabel}
          clearLabel={formatMessage('search.input.clearLabel')}
          onClear={() => search.setQuery('')}
          onSubmitEditing={view.onSubmit}
        />
        {view.onExit ? (
          <LiftedPressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('search.input.exitLabel')}
            onPress={view.onExit}
            style={({pressed}) => [styles.exit, pressed && styles.exitPressed]}
            testID="search-exit">
            <Image source={CONV_ICONS.cross} style={styles.exitIcon} />
          </LiftedPressable>
        ) : null}
      </View>
      <TopBandSpacer />
      <KindChips kind={kind} onKind={onKind} labels={kindLabels} groupLabel={formatMessage('search.kind.groupLabel')} />
      {kind === 'messages' ? (
        <ScopeChips
          scope={view.scope}
          groupLabel={formatMessage('search.scope.groupLabel')}
          allLabel={formatMessage('search.scope.all')}
          pickLabel={formatMessage('search.scope.pick')}
          pickAccessibilityLabel={formatMessage('search.scope.pickLabel')}
          chosenAccessibilityLabel={formatMessage('search.scope.chosenLabel', {
            name: view.scope?.title ?? '',
          })}
          chosenChipTemplate={formatMessage('search.scope.chosenChip', {
            name: SCOPE_CHIP_TOKEN,
          })}
          onClear={view.onClearScope}
          onPick={view.onPickScope}
        />
      ) : null}
      <View style={styles.body}>
        {view.dmFailure ? (
          <View style={styles.failure}>
            <FailureBanner
              message={view.dmFailure.message}
              retryLabel={formatMessage('search.state.retry')}
              onRetry={view.dmFailure.retry}
              testID="search-dm-error"
            />
          </View>
        ) : null}
        {rowsKind !== null ? <RowsBody {...view} kind={rowsKind} /> : trimmed === '' ? <HomeBody {...view} /> : <ResultsBody {...view} />}
      </View>
    </>
  );
}

/** 칩이 고른 대화들. 홈이 아직 못 받았으면 받는 중이라거나 받지 못했다고 말한다 — 「없다」고 하지 않는다. */
function RowsBody({kind, ...view}: Omit<SearchViewProps, 'kind'> & {kind: ShelfKind}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const {shelf = null, listFailure = null} = view;
  if (shelf === null) {
    return listFailure !== null ? (
      <LoadFailureBox titleKey={CONNECTION_KEYS.loadChannelListTitle} failure={listFailure.failure} onRetry={listFailure.retry} testID="search-list-error" />
    ) : (
      <SearchEmptyState headline={formatMessage('search.state.pendingChannels')} clearance={view.clearance} testID="search-local-pending" />
    );
  }
  return (
    <ShelfRows
      key={kind}
      shelf={shelf}
      kind={kind}
      query={view.search.query.trim()}
      visible={view.visible ?? true}
      openingId={view.openingId ?? null}
      clearance={view.clearance}
      onOpen={view.onOpenRow}
    />
  );
}

/** 입력 전: 기록이 있으면 최근 연 대화·최근 검색(P2-1), 없으면 이미 받은 내 채널·사람 제안과 2자 안내(P2-2). */
function HomeBody(view: SearchViewProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const hasTiles = view.recentTiles.length > 0;
  const hasSearches = view.recentSearches.length > 0;
  const hasRecents = hasTiles || hasSearches;
  const suggestedChannels = view.suggestedChannels ?? [];
  const suggestedPeople = view.suggestedPeople ?? [];
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{paddingBottom: view.clearance}}
      testID="search-home">
      {hasRecents ? (
        <>
          {hasTiles ? (
            <RecentConversations
              title={formatMessage('search.recent.conversations')}
              tiles={view.recentTiles}
              directory={view.directory}
              openLabel={name => formatMessage('search.recent.openLabel', {name})}
              onOpen={view.onOpenRecent}
            />
          ) : null}
          {hasSearches ? (
            <RecentSearches
              title={formatMessage('search.recent.searches')}
              clearLabel={formatMessage('search.recent.clearAll')}
              clearAccessibilityLabel={formatMessage('search.recent.clearAllLabel')}
              items={view.recentSearches}
              rowLabel={row =>
                row.scope === null
                  ? formatMessage('search.recent.searchLabel', {query: row.query})
                  : formatMessage('search.recent.searchInLabel', {query: row.query, where: row.scope.title})
              }
              removeLabel={row =>
                row.scope === null
                  ? formatMessage('search.recent.removeLabel', {query: row.query})
                  : formatMessage('search.recent.removeInLabel', {query: row.query, where: row.scope.title})
              }
              onPick={view.onPickRecentSearch}
              onRemove={view.onRemoveRecentSearch}
              onClear={view.onClearRecentSearches}
            />
          ) : null}
        </>
      ) : (
        <>
          {suggestedChannels.length > 0 ? (
            <SuggestedChannels
              directory={view.directory}
              title={formatMessage('search.suggest.channels')}
              channels={suggestedChannels}
              onOpen={channel => view.onOpenSuggestedChannel?.(channel)}
            />
          ) : null}
          {suggestedPeople.length > 0 ? (
            <SuggestedPeople
              title={formatMessage('search.group.people')}
              people={suggestedPeople}
              directory={view.directory}
              onOpen={person => view.onOpenSuggestedPerson?.(person)}
            />
          ) : null}
          {/* 제안이 오기 전에는 안내도 세우지 않는다. 먼저 서면 제안이 위로 들어오며 밀어낸다. */}
          {view.localPending ? null : (
            <Sentence style={styles.hint} testID="search-idle">
              {formatMessage('search.state.shortHintMessages')}
            </Sentence>
          )}
        </>
      )}
    </ScrollView>
  );
}

/** 입력 뒤: 칩이 정한 종류만, 고르지 않았으면 채널 → 사람 → 메시지 묶음으로. 「사람」에는 에이전트도 있고, 「에이전트」는 거기서 에이전트만이다. */
function ResultsBody(view: SearchViewProps): React.JSX.Element {
  switch (view.kind) {
    case 'messages':
      return <MessagesBody {...view} />;
    case 'channels':
      return <ChannelsBody {...view} />;
    case 'people':
      return <PeopleBody {...view} />;
    case 'agents':
      return <PeopleBody {...view} people={view.people.filter(match => match.member.kind === 'agent')} rooms={[]} />;
    default:
      return <AllBody {...view} />;
  }
}

function noResultsCopy(
  formatMessage: ReturnType<typeof useFormatMessage>,
  query: string,
  scopeTitle: string | null,
): string {
  return scopeTitle === null
    ? formatMessage('search.state.noResults', {query})
    : formatMessage('search.state.noResultsIn', {query, where: scopeTitle});
}

function AllBody(view: SearchViewProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {search} = view;
  const channels = previewOf(view.channels, PREVIEW_COUNT.channels);
  const people = previewOf(peopleHits(view.people, view.rooms ?? []), PREVIEW_COUNT.people);
  const hits = previewOf(search.hits, PREVIEW_COUNT.messages);
  const messagesMore = hits.more || search.hasMore;
  const notJoined = previewOf(view.notJoined ?? [], PREVIEW_COUNT.channels);
  const nothing =
    view.channels.length === 0 && people.shown.length === 0 && search.phase === 'empty';
  if (nothing && notJoined.shown.length === 0 && !view.localPending) {
    return (
      <SearchEmptyState
        headline={noResultsCopy(formatMessage, search.settledQuery, null)}
        detail={formatMessage('search.state.scopeNote')}
        clearance={view.clearance}
        testID="search-empty"
      />
    );
  }
  const loadingLocal =
    view.localPending && view.channels.length === 0 && people.shown.length === 0;
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{paddingBottom: view.clearance}}
      testID="search-all">
      {channels.shown.length > 0 ? (
        <View testID="search-group-channels">
          <GroupHeader
            title={formatMessage('search.group.channels')}
            moreLabel={formatMessage('search.group.more')}
            moreAccessibilityLabel={formatMessage('search.group.moreLabel', {
              group: formatMessage('search.group.channels'),
            })}
            onMore={channels.more ? () => view.onKind('channels') : undefined}
            testID="search-head-channels"
          />
          <FeedWell testID="search-card-channels">
            {channels.shown.map(match => (
              <ChannelRow
                directory={view.directory}
                key={match.channel.id}
                id={match.channel.id}
                name={match.name}
                isPrivate={match.channel.kind === 'private'}
                ranges={match.ranges}
                onPress={() => view.onOpenChannel(match)}
              />
            ))}
          </FeedWell>
        </View>
      ) : null}
      {people.shown.length > 0 ? (
        <View testID="search-group-people">
          <GroupHeader
            title={formatMessage('search.group.people')}
            moreLabel={formatMessage('search.group.more')}
            moreAccessibilityLabel={formatMessage('search.group.moreLabel', {
              group: formatMessage('search.group.people'),
            })}
            onMore={people.more ? () => view.onKind('people') : undefined}
            testID="search-head-people"
          />
          <FeedWell testID="search-card-people">
            {people.shown.map(hit => <PeopleHitRow key={peopleHitKey(hit)} hit={hit} view={view} />)}
          </FeedWell>
        </View>
      ) : null}
      {loadingLocal && search.phase !== 'results' ? (
        <Sentence style={styles.hint} testID="search-local-pending">
          {formatMessage('search.state.pendingChannels')}
        </Sentence>
      ) : null}
      {search.phase !== 'empty' && search.phase !== 'idle' ? (
        <View testID="search-group-messages">
          <GroupHeader
            title={formatMessage('search.group.messages')}
            moreLabel={formatMessage('search.group.more')}
            moreAccessibilityLabel={formatMessage('search.group.moreLabel', {
              group: formatMessage('search.group.messages'),
            })}
            onMore={search.phase === 'results' && messagesMore ? () => view.onKind('messages') : undefined}
            testID="search-head-messages"
          />
          {search.phase === 'tooShort' ? (
            <Sentence style={styles.hint} testID="search-too-short">
              {formatMessage('search.state.shortHintMessages')}
            </Sentence>
          ) : null}
          {search.phase === 'searching' ? (
            <SkeletonRows label={formatMessage('search.state.loading')} />
          ) : null}
          {search.phase === 'error' ? (
            <ErrorState
              headline={formatMessage('search.state.errorHeadline')}
              detail={formatMessage('search.state.errorDetail')}
              onRetry={search.retry}
              testID="search-error"
            />
          ) : null}
          {search.phase === 'results' ? (
            <FeedWell testID="search-card-messages">
              <View testID="search-results">{hits.shown.map(view.renderMessage)}</View>
            </FeedWell>
          ) : null}
        </View>
      ) : null}
      <NotJoinedChannels
        channels={notJoined.shown}
        onMore={notJoined.more ? () => view.onKind('channels') : undefined}
        onOpen={channel => view.onOpenNotJoined?.(channel)}
      />
    </ScrollView>
  );
}

function MessagesBody(view: SearchViewProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {search} = view;
  switch (search.phase) {
    case 'idle':
      return <HomeBody {...view} />;
    case 'tooShort':
      return (
        <SearchEmptyState
          headline={formatMessage('search.state.shortHint')}
          clearance={view.clearance}
          testID="search-too-short"
        />
      );
    case 'searching':
      return <SkeletonRows label={formatMessage('search.state.loading')} count={4} />;
    case 'error':
      return (
        <ErrorState
          headline={formatMessage('search.state.errorHeadline')}
          detail={formatMessage('search.state.errorDetail')}
          onRetry={search.retry}
          testID="search-error"
        />
      );
    case 'empty': {
      const scopeWhere =
        view.scope === null
          ? null
          : view.scope.isPrivate === null
            ? view.scope.title
            : `#${view.scope.title}`;
      return (
        <SearchEmptyState
          headline={noResultsCopy(formatMessage, search.settledQuery, scopeWhere)}
          detail={formatMessage('search.state.scopeNote')}
          actionLabel={
            view.scope !== null ? formatMessage('search.state.searchAllConversations') : undefined
          }
          onAction={view.scope !== null ? view.onClearScope : undefined}
          actionTestID="search-empty-clear-scope"
          clearance={view.clearance}
          testID="search-empty"
        />
      );
    }
    case 'results':
      return (
        <FlatList
          data={search.hits}
          renderItem={({item}) => view.renderMessage(item)}
          keyExtractor={hit => hit.messageId}
          testID="search-results"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{paddingBottom: view.clearance}}
          ListFooterComponent={
            search.hasMore ? (
              <View style={styles.loadMore}>
                <OutlineButton
                  label={formatMessage('search.group.more')}
                  busy={search.loadingMore}
                  busyLabel={formatMessage('search.group.loadingMore')}
                  onPress={search.loadMore}
                  testID="search-more"
                />
              </View>
            ) : null
          }
        />
      );
  }
}

function ChannelsBody(view: SearchViewProps): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const notJoined = view.notJoined ?? [];
  if (view.channels.length === 0 && notJoined.length === 0) {
    return view.localPending ? (
      <SearchEmptyState
        headline={formatMessage('search.state.pendingChannels')}
        clearance={view.clearance}
        testID="search-local-pending"
      />
    ) : (
      <SearchEmptyState
        headline={noResultsCopy(formatMessage, view.search.query.trim(), null)}
        clearance={view.clearance}
        testID="search-empty"
      />
    );
  }
  return (
    <FlatList
      data={view.channels}
      keyExtractor={match => match.channel.id}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{paddingBottom: view.clearance}}
      renderItem={({item}) => (
        <ChannelRow
          directory={view.directory}
          id={item.channel.id}
          name={item.name}
          isPrivate={item.channel.kind === 'private'}
          ranges={item.ranges}
          onPress={() => view.onOpenChannel(item)}
        />
      )}
      ListFooterComponent={<NotJoinedChannels channels={notJoined} onOpen={channel => view.onOpenNotJoined?.(channel)} />}
      testID="search-channels"
    />
  );
}

const peopleHitKey = (hit: PeopleHit): string => ('person' in hit ? hit.person.member.id : hit.room.channel.id);

function PeopleHitRow({hit, view}: {hit: PeopleHit; view: SearchViewProps}): React.JSX.Element {
  if ('room' in hit) return <RoomRow match={hit.room} directory={view.directory} onPress={() => view.onOpenRoom?.(hit.room)} />;
  const {person} = hit;
  return (
    <PersonRow
      member={person.member}
      directory={view.directory}
      nameRanges={person.nameRanges}
      handleRanges={person.handleRanges}
      onPress={() => view.onOpenPerson(person)}
    />
  );
}

function PeopleBody(view: SearchViewProps): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const hits = peopleHits(view.people, view.rooms ?? []);
  if (hits.length === 0) {
    return view.localPending ? (
      <SearchEmptyState
        headline={formatMessage('search.state.pendingChannels')}
        clearance={view.clearance}
        testID="search-local-pending"
      />
    ) : (
      <SearchEmptyState
        headline={noResultsCopy(formatMessage, view.search.query.trim(), null)}
        clearance={view.clearance}
        testID="search-empty"
      />
    );
  }
  return (
    <FlatList
      data={hits}
      keyExtractor={peopleHitKey}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{paddingBottom: view.clearance}}
      renderItem={({item}) => <PeopleHitRow hit={item} view={view} />}
      testID="search-people"
    />
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    head: HOME_TOP,
    exit: {
      width: TOUCH_TARGET, height: TOUCH_TARGET, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center',
      backgroundColor: homeLook(color).lift, boxShadow: color.elevationRest,
    },
    exitPressed: {opacity: PRESSED_OPACITY},
    exitIcon: {width: HOME_PANE.icon, height: HOME_PANE.icon, tintColor: color.text},
    body: {flex: 1},
    failure: {paddingHorizontal: SAFE_GUTTER, paddingBottom: space.sm},
    hint: {
      paddingHorizontal: FEED_ROW.padX,
      paddingVertical: space.md,
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    loadMore: {margin: SAFE_GUTTER},
    pressed: {backgroundColor: color.surfacePressed},
  });
