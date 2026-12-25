import type {Directory} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Animated, Easing, Image, PanResponder, Pressable, ScrollView, StyleSheet, Text, View, type ImageSourcePropType, type ViewStyle} from 'react-native';
import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE, HOME_ICONS, HOME_ICON_SIZE} from '../../design/icons';
import {usePalette, useStyles} from '../../design/theme';
import {ds2Radius, font, line, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import type {RecentSearch} from '../search/searchRecents';
import {Avatar} from './Avatar';
import {datePresetLabelKey, type PersonChoice} from './ConversationSearchFilterSheets';
import {SEARCH_DATE_PRESETS, type SearchDateFilter, type SearchPosition} from './conversationSearchModel';
import type {ConversationSearchNote} from './useConversationSearch';
import {SearchGlass, searchGlassEdge, usePopIn} from './searchGlass';

// =============================================================================
// 대화 안 찾기의 아래 알약들 (#5364 · #6028 · #7515 → #8126, 확정 시안 4판 A)
//
//   좁히기   사람 · 날짜, 그리고 최근에 찾은 말 둘. 누르면 그 자리에서 고를 것들로 바뀐다.
//   넘기기   펼친 대화에서 「4 / 11」 과 위아래. 가운데를 누르면 다시 접히고, 위아래로 밀면 한 글씩 넘어간다.
//   한마디   결과가 없거나 찾지 못했을 때 화면 가운데 조금 위.
//
// `ConversationLayout` 의 `composer` 슬롯에 서므로 네이티브 `KeyboardPane` 을 컴포저와 그대로 공유한다: 자판이 올라오면 자판 위에, 내려가면 홈 표시줄 위에
// 정확히 붙어 어긋남이 0pt 다(#6028). 두 알약 줄의 높이가 같아(`DOCK`) 접고 펼칠 때 목록 칸의 크기가 바뀌지 않는다.
// 검색 중에는 컴포저 묶음에 `COMPOSER_HIDDEN` 을 입혀 마운트를 유지한 채 숨긴다.
// =============================================================================

/**
 * 대화 안 검색이 열린 동안 컴포저 묶음에 입히는 스타일(#5364). 걷지 않고 **숨긴다** — 마운트가 유지돼서 쓰던 글·첨부·답글 머리말이 그대로고, 검색을 끝내면 그 자리에서
 * 돌아온다.
 */
export const COMPOSER_HIDDEN: ViewStyle = {display: 'none'};

const CHIP = 44;
const NAV = {height: 50, width: 196, button: 56, count: 76} as const;
const CHIP_BELOW = 10;
const NAV_BELOW = 8;
const DOCK = NAV.height + NAV_BELOW;
/** 알약 하나로 고르는 사람 수의 상한. 넘으면 시트에서 고른다. */
const PEOPLE = 6;
const RECENTS = 2;

/** 손가락이 이만큼 움직일 때마다 한 글. */
const STEP_PX = 34;
const DRAG_START_PX = 8;

type Panel = 'person' | 'date' | null;

export interface ConversationSearchBarProps {
  /** 펼친 대화인가 — 넘기기 알약이 선다. */
  open: boolean;
  position: SearchPosition | null;
  canOlder: boolean;
  canNewer: boolean;
  /** ⌃ 가 다음 쪽을 불러오는 중. */
  loadingMore: boolean;
  onOlder: () => void;
  onNewer: () => void;
  onRefold: () => void;
  directory: Directory;
  people: readonly PersonChoice[];
  personId: string | null;
  personLabel: string | null;
  dateLabel: string | null;
  onPickPerson: (memberId: string | null) => void;
  onPickDate: (date: SearchDateFilter | null) => void;
  /** 알약에 다 못 담는 선택(사람이 많은 대화 · 달력)을 여는 시트. */
  onOpenSheet: (sheet: 'person' | 'date') => void;
  /** 찾을 조건이 아직 없을 때만 준다. */
  recents: readonly RecentSearch[];
  onPickRecent: (saved: RecentSearch) => void;
}

export function ConversationSearchBar({open, position, ...rest}: ConversationSearchBarProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View pointerEvents="box-none" style={styles.dock} testID="conversation-search-bar">
      {open && position !== null ? <NavPill {...rest} position={position} /> : <Tray {...rest} />}
    </View>
  );
}

