import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  Animated,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from './atoms';
import {GlassSurface} from './glass';
import {CONV_ICONS, CONV_ICON_SIZE} from './icons';
import {
  EASE_OUT,
  HUDDLE_CHIP_REDUCED_MS,
  HUDDLE_CHIP_RETURN_MS,
  HUDDLE_CHIP_SPRING,
  HUDDLE_CHIP_SWELL_MS,
  HUDDLE_CHIP_SWELL_SCALE,
} from './motion';
import {PageSheet} from './PageSheet';
import {SheetHeader} from './SheetChrome';
import {GroupCard, ListRow, SheetScroll} from './sheetParts';
import {usePalette, useStyles} from './theme';
import {ds2Radius, font, space, TOUCH_TARGET, type Palette} from './tokens';
import {useReduceMotion} from '../lib/useReduceMotion';
import {HEADER_PARTS} from './headerParts';

// =============================================================================
// 허들 칩 — 허들에 **참가한** 동안 머리 묶음 바로 왼쪽(간격 8)에 서는 알약 (#6423, 시안 19 U9-3 ~ U9-6).
//
// 이 파일이 지는 것: ① 칩의 모양(인원 · 말하는 중 링 · 마이크 꺼짐 · 연결 상태) ② 묶음 안 헤드폰 칸에서 **빠져나오는** 움직임과
// 돌아가는 움직임 ③ 누르면 통화 화면 · 길게 누르면 공용 시트 메뉴(`PageSheet` fit + `SheetHeader` + `ListRow`).
// **통화 상태 자체는 이 파일이 만들지 않는다**(폰 허들 #2768 이 값을 채운다) — 값은 `HuddleJoined` 속성으로, 동작은 콜백으로 받는다.
// 글(낭독 이름 · 메뉴 낱말)도 부르는 쪽이 사전에서 준다.
//
// 움직임(`design/motion.ts` 의 `HUDDLE_CHIP_*`):
//   들어올 때  부풂 80ms(누른 칸이 1.08 배) → 스프링 360 · 26 · 1(감쇠비 ≈ 0.685, 일부러 넘침 약 5%) — 칩이 묶음 칸(가로 44)이던 자리에서 제 폭으로 늘어나며
//             왼쪽으로 빠져나온다. 합쳐 약 405ms.
//   나갈 때    300ms `EASE_OUT` 로 칸 크기로 줄어 묶음으로 돌아간다. 사라짐은 나타남보다 짧다.
//   움직임 줄이기  크기 · 자리 움직임이 없다. 칸 **안쪽 내용만** 150ms 겹쳐 바뀐다. 유리 조상에는 불투명도를 걸지 않는다(`glass.tsx` — UIKit 은 알파가
//             낮은 뷰에서 효과를 건너뛰고 다시 설치하지 않는다): 칩 바깥 틀은 크기·자리(transform)만, 불투명도는 안쪽 내용에만.
// 하나의 진행값(0 = 묶음 안, 1 = 나와 섬)이 들어옴과 나감을 모두 끈다 — 도중에 뒤집어도 지금 값에서 이어진다.
// 들어오는 움직임은 **참가하지 않음 → 참가함** 가장자리에서만 돈다(인원 · 말하는 중 · 연결 상태가 바뀌어도 다시 돌지 않는다).
// =============================================================================

/** 연결 상태 — 폰 통화 띠(U8)의 상태를 칩이 대신 말한다(그 대화에서는 띠가 없다, 정할 것 26). */
export type HuddleLink = 'connected' | 'connecting' | 'reconnecting' | 'listenOnly';

