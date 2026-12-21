import React from 'react';
import {Image, Pressable, StyleSheet, View, type ImageSourcePropType} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {CONV_ICONS, WORK_ITEM_ICONS} from '../../design/icons';
import {usePalette, useStyles} from '../../design/theme';
import {PRESSED_OPACITY, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';

// =============================================================================
// 업무 목록 아래에 떠 있는 단추 줄(#7268, 시안 W13 · ADR-0222 증보 Q8): 가운데 알약(검색 · 거르기 아이콘, 글자 칸 없음)과
// 오른쪽 눈 단추(활동 보기). 눈은 켜면 잉크로 채워지고, 꺼져 있을 때 새 소식이 있으면 작은 점이 선다.
// 아이콘은 글자 배율을 따르지 않아 가장 큰 글자에서도 단추가 화면 안에 남는다. 누르는 자리는 모두 44 이상이다.
// =============================================================================

const EYE = TOUCH_TARGET + space.sm;
/** 목록 끝이 단추 줄에 가리지 않게 목록이 아래에 비워 둘 높이(안전 영역은 따로 더한다). */
export const DOCK_CLEARANCE = EYE + space.lg * 2;

type RoundRole = 'button' | 'switch';

/** 아이콘 하나의 둥근 단추. 켜지면(`on`) 잉크로 채워진다. 머리의 + 단추도 이것을 쓴다. */
export function RoundIconButton({
  icon,
  iconSize,
  label,
  onPress,
  on = false,
  role = 'button',
  size = TOUCH_TARGET,
  floating = false,
  badge = false,
  testID,
}: {
  icon: ImageSourcePropType;
  iconSize: number;
  label: string;
  onPress: () => void;
  on?: boolean;
  role?: RoundRole;
  size?: number;
  floating?: boolean;
  badge?: boolean;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityState={role === 'switch' ? {checked: on} : on ? {selected: true} : undefined}
      onPress={onPress}
      style={({pressed}) => [
        styles.round,
        {width: size, height: size},
        floating && styles.floating,
        on && styles.on,
        pressed && styles.pressed,
      ]}
      testID={testID}>
      <Image source={icon} style={{width: iconSize, height: iconSize, tintColor: on ? palette.onPrimary : palette.text}} />
      {badge ? <View style={styles.news} testID={`${testID}-news`} /> : null}
    </Pressable>
  );
}

export function WorkItemsDock({
  activityOn,
  news,
  filterOn,
  onSearch,
  onFilter,
  onToggleActivity,
}: {
  activityOn: boolean;
  news: boolean;
  filterOn: boolean;
  onSearch: () => void;
  onFilter: () => void;
  onToggleActivity: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const eyeID = `work-items-eye-${activityOn ? 'on' : 'off'}`;
  return (
    <View pointerEvents="box-none" style={[styles.dock, {bottom: insets.bottom + space.lg}]} testID="work-items-dock">
      <View style={styles.side} />
      <View style={styles.pill}>
        <RoundIconButton
          icon={CONV_ICONS.search}
          iconSize={20}
          label={formatMessage('workItems.icon.search')}
          onPress={onSearch}
          testID="work-items-search"
        />
        <RoundIconButton
          icon={WORK_ITEM_ICONS.filter}
          iconSize={20}
          label={formatMessage('workItems.icon.filter')}
          onPress={onFilter}
          on={filterOn}
          testID="work-items-filter"
        />
      </View>
      <View style={[styles.side, styles.sideEnd]}>
        <RoundIconButton
          icon={WORK_ITEM_ICONS.eye}
          iconSize={22}
          label={formatMessage('workItems.icon.activityView')}
          onPress={onToggleActivity}
          on={activityOn}
          role="switch"
          size={EYE}
          floating
          badge={news && !activityOn}
          testID={eyeID}
        />
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    dock: {position: 'absolute', left: space.md, right: space.md, flexDirection: 'row', alignItems: 'center', gap: space.sm},
    side: {flex: 1},
    sideEnd: {alignItems: 'flex-end'},
    pill: {
      flexDirection: 'row',
      gap: space.xs,
      paddingHorizontal: space.xs,
      paddingVertical: space.xs,
      borderRadius: radius.pill,
      backgroundColor: color.surface,
      boxShadow: color.elevationFloat,
    },
    round: {borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center'},
    floating: {backgroundColor: color.surface, boxShadow: color.elevationFloat},
    on: {backgroundColor: color.primary},
    news: {
      position: 'absolute',
      top: 9,
      right: 9,
      width: 7,
      height: 7,
      borderRadius: radius.pill,
      backgroundColor: color.accent,
      borderWidth: 2,
      borderColor: color.surface,
    },
    pressed: {opacity: PRESSED_OPACITY},
  });