function Chip({
  label,
  spoken,
  icon,
  face,
  on = false,
  onPress,
  testID,
}: {
  label?: string;
  spoken: string;
  icon?: {source: ImageSourcePropType; size: number};
  face?: React.ReactNode;
  on?: boolean;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const pop = usePopIn();
  const ink = on ? palette.onAccent : palette.text;
  return (
    <Animated.View style={pop}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={spoken}
        accessibilityState={{selected: on}}
        onPress={onPress}
        style={({pressed}) => [styles.chip, pressed && styles.chipPressed]}
        testID={testID}>
        <SearchGlass radius={CHIP / 2} on={on} testID={`${testID}-glass`} />
        {face ?? (icon ? <Image accessibilityElementsHidden source={icon.source} style={{width: icon.size, height: icon.size, tintColor: ink}} /> : null)}
        {label !== undefined ? (
          <Text style={[styles.chipLabel, {color: ink}]} numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
            {label}
          </Text>
        ) : null}
      </Pressable>
    </Animated.View>
  );
}

const FACE = 24;

function Tray({
  directory,
  people,
  personId,
  personLabel,
  dateLabel,
  onPickPerson,
  onPickDate,
  onOpenSheet,
  recents,
  onPickRecent,
}: Omit<ConversationSearchBarProps, 'open' | 'position'>): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [panel, setPanel] = useState<Panel>(null);
  const back = {source: CONV_ICONS.back, size: CONV_ICON_SIZE.back};
  const more = {source: CONV_ICONS.more, size: CONV_ICON_SIZE.more};
  const faceOf = (memberId: string) => <Avatar directory={directory} memberId={memberId} size={FACE} ground="muted" />;
  const openSheet = (sheet: 'person' | 'date') => {
    setPanel(null);
    onOpenSheet(sheet);
  };

  // 상대가 먼저, 나는 끝에.
  const self = people.filter(person => person.isSelf);
  const faces = [...people.filter(person => !person.isSelf).slice(0, PEOPLE - self.length), ...self];

  const chips =
    panel === 'person' ? (
      <>
        <Chip spoken={formatMessage('mobile.convSearch.personPickerClose')} icon={back} onPress={() => setPanel(null)} testID="conversation-search-panel-back" />
        {faces.map(person => (
          <Chip
            key={person.memberId}
            label={person.name}
            spoken={person.name}
            face={faceOf(person.memberId)}
            on={personId !== null && uuidEq(personId, person.memberId)}
            onPress={() => {
              setPanel(null);
              onPickPerson(person.memberId);
            }}
            testID={`conversation-search-person-${person.memberId}`}
          />
        ))}
        {people.length > faces.length ? (
          <Chip spoken={formatMessage('mobile.convSearch.personPickerTitle')} icon={more} onPress={() => openSheet('person')} testID="conversation-search-person-more" />
        ) : null}
      </>
    ) : panel === 'date' ? (
      <>
        <Chip spoken={formatMessage('mobile.convSearch.datePickerClose')} icon={back} onPress={() => setPanel(null)} testID="conversation-search-panel-back" />
        {SEARCH_DATE_PRESETS.map(preset => (
          <Chip
            key={preset}
            label={formatMessage(datePresetLabelKey(preset))}
            spoken={formatMessage(datePresetLabelKey(preset))}
            onPress={() => {
              setPanel(null);
              onPickDate({kind: 'preset', preset});
            }}
            testID={`conversation-search-date-${preset}`}
          />
        ))}
        <Chip spoken={formatMessage('mobile.convSearch.datePickerTitle')} icon={more} onPress={() => openSheet('date')} testID="conversation-search-date-more" />
      </>
    ) : (
      <>
        <Chip
          label={personLabel ?? formatMessage('mobile.convSearch.chipPerson')}
          spoken={personLabel === null ? formatMessage('mobile.convSearch.filterPerson') : formatMessage('mobile.convSearch.clearFilter', {label: personLabel})}
          icon={{source: HOME_ICONS.user, size: HOME_ICON_SIZE.user}}
          face={personId === null ? undefined : faceOf(personId)}
          on={personId !== null}
          onPress={() => (personId === null ? setPanel('person') : onPickPerson(null))}
          testID="conversation-search-filter-person"
        />
        <Chip
          label={dateLabel ?? formatMessage('mobile.convSearch.chipDate')}
          spoken={dateLabel === null ? formatMessage('mobile.convSearch.filterDate') : formatMessage('mobile.convSearch.clearFilter', {label: dateLabel})}
          icon={{source: CONV_ICONS.calendar, size: CONV_ICON_SIZE.calendar}}
          on={dateLabel !== null}
          onPress={() => (dateLabel === null ? setPanel('date') : onPickDate(null))}
          testID="conversation-search-filter-date"
        />
        {recents.slice(0, RECENTS).map(saved => (
          <Chip
            key={saved.query}
            label={saved.query}
            spoken={formatMessage('mobile.convSearch.recentRow', {query: saved.query})}
            onPress={() => onPickRecent(saved)}
            testID="conversation-search-recent"
          />
        ))}
      </>
    );

  return (
    <ScrollView
      // 고르는 것이 바뀌면 처음부터 다시 선다.
      key={panel ?? 'rest'}
      horizontal
      style={styles.tray}
      contentContainerStyle={styles.trayContent}
      keyboardShouldPersistTaps="always"
      showsHorizontalScrollIndicator={false}
      testID="conversation-search-filter-chips">
      {chips}
    </ScrollView>
  );
}

