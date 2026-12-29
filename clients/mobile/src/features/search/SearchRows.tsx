import {
  leadsWithEllipsis,
  snippetSegments,
  trailsWithEllipsis,
} from '@momo/core/features/search/searchModel';
import type {BrowseChannel} from '@momo/core/features/channels/browse';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import type {Channel, RosterMember} from '@momo/core/lib/api';
import React from 'react';
import {
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ImageSourcePropType,
} from 'react-native';
import {CONV_ICON_SIZE, CONV_ICONS, HOME_ICON_SIZE, HOME_ICONS, SHELL_ICONS, SHEET_ICONS, SHEET_ICON_SIZE} from '../../design/icons';
import {BAR_CONTROL_MAX_SCALE, OutlineButton, Sentence, STACK_PILL_SCALE} from '../../design/atoms';
import {
  FeedChip,
  FeedChipRow,
  FeedFaceTile,
  FeedIconAction,
  FeedListRow,
  FeedWell,
  type FeedLeadSpec,
} from '../../design/feedRowParts';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {
  DM_AGENTS,
  FEED_ROW,
  font,
  HOME_PANE,
  line,
  radius,
  SAFE_GUTTER,
  SEARCH_CHROME,
  slopTo,
  space,
  type Palette,
} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {DmAgentTag, RowAgentTag} from '../agents/DmAgentTag';
import {Avatar} from '../conversation/Avatar';
import {highlightParts, SEARCH_KINDS, type MatchRanges, type RoomMatch, type SearchKind} from './localSearch';
import type {SearchHit} from './useSearchWiring';

// =============================================================================
// 검색 탭의 부품 — 칩·묶음 머리·채널/사람/메시지 줄·최근/제안·빈 결과 (#5365 · #7511 · #7513).
//
// 칩(`FeedChip`)과 결과 줄(`FeedListRow`)은 인박스와 같은 공용 부품이다. 데이터(찾은 것·
// 최근 목록·제안)는 모두 props 로 받는다. 색은 팔레트 역할만 쓴다.
// =============================================================================

function firstChar(text: string): string {
  const trimmed = text.trim();
  return trimmed === '' ? '' : (Array.from(trimmed)[0] ?? '');
}

export const SCOPE_CHIP_TOKEN = '\uE000';

/**
 * 고른 대화 칩 문구 틀(`search.scope.chosenChip`, 예: `"{name}에서"` · `"in {name}"` · `"在 {name} 中"`)을
 * 이름 앞/뒤 고정 조각으로 나눈다. 긴 채널 이름은 이름만 줄임표로 줄고 앞/뒤 문구와 ×는 늘 보이게 한다(#7544).
 */
export function splitScopeChipTemplate(
  formatted: string,
  token: string = SCOPE_CHIP_TOKEN,
): {prefix: string; suffix: string} {
  const index = formatted.indexOf(token);
  if (index === -1) return {prefix: '', suffix: ''};
  return {
    prefix: formatted.slice(0, index).trimEnd(),
    suffix: formatted.slice(index + token.length),
  };
}

/** 거르는 칩 다섯. 고른 것을 다시 누르면 풀린다. */
export function KindChips({
  kind,
  onKind,
  labels,
  groupLabel,
}: {
  kind: SearchKind | null;
  onKind: (next: SearchKind | null) => void;
  labels: Readonly<Record<SearchKind, string>>;
  groupLabel: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <FeedChipRow
      scrollable
      accessibilityRole="none"
      accessibilityLabel={groupLabel}
      contentStyle={styles.chipsEdge}
      testID="search-kinds">
      {SEARCH_KINDS.map(candidate => (
        <FeedChip
          key={candidate}
          label={labels[candidate]}
          selected={candidate === kind}
          accessibilityRole="button"
          onPress={() => onKind(candidate === kind ? null : candidate)}
          testID={`search-kind-${candidate}`}
        />
      ))}
    </FeedChipRow>
  );
}