/** 허들 칩이 받는 **참가 중** 값과 동작. */
export interface HuddleJoined {
  state: 'joined';
  /** 지금 통화 중인 인원. */
  count: number;
  /** 내가 말하는 중 — 2px 링(정지). */
  speaking: boolean;
  /** 내 마이크가 꺼져 있다 — 수 옆에 꺼짐 표지. */
  micOff: boolean;
  /** 연결 중 · 다시 연결 · 듣기만(마이크 거부) 또는 보통. */
  link: HuddleLink;
  /** 낭독 이름(행동 + 지금 상태 — 「허들, 4명, 마이크 켜짐. 통화 화면 열기」). */
  label: string;
  /** 들어온 순간 한 번 읽을 말(「허들에 들어왔어요, 4명」). 없으면 읽지 않는다. */
  announce?: string;
  /** 누르면 통화 화면. */
  onOpen: () => void;
  /** 길게 누르면 서는 메뉴 시트(`PageSheet`). 글(제목 · 닫기 이름 · 마이크/나가기 낱말)은 모두 부르는 쪽이 사전에서 준다. */
  menu: {
    /** 시트 머리 제목과 시트 낭독 이름(예: 「허들」). */
    title: string;
    /** 머리 원형 X · 스크림의 낭독 이름(예: 「허들 메뉴 닫기」). */
    closeLabel: string;
    muteLabel: string;
    leaveLabel: string;
    onToggleMute: () => void;
    onLeave: () => void;
  };
}

/** 칩 안에 서는 글 — 인원 수, 연결 중에는 「…」. */
export function chipText(huddle: Pick<HuddleJoined, 'count' | 'link'>): string {
  return huddle.link === 'connecting' ? '…' : String(huddle.count);
}

/** 마이크 꺼짐 표지가 서는가 — 내가 껐거나 듣기만(마이크 거부)이다. */
export function chipShowsMicOff(huddle: Pick<HuddleJoined, 'micOff' | 'link'>): boolean {
  return huddle.micOff || huddle.link === 'listenOnly';
}

interface Props {
  huddle: HuddleJoined | null;
  /** 칩의 가로(`huddleChipWidth`). 호출자가 정해 박는다. */
  width: number | null;
}

/** 칩을 세우거나 걷는 자리 — 움직임을 끈다. `huddle` 이 `null` 이 되어도 돌아가는 움직임이 끝날 때까지 남는다. */
export function HuddleChipSlot({huddle, width}: Props): React.JSX.Element | null {
  const reduceMotion = useReduceMotion();
  const joined = huddle !== null && width !== null;
  const [mounted, setMounted] = useState(joined);
  // 나가는 동안(huddle 이 이미 null) 칩이 마지막 모습으로 남아야 한다.
  const lastRef = useRef<{huddle: HuddleJoined; width: number} | null>(joined ? {huddle, width} : null);
  if (joined) lastRef.current = {huddle, width};
  const shown = lastRef.current;

  const progress = useRef(new Animated.Value(joined ? 1 : 0)).current;
  const swell = useRef(new Animated.Value(0)).current;
  const content = useRef(new Animated.Value(1)).current;
  const wasJoined = useRef(joined);
  const announce = joined ? huddle.announce : undefined;

  useEffect(() => {
    if (joined === wasJoined.current) return;
    wasJoined.current = joined;
    progress.stopAnimation();
    swell.stopAnimation();
    content.stopAnimation();
    if (joined) {
      setMounted(true);
      if (announce !== undefined) AccessibilityInfo.announceForAccessibility(announce);
      if (reduceMotion) {
        progress.setValue(1);
        content.setValue(0);
        Animated.timing(content, {toValue: 1, duration: HUDDLE_CHIP_REDUCED_MS, easing: EASE_OUT, useNativeDriver: true}).start();
        return;
      }
      content.setValue(0);
      Animated.sequence([
        Animated.timing(swell, {toValue: 1, duration: HUDDLE_CHIP_SWELL_MS, easing: EASE_OUT, useNativeDriver: true}),
        Animated.parallel([
          // 넘침이 이 스프링의 뜻이다 — `overshootClamping` 을 켜지 않는다.
          Animated.spring(progress, {toValue: 1, ...HUDDLE_CHIP_SPRING, useNativeDriver: true}),
          Animated.timing(swell, {toValue: 0, duration: HUDDLE_CHIP_REDUCED_MS, easing: EASE_OUT, useNativeDriver: true}),
          Animated.timing(content, {toValue: 1, duration: HUDDLE_CHIP_SWELL_MS * 2, easing: EASE_OUT, useNativeDriver: true}),
        ]),
      ]).start();
    } else if (reduceMotion) {
      Animated.timing(content, {toValue: 0, duration: HUDDLE_CHIP_REDUCED_MS, easing: EASE_OUT, useNativeDriver: true}).start(({finished}) => {
        if (finished) {
          progress.setValue(0);
          setMounted(false);
        }
      });
    } else {
      Animated.timing(progress, {toValue: 0, duration: HUDDLE_CHIP_RETURN_MS, easing: EASE_OUT, useNativeDriver: true}).start(({finished}) => {
        if (finished) setMounted(false);
      });
    }
  }, [joined, announce, reduceMotion, progress, swell, content]);

  if (!(mounted || joined) || shown === null) return null;
  return (
    <HuddleChip
      huddle={shown.huddle}
      width={shown.width}
      progress={progress}
      swell={swell}
      content={content}
      reduceMotion={reduceMotion}
      interactive={joined}
    />
  );
}