const EASE = Easing.bezier(0.22, 1, 0.36, 1);

/** 번호가 바뀌면 넘어간 쪽에서 굴러 들어온다. 유리가 아니라 글자만 움직인다. */
function RollingNumber({value, style}: {value: number; style: object}): React.JSX.Element {
  const reduceMotion = useReduceMotionRef();
  const [roll] = useState(() => new Animated.Value(1));
  const [from, setFrom] = useState(0);
  const was = useRef(value);
  useLayoutEffect(() => {
    if (was.current === value) return undefined;
    setFrom(value > was.current ? -16 : 16);
    was.current = value;
    if (reduceMotion.current) return undefined;
    roll.setValue(0);
    const run = Animated.timing(roll, {toValue: 1, duration: 240, easing: EASE, useNativeDriver: true});
    run.start();
    return () => run.stop();
  }, [value, roll, reduceMotion]);
  return (
    <Animated.Text
      maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
      style={[style, {opacity: roll, transform: [{translateY: roll.interpolate({inputRange: [0, 1], outputRange: [from, 0]})}]}]}
      testID="conversation-search-position-index">
      {value}
    </Animated.Text>
  );
}

function NavPill({
  position,
  canOlder,
  canNewer,
  loadingMore,
  onOlder,
  onNewer,
  onRefold,
}: Omit<ConversationSearchBarProps, 'open' | 'position'> & {position: SearchPosition}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const pop = usePopIn();
  const reduceMotion = useReduceMotionRef();
  const [pull] = useState(() => new Animated.Value(0));

  // 1 은 더 옛 글, -1 은 더 새 글. 끝이면 알약이 그쪽으로 살짝 밀렸다 돌아온다.
  const step = (way: 1 | -1) => {
    if (way === 1 ? canOlder : canNewer) {
      haptics.selection();
      if (way === 1) onOlder();
      else onNewer();
      return;
    }
    if (reduceMotion.current) return;
    Animated.sequence([
      Animated.timing(pull, {toValue: way === 1 ? -7 : 7, duration: 90, easing: Easing.out(Easing.quad), useNativeDriver: true}),
      Animated.timing(pull, {toValue: 0, duration: 130, easing: Easing.out(Easing.quad), useNativeDriver: true}),
    ]).start();
  };
  const stepRef = useRef(step);
  useEffect(() => {
    stepRef.current = step;
  });
  const swipe = useMemo(() => {
    let taken = 0;
    const settle = () => {
      Animated.timing(pull, {toValue: 0, duration: 180, easing: EASE, useNativeDriver: true}).start();
    };
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_event, {dx, dy}) => Math.abs(dy) > DRAG_START_PX && Math.abs(dy) > Math.abs(dx),
      onPanResponderGrant: () => {
        taken = 0;
      },
      onPanResponderMove: (_event, {dy}) => {
        pull.setValue(Math.max(-9, Math.min(9, dy * 0.16)));
        const steps = Math.trunc(-dy / STEP_PX);
        if (steps === taken) return;
        const way = steps > taken ? 1 : -1;
        taken = steps;
        stepRef.current(way);
      },
      onPanResponderRelease: settle,
      onPanResponderTerminate: settle,
    });
  }, [pull]);

  const args = {index: String(position.index), total: String(position.total)};
  const olderLocked = !canOlder || loadingMore;
  return (
    <Animated.View style={[styles.navSpot, {transform: [...pop.transform, {translateY: pull}]}]} {...swipe.panHandlers}>
      <View style={styles.nav} testID="conversation-search-nav">
        <SearchGlass radius={NAV.height / 2} testID="conversation-search-nav-glass" />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage('mobile.convSearch.barOlder')}
          accessibilityState={{disabled: olderLocked, busy: loadingMore}}
          disabled={olderLocked}
          onPress={() => step(1)}
          style={({pressed}) => [styles.navButton, pressed && styles.navPressed]}
          testID="conversation-search-older">
          <Image source={CONV_ICONS.chevronUp} style={[styles.navIcon, {tintColor: olderLocked ? palette.textFaint : palette.text}]} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage(position.more ? 'mobile.convSearch.positionSpokenMore' : 'mobile.convSearch.positionSpoken', args)}
          accessibilityHint={formatMessage('mobile.convSearch.barList')}
          accessibilityLiveRegion="polite"
          onPress={onRefold}
          style={({pressed}) => [styles.navCount, pressed && styles.navPressed]}
          testID="conversation-search-position">
          <RollingNumber value={position.index} style={styles.navIndex} />
          <Text style={styles.navTotal} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} testID="conversation-search-position-total">
            {` / ${position.total}${position.more ? '+' : ''}`}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage('mobile.convSearch.barNewer')}
          accessibilityState={{disabled: !canNewer}}
          disabled={!canNewer}
          onPress={() => step(-1)}
          style={({pressed}) => [styles.navButton, pressed && styles.navPressed]}
          testID="conversation-search-newer">
          <Image source={HOME_ICONS.down} style={[styles.navIcon, {tintColor: canNewer ? palette.text : palette.textFaint}]} />
        </Pressable>
      </View>
    </Animated.View>
  );
}