/** 「메시지」 칩에서만 서는 둘째 줄: 어느 대화에서 찾을지. 서버는 대화 **하나**만 받는다. */
export function ScopeChips({
  scope,
  groupLabel,
  allLabel,
  pickLabel,
  pickAccessibilityLabel,
  chosenAccessibilityLabel,
  chosenChipTemplate,
  onClear,
  onPick,
}: {
  scope: {title: string; isPrivate: boolean | null} | null;
  groupLabel: string;
  allLabel: string;
  pickLabel: string;
  pickAccessibilityLabel: string;
  chosenAccessibilityLabel: string;
  /** `formatMessage('search.scope.chosenChip', {name: SCOPE_CHIP_TOKEN})` 결과. */
  chosenChipTemplate?: string;
  onClear: () => void;
  onPick: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  const chosenAffix =
    chosenChipTemplate !== undefined
      ? splitScopeChipTemplate(chosenChipTemplate)
      : {prefix: '', suffix: ''};
  return (
    <FeedChipRow
      accessibilityRole="none"
      accessibilityLabel={groupLabel}
      style={[styles.scopeRow, largeType && scope === null && styles.scopeRowWrap]}
      testID="search-scope">
      {scope === null ? (
        <>
          <FeedChip
            label={allLabel}
            selected
            tone="signal"
            accessibilityRole="button"
            onPress={onClear}
            testID="search-scope-all"
          />
          <FeedChip
            label={pickLabel}
            trailingIcon={HOME_ICONS.down}
            accessibilityRole="button"
            accessibilityLabel={pickAccessibilityLabel}
            onPress={onPick}
            testID="search-scope-pick"
          />
        </>
      ) : (
        <>
          <FeedChip
            label={scope.title}
            prefix={chosenAffix.prefix || undefined}
            suffix={chosenAffix.suffix || undefined}
            selected
            tone="signal"
            shrink
            leadingIcon={
              scope.isPrivate === null
                ? undefined
                : scope.isPrivate
                  ? HOME_ICONS.lock
                  : HOME_ICONS.hash
            }
            trailingIcon={CONV_ICONS.cross}
            accessibilityRole="button"
            accessibilityLabel={chosenAccessibilityLabel}
            onPress={onClear}
            testID="search-scope-chosen"
          />
          <FeedChip
            label={allLabel}
            selected={false}
            tone="default"
            accessibilityRole="button"
            onPress={onClear}
            testID="search-scope-all"
          />
        </>
      )}
    </FeedChipRow>
  );
}

export function GroupHeader({
  title,
  moreLabel,
  moreAccessibilityLabel,
  onMore,
  testID,
}: {
  title: string;
  moreLabel: string;
  moreAccessibilityLabel: string;
  /** 없으면 「더 보기」도 없다(묶음이 첫 몇 건에서 끝났다). */
  onMore?: () => void;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  return (
    <View style={[styles.groupHead, largeType && styles.groupHeadWrap]} testID={testID}>
      <Text accessibilityRole="header" style={styles.groupTitle}>
        {title}
      </Text>
      {onMore ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={moreAccessibilityLabel}
          hitSlop={slopTo(line.label)}
          onPress={onMore}
          style={({pressed}) => [styles.more, pressed && styles.pressed]}
          testID={testID ? `${testID}-more` : undefined}>
          <Text style={styles.moreLabel}>{moreLabel}</Text>
          <Image source={SHEET_ICONS.chevron} style={styles.moreGlyph} accessibilityElementsHidden />
        </Pressable>
      ) : null}
    </View>
  );
}

/** 이름 · 출처 강조 텍스트. 찾은 글자(`ranges`)만 강조한다 — 범위가 비면 이름 그대로다. */
function Highlighted({
  text,
  ranges,
  style,
  numberOfLines,
  testID,
}: {
  text: string;
  ranges: MatchRanges;
  style?: React.ComponentProps<typeof Text>['style'];
  numberOfLines?: number;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const parts = highlightParts(text, ranges);
  return (
    <Text
      lineBreakStrategyIOS="hangul-word"
      numberOfLines={numberOfLines}
      style={style}
      testID={testID}>
      {parts.map((part, index) =>
        part.match ? (
          <Text key={index} style={styles.match} testID="search-match">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}

export function ChannelRow({
  directory,
  id,
  name,
  isPrivate,
  ranges,
  onPress,
  testID,
}: {
  directory: Directory;
  id: string;
  name: string;
  isPrivate: boolean;
  ranges: MatchRanges;
  onPress: () => void;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  const agents = directory.agentsByChannel?.get(id.toLowerCase());
  return (
    <FeedListRow
      lead={{kind: 'channel', isPrivate}}
      title={
        <View style={styles.roomName}>
          <Highlighted text={name} ranges={ranges} numberOfLines={largeType ? 2 : 1} style={styles.rowTitle} />
          {agents && <DmAgentTag agents={agents} directory={directory} />}
        </View>
      }
      source={formatMessage(
        isPrivate ? 'search.row.privateChannelSubtitle' : 'search.row.channelSubtitle',
      )}
      accessibilityLabel={formatMessage(
        isPrivate ? 'search.row.privateChannelLabel' : 'search.row.channelLabel',
        {name},
      )}
      accessibilityHint={formatMessage('search.row.openChannelHint')}
      onPress={onPress}
      testID={testID ?? `search-channel-${id}`}
    />
  );
}

/** 결과 아래의 「참여하지 않은 공개 채널」. 누르면 그 이름으로 채널 둘러보기가 열린다. */
export function NotJoinedChannels({
  channels,
  onMore,
  onOpen,
}: {
  channels: readonly BrowseChannel[];
  onMore?: () => void;
  onOpen: (channel: BrowseChannel) => void;
}): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  if (channels.length === 0) return null;
  const title = formatMessage('channels.browse.paletteGroup');
  return (
    <View testID="search-not-joined">
      <GroupHeader
        title={title}
        moreLabel={formatMessage('search.group.more')}
        moreAccessibilityLabel={formatMessage('search.group.moreLabel', {group: title})}
        onMore={onMore}
        testID="search-head-not-joined"
      />
      <FeedWell>
        {channels.map(channel => {
          const members = formatMessage('channels.browse.memberCount', {count: channel.memberCount});
          return (
            <FeedListRow
              key={channel.id}
              lead={{kind: 'channel', isPrivate: false}}
              title={channel.name}
              // 갈 곳의 꺾쇠는 둘째 줄의 오른쪽 끝에 선다. 둘째 줄이 없으면 이름 아래 왼쪽으로 떨어진다.
              preview={members}
              chevron
              accessibilityLabel={`${channel.name}, ${members}`}
              accessibilityHint={formatMessage('channels.browse.homeRowHint')}
              onPress={() => onOpen(channel)}
              testID={`search-not-joined-${channel.id}`}
            />
          );
        })}
      </FeedWell>
    </View>
  );
}

export function PersonRow({
  member,
  directory,
  nameRanges,
  handleRanges,
  onPress,
}: {
  member: RosterMember;
  directory: Directory;
  nameRanges: MatchRanges;
  handleRanges: MatchRanges;
  onPress: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  const isAgent = member.kind === 'agent';
  // 부제는 `@핸들` 이고 에이전트는 앞에 그 말이 붙는다. 찾은 글자는 핸들 안에서만 강조한다(앞의 `@` 한 글자만큼 민다).
  const subtitle = formatMessage(isAgent ? 'search.row.agentSubtitle' : 'search.row.personSubtitle', {
    handle: member.handle,
  });
  const shift = Array.from(subtitle).length - Array.from(member.handle).length;
  const subtitleRanges: MatchRanges = handleRanges.map(([start, end]) => [start + shift, end + shift] as const);
  return (
    <FeedListRow
      lead={{kind: 'member', directory, memberId: member.id}}
      title={
        <Highlighted
          text={member.displayName}
          ranges={nameRanges}
          numberOfLines={largeType ? 2 : 1}
          style={styles.rowTitle}
        />
      }
      source={
        <Highlighted
          text={subtitle}
          ranges={subtitleRanges}
          numberOfLines={largeType ? undefined : 1}
          style={styles.rowDetail}
          testID="person-source-text"
        />
      }
      accessibilityLabel={formatMessage(isAgent ? 'search.row.agentLabel' : 'search.row.personLabel', {
        name: member.displayName,
        handle: member.handle,
      })}
      accessibilityHint={formatMessage('search.row.openDmHint')}
      onPress={onPress}
      testID={`search-person-${member.handle}`}
    />
  );
}

/** 이름으로 찾은 대화(`matchRooms`, #8126). 줄은 사람의 것과 같고, 얼굴은 인박스의 DM 줄과 같은 규칙이다: 사람이 하나면 그 사람, 여럿이면 둘을 겹친다. */
export function RoomRow({
  match,
  directory,
  onPress,
}: {
  match: RoomMatch;
  directory: Directory;
  onPress: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  const [first, second] = match.faceIds;
  const lead: FeedLeadSpec =
    first === undefined
      ? {kind: 'fallback'}
      : second === undefined
        ? {kind: 'member', directory, memberId: first}
        : {kind: 'group', directory, memberIds: match.faceIds};
  return (
    <FeedListRow
      lead={lead}
      title={
        <View style={[styles.roomName, largeType && styles.roomNameWrap]}>
          <Highlighted text={match.title} ranges={match.ranges} numberOfLines={largeType ? 2 : 1} style={styles.rowTitle} />
          <RowAgentTag agentIds={match.agentIds} directory={directory} />
        </View>
      }
      source={formatMessage('search.picker.dm')}
      accessibilityLabel={formatMessage('sidebar.row.dmAccessible', {name: match.spoken})}
      accessibilityHint={formatMessage('search.row.openDmHint')}
      onPress={onPress}
      testID={`search-room-${match.channel.id}`}
    />
  );
}

/**
 * 메시지 한 건(S1). 인박스와 같은 `FeedListRow` 틀(얼굴 = 글쓴이, 제목 = 글쓴이, 출처 = 자리, 발췌 두 줄)을 쓴다.
 */
export function ResultRow({
  hit,
  query,
  channelTitle,
  authorName,
  directory,
  onPress,
}: {
  hit: SearchHit;
  query: string;
  channelTitle: string;
  authorName: string;
  directory?: Directory;
  onPress: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  const segments = snippetSegments(hit.snippet, hit.matchOffset, query);
  // 잘린 쪽에만 말줄임을 붙인다. 잘리지 않은 쪽에 붙이면 없는 말이 있다고 하는
  // 것이고, 그것도 이 표면이 없애려는 거짓말과 같은 종류다.
  const leadEllipsis = leadsWithEllipsis(hit.matchOffset) ? '…' : '';
  const trailEllipsis = trailsWithEllipsis(hit.snippet, query) ? '…' : '';
  const when = new Date(hit.createdAtMs);
  const stamp = `${when.getFullYear()}. ${when.getMonth() + 1}. ${when.getDate()}.`;
  if (hit.hidden) {
    // 어디의 언제 글인지만 말한다(ADR-0241 D5). 누르면 그 자리로 가고, 거기서 펼친다.
    const title = formatMessage('moderation.hidden.text');
    return (
      <FeedListRow
        lead={{kind: 'tile', icon: 'hidden', tone: 'neutral'}}
        title={title}
        source={channelTitle}
        time={stamp}
        accessibilityLabel={[title, channelTitle, stamp].join(', ')}
        onPress={onPress}
        testID="search-result"
      />
    );
  }
  const lead: FeedLeadSpec =
    directory !== undefined
      ? {kind: 'member', directory, memberId: hit.authorMemberId}
      : {kind: 'fallback', initial: firstChar(authorName)};

  return (
    <FeedListRow
      lead={lead}
      title={authorName}
      source={channelTitle}
      time={stamp}
      preview={
        <Text
          lineBreakStrategyIOS="hangul-word"
          style={styles.snippet}
          numberOfLines={largeType ? 3 : 2}>
          {leadEllipsis}
          {segments.before}
          <Text style={styles.match} testID="search-match">
            {segments.match}
          </Text>
          {segments.after}
          {trailEllipsis}
        </Text>
      }
      previewLines={2}
      accessibilityLabel={formatMessage('search.row.messageLabel', {
        channel: channelTitle,
        author: authorName,
        snippet: hit.snippet,
      })}
      onPress={onPress}
      testID="search-result"
    />
  );
}

/** 찾는 중. 결과 줄의 높이를 지키는 막대 둘 — 움직이는 효과는 없다. */
export function SkeletonRows({label, count = 2}: {label: string; count?: number}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View accessible accessibilityLabel={label} style={styles.skeleton} testID="search-loading">
      {Array.from({length: count}, (_, index) => (
        <View key={index} style={styles.skeletonRow}>
          <View style={[styles.bar, styles.barShort]} />
          <View style={[styles.bar, styles.barLong]} />
        </View>
      ))}
    </View>
  );
}

/** 채널은 `#`·자물쇠, 상대가 한 사람으로 정해지지 않는 DM(그룹·나간 멤버)은 DM 글리프다. */
export function glyphFor(kind: 'channel' | 'private' | 'dm'): ImageSourcePropType {
  return kind === 'dm' ? HOME_ICONS.dms : kind === 'private' ? HOME_ICONS.lock : HOME_ICONS.hash;
}

export interface RecentTile {
  channelId: string;
  title: string;
  /** DM 이면 상대의 얼굴을, 아니면 채널 글리프를 그린다. */
  kind: 'channel' | 'private' | 'dm';
  /** 1:1 의 얼굴(`dmFace`). */
  faceId: string | null;
  /** 이름 뒤에 대표 얼굴과 수로 서는 에이전트들과, 그들까지 말하는 낭독 이름(#8126). */
  agentIds?: readonly string[];
  spoken?: string;
}

/** 최근 연 대화: 기본 글자는 가로 얼굴 줄(시안 P2-1), 큰 글자는 바탕 카드 세로 목록으로 이름 전체가 읽히게 세운다. */
export function RecentConversations({
  title,
  tiles,
  directory,
  openLabel,
  onOpen,
}: {
  title: string;
  tiles: readonly RecentTile[];
  directory: Directory;
  openLabel: (name: string) => string;
  onOpen: (tile: RecentTile) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  const faceSize = largeType ? FEED_ROW.face : SEARCH_CHROME.recentFace;
  const faceRadius = largeType ? FEED_ROW.tileRadius : SEARCH_CHROME.recentTileRadius;

  const items = tiles.map(tile => {
    const name = tile.spoken ?? tile.title;
    const peer =
      tile.kind === 'dm' && tile.faceId !== null ? memberFor(directory, tile.faceId) : null;
    const label =
      peer !== null
        ? formatMessage(
            peer.kind === 'agent' ? 'search.row.agentLabel' : 'search.row.personLabel',
            // 나 혼자인 대화는 눈에 보이는 「이름 (나)」로 읽는다.
            {name, handle: peer.handle},
          )
        : openLabel(name);
    const hint = peer !== null ? formatMessage('search.row.openDmHint') : undefined;
    return (
      <FeedFaceTile
        key={tile.channelId}
        face={
          tile.kind === 'dm' && tile.faceId !== null ? (
            <Avatar
              directory={directory}
              memberId={tile.faceId}
              size={faceSize}
              squareRadius={faceRadius}
              ground="muted"
            />
          ) : (
            <View style={largeType ? styles.tileFaceRow : styles.tileFace}>
              <Image source={glyphFor(tile.kind)} style={styles.rowGlyph} accessibilityElementsHidden />
            </View>
          )
        }
        label={tile.title}
        tag={tile.agentIds === undefined ? undefined : <RowAgentTag agentIds={tile.agentIds} directory={directory} style={styles.tileTag} />}
        accessibilityLabel={label}
        accessibilityHint={hint}
        onPress={() => onOpen(tile)}
        testID={`search-recent-conversation-${tile.channelId}`}
      />
    );
  });

  return (
    <View testID="search-recent-conversations">
      <Text accessibilityRole="header" style={styles.sectionTitle}>
        {title}
      </Text>
      {largeType ? (
        <FeedWell testID="search-recent-conversations-card">{items}</FeedWell>
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.tiles}>
          {items}
        </ScrollView>
      )}
    </View>
  );
}

/** 기록이 없을 때 제안하는 내 채널 묶음(최대 4개 · 바탕 카드, 시안 P2-2). */
export function SuggestedChannels({
  directory,
  title,
  channels,
  onOpen,
}: {
  directory: Directory;
  title: string;
  channels: readonly Channel[];
  onOpen: (channel: Channel) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View testID="search-suggest-channels">
      <Text accessibilityRole="header" style={styles.sectionTitle}>
        {title}
      </Text>
      <FeedWell testID="search-suggest-channels-card">
        {channels.map(channel => (
          <ChannelRow
            directory={directory}
            key={channel.id}
            id={channel.id}
            name={channel.name ?? ''}
            isPrivate={channel.kind === 'private'}
            ranges={[]}
            onPress={() => onOpen(channel)}
            testID={`search-suggest-channel-${channel.id}`}
          />
        ))}
      </FeedWell>
    </View>
  );
}

/** 기록이 없을 때 제안하는 사람 묶음(최대 6명 · 기본 글자는 가로 얼굴 줄, 큰 글자는 세로 카드 목록, 시안 P2-2). */
export function SuggestedPeople({
  title,
  people,
  directory,
  onOpen,
}: {
  title: string;
  people: readonly RosterMember[];
  directory: Directory;
  onOpen: (member: RosterMember) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  const faceSize = largeType ? FEED_ROW.face : SEARCH_CHROME.recentFace;
  const faceRadius = largeType ? FEED_ROW.tileRadius : SEARCH_CHROME.recentTileRadius;

  const items = people.map(person => (
    <FeedFaceTile
      key={person.id}
      face={
        <Avatar
          directory={directory}
          memberId={person.id}
          size={faceSize}
          squareRadius={faceRadius}
          ground="muted"
        />
      }
      label={person.displayName}
      accessibilityLabel={formatMessage(
        person.kind === 'agent' ? 'search.row.agentLabel' : 'search.row.personLabel',
        {name: person.displayName, handle: person.handle},
      )}
      accessibilityHint={formatMessage('search.row.openDmHint')}
      onPress={() => onOpen(person)}
      testID={`search-suggest-person-${person.handle}`}
    />
  ));

  return (
    <View testID="search-suggest-people">
      <Text accessibilityRole="header" style={styles.sectionTitle}>
        {title}
      </Text>
      {largeType ? (
        <FeedWell testID="search-suggest-people-card">{items}</FeedWell>
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.tiles}>
          {items}
        </ScrollView>
      )}
    </View>
  );
}

/** 범위 칩 — 한 대화 안에서 찾은 줄에 붙는 작은 알약(누를 수 없다, 줄 전체가 눌린다). 홈 검색과 대화 안 검색의 「최근 검색」이 함께 쓴다(#5384). */
export function ScopeTag({
  title,
  isPrivate,
}: {
  title: string;
  isPrivate: boolean | null;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  return (
    <View style={[styles.scopeTag, largeType && styles.scopeTagLarge]} testID="search-recent-scope">
      {isPrivate === null ? null : (
        <Image
          source={isPrivate ? HOME_ICONS.lock : HOME_ICONS.hash}
          style={styles.scopeTagGlyph}
          accessibilityElementsHidden
        />
      )}
      <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.scopeTagLabel} numberOfLines={1}>
        {title}
      </Text>
    </View>
  );
}

/** 최근 검색 한 줄 — 말과(있으면) 그 말을 찾은 대화. `channelId` 는 저장된 범위이고 `scope` 는 그것을 내가 든 목록에서 푼 이름이다(못 풀면 `null` — 범위 없는 말로 선다). */
export interface RecentSearchRow {
  query: string;
  channelId: string | null;
  scope: {title: string; isPrivate: boolean | null} | null;
}

/** 최근 검색: 바탕 카드 안에서 눌러 다시 찾고(범위가 있는 줄은 그 범위로), 줄 끝 X나 「모두 지우기」로 비운다(시안 P2-1). */
export function RecentSearches({
  title,
  clearLabel,
  clearAccessibilityLabel,
  items,
  rowLabel,
  removeLabel,
  onPick,
  onRemove,
  onClear,
}: {
  title: string;
  clearLabel: string;
  clearAccessibilityLabel: string;
  items: readonly RecentSearchRow[];
  rowLabel: (row: RecentSearchRow) => string;
  removeLabel?: (row: RecentSearchRow) => string;
  onPick: (row: RecentSearchRow) => void;
  onRemove?: (row: RecentSearchRow) => void;
  onClear: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  return (
    <View testID="search-recent-searches">
      <View style={[styles.sectionHead, largeType && styles.groupHeadWrap]}>
        <Text accessibilityRole="header" style={styles.sectionTitleInline}>
          {title}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={clearAccessibilityLabel}
          hitSlop={slopTo(line.label)}
          onPress={onClear}
          style={({pressed}) => [styles.more, pressed && styles.pressed]}
          testID="search-recent-clear">
          <Text style={styles.moreLabel}>{clearLabel}</Text>
        </Pressable>
      </View>
      <FeedWell testID="search-recent-searches-card">
        {items.map(item => (
          <View key={`${item.query}\u0000${item.channelId ?? ''}`} style={styles.recentRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={rowLabel(item)}
              onPress={() => onPick(item)}
              style={({pressed}) => [styles.recentMain, pressed && styles.pressed]}
              testID="search-recent-search">
              <Image source={CONV_ICONS.recent} style={styles.clock} accessibilityElementsHidden />
              <View style={[styles.recentBody, largeType && styles.recentBodyStacked]}>
                <Text
                  lineBreakStrategyIOS="hangul-word"
                  style={styles.recentTerm}
                  numberOfLines={largeType ? 2 : 1}>
                  {item.query}
                </Text>
                {item.scope === null ? null : (
                  <ScopeTag title={item.scope.title} isPrivate={item.scope.isPrivate} />
                )}
              </View>
            </Pressable>
            {onRemove && removeLabel ? (
              <FeedIconAction
                icon={CONV_ICONS.cross}
                iconSize={CONV_ICON_SIZE.cross}
                accessibilityLabel={removeLabel(item)}
                onPress={() => onRemove(item)}
                testID="search-recent-remove"
              />
            ) : null}
          </View>
        ))}
      </FeedWell>
    </View>
  );
}

/** 검색 빈 결과 상태(시안 P2-5 `.empty`): 타일 · 안내 문장 · (범위 있을 때) 「모든 대화에서 찾기」 단추. */
export function SearchEmptyState({
  headline,
  detail,
  actionLabel,
  onAction,
  actionTestID,
  clearance = 0,
  testID = 'search-empty',
}: {
  headline: string;
  detail?: string;
  actionLabel?: string;
  onAction?: () => void;
  actionTestID?: string;
  clearance?: number;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={[styles.emptyScroll, {paddingBottom: clearance + space.xl}]}
      testID={testID}>
      <View style={styles.emptyTile} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Image source={SHELL_ICONS.search} style={styles.emptyIcon} accessibilityElementsHidden />
      </View>
      <Sentence style={styles.emptyHeadline}>{headline}</Sentence>
      {detail ? (
        <Sentence style={[styles.emptyDetail, largeType && styles.emptyDetailLarge]}>
          {detail}
        </Sentence>
      ) : null}
      {actionLabel && onAction ? (
        <View style={styles.emptyAction}>
          <OutlineButton
            label={actionLabel}
            size="small"
            onPress={onAction}
            testID={actionTestID}
          />
        </View>
      ) : null}
    </ScrollView>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 칩의 왼쪽 끝은 머리의 입력칸 · 아래 줄의 얼굴과 한 줄이다.
    chipsEdge: {
      paddingHorizontal: FEED_ROW.padX,
      paddingTop: HOME_PANE.kindsTop,
    },
    scopeRow: {
      paddingTop: space.xs,
      paddingHorizontal: FEED_ROW.padX,
    },
    scopeRowWrap: {
      flexWrap: 'wrap',
    },
    groupHead: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: space.sm,
      paddingHorizontal: FEED_ROW.padX,
      paddingTop: SEARCH_CHROME.sectionPadTop,
      paddingBottom: SEARCH_CHROME.sectionPadBottom,
    },
    groupHeadWrap: {
      flexWrap: 'wrap',
    },
    groupTitle: {
      flexShrink: 1,
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.textMuted,
    },
    more: {flexDirection: 'row', alignItems: 'center', gap: space.xs, flexShrink: 0},
    moreLabel: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.accentText},
    moreGlyph: {
      width: SHEET_ICON_SIZE.chevron - space.xs,
      height: SHEET_ICON_SIZE.chevron - space.xs,
      tintColor: color.accentText,
    },
    recentRow: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: SEARCH_CHROME.recentRowMinHeight,
    },
    recentMain: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: FEED_ROW.leadGap,
      minHeight: SEARCH_CHROME.recentRowMinHeight,
      paddingLeft: FEED_ROW.cardPad,
      paddingRight: space.xs,
      paddingVertical: space.sm,
    },
    rowGlyph: {
      width: HOME_ICON_SIZE.hash,
      height: HOME_ICON_SIZE.hash,
      tintColor: color.icon,
    },
    clock: {
      width: CONV_ICON_SIZE.recent,
      height: CONV_ICON_SIZE.recent,
      tintColor: color.icon,
      flexShrink: 0,
    },
    rowTitle: {flexShrink: 1, fontSize: font.body, lineHeight: line.heading, fontWeight: '600', color: color.text},
    // 최근 검색 줄: 말은 줄어들 수 있고(말줄임), 범위 칩은 이름이 길면 칩 안에서 줄어든다.
    recentBody: {flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: space.sm},
    recentBodyStacked: {flexDirection: 'column', alignItems: 'flex-start', gap: space.xs},
    recentTerm: {flexShrink: 1, fontSize: font.body, lineHeight: line.heading, color: color.text},
    scopeTag: {
      flexShrink: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.xs,
      maxWidth: '55%',
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
      borderRadius: radius.pill,
      backgroundColor: color.accentSurface,
    },
    scopeTagLarge: {
      maxWidth: '100%',
    },
    scopeTagGlyph: {
      width: HOME_ICON_SIZE.hash - space.sm,
      height: HOME_ICON_SIZE.hash - space.sm,
      tintColor: color.accentText,
    },
    scopeTagLabel: {flexShrink: 1, fontSize: font.meta, lineHeight: line.meta, fontWeight: '600', color: color.accentText},
    rowDetail: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    // 좁은 타일에서는 얼굴과 수가 이름 아래에 제 높이로 선다.
    tileTag: {maxWidth: '100%', marginVertical: 0},
    roomName: {flexDirection: 'row', alignItems: 'center', columnGap: DM_AGENTS.tagBefore, rowGap: space.xs},
    roomNameWrap: {flexWrap: 'wrap'},
    match: {color: color.text, fontWeight: '700', backgroundColor: color.accentSurfaceStrong},
    snippet: {fontSize: font.label, color: color.textMuted, lineHeight: line.label},
    sectionTitle: {
      paddingHorizontal: FEED_ROW.padX,
      paddingTop: SEARCH_CHROME.sectionPadTop,
      paddingBottom: SEARCH_CHROME.sectionPadBottom,
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.textMuted,
    },
    sectionHead: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: space.sm,
      paddingHorizontal: FEED_ROW.padX,
      paddingTop: SEARCH_CHROME.sectionPadTop,
      paddingBottom: SEARCH_CHROME.sectionPadBottom,
    },
    sectionTitleInline: {
      flexShrink: 1,
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.textMuted,
    },
    // 첫 얼굴이 섹션 제목의 왼쪽 끝에 서도록 칸의 좌우 여유(칸 68 − 얼굴 52)의 절반만큼 여백을 덜어 낸다.
    tiles: {
      paddingHorizontal: FEED_ROW.padX - (SEARCH_CHROME.recentItemWidth - SEARCH_CHROME.recentFace) / 2,
      gap: space.xs,
    },
    tileFace: {
      width: SEARCH_CHROME.recentFace,
      height: SEARCH_CHROME.recentFace,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: SEARCH_CHROME.recentTileRadius,
      backgroundColor: color.surface,
      borderWidth: 1,
      borderColor: color.border,
    },
    tileFaceRow: {
      width: FEED_ROW.face,
      height: FEED_ROW.face,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: FEED_ROW.tileRadius,
      backgroundColor: color.surface,
      borderWidth: 1,
      borderColor: color.border,
    },
    emptyScroll: {
      alignItems: 'center',
      paddingTop: SEARCH_CHROME.emptyTop,
      paddingHorizontal: space.xl,
      gap: space.sm,
    },
    emptyTile: {
      width: SEARCH_CHROME.emptyTileSize,
      height: SEARCH_CHROME.emptyTileSize,
      borderRadius: SEARCH_CHROME.emptyTileRadius,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
      alignItems: 'center',
      justifyContent: 'center',
    },
    emptyIcon: {
      width: SEARCH_CHROME.emptyTileIcon,
      height: SEARCH_CHROME.emptyTileIcon,
      tintColor: color.icon,
    },
    emptyHeadline: {
      marginTop: space.sm,
      fontSize: font.heading,
      lineHeight: line.heading,
      fontWeight: '600',
      color: color.text,
      textAlign: 'center',
    },
    emptyDetail: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
      textAlign: 'center',
      maxWidth: SEARCH_CHROME.emptyDetailMaxWidth,
    },
    emptyDetailLarge: {
      maxWidth: undefined,
    },
    emptyAction: {
      marginTop: space.sm,
    },
    skeleton: {paddingTop: space.sm},
    skeletonRow: {
      gap: space.sm,
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
    },
    bar: {height: space.md, borderRadius: radius.md, backgroundColor: color.surface},
    barShort: {width: '40%'},
    barLong: {width: '90%'},
    pressed: {backgroundColor: color.surfacePressed},
  });
