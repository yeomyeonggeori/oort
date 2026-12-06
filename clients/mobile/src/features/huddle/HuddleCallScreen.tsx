import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {
  Animated,
  Image,
  PanResponder,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {HOME_ICONS, HOME_ICON_SIZE} from '../../design/icons';
import {EASE_OUT, FLING_OUT} from '../../design/motion';
import {usePalette, useStyles} from '../../design/theme';
import {HEAD_MAX_SCALE} from '../../design/atoms';
import {HuddleRoundButton, PressSurface} from '../../design/huddleParts';
import {circleLook} from '../../design/sheetModel';
import {ds2Radius, font, line, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useDismissOnEntry} from '../../lib/useDismissOnEntry';
import {useNow} from '../../lib/useNow';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {Avatar} from '../conversation/Avatar';
import {BAND} from './HuddleBand';
import {HuddleNoticeBanner, type HuddleNoticeContent} from './HuddleNoticeBanner';
import {
  CALL_CLOSE_MS,
  CALL_OPEN_MS,
  formatElapsed,
  participantCount,
  participantTiles,
  type CallView,
  type HuddlePeerState,
  type ParticipantTile,
} from './callModel';
import {HUDDLE_ICONS, huddleIconSize, type HuddleIconName} from './huddleIcons';

// =============================================================================
// 통화 화면 — 띠에서 자라며 올라오는 전체 화면 (#2768, 시안 19 U4 ②).
//
// 위: 접기(⌄) · 「# 채널 허들」 + 「12:34 · 4명」. 가운데: **얼굴 격자 3열**(말하는 중 = 초록 2px 링 + 글자, 마이크 꺼짐 = 표시 + 글자, 나는
// 「나」). 아래: 「내 소리」 띠(움직이는 것은 이 한 곳뿐 — 말하는 중은 링으로 정지) · 마이크 · 소리 · 채널 보기 · 나가기 네 칸.
//
// 이것은 **Modal이 아니라 셸 안의 덮개**다: 소리 나갈 곳 시트(`AudioRouteSheet`)가 `PageSheet`(Modal)이라, 덮개까지 Modal이면 Modal 위
// Modal이 되어 iOS가 뒤의 제시를 거절한다(#5417). 대신 덮개는 `accessibilityViewIsModal`로 뒤 화면을 보조기술에서 가리고, 보조기술의
// 두 손가락 문지르기(escape) · 아래로 밀기 · 알림 입구(`useDismissOnEntry`)로 접힌다.
//
// 움직임: 띠가 서 있던 자리(좌우 12 · 높이 50 · 알약)에서 전체 화면으로 자라며(JS 구동 레이아웃 값) 280ms, 접을 때 200ms에 띠로
// 줄어든다. 움직임 줄이기에서는 바로 서고 바로 사라진다. 안의 내용은 늦게 번져 나와 자라는 동안 찌그러져 보이지 않는다.
// =============================================================================

const GRID_COLUMNS = 3;
const FACE = 56;
const RING = 2;
const SELF_LEVEL_POLL_MS = 100;

export function HuddleCallScreen({
  open,
  call,
  title,
  directory,
  selfMemberId,
  peers,
  routeLabel,
  bandTop,
  notice = null,
  readInputLevel,
  onCollapse,
  onToggleMute,
  onOpenSound,
  onOpenChannel,
  onLeave,
}: {
  open: boolean;
  call: CallView;
  /** 채널 이름(「# 디자인」). */
  title: string;
  directory: Directory;
  selfMemberId: string;
  peers: readonly HuddlePeerState[];
  /** 「소리」 칸이 지금 나가는 곳을 말하는 낱말(「스피커」). */
  routeLabel: string;
  /** 띠가 서 있던 자리의 위 끝(화면 위에서 pt) — 여기서 자라 올라온다. */
  bandTop: number;
  /** 통화 화면이 열린 동안 생긴 안내(마이크 켜기 실패 등) — 단추 줄 바로 위에 선다. */
  notice?: HuddleNoticeContent | null;
  readInputLevel: () => number;
  onCollapse: () => void;
  onToggleMute: () => void;
  onOpenSound: () => void;
  onOpenChannel: () => void;
  onLeave: () => void;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotionRef();
  const screen = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const now = useNow(1_000);
  const progress = useRef(new Animated.Value(open ? 1 : 0)).current;
  const [rendered, setRendered] = useState(open);

  useEffect(() => {
    if (open) {
      setRendered(true);
      if (reduceMotion.current) {
        progress.setValue(1);
        return;
      }
      Animated.timing(progress, {
        toValue: 1,
        duration: CALL_OPEN_MS,
        easing: EASE_OUT,
        useNativeDriver: false,
      }).start();
      return;
    }
    if (reduceMotion.current) {
      progress.setValue(0);
      setRendered(false);
      return;
    }
    Animated.timing(progress, {
      toValue: 0,
      duration: CALL_CLOSE_MS,
      easing: FLING_OUT,
      useNativeDriver: false,
    }).start(({finished}) => {
      if (finished) setRendered(false);
    });
  }, [open, progress, reduceMotion]);

  // 알림이 새 입구로 들어오면 접는다(#4667): 알림의 목적지를 덮개가 가린 채로 두지 않는다.
  useDismissOnEntry(onCollapse);

  const drag = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_event, gesture) =>
          gesture.dy > space.sm && Math.abs(gesture.dy) > Math.abs(gesture.dx),
        onPanResponderRelease: (_event, gesture) => {
          if (gesture.dy > COLLAPSE_DRAG || gesture.vy > COLLAPSE_VELOCITY) onCollapse();
        },
      }),
    [onCollapse]
  );

  if (!rendered) return null;

  const tiles = participantTiles(call, peers, selfMemberId);
  const count = participantCount(call);
  const elapsed = formatElapsed(call.huddle?.startedAtMs ?? now, now);
  const sub = formatMessage('mobile.huddleBand.meta', {elapsed, count});
  const bottomStart = Math.max(0, screen.height - bandTop - BAND.height);
  const muted = call.muted;

  return (
    <Animated.View
      accessibilityViewIsModal
      onAccessibilityEscape={onCollapse}
      style={[
        styles.cover,
        {
          top: progress.interpolate({inputRange: [0, 1], outputRange: [bandTop, 0]}),
          bottom: progress.interpolate({inputRange: [0, 1], outputRange: [bottomStart, 0]}),
          left: progress.interpolate({inputRange: [0, 1], outputRange: [space.md, 0]}),
          right: progress.interpolate({inputRange: [0, 1], outputRange: [space.md, 0]}),
          borderRadius: progress.interpolate({inputRange: [0, 1], outputRange: [ds2Radius.pill, 0]}),
        },
      ]}
      testID="huddle-call-screen">
      <Animated.View
        style={[
          styles.inner,
          {
            paddingTop: insets.top,
            opacity: progress.interpolate({inputRange: [0.4, 1], outputRange: [0, 1], extrapolate: 'clamp'}),
          },
        ]}>
        <View {...drag.panHandlers} style={styles.header} testID="huddle-call-header">
          <HuddleRoundButton
            source={HOME_ICONS.down}
            glyph={HOME_ICON_SIZE.down}
            size={TOUCH_TARGET}
            tone="none"
            tint={palette.text}
            label={formatMessage('mobile.huddleCall.collapse')}
            hitSlop={space.sm}
            onPress={onCollapse}
            testID="huddle-call-collapse"
          />
          <View style={styles.headerText} accessibilityRole="header">
            <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={styles.headerTitle}>
              {formatMessage('mobile.huddleCall.title', {channel: title})}
            </Text>
            <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={styles.headerSub}>
              {sub}
            </Text>
          </View>
          <View style={styles.collapseSpacer} />
        </View>

        <ScrollView contentContainerStyle={styles.grid} testID="huddle-call-grid">
          {tiles.map(tile => (
            <Face key={tile.memberId} tile={tile} directory={directory} />
          ))}
        </ScrollView>

        <MySound
          muted={muted || call.listenOnly}
          readInputLevel={readInputLevel}
          label={formatMessage('mobile.huddleCall.mySound')}
        />

        {notice === null ? null : <HuddleNoticeBanner notice={notice} />}

        <View
          style={[styles.controls, {paddingBottom: Math.max(insets.bottom, space.lg)}]}
          testID="huddle-call-controls">
          <Tile
            icon={muted ? 'micOff24' : 'mic24'}
            label={formatMessage('mobile.huddleCall.micTile')}
            a11y={formatMessage(muted ? 'huddles.control.microphoneOn' : 'huddles.control.microphoneOff')}
            selected={muted}
            onPress={onToggleMute}
            testID="huddle-call-mic"
          />
          <Tile
            icon="volume24"
            label={formatMessage('mobile.huddleCall.soundTile')}
            value={routeLabel}
            a11y={formatMessage('mobile.huddleCall.soundA11y', {route: routeLabel})}
            onPress={onOpenSound}
            testID="huddle-call-sound"
          />
          <Tile
            hash
            label={formatMessage('mobile.huddleCall.channelTile')}
            a11y={formatMessage('mobile.huddleCall.channelTile')}
            onPress={onOpenChannel}
            testID="huddle-call-channel"
          />
          <Tile
            icon="phoneOff24"
            danger
            label={formatMessage('mobile.huddleCall.leaveTile')}
            a11y={formatMessage('huddles.control.leave')}
            onPress={onLeave}
            testID="huddle-call-leave"
          />
        </View>
      </Animated.View>
    </Animated.View>
  );
}