function HuddleChip({
  huddle,
  width,
  progress,
  swell,
  content,
  reduceMotion,
  interactive,
}: {
  huddle: HuddleJoined;
  width: number;
  progress: Animated.Value;
  swell: Animated.Value;
  content: Animated.Value;
  reduceMotion: boolean;
  interactive: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const [menuOpen, setMenuOpen] = useState(false);
  const text = chipText(huddle);
  const micOff = chipShowsMicOff(huddle);

  // 통화에서 나가 칩이 접히는 동안 메뉴 시트가 떠 있지 않게 닫는다.
  useEffect(() => {
    if (!interactive) setMenuOpen(false);
  }, [interactive]);

  const openMenu = useCallback(() => setMenuOpen(true), []);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const {menu} = huddle;
  const actions = useMemo(
    () => [
      {name: 'mute', label: menu.muteLabel},
      {name: 'leave', label: menu.leaveLabel},
    ],
    [menu.muteLabel, menu.leaveLabel],
  );

  // 묶음 안 칸(가로 44)이던 자리에서 제 폭으로: 오른쪽 끝을 기준으로 늘어나고(`transformOrigin`), 칩 오른쪽 끝이 묶음 왼쪽 가장자리(간격 8 바깥)에서
  // 칸의 오른쪽 끝(묶음 가장자리)으로 8 만큼 들어가 있다.
  const tuckScale = HEADER_PARTS.groupCell / width;
  const motion = reduceMotion
    ? undefined
    : {
        transformOrigin: 'right center' as const,
        transform: [
          {translateX: progress.interpolate({inputRange: [0, 1], outputRange: [HEADER_PARTS.chipGap, 0], extrapolate: 'extend'})},
          {scaleX: progress.interpolate({inputRange: [0, 1], outputRange: [tuckScale, 1], extrapolate: 'extend'})},
          {scale: swell.interpolate({inputRange: [0, 1], outputRange: [1, HUDDLE_CHIP_SWELL_SCALE]})},
        ],
      };

  // 바깥 틀의 가로 늘림이 안쪽 헤드폰 · 수를 납작하게 누르지 않도록 안쪽에 같은 만큼의 역배율을 건다(1/배율, 여섯 점을 이은 근사 — 스프링이 1 을 넘을 때는 연장).
  const inverseStops = [0, 0.2, 0.4, 0.6, 0.8, 1];
  const bodyMotion = reduceMotion
    ? undefined
    : {
        transform: [
          {
            scaleX: progress.interpolate({
              inputRange: inverseStops,
              outputRange: inverseStops.map(p => 1 / (tuckScale + (1 - tuckScale) * p)),
              extrapolate: 'extend',
            }),
          },
        ],
      };

  const tone =
    huddle.link === 'connecting' ? styles.toneConnecting : huddle.link === 'reconnecting' ? styles.toneReconnecting : styles.toneLive;

  return (
    <>
      <Animated.View
        pointerEvents={interactive ? 'box-none' : 'none'}
        style={[styles.slot, {width}, motion]}
        testID="huddle-chip-slot">
        {/* 유리 면은 칸 줄 안쪽의 바탕 층(높이 42)이다 — 칩의 누르는 자리가 44 를 지킨다. 불투명도는 이 층에 걸지 않는다. */}
        <View
          pointerEvents="none"
          style={[styles.face, huddle.speaking && styles.faceSpeaking]}
          testID="huddle-chip-face">
          <GlassSurface radius={HEADER_PARTS.circle / 2} style={StyleSheet.absoluteFill} testID="huddle-chip-glass" />
          <View style={[StyleSheet.absoluteFill, styles.tone, tone]} testID={`huddle-chip-tone-${huddle.link}`} />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={huddle.label}
          accessibilityActions={actions}
          onAccessibilityAction={event => {
            if (event.nativeEvent.actionName === 'mute') menu.onToggleMute();
            if (event.nativeEvent.actionName === 'leave') menu.onLeave();
          }}
          onPress={huddle.onOpen}
          onLongPress={openMenu}
          style={styles.press}
          testID="huddle-chip">
          <Animated.View
            pointerEvents="none"
            style={[styles.body, {opacity: content}, bodyMotion]}
            testID="huddle-chip-body">
            <Image
              source={CONV_ICONS.headphones}
              style={[styles.headphones, {tintColor: palette.text}]}
              testID="huddle-chip-icon"
            />
            <Text style={styles.count} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} testID="huddle-chip-count">
              {text}
            </Text>
            {micOff ? (
              <Image source={CONV_ICONS.micOff} style={[styles.micOff, {tintColor: palette.dangerText}]} testID="huddle-chip-mic-off" />
            ) : null}
          </Animated.View>
        </Pressable>
      </Animated.View>
      {menuOpen ? (
        <PageSheet
          height="fit"
          onClose={closeMenu}
          accessibilityLabel={menu.title}
          scrimLabel={menu.closeLabel}
          scrimTestID="huddle-chip-menu-backdrop"
          testID="huddle-chip-menu">
          <SheetHeader
            title={menu.title}
            titleTestID="huddle-chip-menu-title"
            closeLabel={menu.closeLabel}
            closeTestID="huddle-chip-menu-close"
          />
          <SheetScroll testID="huddle-chip-menu-scroll">
            <GroupCard>
              <ListRow
                title={menu.muteLabel}
                onPress={menu.onToggleMute}
                closesSheet
                testID="huddle-chip-menu-mute"
              />
            </GroupCard>
            <GroupCard>
              <ListRow
                title={menu.leaveLabel}
                tone="danger"
                onPress={menu.onLeave}
                closesSheet
                testID="huddle-chip-menu-leave"
              />
            </GroupCard>
          </SheetScroll>
        </PageSheet>
      ) : null}
    </>
  );
}

