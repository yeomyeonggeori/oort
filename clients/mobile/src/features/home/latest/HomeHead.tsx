import React, {useState} from 'react';
import {Animated, Image, StyleSheet, Text, useWindowDimensions, View, type LayoutChangeEvent} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../../design/atoms';
import {CONV_ICONS} from '../../../design/icons';
import {WORKSPACE_ICON_SIZE, WORKSPACE_ICONS} from '../../../design/icons/workspaceIcons';
import {LiftedPressable} from '../../../design/LiftedPress';
import {useStyles} from '../../../design/theme';
import {font, HOME_PANE, homeLook, line, PRESSED_OPACITY, radius, TOUCH_TARGET, type Palette} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {haptics} from '../../../lib/haptics';
import {HOME_PANES, type HomePaneKey} from './homeColumns';
import {HomeCount} from './homeParts';
import type {HomePanes} from './useHomePanes';

// 홈의 머리 가운데 (#8126, 확정 시안 phone-home-3): 위에는 워크스페이스 이름, 아래에는 두 칸의 제목. 로고와 내 얼굴은 화면이 양옆에 세운다.

const TITLE = {people: 'mobile.home.people', rooms: 'mobile.home.channels'} as const;
type Widths = Partial<Record<HomePaneKey, number>>;
const countText = (count: number) => (count > 99 ? '99+' : String(count));

export function HomeHead({name, spokenName, many, onOpenWorkspaces, panes, unread}: {
  name: string;
  spokenName: string;
  /** 이 폰에 워크스페이스가 둘 이상이다. 이름 옆에 ⌄ 가 선다. */
  many: boolean;
  /** 이름을 눌러도 로고와 같은 시트가 열린다. 셸 밖에서는 없다. */
  onOpenWorkspaces?: () => void;
  panes: HomePanes;
  /** 칸마다 안 읽은 대화 수. 안 보는 칸 옆에만 선다. */
  unread: Readonly<Record<HomePaneKey, number>>;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  // 두 제목은 늘 같은 크기로 한 줄에 선다. 긴 언어 · 좁은 화면 · 큰 글자에서 모자란 만큼만 같이 줄인다. 수가 섰다 사라져도, 칸을 바꿔도 크기가
  // 출렁이지 않게 두 칸의 수 가운데 넓은 쪽의 자리를 늘 비워 둔다. 잰 폭에는 글자 배율이 걸려 있고 글자 크기에는 걸리기 전이라, 바닥도 배율을 벗긴다.
  const scale = Math.min(useWindowDimensions().fontScale, BAR_CONTROL_MAX_SCALE);
  const [room, setRoom] = useState(0);
  const [words, setWords] = useState<Widths>({});
  const [counts, setCounts] = useState<Widths>({});
  const natural = HOME_PANES.reduce((sum, key) => sum + (words[key] ?? 0), 0);
  const beside = Math.max(HOME_PANE.count, ...HOME_PANES.map(key => counts[key] ?? 0));
  const free = room - HOME_PANE.titleGap - HOME_PANE.titleCountGap - beside;
  const fontSize = room > 0 && natural > free ? Math.max(font.meta / scale, Math.floor((HOME_PANE.title * free * 2) / natural) / 2) : HOME_PANE.title;
  const measure = (set: typeof setWords, key: HomePaneKey) => (event: LayoutChangeEvent) => {
    const {width} = event.nativeEvent.layout;
    set(known => (known[key] === width ? known : {...known, [key]: width}));
  };
  return (
    <View style={styles.head} onLayout={event => setRoom(event.nativeEvent.layout.width)}>
      {/* 낭독에서 이 줄은 화면의 제목이고, 여는 단추는 옆의 로고 하나다. */}
      <LiftedPressable
        accessible={false}
        disabled={onOpenWorkspaces === undefined}
        hitSlop={NAME_SLOP}
        onPress={onOpenWorkspaces}
        style={({pressed}) => [styles.where, pressed && styles.pressed]}
        testID="home-title-open">
        <Text
          accessibilityRole="header"
          accessibilityLabel={spokenName}
          numberOfLines={1}
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          style={styles.name}
          testID="home-title">
          {name}
        </Text>
        {many && name !== '' ? <Image accessibilityElementsHidden source={WORKSPACE_ICONS.open} style={styles.open} testID="home-title-many" /> : null}
      </LiftedPressable>
      <View accessibilityRole="tablist" style={styles.titles}>
        {HOME_PANES.map((key, at) => {
          const label = formatMessage(TITLE[key]);
          const selected = panes.pane === key;
          const count = selected ? 0 : unread[key];
          return (
            <LiftedPressable
              key={key}
              accessibilityRole="tab"
              accessibilityState={{selected}}
              accessibilityLabel={count > 0 ? formatMessage('mobile.home.filterCount', {label, count}) : label}
              onPress={() => {
                haptics.event('tabChanged');
                panes.go(key);
              }}
              style={({pressed}) => [styles.title, pressed && styles.pressed]}
              testID={`home-pane-title-${key}`}>
              <View>
                <Text numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.word, {fontSize}]}>{label}</Text>
                {/* 같은 글자를 잉크색으로 겹친다: 넘긴 만큼 드러나서, 색이 손가락을 따라온다. */}
                <Animated.Text
                  numberOfLines={1}
                  maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                  style={[
                    styles.word, styles.wordOn, {fontSize},
                    {opacity: panes.x.interpolate({inputRange: [(at - 1) * panes.width, at * panes.width, (at + 1) * panes.width], outputRange: [0, 1, 0], extrapolate: 'clamp'})},
                  ]}>
                  {label}
                </Animated.Text>
              </View>
              {count > 0 ? <HomeCount text={countText(count)} testID={`home-pane-count-${key}`} /> : null}
            </LiftedPressable>
          );
        })}
      </View>
      <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.ruler}>
        {HOME_PANES.map(key => (
          <React.Fragment key={key}>
            <Text numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} onLayout={measure(setWords, key)} style={[styles.word, styles.wordRuled]}>
              {formatMessage(TITLE[key])}
            </Text>
            <View onLayout={measure(setCounts, key)} style={styles.wordRuled} testID={`home-pane-count-room-${key}`}>
              <HomeCount text={countText(Math.max(1, unread[key]))} testID={`home-pane-count-ruler-${key}`} />
            </View>
          </React.Fragment>
        ))}
      </View>
    </View>
  );
}