/** 아래로 이만큼 끌거나 이만큼 빠르게 튕기면 접힌다(`sheetModel`의 시트 접기와 같은 감각의 값). */
const COLLAPSE_DRAG = 64;
const COLLAPSE_VELOCITY = 0.7;

function Face({tile, directory}: {tile: ParticipantTile; directory: Directory}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const spoken = tile.isSelf
    ? formatMessage(
        tile.speaking
          ? 'mobile.huddleCall.faceSelfSpeaking'
          : tile.micOff
            ? 'mobile.huddleCall.faceSelfMicOff'
            : 'mobile.huddleCall.faceSelf',
        {name: tile.name},
      )
    : tile.speaking
      ? formatMessage('mobile.huddleCall.faceSpeaking', {name: tile.name})
      : tile.micOff
        ? formatMessage('mobile.huddleCall.faceMicOff', {name: tile.name})
        : tile.name;
  const state = tile.speaking
    ? formatMessage('mobile.huddleCall.speaking')
    : tile.micOff
      ? formatMessage('mobile.huddleCall.micOff')
      : null;
  return (
    <View
      accessible
      accessibilityLabel={spoken}
      style={styles.cell}
      testID={`huddle-call-face-${tile.memberId}`}>
      <View
        style={[styles.ring, tile.speaking && {borderColor: palette.ok}]}
        testID={tile.speaking ? 'huddle-call-ring' : undefined}>
        <Avatar directory={directory} memberId={tile.memberId} size={FACE} />
      </View>
      <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={2} style={styles.name}>
        {tile.isSelf ? formatMessage('mobile.huddleCall.nameSelf', {name: tile.name}) : tile.name}
      </Text>
      {state === null ? null : (
        <Text
          maxFontSizeMultiplier={HEAD_MAX_SCALE}
          numberOfLines={2}
          style={[styles.state, tile.speaking ? styles.stateSpeaking : styles.stateMuted]}>
          {state}
        </Text>
      )}
    </View>
  );
}