const CIRCLE_SLOP = (TOUCH_TARGET - HEADER_PARTS.circle) / 2;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 칸 줄 — 세로 44(누르는 자리), 가로는 칩의 폭(호출자가 박는다).
    // 오른쪽 바깥 여백 = 묶음과의 간격 `chipGap`(8 = `space.sm`, 시험이 같은 값인지 잰다).
    slot: {height: TOUCH_TARGET, justifyContent: 'center', marginRight: space.sm},
    face: {
      position: 'absolute',
      left: 0,
      right: 0,
      top: CIRCLE_SLOP,
      bottom: CIRCLE_SLOP,
      borderRadius: ds2Radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationRest,
    },
    // 말하는 중 — 정지한 링(반복해 뛰는 표시는 D-H3 이 막았다).
    faceSpeaking: {borderWidth: HEADER_PARTS.chipRing, borderColor: color.ok},
    tone: {borderRadius: ds2Radius.pill},
    toneLive: {backgroundColor: color.okSurface},
    toneConnecting: {backgroundColor: color.surfaceMuted},
    toneReconnecting: {backgroundColor: color.warnSurface},
    press: {width: '100%', height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
    body: {flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xs},
    headphones: {width: CONV_ICON_SIZE.headphones, height: CONV_ICON_SIZE.headphones},
    count: {fontSize: font.meta, fontWeight: '700', color: color.text},
    micOff: {width: CONV_ICON_SIZE.micOff, height: CONV_ICON_SIZE.micOff},
  });
