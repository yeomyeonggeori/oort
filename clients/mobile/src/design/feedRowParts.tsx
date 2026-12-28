import type {OutcomeTone} from '@momo/core/features/inbox/model';
import {
  mailboxSourceLine,
  type InboxRequester,
} from '@momo/core/features/inbox/source';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {LocaleService} from '@momo/core/i18n/context';
import type {Channel} from '@momo/core/lib/api';
import React, {createContext, useContext, useState} from 'react';
import {
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type ImageSourcePropType,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';

import {Avatar} from '../features/conversation/Avatar';
import {
  AVATAR_INITIAL_MAX_SCALE,
  BAR_CONTROL_MAX_SCALE,
  STACK_PILL_SCALE,
} from './atoms';
import {CONV_ICONS, HOME_ICONS, HOME_ICON_SIZE, SHEET_ICONS} from './icons';
import {
  FEED_BADGE_ICONS,
  FEED_TILE_ICONS,
  type FeedBadgeKind,
  type FeedTileIconName,
} from './icons/feedRowIcons';
import {useKeyboardAppearance, usePalette, useStyles} from './theme';
import {
  BUTTON,
  DM_AGENTS,
  FEED_ROW,
  font,
  homeLook,
  line,
  PRESSED_OPACITY,
  radius,
  SEARCH_CHROME,
  slopTo,
  space,
  TOUCH_TARGET,
  type Palette,
} from './tokens';

// =============================================================================
// 인박스 · 검색 공용 줄 · 칩 · 바탕 카드 부품 (#7511 IFS-1, 12-15 확정 시안 P1 규격).
//
// 모달 M2 「바탕 묶음」 문법(구분선 대신 바탕 카드 · 여백, 상태는 칩 · 색 타일, 단추는
// 테두리 없는 알약)과 카카오톡 목록 감각(얼굴 44 · 두 줄 · 오른쪽 시각과 점)을 한 벌로
// 제공한다. 색은 전부 기존 `Palette` 역할만, 글자 크기는 기존 `font` · `line` 표만 쓴다.
// =============================================================================

const FeedWellContext = createContext(false);

/**
 * 인박스 · 검색 공용 줄의 대화 출처 낱말(#7511).
 *
 * 채널은 `#이름`(이름 없으면 `inbox.source.channelUnknown`), DM 은 상대 이름 반복을 피하고
 * `DM`(`inbox.source.dmUnknown`) 한 가지로 맞춘다. `mailboxSourceLine` 과 같은 원천을 쓴다.
 */
export function feedChannelSource(input: {
  channel?: Pick<Channel, 'kind' | 'name'>;
  fallbackChannelName?: string;
  formatMessage: LocaleService['formatMessage'];
  requester?: InboxRequester | null;
}): string {
  const {channel, fallbackChannelName, formatMessage, requester} = input;
  if (channel?.kind === 'dm') {
    return mailboxSourceLine(
      {kind: 'place', place: {kind: 'dm', names: []}},
      formatMessage,
      requester,
    );
  }
  const raw = (channel?.name ?? fallbackChannelName ?? '').trim();
  const normalized = raw.startsWith('#') ? raw.slice(1).trim() : raw;
  return mailboxSourceLine(
    {
      kind: 'place',
      place: {kind: 'channel', name: normalized === '' ? null : normalized},
    },
    formatMessage,
    requester,
  );
}

export type FeedTileTone = 'signal' | 'warn' | 'agent' | 'ok' | 'neutral';

export interface FeedPreviewOutcome {
  label: string;
  tone: OutcomeTone;
}

/**
 * 큰 글자(AX5) 줄바꿈에서 앞쪽 출처와 `#채널`을 별도 줄바꿈 덩어리로 나눠
 * `#`만 윗줄에 남고 한글 채널 이름이 다음 줄로 떨어지지 않게 한다(#7512).
 */
function splitStackedHashSource(text: string): readonly string[] | null {
  const index = text.search(/#\S/);
  if (index <= 0) return null;
  return [text.slice(0, index), text.slice(index)];
}

export type FeedLeadSpec =
  | {kind: 'member'; directory: Directory; memberId: string}
  | {
      kind: 'group';
      directory: Directory;
      memberIds: readonly string[];
      fallbackInitials?: readonly string[];
    }
  | {kind: 'channel'; isPrivate: boolean}
  | {kind: 'tile'; icon: FeedTileIconName; tone: FeedTileTone}
  | {kind: 'fallback'; isAgent?: boolean; initial?: string};

/**
 * 인박스 · 검색 공용 묶음 머리(시안 `.sh`, #7512).
 * 13/18 600 ink-muted 제목, 선택적 개수(700 ink), 오른쪽 행동(「모두 보기」 · 「더 보기」).
 */
export function FeedSectionHeader({
  title,
  count,
  headerAccessibilityLabel,
  actionLabel,
  onActionPress,
  testID,
  countTestID,
  actionTestID,
}: {
  title: string;
  count?: number;
  headerAccessibilityLabel?: string;
  actionLabel?: string;
  onActionPress?: () => void;
  testID?: string;
  countTestID?: string;
  actionTestID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.sectionHeader} testID={testID}>
      <View
        accessible
        accessibilityRole="header"
        accessibilityLabel={headerAccessibilityLabel ?? title}
        style={styles.sectionTitleGroup}
        testID={testID ? `${testID}-group` : undefined}>
        <Text
          lineBreakStrategyIOS="hangul-word"
          style={styles.sectionTitle}
          testID={testID ? `${testID}-title` : undefined}>
          {title}
          {count !== undefined ? (
            <>
              {'\u00A0'}
              <Text style={styles.sectionCount} testID={countTestID}>
                {count}
              </Text>
            </>
          ) : null}
        </Text>
      </View>
      {actionLabel !== undefined && onActionPress !== undefined ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          hitSlop={slopTo(line.label)}
          onPress={onActionPress}
          style={({pressed}) => [
            styles.sectionActionButton,
            pressed && styles.sectionActionPressed,
          ]}
          testID={actionTestID}>
          <Text style={styles.sectionActionLabel}>{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * 바탕 카드(시안 `.well`). 일반 줄 · 발췌 줄 · 단추 줄 3종을 구분선 없이 담는다.
 * 카드 안의 `FeedListRow`는 자동으로 사방 12pt 여백으로 전환된다.
 */
export function FeedWell({
  children,
  variant = 'elevated',
  style,
  testID,
}: {
  children: React.ReactNode;
  variant?: 'elevated' | 'flat';
  style?: StyleProp<ViewStyle>;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <FeedWellContext.Provider value={true}>
      <View
        style={[
          styles.well,
          variant === 'flat' ? styles.wellFlat : styles.wellElevated,
          style,
        ]}
        testID={testID}>
        {children}
      </View>
    </FeedWellContext.Provider>
  );
}

/** 가로 칩 줄(시안 `.chips`). */
export function FeedChipRow({
  children,
  scrollable = false,
  accessibilityLabel,
  accessibilityRole = 'tablist',
  style,
  contentStyle,
  testID,
}: {
  children: React.ReactNode;
  scrollable?: boolean;
  accessibilityLabel?: string;
  accessibilityRole?: 'tablist' | 'none';
  style?: StyleProp<ViewStyle>;
  /** 구르는 줄의 안쪽 여백을 바꾼다. */
  contentStyle?: StyleProp<ViewStyle>;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  if (scrollable) {
    return (
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        accessibilityRole={accessibilityRole === 'none' ? undefined : accessibilityRole}
        accessibilityLabel={accessibilityLabel}
        style={[styles.chipsScroll, style]}
        contentContainerStyle={[styles.chipsContent, contentStyle]}
        testID={testID}>
        {children}
      </ScrollView>
    );
  }
  return (
    <View
      accessibilityRole={accessibilityRole === 'none' ? undefined : accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      style={[styles.chipsContent, style]}
      testID={testID}>
      {children}
    </View>
  );
}

/**
 * 공용 알약 칩(시안 `.cp`). 보이는 높이 36pt, 누름 영역은 `slopTo` 로 44pt 를 지킨다.
 * 선택(`primary` 채움) · 범위 강조(`accentSurface` 채움) · 개수 표시 · 고정 앞/뒤 문구(`prefix`/`suffix`)를 지원한다.
 */
export function FeedChip({
  label,
  prefix,
  suffix,
  count,
  selected = false,
  tone = 'default',
  leadingIcon,
  trailingIcon,
  shrink = false,
  raised = false,
  onPress,
  accessibilityRole = 'tab',
  accessibilityLabel,
  testID,
  countTestID,
}: {
  label: string;
  /** `leadingIcon` 앞에 서는 고정 문구(예: en-US `"in"`). 긴 이름에서도 줄지 않는다. */
  prefix?: string;
  /** `label` 바로 뒤에 간격 없이 붙는 고정 문구(예: ko-KR `"에서"`). 긴 이름에서도 줄지 않는다. */
  suffix?: string;
  count?: number;
  selected?: boolean;
  tone?: 'default' | 'signal';
  leadingIcon?: ImageSourcePropType;
  trailingIcon?: ImageSourcePropType;
  shrink?: boolean;
  /** 흐린 바탕 위에 떠 있다(「시키기」 층, #8126): 홈의 떠 보이는 면과 얕은 그림자. */
  raised?: boolean;
  onPress: () => void;
  accessibilityRole?: 'tab' | 'button' | 'radio';
  accessibilityLabel?: string;
  testID?: string;
  countTestID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const showCount = count !== undefined && count > 0;
  const hasPrefix = prefix !== undefined && prefix !== '';
  const hasSuffix = suffix !== undefined && suffix !== '';
  const isSignal = tone === 'signal';
  const iconStyle = isSignal
    ? styles.chipIconSignal
    : selected
      ? styles.chipIconSelected
      : styles.chipIconDefault;
  const toneLabelStyle = isSignal
    ? styles.chipLabelSignal
    : selected
      ? styles.chipLabelSelected
      : undefined;

  const labelNode = (
    <Text
      maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
      numberOfLines={1}
      ellipsizeMode="tail"
      style={[
        styles.chipLabel,
        shrink && styles.chipLabelShrink,
        toneLabelStyle,
      ]}>
      {label}
    </Text>
  );

  return (
    <Pressable
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={accessibilityRole === 'radio' ? {checked: selected} : {selected}}
      hitSlop={slopTo(FEED_ROW.chipHeight)}
      onPress={onPress}
      style={({pressed}) => [
        styles.chip,
        shrink && styles.chipShrink,
        raised && styles.chipRaised,
        isSignal && styles.chipSignal,
        selected && !isSignal && styles.chipSelected,
        pressed && !selected && styles.rowPressed,
      ]}
      testID={testID}>
      {hasPrefix ? (
        <Text
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          numberOfLines={1}
          style={[styles.chipLabel, styles.chipAffix, toneLabelStyle]}>
          {prefix}
        </Text>
      ) : null}
      {leadingIcon !== undefined ? (
        <Image source={leadingIcon} style={[styles.chipIcon, iconStyle]} accessibilityElementsHidden />
      ) : null}
      {hasSuffix ? (
        <View style={[styles.chipLabelGroup, shrink && styles.chipShrink]}>
          {labelNode}
          <Text
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            numberOfLines={1}
            style={[styles.chipLabel, styles.chipAffix, toneLabelStyle]}>
            {suffix}
          </Text>
        </View>
      ) : (
        labelNode
      )}
      {showCount ? (
        <View testID={countTestID}>
          <Text
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            numberOfLines={1}
            importantForAccessibility="no"
            accessibilityElementsHidden
            style={[
              styles.chipCount,
              selected && !isSignal && styles.chipCountSelected,
            ]}>
            {count > 99 ? '99+' : String(count)}
          </Text>
        </View>
      ) : null}
      {trailingIcon !== undefined ? (
        <Image source={trailingIcon} style={[styles.chipIcon, iconStyle]} accessibilityElementsHidden />
      ) : null}
    </Pressable>
  );
}

/** 44pt 얼굴 · 타일 + 오른쪽 아래 20pt 종류 배지(안쪽 12pt 글리프). */
export function FeedLead({
  lead,
  badge,
  inCard,
  testID,
}: {
  lead: FeedLeadSpec;
  badge?: FeedBadgeKind;
  inCard?: boolean;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const cardContext = useContext(FeedWellContext);
  const onSurface = inCard ?? cardContext;

  const renderFace = () => {
    switch (lead.kind) {
      case 'member':
        return (
          <Avatar
            directory={lead.directory}
            memberId={lead.memberId}
            size={FEED_ROW.face}
            squareRadius={FEED_ROW.tileRadius}
            ground="muted"
          />
        );
      case 'group': {
        const ids = lead.memberIds.slice(0, 2);
        const initials = lead.fallbackInitials ?? [];
        const rimStyle = onSurface ? styles.groupRimCard : styles.groupRimCanvas;
        const renderCircle = (index: 0 | 1) => {
          const memberId = ids[index];
          const fallback = initials[index] ?? '';
          return (
            <View
              key={index}
              style={[
                styles.groupCircle,
                index === 0 ? styles.groupCircleFirst : styles.groupCircleSecond,
                rimStyle,
              ]}
              testID={`feed-lead-group-${index}`}>
              {memberId !== undefined ? (
                <Avatar
                  directory={lead.directory}
                  memberId={memberId}
                  size={FEED_ROW.groupFace}
                  ground="muted"
                />
              ) : (
                <Text
                  maxFontSizeMultiplier={AVATAR_INITIAL_MAX_SCALE}
                  style={styles.groupInitial}>
                  {fallback}
                </Text>
              )}
            </View>
          );
        };
        return (
          <View style={styles.groupBox} testID="feed-lead-group">
            {renderCircle(0)}
            {renderCircle(1)}
          </View>
        );
      }
      case 'channel':
        return (
          <View style={styles.channelTile} testID="feed-lead-channel">
            <Image
              source={lead.isPrivate ? HOME_ICONS.lock : HOME_ICONS.hash}
              style={styles.channelIcon}
              accessibilityElementsHidden
            />
          </View>
        );
      case 'tile': {
        const toneBox =
          lead.tone === 'signal'
            ? styles.tileSignal
            : lead.tone === 'warn'
              ? styles.tileWarn
              : lead.tone === 'agent'
                ? styles.tileAgent
                : lead.tone === 'ok'
                  ? styles.tileOk
                  : styles.tileNeutral;
        const toneIcon =
          lead.tone === 'signal'
            ? styles.tileIconSignal
            : lead.tone === 'warn'
              ? styles.tileIconWarn
              : lead.tone === 'agent'
                ? styles.tileIconAgent
                : lead.tone === 'ok'
                  ? styles.tileIconOk
                  : styles.tileIconNeutral;
        return (
          <View style={[styles.tile, toneBox]} testID={`feed-lead-tile-${lead.icon}`}>
            <Image
              source={FEED_TILE_ICONS[lead.icon]}
              style={[styles.tileIcon, toneIcon]}
              accessibilityElementsHidden
            />
          </View>
        );
      }
      case 'fallback':
        return (
          <View
            style={[
              styles.fallbackFace,
              lead.isAgent ? styles.fallbackAgent : styles.fallbackHuman,
            ]}
            testID="feed-lead-fallback">
            {lead.initial ? (
              <Text
                maxFontSizeMultiplier={AVATAR_INITIAL_MAX_SCALE}
                style={[styles.fallbackInitial, lead.isAgent && styles.fallbackInitialAgent]}>
                {lead.initial}
              </Text>
            ) : lead.isAgent ? null : (
              // 누구인지 모르면 글자를 지어내지 않는다. 홈의 그 줄과 같은 사람 윤곽이다.
              <Image source={HOME_ICONS.user} style={styles.fallbackGlyph} testID="feed-lead-unknown" />
            )}
          </View>
        );
    }
  };

  const badgeBoxStyle =
    badge === 'mention' || badge === 'renotify'
      ? styles.badgeMention
      : badge === 'done'
        ? styles.badgeOk
        : badge === 'failed'
          ? styles.badgeDanger
          : badge === 'cancelled'
            ? styles.badgeCancelled
            : badge === 'warn'
              ? styles.badgeWarn
              : badge === 'running'
                ? styles.badgeRunning
                : styles.badgeNeutral;
  const badgeIconStyle =
    badge === 'mention' || badge === 'renotify'
      ? styles.badgeIconMention
      : badge === 'done'
        ? styles.badgeIconOk
        : badge === 'failed'
          ? styles.badgeIconDanger
          : badge === 'cancelled'
            ? styles.badgeIconCancelled
            : badge === 'warn'
              ? styles.badgeIconWarn
              : badge === 'running'
                ? styles.badgeIconRunning
                : styles.badgeIconNeutral;

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.lead}
      testID={testID ?? 'feed-lead'}>
      {renderFace()}
      {badge !== undefined ? (
        <View
          style={[styles.badge, badgeBoxStyle]}
          testID={`feed-badge-${badge}`}>
          <Image
            source={FEED_BADGE_ICONS[badge]}
            style={[styles.badgeIcon, badgeIconStyle]}
            accessibilityElementsHidden
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * 인박스 · 검색 공용 줄(시안 `.ir`).
 *
 * 3종(일반 줄 · 출처와 발췌 줄 · 단추 줄)을 같은 틀로 그리고, 바탕 카드(`FeedWell`) 안팎을
 * 모두 지원한다. 안 읽음은 8pt 점 1개 + 굵은 이름 + 진한 본문만 쓰고, 줄별 안 읽은 수
 * 알약은 그리지 않는다(Q7 가 · #7511).
 */
export function FeedListRow({
  lead,
  badge,
  title,
  tag,
  source,
  time,
  preview,
  previewOutcome,
  previewLines = 1,
  unread = false,
  strong = unread,
  chevron = false,
  titleLines,
  aside,
  actions,
  footnote,
  trailingAction,
  onPress,
  pressed: forcedPressed = false,
  accessibilityLabel,
  accessibilityHint,
  testID,
  pressTestID,
  headTestID,
  titleTestID,
  sourceTestID,
  timeTestID,
  previewTestID,
  previewOutcomeTestID,
  actionsTestID,
  unreadTestID,
}: {
  lead: FeedLeadSpec;
  badge?: FeedBadgeKind;
  title: string | React.ReactNode;
  /** 글자로 준 이름 바로 뒤에 서는 표시(함께 있는 에이전트의 이름표, #8126). 자리가 모자라면 이름보다 먼저 준다. */
  tag?: React.ReactNode;
  source?: string | React.ReactNode;
  time?: string;
  preview?: string | React.ReactNode;
  previewOutcome?: FeedPreviewOutcome;
  previewLines?: 1 | 2;
  unread?: boolean;
  /** 굵은 이름과 진한 본문만 쓴다. 할 일의 줄이라 안 읽음 점은 없다. */
  strong?: boolean;
  chevron?: boolean;
  /** 이름이 설 줄 수. 0이면 다 보인다. 주면 출처가 제 폭을 지키고 이름이 줄을 바꾼다. */
  titleLines?: number;
  /**
   * 이름 줄 아래 오른쪽 끝에 서는 단추(시안 `.wn-two`). `null`이면 자리만 지켜, 단추가 사라져도 줄의 높이가 그대로다. 줄을 누르는 면은 글과 단추의
   * **밑에** 따로 깔린다: 단추가 누르는 면 안에 있으면 VoiceOver가 한 덩어리로 읽어 단추에 닿지 못한다. 큰 글자에서는 쓰지 않는다(`actions`).
   */
  aside?: React.ReactNode;
  actions?: React.ReactNode;
  footnote?: React.ReactNode;
  trailingAction?: React.ReactNode;
  onPress?: () => void;
  /** 눌림 상태 표본(R17) 등 정적 캡처용. 누른 줄 1개만 눌림 바탕을 쓴다. */
  pressed?: boolean;
  accessibilityLabel: string;
  accessibilityHint?: string;
  testID?: string;
  pressTestID?: string;
  headTestID?: string;
  titleTestID?: string;
  sourceTestID?: string;
  timeTestID?: string;
  previewTestID?: string;
  previewOutcomeTestID?: string;
  actionsTestID?: string;
  unreadTestID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const inCard = useContext(FeedWellContext);
  const [localPressed, setLocalPressed] = useState(false);
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;

  const hasPreview = preview !== undefined && preview !== null && preview !== '';
  const hasActions = actions !== undefined && actions !== null;
  const hasFootnote = footnote !== undefined && footnote !== null;
  const hasTrailingAction = trailingAction !== undefined && trailingAction !== null;
  const singleLine = !hasPreview && !hasActions && !hasFootnote;
  const hasNestedControls = hasActions || hasTrailingAction;

  const renderTitle = () => {
    if (typeof title === 'string') {
      const words = (
        <Text
          lineBreakStrategyIOS="hangul-word"
          numberOfLines={titleLines ?? (largeType ? 2 : 1)}
          style={[
            largeType ? styles.titleStacked : styles.title,
            strong && styles.titleUnread,
          ]}
          testID={titleTestID}>
          {title}
        </Text>
      );
      if (tag === undefined || tag === null) return words;
      return (
        <View style={largeType ? styles.taggedStacked : styles.tagged}>
          {words}
          {tag}
        </View>
      );
    }
    return (
      <View style={largeType ? styles.titleNodeStacked : styles.titleNode} testID={titleTestID}>
        {title}
      </View>
    );
  };

  const renderSource = () => {
    if (source === undefined || source === null || source === '') return null;
    const resolvedSourceTestID = sourceTestID ?? 'feed-row-source';
    if (typeof source === 'string') {
      const stackedParts = largeType ? splitStackedHashSource(source) : null;
      if (stackedParts !== null) {
        return (
          <View style={styles.sourceStackedGroup} testID={resolvedSourceTestID}>
            {stackedParts.map((part, index) => (
              <Text
                key={index}
                lineBreakStrategyIOS="hangul-word"
                style={styles.sourceStackedPart}>
                {part}
              </Text>
            ))}
          </View>
        );
      }
      return (
        <Text
          lineBreakStrategyIOS="hangul-word"
          numberOfLines={largeType ? undefined : 1}
          style={largeType ? styles.sourceStacked : titleLines === undefined ? styles.source : styles.sourceKept}
          testID={resolvedSourceTestID}>
          {source}
        </Text>
      );
    }
    return (
      <View
        style={largeType ? styles.sourceNodeStacked : styles.sourceNode}
        testID={resolvedSourceTestID}>
        {source}
      </View>
    );
  };

  const renderPreview = () => {
    if (!hasPreview) return null;
    const outcomeToneStyle =
      previewOutcome?.tone === 'ok'
        ? styles.previewOutcomeOk
        : previewOutcome?.tone === 'danger'
          ? styles.previewOutcomeDanger
          : previewOutcome?.tone === 'warn'
            ? styles.previewOutcomeWarn
            : styles.previewOutcomeMuted;
    const hasLeadingOutcome =
      typeof preview === 'string' &&
      previewOutcome !== undefined &&
      previewOutcome.label !== '' &&
      preview.startsWith(previewOutcome.label);
    return (
      <View style={styles.row2}>
        {typeof preview === 'string' ? (
          <Text
            lineBreakStrategyIOS="hangul-word"
            numberOfLines={largeType ? previewLines + 1 : previewLines}
            style={[styles.preview, strong && styles.previewUnread]}
            testID={previewTestID}>
            {hasLeadingOutcome ? (
              <>
                <Text
                  style={[styles.previewOutcome, outcomeToneStyle]}
                  testID={previewOutcomeTestID}>
                  {previewOutcome.label}
                </Text>
                {preview.slice(previewOutcome.label.length)}
              </>
            ) : (
              preview
            )}
          </Text>
        ) : (
          <View style={styles.previewNode} testID={previewTestID}>
            {preview}
          </View>
        )}
        {unread ? (
          <View
            style={styles.unreadDot}
            testID={unreadTestID ?? 'feed-row-unread'}
          />
        ) : null}
        {chevron ? (
          <Image
            source={SHEET_ICONS.chevron}
            style={styles.chevron}
            accessibilityElementsHidden
            testID="feed-row-chevron"
          />
        ) : null}
      </View>
    );
  };

  const head = (
    <View
      style={largeType ? styles.row1Stacked : styles.row1}
      testID={headTestID ?? 'feed-row-head'}>
      {renderTitle()}
      {renderSource()}
      {time !== undefined && time !== '' ? (
        <Text
          numberOfLines={largeType ? undefined : 1}
          style={largeType ? styles.timeStacked : styles.time}
          testID={timeTestID ?? 'feed-row-time'}>
          {time}
        </Text>
      ) : null}
    </View>
  );
  const under = (
    <>
      {renderPreview()}
      {!hasPreview && (unread || chevron) ? (
        <View style={styles.row1Trailing}>
          {unread ? (
            <View
              style={styles.unreadDot}
              testID={unreadTestID ?? 'feed-row-unread'}
            />
          ) : null}
          {chevron ? (
            <Image
              source={SHEET_ICONS.chevron}
              style={styles.chevron}
              accessibilityElementsHidden
              testID="feed-row-chevron"
            />
          ) : null}
        </View>
      ) : null}
      {hasFootnote ? <View style={styles.footnote}>{footnote}</View> : null}
    </>
  );
  const body = (
    <View style={styles.body}>
      {head}
      {under}
    </View>
  );

  const paddingStyle = inCard ? styles.padInCard : styles.padStandalone;

  if (aside !== undefined) {
    const words = {pointerEvents: 'none', accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants'} as const;
    return (
      <View style={[styles.rowGroup, paddingStyle, (localPressed || forcedPressed) && styles.rowPressed]} testID={testID}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={accessibilityHint}
          disabled={onPress === undefined}
          onPress={onPress}
          onPressIn={() => setLocalPressed(true)}
          onPressOut={() => setLocalPressed(false)}
          style={StyleSheet.absoluteFill}
          testID={pressTestID}
        />
        <View pointerEvents="box-none" style={styles.row}>
          <View {...words}>
            <FeedLead lead={lead} badge={badge} inCard={inCard} />
          </View>
          <View pointerEvents="box-none" style={styles.body}>
            <View {...words}>{head}</View>
            <View pointerEvents="box-none" style={styles.asideLine}>
              <View {...words} style={styles.asideWords}>{under}</View>
              {aside}
            </View>
          </View>
        </View>
      </View>
    );
  }

  if (!hasNestedControls) {
    if (!onPress) {
      return (
        <View
          accessible
          accessibilityLabel={accessibilityLabel}
          style={[
            styles.row,
            paddingStyle,
            singleLine && styles.rowCenter,
            forcedPressed && styles.rowPressed,
          ]}
          testID={testID}>
          <FeedLead lead={lead} badge={badge} inCard={inCard} />
          {body}
        </View>
      );
    }
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        onPress={onPress}
        style={({pressed}) => [
          styles.row,
          paddingStyle,
          singleLine && styles.rowCenter,
          (pressed || forcedPressed) && styles.rowPressed,
        ]}
        testID={testID}>
        <FeedLead lead={lead} badge={badge} inCard={inCard} />
        {body}
      </Pressable>
    );
  }

  return (
    <View
      style={[
        styles.rowGroup,
        paddingStyle,
        (localPressed || forcedPressed) && styles.rowPressed,
      ]}
      testID={testID}>
      <View
        style={[
          styles.rowTopLine,
          largeType && hasTrailingAction && styles.rowTopLineStacked,
        ]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={accessibilityHint}
          disabled={onPress === undefined}
          onPress={onPress}
          onPressIn={() => setLocalPressed(true)}
          onPressOut={() => setLocalPressed(false)}
          style={[
            styles.rowMainPress,
            largeType && hasTrailingAction && styles.rowMainPressStacked,
            singleLine && styles.rowCenter,
          ]}
          testID={pressTestID}>
          <FeedLead lead={lead} badge={badge} inCard={inCard} />
          {body}
        </Pressable>
        {hasTrailingAction ? (
          <View
            style={[
              styles.trailingAction,
              largeType && styles.trailingActionStacked,
            ]}>
            {trailingAction}
          </View>
        ) : null}
      </View>
      {hasActions ? (
        <View
          style={[styles.actions, largeType && styles.actionsStacked]}
          testID={actionsTestID ?? 'feed-row-actions'}>
          {actions}
        </View>
      ) : null}
    </View>
  );
}

/**
 * 찾기의 입력 알약(#7513 · 확정 시안 phone-home-3). 홈의 찾기 단추와 같은 떠 있는 면이고, 글자가 있으면 칸 안 지우기 하나가 선다
 * (`clearButtonMode="never"` 로 네이티브 지우기가 겹치지 않게). 폭은 놓인 줄의 남은 자리다.
 */
export function FeedSearchField({
  inputRef,
  value,
  onChangeText,
  placeholder,
  accessibilityLabel,
  clearLabel,
  onClear,
  onSubmitEditing,
  testID = 'search-input',
  pillTestID = 'search-input-pill',
  clearTestID = 'search-clear',
}: {
  inputRef?: React.Ref<TextInput>;
  value: string;
  onChangeText: (next: string) => void;
  placeholder: string;
  accessibilityLabel: string;
  clearLabel: string;
  onClear: () => void;
  onSubmitEditing?: TextInputProps['onSubmitEditing'];
  testID?: string;
  pillTestID?: string;
  clearTestID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const keyboardAppearance = useKeyboardAppearance();

  return (
    <View style={styles.searchField} testID={pillTestID}>
      <Image
        source={CONV_ICONS.search}
        style={styles.searchIcon}
        accessibilityElementsHidden
      />
      <TextInput
        ref={inputRef}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={palette.textMuted}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        clearButtonMode="never"
        keyboardAppearance={keyboardAppearance}
        returnKeyType="search"
        onSubmitEditing={onSubmitEditing}
        style={styles.searchInput}
        testID={testID}
      />
      {value !== '' ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={clearLabel}
          hitSlop={slopTo(SEARCH_CHROME.clearBadge)}
          onPress={onClear}
          style={({pressed}) => [
            styles.clearButton,
            pressed && styles.clearButtonPressed,
          ]}
          testID={clearTestID}>
          <Image
            source={CONV_ICONS.cross}
            style={styles.clearGlyph}
            accessibilityElementsHidden
          />
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * 가로 얼굴 타일(시안 P2-1 최근 연 대화 · P2-2 제안 사람 공용).
 *
 * 기본 글자에서는 68pt 칸에 얼굴(52)과 한 줄 이름을 세우고, 큰 글자(`STACK_PILL_SCALE` 이상)에서는
 * 공용 줄(`FeedListRow`)과 같은 가로 줄 구조(얼굴 + 남은 폭 전체 이름 감싸기)로 바꿔 이름이
 * 한두 글자로 끊기지 않게 한다(#7513).
 */
export function FeedFaceTile({
  face,
  label,
  tag,
  accessibilityLabel,
  accessibilityHint,
  onPress,
  testID,
}: {
  face: React.ReactNode;
  label: string;
  /** 이름 아래에 서는 표시(함께 있는 에이전트의 이름표, #8126). */
  tag?: React.ReactNode;
  accessibilityLabel: string;
  accessibilityHint?: string;
  onPress: () => void;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const inCard = useContext(FeedWellContext);
  const {fontScale} = useWindowDimensions();
  const largeType = fontScale >= STACK_PILL_SCALE;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      onPress={onPress}
      style={({pressed}) => [
        largeType
          ? [styles.faceTileRow, inCard ? styles.padInCard : styles.padStandalone]
          : styles.faceTile,
        pressed && styles.rowPressed,
      ]}
      testID={testID}>
      <View style={styles.faceTileSlot}>{face}</View>
      <Text
        lineBreakStrategyIOS="hangul-word"
        style={largeType ? styles.faceTileLabelRow : styles.faceTileLabel}
        numberOfLines={largeType ? undefined : 1}>
        {label}
      </Text>
      {tag}
    </Pressable>
  );
}

/** 44×44 터치 영역을 지키는 줄 끝 아이콘 단추(최근 검색 한 줄 지우기 등). */
export function FeedIconAction({
  icon,
  iconSize,
  strong = false,
  accessibilityLabel,
  onPress,
  testID,
}: {
  icon: ImageSourcePropType;
  iconSize: number;
  /** 본문 잉크로 그린다: 제 바닥 위에 혼자 선 단추일 때. */
  strong?: boolean;
  accessibilityLabel: string;
  onPress: () => void;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={({pressed}) => [styles.iconAction, pressed && styles.rowPressed]}
      testID={testID}>
      <Image
        source={icon}
        style={[styles.iconActionGlyph, strong && styles.iconActionStrong, {width: iconSize, height: iconSize}]}
        accessibilityElementsHidden
      />
    </Pressable>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    sectionHeader: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: space.sm,
      paddingTop: FEED_ROW.sectionPadTop,
      paddingBottom: FEED_ROW.sectionPadBottom,
      paddingHorizontal: FEED_ROW.padX,
    },
    sectionTitleGroup: {
      flexShrink: 1,
      minWidth: 0,
    },
    sectionTitle: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.textMuted,
    },
    sectionCount: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '700',
      color: color.text,
      fontVariant: ['tabular-nums'],
    },
    sectionActionButton: {
      minHeight: line.label,
      justifyContent: 'center',
    },
    sectionActionPressed: {opacity: PRESSED_OPACITY},
    sectionActionLabel: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.accentText,
    },
    well: {
      marginHorizontal: FEED_ROW.cardMarginX,
      borderRadius: FEED_ROW.cardRadius,
      backgroundColor: color.surface,
      overflow: 'hidden',
    },
    wellElevated: {
      boxShadow: color.elevationRest,
    },
    wellFlat: {
      borderWidth: 1,
      borderColor: color.border,
    },
    chipsScroll: {flexGrow: 0},
    chipsContent: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: FEED_ROW.chipsGap,
      paddingHorizontal: FEED_ROW.chipsPadX,
      paddingTop: FEED_ROW.chipsPadTop,
      paddingBottom: FEED_ROW.chipsPadBottom,
    },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: FEED_ROW.chipGap,
      minHeight: FEED_ROW.chipHeight,
      paddingHorizontal: FEED_ROW.chipPadX,
      borderRadius: radius.pill,
      backgroundColor: color.surface,
      borderWidth: 1,
      borderColor: color.border,
      flexShrink: 0,
    },
    chipShrink: {
      flexShrink: 1,
      minWidth: 0,
    },
    chipRaised: {backgroundColor: homeLook(color).lift, boxShadow: color.elevationRest},
    chipSelected: {
      backgroundColor: color.primary,
      borderColor: color.primary,
    },
    chipSignal: {
      backgroundColor: color.accentSurface,
      borderColor: color.accentSurface,
    },
    chipLabelGroup: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    chipAffix: {
      flexShrink: 0,
    },
    chipLabel: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.text,
    },
    chipLabelShrink: {
      flexShrink: 1,
      minWidth: 0,
    },
    chipLabelSelected: {color: color.onPrimary},
    chipLabelSignal: {color: color.accentText},
    chipCount: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '700',
      color: color.accentText,
      fontVariant: ['tabular-nums'],
    },
    chipCountSelected: {
      color: color.onPrimary,
      opacity: FEED_ROW.chipCountOnOpacity,
    },
    chipIcon: {
      width: FEED_ROW.chipIcon,
      height: FEED_ROW.chipIcon,
      flexShrink: 0,
    },
    chipIconDefault: {tintColor: color.icon},
    chipIconSelected: {tintColor: color.onPrimary},
    chipIconSignal: {tintColor: color.accentText},
    lead: {
      width: FEED_ROW.face,
      height: FEED_ROW.face,
      position: 'relative',
      flexShrink: 0,
    },
    groupBox: {
      width: FEED_ROW.face,
      height: FEED_ROW.face,
      position: 'relative',
    },
    groupCircle: {
      position: 'absolute',
      width: FEED_ROW.groupFace,
      height: FEED_ROW.groupFace,
      borderRadius: radius.pill,
      borderWidth: FEED_ROW.groupRim,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
      backgroundColor: color.surfaceMuted,
    },
    groupCircleFirst: {left: 0, top: 0},
    groupCircleSecond: {right: 0, bottom: 0},
    groupRimCanvas: {borderColor: color.bg},
    groupRimCard: {borderColor: color.surface},
    groupInitial: {
      fontSize: font.meta,
      lineHeight: line.meta,
      fontWeight: '600',
      color: color.text,
    },
    channelTile: {
      width: FEED_ROW.face,
      height: FEED_ROW.face,
      borderRadius: FEED_ROW.tileRadius,
      backgroundColor: color.surface,
      borderWidth: 1,
      borderColor: color.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    channelIcon: {
      width: FEED_ROW.tileIcon,
      height: FEED_ROW.tileIcon,
      tintColor: color.icon,
    },
    tile: {
      width: FEED_ROW.face,
      height: FEED_ROW.face,
      borderRadius: FEED_ROW.tileRadius,
      alignItems: 'center',
      justifyContent: 'center',
    },
    tileSignal: {backgroundColor: color.accentSurface},
    tileWarn: {backgroundColor: color.warnSurface},
    tileAgent: {backgroundColor: color.agentSurface},
    tileOk: {backgroundColor: color.okSurface},
    tileNeutral: {backgroundColor: color.surfaceMuted},
    tileIcon: {
      width: FEED_ROW.tileIcon,
      height: FEED_ROW.tileIcon,
    },
    tileIconSignal: {tintColor: color.accentText},
    tileIconWarn: {tintColor: color.warn},
    tileIconAgent: {tintColor: color.agent},
    tileIconOk: {tintColor: color.ok},
    tileIconNeutral: {tintColor: color.textMuted},
    fallbackFace: {
      width: FEED_ROW.face,
      height: FEED_ROW.face,
      alignItems: 'center',
      justifyContent: 'center',
    },
    fallbackGlyph: {width: HOME_ICON_SIZE.user, height: HOME_ICON_SIZE.user, tintColor: color.textMuted},
    fallbackHuman: {
      borderRadius: radius.pill,
      backgroundColor: color.surfaceMuted,
    },
    fallbackAgent: {
      borderRadius: FEED_ROW.tileRadius,
      backgroundColor: color.agentSurface,
    },
    fallbackInitial: {
      fontSize: font.heading,
      lineHeight: line.heading,
      fontWeight: '600',
      color: color.text,
    },
    fallbackInitialAgent: {color: color.agent},
    badge: {
      position: 'absolute',
      right: FEED_ROW.badgeOffset,
      bottom: FEED_ROW.badgeOffset,
      width: FEED_ROW.badgeSize,
      height: FEED_ROW.badgeSize,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    badgeMention: {
      backgroundColor: color.accent,
      borderWidth: FEED_ROW.badgeSignalRim,
      borderColor: color.surface,
    },
    badgeNeutral: {
      backgroundColor: color.surface,
      borderWidth: 1,
      borderColor: color.border,
    },
    badgeOk: {
      backgroundColor: color.okSurface,
      borderWidth: 1,
      borderColor: color.okBorder,
    },
    badgeDanger: {
      backgroundColor: color.dangerSurface,
      borderWidth: 1,
      borderColor: color.dangerBorder,
    },
    badgeCancelled: {
      backgroundColor: color.surfaceMuted,
      borderWidth: 1,
      borderColor: color.border,
    },
    badgeWarn: {
      backgroundColor: color.warnSurface,
      borderWidth: 1,
      borderColor: color.warnBorder,
    },
    badgeRunning: {
      backgroundColor: color.agentSurface,
      borderWidth: 1,
      borderColor: color.border,
    },
    badgeIcon: {
      width: FEED_ROW.badgeIcon,
      height: FEED_ROW.badgeIcon,
    },
    badgeIconMention: {tintColor: color.onAccent},
    badgeIconNeutral: {tintColor: color.text},
    badgeIconOk: {tintColor: color.ok},
    badgeIconDanger: {tintColor: color.danger},
    badgeIconCancelled: {tintColor: color.textMuted},
    badgeIconWarn: {tintColor: color.warn},
    badgeIconRunning: {tintColor: color.agent},
    row: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: FEED_ROW.leadGap,
      minHeight: FEED_ROW.minHeight,
    },
    rowCenter: {alignItems: 'center'},
    rowGroup: {
      minHeight: FEED_ROW.minHeight,
    },
    rowTopLine: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: FEED_ROW.previewGap,
    },
    rowTopLineStacked: {
      flexDirection: 'column',
      alignItems: 'stretch',
    },
    rowMainPress: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: FEED_ROW.leadGap,
    },
    rowMainPressStacked: {
      flex: 0,
    },
    padStandalone: {
      paddingHorizontal: FEED_ROW.padX,
      paddingVertical: FEED_ROW.padY,
    },
    padInCard: {
      padding: FEED_ROW.cardPad,
    },
    rowPressed: {
      backgroundColor: color.surfacePressed,
    },
    body: {
      flex: 1,
      minWidth: 0,
      gap: FEED_ROW.bodyGap,
    },
    row1: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: FEED_ROW.headGap,
      minWidth: 0,
    },
    row1Stacked: {
      flexDirection: 'column',
      alignItems: 'stretch',
      gap: FEED_ROW.bodyGap,
      minWidth: 0,
    },
    title: {
      flexShrink: 1,
      fontSize: font.body,
      lineHeight: line.heading,
      fontWeight: '600',
      color: color.text,
    },
    titleStacked: {
      fontSize: font.body,
      lineHeight: line.heading,
      fontWeight: '600',
      color: color.text,
    },
    titleUnread: {
      fontWeight: '700',
    },
    tagged: {
      flexShrink: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: DM_AGENTS.tagBefore,
    },
    // 큰 글자에서는 이름이 줄을 바꾸고 이름표는 그 아래 줄로 내려간다.
    taggedStacked: {
      minWidth: 0,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      columnGap: DM_AGENTS.tagBefore,
      rowGap: space.xs,
    },
    titleNode: {
      flexShrink: 1,
      minWidth: 0,
    },
    titleNodeStacked: {
      minWidth: 0,
    },
    source: {
      flex: 1,
      minWidth: FEED_ROW.sourceMinWidth,
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    sourceKept: {
      flexShrink: 0,
      maxWidth: FEED_ROW.sourceMaxWidth,
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    sourceStacked: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    sourceStackedGroup: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      minWidth: 0,
    },
    sourceStackedPart: {
      flexShrink: 1,
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    sourceNode: {
      flex: 1,
      minWidth: FEED_ROW.sourceMinWidth,
    },
    sourceNodeStacked: {
      minWidth: 0,
    },
    time: {
      flexShrink: 0,
      marginLeft: 'auto',
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
    },
    timeStacked: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
    },
    row2: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: FEED_ROW.previewGap,
      minWidth: 0,
    },
    row1Trailing: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: FEED_ROW.previewGap,
    },
    preview: {
      flex: 1,
      minWidth: 0,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
    },
    previewUnread: {
      color: color.text,
    },
    previewOutcome: {
      fontWeight: '600',
    },
    previewOutcomeOk: {
      color: color.ok,
    },
    previewOutcomeDanger: {
      color: color.danger,
    },
    previewOutcomeWarn: {
      color: color.warn,
    },
    previewOutcomeMuted: {
      color: color.textMuted,
    },
    previewNode: {
      flex: 1,
      minWidth: 0,
    },
    unreadDot: {
      width: FEED_ROW.dot,
      height: FEED_ROW.dot,
      borderRadius: radius.pill,
      backgroundColor: color.accent,
      flexShrink: 0,
    },
    chevron: {
      width: FEED_ROW.chevron,
      height: FEED_ROW.chevron,
      tintColor: color.icon,
      flexShrink: 0,
    },
    actions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: FEED_ROW.actionsGap,
      marginTop: FEED_ROW.actionsTop,
      paddingLeft: FEED_ROW.face + FEED_ROW.leadGap,
    },
    actionsStacked: {
      paddingLeft: 0,
    },
    asideLine: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: FEED_ROW.leadGap,
      minHeight: BUTTON.smallHeight,
    },
    asideWords: {
      flex: 1,
      alignSelf: 'flex-start',
      gap: FEED_ROW.bodyGap,
    },
    footnote: {
      marginTop: FEED_ROW.bodyGap,
    },
    trailingAction: {
      flexShrink: 0,
      justifyContent: 'center',
    },
    trailingActionStacked: {
      paddingLeft: FEED_ROW.face + FEED_ROW.leadGap,
      alignItems: 'flex-start',
    },
    searchField: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      minHeight: TOUCH_TARGET,
      paddingHorizontal: SEARCH_CHROME.fieldPadX,
      borderRadius: radius.pill,
      backgroundColor: homeLook(color).lift,
      boxShadow: color.elevationRest,
    },
    searchIcon: {
      width: SEARCH_CHROME.fieldIcon,
      height: SEARCH_CHROME.fieldIcon,
      tintColor: color.icon,
      flexShrink: 0,
    },
    searchInput: {
      flex: 1,
      minWidth: 0,
      paddingVertical: space.sm,
      // 줄 높이를 주지 않는다. iOS의 입력칸은 줄 높이를 주면 글자를 줄의 바닥에 앉혀, 큰 글자에서 글이 돋보기보다 처진다.
      fontSize: font.body,
      color: color.text,
    },
    clearButton: {
      width: SEARCH_CHROME.clearBadge,
      height: SEARCH_CHROME.clearBadge,
      borderRadius: radius.pill,
      backgroundColor: color.textMuted,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    clearButtonPressed: {
      opacity: PRESSED_OPACITY,
    },
    clearGlyph: {
      width: SEARCH_CHROME.clearGlyph,
      height: SEARCH_CHROME.clearGlyph,
      tintColor: color.surface,
    },
    faceTile: {
      width: SEARCH_CHROME.recentItemWidth,
      alignItems: 'center',
      gap: SEARCH_CHROME.faceGap,
    },
    faceTileRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: FEED_ROW.leadGap,
      minHeight: FEED_ROW.minHeight,
    },
    faceTileSlot: {
      flexShrink: 0,
    },
    faceTileLabel: {
      width: SEARCH_CHROME.recentItemWidth,
      textAlign: 'center',
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    faceTileLabelRow: {
      flex: 1,
      minWidth: 0,
      textAlign: 'left',
      fontSize: font.body,
      lineHeight: line.heading,
      fontWeight: '600',
      color: color.text,
    },
    iconAction: {
      width: TOUCH_TARGET,
      height: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    iconActionGlyph: {
      tintColor: color.icon,
    },
    iconActionStrong: {tintColor: color.text},
  });