function MySound({
  muted,
  readInputLevel,
  label,
}: {
  muted: boolean;
  readInputLevel: () => number;
  label: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const [level, setLevel] = useState(0);
  useEffect(() => {
    if (muted) {
      setLevel(0);
      return;
    }
    const timer = setInterval(() => setLevel(Math.min(1, Math.max(0, readInputLevel()))), SELF_LEVEL_POLL_MS);
    return () => clearInterval(timer);
  }, [muted, readInputLevel]);
  return (
    <View style={styles.me} testID="huddle-call-my-sound">
      <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} style={styles.meLabel}>
        {label}
      </Text>
      <View style={styles.track} importantForAccessibility="no" testID="huddle-call-sound-track">
        <View style={[styles.fill, {width: `${Math.round(level * 100)}%`}]} />
      </View>
    </View>
  );
}

function Tile({
  icon,
  hash = false,
  label,
  value,
  a11y,
  selected = false,
  danger = false,
  onPress,
  testID,
}: {
  icon?: HuddleIconName;
  hash?: boolean;
  label: string;
  value?: string;
  a11y: string;
  selected?: boolean;
  danger?: boolean;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const ink = danger || selected ? palette.dangerText : palette.text;
  return (
    <PressSurface
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={selected ? {selected: true} : undefined}
      onPress={onPress}
      style={styles.tile}
      testID={testID}>
      <View
        style={[styles.tileCircle, danger || selected ? styles.tileCircleDanger : null]}
        testID={`${testID}-circle`}>
        {hash ? (
          <Image source={HOME_ICONS.hash} style={[styles.hashGlyph, {tintColor: ink}]} />
        ) : icon === undefined ? null : (
          <Image
            source={HUDDLE_ICONS[icon]}
            style={{width: huddleIconSize(icon), height: huddleIconSize(icon), tintColor: ink}}
          />
        )}
      </View>
      <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={2} style={styles.tileLabel}>
        {label}
      </Text>
      {value === undefined ? null : (
        <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={styles.tileValue}>
          {value}
        </Text>
      )}
    </PressSurface>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    cover: {
      position: 'absolute',
      overflow: 'hidden',
      backgroundColor: color.sheet,
      zIndex: 20,
    },
    inner: {flex: 1},
    header: {flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.xs + 2},
    collapseSpacer: {width: TOUCH_TARGET, height: TOUCH_TARGET},
    headerText: {flex: 1, minWidth: 0, alignItems: 'center'},
    headerTitle: {fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    headerSub: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, fontVariant: ['tabular-nums']},
    grid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      paddingHorizontal: space.md,
      paddingVertical: space.xl,
      rowGap: space.lg + 2,
      alignContent: 'flex-start',
    },
    cell: {width: `${100 / GRID_COLUMNS}%`, alignItems: 'center', gap: space.sm, paddingHorizontal: space.xs},
    ring: {
      padding: space.xs,
      borderWidth: RING,
      borderColor: 'transparent',
      borderRadius: ds2Radius.pill,
    },
    name: {fontSize: font.label, lineHeight: line.label, color: color.text, textAlign: 'center'},
    state: {fontSize: font.caption, lineHeight: line.caption, fontWeight: '600'},
    stateSpeaking: {color: color.ok},
    stateMuted: {color: color.textMuted},
    me: {flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.lg + 2, paddingBottom: space.md},
    meLabel: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    track: {
      flex: 1,
      height: space.sm,
      borderRadius: ds2Radius.pill,
      backgroundColor: circleLook(color).fill,
      borderWidth: 1,
      borderColor: color.textFaint,
      overflow: 'hidden',
    },
    fill: {height: '100%', borderRadius: ds2Radius.pill, backgroundColor: color.text},
    controls: {
      flexDirection: 'row',
      paddingTop: space.md,
      paddingHorizontal: space.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: color.border,
      backgroundColor: color.sheet,
    },
    tile: {flex: 1, alignItems: 'center', gap: space.xs, minHeight: TOUCH_TARGET},
    tileCircle: {
      width: TOUCH_TARGET + space.xs,
      height: TOUCH_TARGET + space.xs,
      borderRadius: ds2Radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: circleLook(color).fill,
      borderWidth: 1,
      borderColor: color.textFaint,
    },
    tileCircleDanger: {backgroundColor: color.dangerSurface, borderColor: color.danger},
    hashGlyph: {width: HOME_ICON_SIZE.hash, height: HOME_ICON_SIZE.hash},
    tileLabel: {fontSize: font.meta, lineHeight: line.meta, color: color.text, textAlign: 'center'},
    tileValue: {fontSize: font.caption, lineHeight: line.caption, color: color.textMuted, textAlign: 'center'},
  });