/** 머리의 찾기 단추. */
export function HomeSearchButton({onPress}: {onPress: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  return (
    <LiftedPressable
      accessibilityRole="button"
      accessibilityLabel={formatMessage('sidebar.tab.search')}
      onPress={() => {
        haptics.light();
        onPress();
      }}
      style={({pressed}) => [styles.search, pressed && styles.pressed]}
      testID="home-search">
      <Image source={CONV_ICONS.search} style={styles.searchIcon} />
    </LiftedPressable>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 두 줄은 로고(44)보다 4 높다. 위아래로 반씩 넘겨 머리의 높이와 로고의 자리를 지킨다.
    head: {flex: 1, minWidth: 0, marginVertical: HOME_PANE.headPull},
    where: {alignSelf: 'flex-start', maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: HOME_PANE.markGap},
    open: {width: WORKSPACE_ICON_SIZE.open, height: WORKSPACE_ICON_SIZE.open, tintColor: color.textMuted},
    name: {flexShrink: 1, fontSize: font.label, lineHeight: line.meta, fontWeight: '600', color: color.textMuted},
    titles: {flexDirection: 'row', gap: HOME_PANE.titleGap},
    title: {minHeight: TOUCH_TARGET, marginVertical: HOME_PANE.titlePull, flexDirection: 'row', alignItems: 'center', gap: HOME_PANE.titleCountGap},
    word: {fontSize: HOME_PANE.title, lineHeight: line.display, fontWeight: '700', letterSpacing: HOME_PANE.titleTracking, color: color.textFaint},
    wordOn: {position: 'absolute', left: 0, top: 0, color: color.text},
    ruler: {position: 'absolute', left: 0, top: 0, width: RULER, flexDirection: 'row', opacity: 0},
    wordRuled: {flexShrink: 0},
    pressed: {opacity: PRESSED_OPACITY},
    search: {width: TOUCH_TARGET, height: TOUCH_TARGET, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: homeLook(color).lift, boxShadow: color.elevationRest},
    searchIcon: {width: HOME_PANE.icon, height: HOME_PANE.icon, tintColor: color.text},
  });

/** 이름 줄은 낮다. 위와 옆으로 넓히고, 아래는 제목들의 누름 자리라 조금만 넓힌다. */
const NAME_SLOP = {top: 12, left: 8, right: 8, bottom: 2} as const;

/** 제목의 제 폭을 재는 줄. 어느 언어도 잘리지 않을 만큼 넓다. */
const RULER = 2_000;