/** 접힌 대화가 비었을 때의 한마디. 화면 전체를 덮는 틀에 서고 손은 단추만 받는다. */
export function ConversationSearchNotePill({
  note,
  filtered,
  onClearFilters,
  onContinue,
  onRetry,
}: {
  note: ConversationSearchNote;
  filtered: boolean;
  onClearFilters: () => void;
  onContinue: () => void;
  onRetry: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const say = {
    empty: formatMessage('mobile.convSearch.noMatches'),
    continue: null,
    error: formatMessage('mobile.convSearch.errorHeadline'),
    offline: formatMessage('mobile.convSearch.offline'),
  }[note];
  const act =
    note === 'empty'
      ? filtered
        ? {label: formatMessage('mobile.convSearch.clearFilters'), run: onClearFilters, testID: 'conversation-search-clear-filters'}
        : null
      : note === 'continue'
      ? {label: formatMessage('mobile.convSearch.continueSearch'), run: onContinue, testID: 'conversation-search-continue'}
      : {label: formatMessage('mobile.convSearch.retryShort'), run: onRetry, testID: 'conversation-search-retry'};
  return (
    <View pointerEvents="box-none" style={styles.noteSpot}>
      <View style={styles.note} accessibilityLiveRegion="polite" testID={`conversation-search-note-${note}`}>
        {say !== null ? <Text style={styles.noteText} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>{say}</Text> : null}
        {act !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={act.label}
            onPress={act.run}
            hitSlop={space.md}
            style={({pressed}) => (pressed ? styles.notePressed : null)}
            testID={act.testID}>
            <Text style={[styles.noteText, styles.noteAct]} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
              {act.label}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    dock: {height: DOCK, justifyContent: 'flex-end'},
    tray: {flexGrow: 0, overflow: 'visible'},
    trayContent: {flexGrow: 1, alignItems: 'flex-end', gap: space.sm, height: DOCK, paddingHorizontal: space.md, paddingBottom: CHIP_BELOW},
    chip: {
      height: CHIP,
      minWidth: CHIP,
      maxWidth: 220,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.sm,
      paddingHorizontal: space.md,
      borderRadius: ds2Radius.pill,
      ...searchGlassEdge(color),
    },
    chipPressed: {transform: [{scale: 1.045}]},
    chipLabel: {flexShrink: 1, fontSize: font.body, lineHeight: line.body, fontWeight: '600'},
    navSpot: {alignSelf: 'center', marginBottom: NAV_BELOW},
    nav: {
      minWidth: NAV.width,
      height: NAV.height,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: ds2Radius.pill,
      ...searchGlassEdge(color),
    },
    navButton: {width: NAV.button, height: NAV.height, alignItems: 'center', justifyContent: 'center'},
    navPressed: {transform: [{scale: 0.86}]},
    navIcon: {width: CONV_ICON_SIZE.chevronUp, height: CONV_ICON_SIZE.chevronUp},
    navCount: {minWidth: NAV.count, height: NAV.height, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', overflow: 'hidden'},
    navIndex: {fontSize: font.heading, lineHeight: line.heading, fontWeight: '700', color: color.text, fontVariant: ['tabular-nums']},
    navTotal: {fontSize: font.body, lineHeight: line.heading, fontWeight: '500', color: color.text, fontVariant: ['tabular-nums']},
    noteSpot: {position: 'absolute', left: 0, right: 0, top: '44%', alignItems: 'center', paddingHorizontal: space.lg},
    note: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'center',
      columnGap: space.md,
      rowGap: space.xs,
      paddingHorizontal: space.lg,
      paddingVertical: space.sm,
      borderRadius: ds2Radius.pill,
      backgroundColor: color.surface,
    },
    noteText: {fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    noteAct: {color: color.accentText},
    notePressed: {transform: [{scale: 0.96}]},
  });
