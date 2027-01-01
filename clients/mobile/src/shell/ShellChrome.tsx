import React, {createContext, useContext, useEffect, useMemo, useRef} from 'react';
import {
  Animated,
  Image,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import {LAUNCH_VIEW} from '../boot/launchSky';
import {AppBackground} from '../design/background/AppBackground';
import {GlassSurface, useGlassMaterial} from '../design/glass';
import {haptics} from '../lib/haptics';
import {useReduceMotion, useReduceMotionRef} from '../lib/useReduceMotion';
import {SHELL_ICONS, SHELL_ICON_SIZE, type ShellIconName} from '../design/icons';
import {BAR_CONTROL_MAX_SCALE} from '../design/atoms';
import {usePalette, useStyles} from '../design/theme';
import {
  ASK_PEEK,
  DISABLED_OPACITY,
  PRESSED_OPACITY,
  radius,
  SAFE_GUTTER,
  space,
  TOUCH_TARGET,
  type Palette,
  font,
} from '../design/tokens';
import type {LayerTrack} from '../nav/EdgeSwipeBack';
import {visibleTabs, type Tab} from '../nav/state';
import {Avatar} from '../features/conversation/Avatar';
import {AskPeek, usePeekers} from '../features/quickAsk/AskPeek';
import {useAskCrew} from '../features/quickAsk/useAskCrew';
import type {SummonSlot} from '../features/quickAsk/useSummonAgent';
import {useAppForeground} from '../features/readState/useViewingBeat';
import type {WorkTab} from '../features/workItems/useWorkItems';
import {useFormatMessage} from '../i18n/useFormatMessage';

// =============================================================================
// 폰 셸의 크롬 — 바닥, 알약 탭바와 + 원 한 묶음 가운데
// (ADR-0189 D1, 12-15 확정 시안 P3-A · P3-S1 · Q14 · Q16 · Q17, #7514 IFS-4).
//
// ## 칸 (#8126, 확정 시안 phone-home-3)
//
//   홈 · 인박스 · 내 에이전트 · 내 업무, 그리고 떨어진 +. 「내 업무」는 업무를 쓰는 멤버에게만, 얼굴은 부를 에이전트가 있을 때만 있다 —
//   칸은 둘에서 넷이다. 무엇이 몇 번째 칸인지는 `barSlots` 하나가 정하고 폭 · 캡슐 · 얼굴 · + 메뉴의 자리가 모두 그것을 읽는다.
//   아직 모르는 칸은 자리를 비워 둔다: 답이 와도 옆 단추가 움직이지 않는다. 검색은 칸이 없다(홈 머리의 찾기 단추).
//
//   | 390pt 기준      | 칸 둘                              | 칸 셋           | 칸 넷           |
//   |-----------------|------------------------------------|-----------------|-----------------|
//   | 칸(선택 채움)   | 66×46 · 반경 23 (안쪽 4 · 틈 2)    | 같다            | **60×46**       |
//   | 탭바 크기       | 144×54 (유리 · 반경 27 · 1px 선)   | 212×54          | 256×54          |
//   | 양옆 여백       | 92 · 92 (묶음 폭 206)              | 58 · 58 (274)   | 36 · 36 (318)   |
//
//   알약 + 틈 8 + 원이 한 묶음으로 가운데에 선다. + 는 54 원(primary, 열리면 45도 X)이고 누르면 그 위에 작은 팝오버(236 · 줄 48)가 뜬다.
//   스크롤해도 접히거나 숨지 않는다(목록이 아래 140을 비운다). 바닥에서 30.
//
// ## 부르기는 탭 사이의 한 칸이다 (owner 2026-12-23 — + 위에 떠 있던 단추 #8125 를 대신한다)
//
// 인박스 바로 다음 칸에 내 에이전트의 얼굴(36)이 서고, 누르면 「시키기」 층이 열린다. 화면을 옮기는 자리가 아니라서 선택 캡슐이 가지 않고,
// 보조기술에도 탭이 아니라 단추다(`tablist` 밖의 형제가 탭 사이 빈칸 위에 앉는다). 시킨 일이 있는 동안에는 일하는 쪽이 이 칸에서 고개를 내밀고,
// 답이 오면 점이 선다(`features/quickAsk/AskPeek`). 유리의 바깥 틀은 넘친 것을 자르지 않으므로 그림만 줄 위로 나온다.
//
// 대화에 들어가면 줄이 아래로 빠지고, 뒤로 밀면 손가락을 따라 올라온다(`BottomChrome`, owner 2026-12-24 유리 B · 빠짐 A).
//
// 재질·색은 새벽하늘 토큰 그대로다:
//
//   .pill    glass + blur(22) · 1px glassLine · elevationFloat (zIndex 없음 — bar 주석)
//   .pill .tb  textMuted / 선택 캡슐: ink 8% 채움 + text
//   .pill .bd  17×17 · 11/700 · 가로 4 · 2px surface 고리 (인박스 「나에게 필요한 일」)
//   .pill .ud  10×10 호박 점 · 2px surface 고리 (홈 안 읽음 유무)
//   .fab     primary / onPrimary · elevationFloat · 지름 54 (탭바 높이와 같다)
//
// ## 배지 문법 (#3342, 사이드바·알림 시안 §1.2 · 7)
//
//   인박스  잉크 알약 + 수 = 「나에게 필요한 일」(결정할 수 있는 승인 + 안 읽은 멘션).
//           수는 `useNeedsMe` 한 곳에서 오고(core `needsMe`), 이 파일은 받아서 그릴 뿐이다.
//   홈      호박 점(수 없음) = 안 읽은 글이 어딘가에 있다. 수를 안 그리는 이유는 홈이
//           말하는 것이 「읽을 것이 있다」 하나라서다 — 「해야 할 일」은 인박스의 말이다.
//
// 앱 아이콘 배지는 이 둘이 아니라 서버가 푸시에 싣는 안 읽음 합이다(`push/appBadge.ts`).
//
// ## 한 묶음 가운데 (#7514 IFS-4, P3-A · Q14)
//
// 이전 판(#3580)은 알약을 단독 가운데, + 를 오른쪽 20 고정으로 두어 390pt에서 좌우
// 여백이 89 대 20으로 크게 치우쳤다. 이제 알약(212) + 틈(8) + 잉크 원(54)을 한 묶음
// (274)으로 화면 정중앙에 세운다(390pt에서 양옆 58). 좁은 폭에서도 양옆 최소 여백
// (`SAFE_GUTTER` 16) 안에서 탭 폭만 줄여 좌우 균형(차이 0pt)과 틈(8pt)을 지킨다.
//
// ## 탭 전환 (#3580)
//
// 선택 채움은 탭마다 칠하던 배경이 아니라 알약 안을 미끄러지는 **캡슐 하나**다
// (`translateX` 스프링 — 임계감쇠, 오버슈트 없음, 도중 재지정은 현재 값에서 재출발).
// 목적은 「선택이 어디로 옮겨갔는가」의 상태 표시이고, 콘텐츠 쪽 페이드는 `AppShell` 의
// `TabPane` 이 진다. 동작 줄이기가 켜져 있으면 캡슐이 즉시 자리를 옮긴다.
//
// 탭바는 아이콘만 든다. 시안이 그렇고, 이름은 VoiceOver 라벨이 진다(탭마다
// `tabLabel`). 아이콘이 글자를 대신하므로 Dynamic Type 으로 커질 글자가 탭바에
// 없다.
//
// + 는 탭바 **밖**의 형제다. `tablist` 안에 넣으면 VoiceOver 가 「탭, 4개 중 4번째」로
// 읽어 행위를 자리로 오해하게 한다. VoiceOver 는 탭(`tablist`)과 별도 단추로 나눠 읽는다.
// =============================================================================

/** 사양 수치. 캡처와 시험이 같은 이름을 읽는다. */
export const SHELL = {
  bottom: 30,
  barHeight: 54,
  /** 안쪽 여백. 세로는 테두리 1 을 포함한다: 1 + 3 + 46 + 3 + 1 = 54. */
  barPadding: 4,
  barGap: 2,
  tabWidth: 66,
  /** 부르기 칸까지 넷일 때의 한 칸. */
  tabWidthOfFour: 60,
  /** 부르기 칸의 얼굴. */
  face: 36,
  tabHeight: 46,
  /** + 원의 지름 — 탭바 높이와 같다. 두 도형의 윗선·아랫선이 한 줄에 선다. */
  plus: 54,
  /** 알약 오른쪽 가장자리와 + 사이의 틈(한 묶음 고정 8pt). */
  plusGap: 8,
  /** 되돌리기 줄이 탭바 위에서 차지하는 높이(줄 44 + 틈). 하단 줄이 내려갈 때 함께 화면 밖으로 나간다. */
  dockHeight: 48,
  dot: 17,
  /** 홈의 안 읽음 점 — 수를 못 그리는 자리라 알약보다 작다. 고리는 같은 2. */
  unreadDot: 10,
  /** 시안 `.a-scroll{padding-bottom:140px}` — 목록 끝이 탭바 밑에 숨지 않게. */
  clearance: 140,
} as const;

/** 테두리 두 줄 + 가로 여백 둘 + 칸 사이 틈 — 칸 폭 밖에서 탭바가 먹는 폭. */
const barChrome = (slots: number) => 2 + SHELL.barPadding * 2 + SHELL.barGap * (slots - 1);

/** 하단 줄의 한 칸: 탭 · 내 에이전트의 얼굴. `null` 은 아직 답을 모르는 칸이라 자리만 비워 둔다. */
export type BarSlot = Tab | 'summon' | null;

/**
 * 하단 줄의 칸, 왼쪽부터 (#8126). 그려지는 것 · 폭 · 선택 캡슐 · 얼굴 · + 메뉴의 자리가 모두 이 하나를 읽는다.
 * 얼굴은 늘 인박스 바로 다음이라 업무를 쓰지 않는 사람에게도 같은 자리다. 아직 모르는 얼굴의 빈자리도 같은 칸이고, 아직 모르는 업무의 빈자리는 맨 끝이다.
 */
export function barSlots(work: WorkTab, summoned: boolean): readonly BarSlot[] {
  const tabs: BarSlot[] = visibleTabs(work !== 'off').map(tab => (tab === 'work' && work === 'pending' ? null : tab));
  return summoned ? tabs.flatMap(tab => (tab === 'inbox' ? [tab, 'summon' as const] : [tab])) : tabs;
}

/** 선택 캡슐의 스프링 — 감쇠비 1(임계감쇠): damping = 2·√(stiffness·mass) = 2·√380 ≈ 39. */
export const CAPSULE_SPRING = {stiffness: 380, damping: 39, mass: 1} as const;

/** + 글리프 45도 회전 길이(ms) — 팝오버 열림(`PLUS_MENU.appearMs`)과 같은 박자. */
export const PLUS_ROTATE_MS = 140;

/** 탭 폭에서 탭바의 폭. */
export function barWidthFor(tabWidth: number, slots = 3): number {
  return tabWidth * slots + barChrome(slots);
}

/**
 * 창 폭에서 탭 하나의 폭.
 *
 * 알약 + 틈(8) + + 원(54)을 한 묶음으로 가운데에 놓고 양옆 최소 여백(`SAFE_GUTTER` 16)을
 * 지킨다. 칸이 셋이면 306pt(274 + 16×2)부터, 넷이면 350pt(318 + 16×2)부터 사양 값 그대로다(둘이면 238pt).
 * 그보다 좁은 창에서는 틈 8을 지킨 채 탭 폭만 줄이며 터치 하한(`TOUCH_TARGET` 44) 아래로는 가지 않는다.
 */
export function tabWidthFor(windowWidth: number, slots = 3): number {
  const room = windowWidth - SAFE_GUTTER * 2 - SHELL.plus - SHELL.plusGap - barChrome(slots);
  return Math.max(TOUCH_TARGET, Math.min(slots === 4 ? SHELL.tabWidthOfFour : SHELL.tabWidth, Math.floor(room / slots)));
}

/**
 * 하단 크롬의 가로 기하 — 렌더 트리와 시험이 같은 식을 읽는다.
 * 좌표는 창 왼쪽 가장자리에서 잰다. 알약과 + 원 한 묶음이 화면 정중앙에 선다.
 */
export function shellGeometry(windowWidth: number, slots = 3): {
  tabWidth: number;
  barWidth: number;
  barLeft: number;
  barRight: number;
  plusLeft: number;
  plusRight: number;
  /** 알약 오른쪽 가장자리와 + 왼쪽 가장자리의 틈. */
  gap: number;
} {
  const tabWidth = tabWidthFor(windowWidth, slots);
  const barWidth = barWidthFor(tabWidth, slots);
  const groupWidth = barWidth + SHELL.plusGap + SHELL.plus;
  const barLeft = (windowWidth - groupWidth) / 2;
  const barRight = barLeft + barWidth;
  const plusLeft = barRight + SHELL.plusGap;
  const plusRight = plusLeft + SHELL.plus;
  return {tabWidth, barWidth, barLeft, barRight, plusLeft, plusRight, gap: plusLeft - barRight};
}

/** 부르기 얼굴의 가운데(창 좌표). 「시키기」 층의 코메토가 여기서 뛰어나오고 여기로 돌아간다(#8126). */
export function summonCenter(windowWidth: number, windowHeight: number, slots: readonly BarSlot[]): {x: number; y: number} {
  const {barLeft, tabWidth} = shellGeometry(windowWidth, slots.length);
  return {
    x: barLeft + 1 + SHELL.barPadding + Math.max(0, slots.indexOf('summon')) * (tabWidth + SHELL.barGap) + tabWidth / 2,
    y: windowHeight - SHELL.bottom - SHELL.barHeight / 2,
  };
}

// ---- 탭 화면의 아래 여백 ------------------------------------------------------

const TabBarClearance = createContext(0);

/** 탭 화면의 목록이 끝에 더할 여백. 셸 밖(층·하네스)에서는 0이다. */
export function useTabBarClearance(): number {
  return useContext(TabBarClearance);
}

export function TabBarClearanceProvider({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <TabBarClearance.Provider value={SHELL.clearance}>{children}</TabBarClearance.Provider>
  );
}

// ---- 바닥 --------------------------------------------------------------------

/** 셸 뒤의 그라데이션 바닥. 탭 화면은 투명해서 이것이 보인다. */
export function Canvas({children}: {children: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.canvas} testID="shell-canvas">
      {/* 사용자 배경(ADR-0189 증보 2). 꺼져 있으면 아무것도 그리지 않는다. */}
      <AppBackground />
      {children}
    </View>
  );
}

// ---- 하단 줄의 자리 ------------------------------------------------------------

/** 내려간 거리: 탭바와 그 위의 되돌리기 줄, 그림자까지 화면 밖이다. */
const DROP = SHELL.bottom + SHELL.barHeight + SHELL.dockHeight + SHELL.barHeight;

/**
 * 하단 줄(홈의 되돌리기 줄 + 탭바 + ＋)을 함께 내리고 올린다 (#8126, 확정 시안 phone-nav-glass ② A).
 *
 * 대화가 들어온 만큼 내려가고, 뒤로 미는 손가락을 따라 올라온다 — 대화 층의 자리(`LayerTrack`)를 그대로 읽으므로 둘이 어긋나지 않는다. 움직임 줄이기에서는 층이
 * 바로 서듯 줄도 바로 빠진다.
 *
 * - **옅어지지 않고 내려가기만 한다.** 유리의 조상에 투명도를 걸면 iOS 가 유리를 빼 버린다(`design/glass.tsx`).
 * - 대화 하나만 덮고 있을 때만 그 **위**에 그린다. 다른 층 위로 올라오면 그 층의 단추를 가린다.
 */
export function BottomChrome({track, over, covered, children}: {
  track: LayerTrack;
  /** 덮은 것이 대화 하나뿐이다. */
  over: boolean;
  covered: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const {width} = useWindowDimensions();
  const translateY = useMemo(
    () => Animated.add(track.drag, track.enter).interpolate({inputRange: [0, width], outputRange: [DROP, 0], extrapolate: 'clamp'}),
    [track, width],
  );
  return (
    <Animated.View
      pointerEvents={covered ? 'none' : 'box-none'}
      style={[StyleSheet.absoluteFill, over && OVER, {transform: [{translateY}]}]}
      testID="shell-bottom-chrome">
      {children}
    </Animated.View>
  );
}
const OVER = {zIndex: 1} as const;

/** 목록의 얼굴(과 그 귀퉁이 표지)이 탭바 왼쪽 끝 밑으로 들어오는 폭. */
const FACE_TUCK = 26;

// ---- 떠 있는 알약 탭바 --------------------------------------------------------

const TAB_ICON: Readonly<Record<Tab, ShellIconName>> = {
  home: 'home',
  work: 'work',
  inbox: 'inbox',
  search: 'search',
};

/**
 * 층이 셸을 덮은 동안 크롬을 보조기술에서 숨긴다. 층은 크롬 **위**에 그려지므로
 * 손가락은 크롬에 닿지 않는데, VoiceOver 는 트리를 훑어 가려진 탭바·FAB 을 읽고
 * 누를 수 있다 — 탭 위에 바로 연 대화 층은 모달이 아니다(`AppShell` 의 `layerUnderConversation`).
 * 층 밑의 탭 판(홈 목록 등)도 같은 쌍으로 숨는다(`AppShell` 의 `tabBody`, #5546).
 */
export function coveredProps(covered: boolean) {
  return covered
    ? ({
        accessibilityElementsHidden: true,
        importantForAccessibility: 'no-hide-descendants',
      } as const)
    : {};
}

/**
 * 하단 크롬 — 알약 탭바와 + 원 한 묶음을 화면 정중앙에 놓는다(#7514 IFS-4, P3-A).
 *
 * 가운데 정렬은 창 폭 전체를 차지하는 절대 띠로 하고, 띠 자신은 누름을 받지 않는다
 * (`box-none`). 띠가 누름을 먹으면 탭바 양옆 빈 자리에서 목록의 마지막 줄이 눌리지
 * 않는다. 알약과 + 는 틈 8pt(`space.sm`)로 나란히 서며, + 는 `tablist` 밖 별도 단추다.
 */
export function ShellBottomBar({
  current,
  inboxCount,
  homeUnread = false,
  onSelect,
  onPlus,
  projectPlus = false,
  plusOpen = false,
  plusRef,
  work,
  summon = null,
  summonRef,
  docked = false,
  covered = false,
}: {
  current: Tab;
  /** 인박스 알약의 수 — 「나에게 필요한 일」. 0이면 알약이 없다. */
  inboxCount: number;
  /** 홈 탭의 안 읽음 점. 수가 아니라 있다/없다다. */
  homeUnread?: boolean;
  onSelect: (tab: Tab) => void;
  onPlus: () => void;
  projectPlus?: boolean;
  /** + 메뉴가 열려 있는가(보조기술의 「펼쳐짐」 · 아이콘 45도 회전). */
  plusOpen?: boolean;
  /** + 메뉴가 바깥 누름·escape로 닫힐 때 VoiceOver 초점을 되돌릴 + 단추 ref. */
  plusRef?: React.RefObject<View | null>;
  /** 「내 업무」 칸. 꺼졌으면(`off`) 칸도 없고, 아직 모르면(`pending`) 자리만 비운다. */
  work: WorkTab;
  /** 부르기 칸. 부를 에이전트가 없으면 `null` 이고 칸도 없다. 아직 모르면(`pending`) 자리만 비운다. */
  summon?: SummonSlot | 'pending' | null;
  /** 「시키기」 층이 닫힐 때 화면을 읽어 주는 기능의 초점을 되돌릴 부르기 칸. */
  summonRef?: React.RefObject<View | null>;
  /** 탭바 바로 위에 되돌리기 줄이 서 있다. */
  docked?: boolean;
  /** 층이 셸을 덮고 있는가(`coveredProps`). */
  covered?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const slots = barSlots(work, summon !== null);
  const tabWidth = tabWidthFor(useWindowDimensions().width, slots.length);
  const material = useGlassMaterial();
  const reduceMotion = useReduceMotionRef();
  // 선택 캡슐의 가로 자리. 첫 그림은 애니메이션 없이 제자리에 선다.
  const step = tabWidth + SHELL.barGap;
  const index = Math.max(0, slots.indexOf(current === 'work' && work === 'pending' ? null : current));
  const slide = useRef(new Animated.Value(index * step)).current;
  // 폭이 바뀌면(회전·창 크기) 옛 자리에서 미끄러지지 않고 새 자리에 선다 — 움직임은
  // 선택이 바뀔 때만이다.
  const lastStep = useRef(step);
  useEffect(() => {
    const target = index * step;
    if (lastStep.current !== step) {
      lastStep.current = step;
      slide.setValue(target);
      return;
    }
    if (reduceMotion.current) {
      slide.setValue(target);
      return;
    }
    // 임계감쇠(감쇠비 1): damping = 2·√(stiffness·mass). 오버슈트 없이 ~300ms 에 자리 잡고,
    // 연타하면 현재 값에서 다시 출발한다 — 입력을 잠그지 않는다.
    Animated.spring(slide, {
      toValue: target,
      stiffness: CAPSULE_SPRING.stiffness,
      damping: CAPSULE_SPRING.damping,
      mass: CAPSULE_SPRING.mass,
      useNativeDriver: true,
    }).start();
  }, [index, step, slide, reduceMotion]);
  return (
    <View pointerEvents="box-none" style={styles.band} testID="shell-bottom">
      <GlassSurface
        clear
        tuck={FACE_TUCK}
        radius={SHELL.barHeight / 2}
        // 리퀴드 글래스는 자기 가장자리 빛을 그린다 — 1px 유리 선을 겹치면 이중선이 된다.
        // 선은 두께를 투명으로 남겨 안쪽 46 의 산수(1+3+46+3+1)를 지킨다.
        style={[styles.bar, (material === 'liquid' || material === 'blur') && styles.barLiquid]}
        nativeID={LAUNCH_VIEW.bar}
        testID="shell-tabbar">
        <View style={styles.barRow}>
          {/* 끝의 칸이 탭이 아니면(얼굴 · 아직 모르는 업무) 자리를 잡아 주는 것이 없다. 폭은 칸의 수가 정한다. */}
          <View accessibilityRole="tablist" style={[styles.tabs, {width: tabWidth * slots.length + SHELL.barGap * (slots.length - 1)}]} {...coveredProps(covered)} testID="shell-tabs">
            <Animated.View
              pointerEvents="none"
              importantForAccessibility="no"
              accessibilityElementsHidden
              style={[
                styles.capsule,
                {width: tabWidth, transform: [{translateX: slide}]},
              ]}
              testID="tab-capsule"
            />
            {slots.map((slot, at) =>
              slot === null || slot === 'summon' ? null : (
                <TabButton
                  key={slot}
                  tab={slot}
                  width={tabWidth}
                  // 탭이 아닌 칸(얼굴 · 아직 모르는 칸)만큼 비운다. 얼굴 단추는 아래에서 그 위에 앉는다.
                  before={emptyBefore(slots, at) * step}
                  selected={slot === current}
                  badge={slot === 'inbox' ? inboxCount : 0}
                  unread={slot === 'home' && homeUnread}
                  onPress={() => {
                    // 바뀔 때만: 같은 탭을 다시 누르는 것은 값이 넘어가는 것이 아니다.
                    // 시각(탭 전환)과 같은 프레임 — 핸들러 안에서 동기로 부른다.
                    if (slot !== current) haptics.selection();
                    onSelect(slot);
                  }}
                />
              ),
            )}
          </View>
          {summon !== null && summon !== 'pending' ? (
            <SummonButton summon={summon} width={tabWidth} left={SHELL.barPadding + slots.indexOf('summon') * step} buttonRef={summonRef} covered={covered} docked={docked} />
          ) : null}
        </View>
      </GlassSurface>
      <PlusButton project={projectPlus} onPress={onPlus} open={plusOpen} buttonRef={plusRef} covered={covered} />
    </View>
  );
}

/** 이 칸 바로 앞에 잇따라 비어 있는(탭이 아닌) 칸의 수. */
function emptyBefore(slots: readonly BarSlot[], at: number): number {
  let empty = 0;
  while (at - empty > 0 && (slots[at - empty - 1] === null || slots[at - empty - 1] === 'summon')) empty += 1;
  return empty;
}

/** 하단 줄의 한 칸 — 탭과 부르기가 같은 크기 · 같은 누름 자리다. */
function Slot({role, label, selected, width, onPress, style, pressedStyle, hidden = false, slotRef, nativeID, testID, children}: {
  role: 'tab' | 'button';
  label: string;
  selected?: boolean;
  width: number;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
  pressedStyle: StyleProp<ViewStyle>;
  hidden?: boolean;
  slotRef?: React.RefObject<View | null>;
  nativeID?: string;
  testID: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable
      ref={slotRef}
      accessibilityRole={role}
      accessibilityState={role === 'tab' ? {selected} : undefined}
      accessibilityLabel={label}
      onPress={onPress}
      style={({pressed}) => [styles.tab, {width}, style, pressed && pressedStyle]}
      {...coveredProps(hidden)}
      nativeID={nativeID}
      testID={testID}>
      {children}
    </Pressable>
  );
}

/**
 * 부르기 칸(#8126). 얼굴은 내 에이전트이고, 쉬고 있으면 흐리다 — 눌러서 까닭을 볼 수 있다. 시킨 일이 있으면 일하는 쪽이 여기서 고개를 내밀고(`AskPeek`), 안 본
 * 답이 있으면 점이 선다. 칸의 크기와 누르는 자리는 그대로다.
 */
function SummonButton({summon, width, left, buttonRef, covered = false, docked = false}: {
  summon: SummonSlot;
  buttonRef?: React.RefObject<View | null>;
  width: number;
  /** 탭바 안의 자리. */
  left: number;
  covered?: boolean;
  /** 바로 위에 되돌리기 줄이 서 있다. 고개를 줄 위로 내밀지 않는다. */
  docked?: boolean;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const crew = useAskCrew(summon.book);
  const reduceMotion = useReduceMotion(false);
  const foreground = useAppForeground();
  const {line, dot} = usePeekers(crew, reduceMotion);
  const name = formatMessage('quickAsk.ask.row', {name: summon.agent.displayName});
  return (
    <Slot
      role="button"
      label={crew.words === '' ? name : `${name}, ${crew.words}`}
      width={width}
      onPress={() => {
        haptics.light();
        summon.onPress();
      }}
      // 일하는 쪽이 고개를 내밀고 있으면 흐리지 않는다: 쉬는 것은 고른 에이전트이지 일하는 쪽이 아니다.
      style={[styles.summonInBar, {left}, summon.resting && line.length === 0 && styles.resting]}
      pressedStyle={styles.summonPressed}
      hidden={covered}
      slotRef={buttonRef}
      nativeID={LAUNCH_VIEW.button}
      testID="shell-ask">
      {line.length === 0 ? (
        // 앱을 켠 혜성이 앉는 자리다(#8097). 앉는 순간 얼굴이 여기서 피어나는 것은 네이티브가 한다.
        <View nativeID={LAUNCH_VIEW.face} collapsable={false}>
          <Avatar directory={summon.directory} memberId={summon.agent.id} size={SHELL.face} squareRadius={radius.badge} />
        </View>
      ) : (
        <AskPeek line={line} directory={summon.directory} moving={!reduceMotion && foreground && !covered} low={docked} />
      )}
      {dot ? <View pointerEvents="none" style={[styles.answerDot, line.length > 0 && !docked && styles.answerDotAside]} testID="shell-ask-dot" /> : null}
    </Slot>
  );
}

/**
 * 탭의 VoiceOver 이름. 배지가 말하는 것을 **그대로** 이름에 싣는다 — 눈에 보이는
 * 수가 「멘션」이 아니라 「나에게 필요한 일」이므로 라벨도 그 낱말이다.
 */
const TAB_LABEL_KEYS = {
  home: 'sidebar.tab.home',
  work: 'mobile.home.myWork',
  inbox: 'sidebar.destinations.inbox',
  search: 'sidebar.tab.search',
} as const satisfies Record<Tab, string>;

export function tabAccessibilityLabel(
  formatMessage: ReturnType<typeof useFormatMessage>,
  tab: Tab,
  badge: number,
  unread: boolean,
): string {
  const label = formatMessage(TAB_LABEL_KEYS[tab]);
  if (badge > 0) return formatMessage('sidebar.tab.needsMe', {tab: label, count: String(badge)});
  if (unread) return formatMessage('sidebar.tab.unread', {tab: label});
  return label;
}

function TabButton({
  tab,
  width,
  before,
  selected,
  badge,
  unread,
  onPress,
}: {
  tab: Tab;
  width: number;
  /** 앞에 비워 둘 폭(탭이 아닌 칸). */
  before: number;
  selected: boolean;
  badge: number;
  unread: boolean;
  onPress: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const icon = TAB_ICON[tab];
  // 수가 커진 만큼 알약도 커진다(#8126 25번). 가운데는 그대로다.
  const dot = SHELL.dot * Math.min(Math.max(useWindowDimensions().fontScale, 1), BAR_CONTROL_MAX_SCALE);
  return (
    <Slot
      role="tab"
      selected={selected}
      label={tabAccessibilityLabel(formatMessage, tab, badge, unread)}
      width={width}
      onPress={onPress}
      style={{marginLeft: before}}
      pressedStyle={styles.pressed}
      testID={`tab-${tab}`}>
      <Image
        source={SHELL_ICONS[icon]}
        style={{
          width: SHELL_ICON_SIZE[icon],
          height: SHELL_ICON_SIZE[icon],
          // 뒤가 비치는 유리 위라 고르지 않은 탭도 흐린 잉크가 아니다. 고른 칸은 진한 유리가 말한다.
          tintColor: palette.text,
        }}
        testID={`tab-icon-${tab}`}
      />
      {unread ? (
        <View
          style={styles.unreadDot}
          testID={`tab-unread-${tab}`}
          importantForAccessibility="no"
          accessibilityElementsHidden
        />
      ) : null}
      {badge > 0 ? (
        <View
          style={[styles.dot, {top: 8 - (dot - SHELL.dot) / 2, minWidth: dot, height: dot, borderRadius: dot / 2}]}
          testID={`tab-dot-${tab}`}>
          <Text
            style={styles.dotLabel}
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            importantForAccessibility="no"
            accessibilityElementsHidden>
            {badge > 99 ? '99+' : String(badge)}
          </Text>
        </View>
      ) : null}
    </Slot>
  );
}

// ---- + 단추 ------------------------------------------------------------------

/** + 단추의 VoiceOver 이름. 메뉴의 이름도 같다 — 무엇을 열었는지 한 낱말로 잇는다. */
export const PLUS_LABEL_KEY = 'sidebar.plus.title';

function PlusButton({
  project,
  onPress,
  open,
  buttonRef,
  covered,
}: {
  onPress: () => void;
  open: boolean;
  buttonRef?: React.RefObject<View | null>;
  project: boolean;
  covered: boolean;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const reduceMotion = useReduceMotion(false);
  const spin = useRef(new Animated.Value(open ? 1 : 0)).current;
  const rotate = useRef(
    spin.interpolate({
      inputRange: [0, 1],
      outputRange: ['0deg', '45deg'],
    }),
  ).current;
  useEffect(() => {
    const target = open ? 1 : 0;
    if (reduceMotion) {
      spin.setValue(target);
      return;
    }
    Animated.timing(spin, {
      toValue: target,
      duration: PLUS_ROTATE_MS,
      useNativeDriver: true,
    }).start();
  }, [open, spin, reduceMotion]);
  return (
    <Pressable
      ref={buttonRef}
      accessibilityRole="button"
      accessibilityLabel={formatMessage(project ? 'workItems.panes.add' : PLUS_LABEL_KEY)}
      // 행은 역할·서버 표면에 따라 달라진다(새 채널·작업 콘솔). 힌트가 목록을 읊으면
      // 없는 행을 안내하게 되므로 무엇이 열리는지만 말한다(design-review M2).
      accessibilityHint={formatMessage('sidebar.plus.openHint')}
      accessibilityState={{expanded: open}}
      onPress={() => {
        // 메뉴가 **열리는** 누름에만 — 닫는 누름은 열림의 반대라 같은 말이 아니다.
        if (!open && !project) haptics.light();
        onPress();
      }}
      style={({pressed}) => [
        styles.plus,
        pressed && styles.plusPressed,
      ]}
      {...coveredProps(covered)}
      testID="shell-plus">
      <Animated.Image
        source={SHELL_ICONS.plus}
        style={{
          width: PLUS_ICON,
          height: PLUS_ICON,
          tintColor: palette.onPrimary,
          transform: [{rotate: reduceMotion ? (open ? '45deg' : '0deg') : rotate}],
        }}
        testID="shell-plus-icon"
      />
    </Pressable>
  );
}

/** + 글리프. 26 래스터를 24 로 그린다 — 지름이 64 → 54 로 준 만큼 따라 준다. */
export const PLUS_ICON = 24;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    canvas: {
      flex: 1,
      // 그라데이션을 못 그리는 경로(구 아키텍처·스냅숏)에서는 가운데 정지점 평면이다.
      backgroundColor: color.bg,
      // 사용자 배경이 깔린 동안은 그 층(`AppBackground`)이 바닥을 그린다.
      ...(color.backdrop === 'image'
        ? {}
        : {
            experimental_backgroundImage: `linear-gradient(180deg, ${color.canvasTop} 0%, ${color.bg} 46%, ${color.canvasBottom} 100%)`,
          }),
    },
    band: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: SHELL.bottom,
      // 알약과 + 원을 틈 8pt(`space.sm`) 한 묶음으로 창 정중앙에 세운다(#7514 IFS-4).
      flexDirection: 'row',
      justifyContent: 'center',
      alignItems: 'center',
      gap: space.sm,
    },
    bar: {
      height: SHELL.barHeight,
      borderRadius: SHELL.barHeight / 2,
      borderWidth: 1,
      borderColor: color.glassLine,
      boxShadow: color.elevationFloat,
      // 시안의 `z-index:20` 은 옮기지 않는다. RN 새 아키텍처에서 zIndex 는 형제의
      // 그리기·누르기 순서를 트리 순서보다 앞세우므로, 여기 20 을 두면 탭바가 뒤에
      // 열리는 층(대화·에이전트 목록)의 **위**에 서서 컴포저를 가린다(design-review
      // B1). 셸은 크롬을 층보다 먼저 그리므로 트리 순서만으로 시안의 겹침이 선다.
    },
    barLiquid: {borderColor: 'transparent'},
    // 시안은 `box-sizing: border-box`라 1px 테두리가 높이 안에 든다. 세로 여백 4 에서
    // 그 1을 빼야 안쪽이 46이 되어 탭 46이 넘치지 않는다: 1 + 3 + 46 + 3 + 1 = 54.
    // 가로는 폭이 내용에서 나오므로(auto) 4 그대로다: 66×3 + 2×2 + 4×2 + 테두리 2 = 212.
    barRow: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: SHELL.barPadding - 1,
      paddingHorizontal: SHELL.barPadding,
    },
    tabs: {flexDirection: 'row', alignItems: 'center', gap: SHELL.barGap},
    // 선택 채움 — 탭 아래를 미끄러진다. `translateX` 외에는 움직이지 않는다.
    // 고른 칸은 더 진한 유리다(확정 시안 B): 잉크 15% 채움에 위쪽 안쪽 빛. 이 위의 아이콘은 가장 나쁜 사진에서도 4.5:1 이다.
    capsule: {
      position: 'absolute',
      left: 0,
      top: 0,
      height: SHELL.tabHeight,
      borderRadius: SHELL.tabHeight / 2,
      backgroundColor: `${color.text}26`,
      boxShadow: `inset 0 1px 1px ${color.surface}8C, inset 0 -1px 2px ${color.text}14`,
    },
    tab: {
      width: SHELL.tabWidth,
      height: SHELL.tabHeight,
      borderRadius: SHELL.tabHeight / 2,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pressed: {opacity: PRESSED_OPACITY},
    summonInBar: {position: 'absolute', top: SHELL.barPadding - 1},
    summonPressed: {transform: [{scale: 0.9}]},
    resting: {opacity: DISABLED_OPACITY},
    // 새 답의 점. 얼굴의 오른쪽 어깨에 서고, 내민 얼굴이 있으면 그만큼 비킨다.
    answerDot: {
      position: 'absolute',
      top: ASK_PEEK.dotTop,
      left: '50%',
      marginLeft: ASK_PEEK.dotRight,
      width: ASK_PEEK.dot,
      height: ASK_PEEK.dot,
      borderRadius: ASK_PEEK.dot / 2,
      backgroundColor: color.accent,
      boxShadow: `0 0 0 2px ${color.surface}`,
    },
    answerDotAside: {transform: [{translateX: ASK_PEEK.dotAside}, {translateY: -ASK_PEEK.dotTop}]},
    dot: {
      position: 'absolute',
      top: 8,
      // 아이콘(가운데)의 오른쪽 어깨. 칸 폭이 달라도 아이콘에서 같은 거리다.
      left: '50%',
      transform: [{translateX: 2}],
      minWidth: SHELL.dot,
      height: SHELL.dot,
      // 시안 9 는 높이 17 의 절반을 넘어 브라우저가 8.5 로 자른다 — 둥근 끝의 산수다.
      borderRadius: SHELL.dot / 2,
      paddingHorizontal: 4,
      alignItems: 'center',
      justifyContent: 'center',
      // 잉크 알약 — 「나에게 필요한 일」은 신호색이 아니라 주 행동과 같은 잉크다.
      backgroundColor: color.primary,
      boxShadow: `0 0 0 2px ${color.surface}`,
    },
    dotLabel: {
      fontSize: font.caption,
      fontWeight: '700',
      color: color.onPrimary,
    },
    unreadDot: {
      position: 'absolute',
      top: 9,
      left: '50%',
      transform: [{translateX: 5}],
      width: SHELL.unreadDot,
      height: SHELL.unreadDot,
      borderRadius: SHELL.unreadDot / 2,
      backgroundColor: color.accent,
      boxShadow: `0 0 0 2px ${color.surface}`,
    },
    plus: {
      width: SHELL.plus,
      height: SHELL.plus,
      borderRadius: SHELL.plus / 2,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.primary,
      boxShadow: color.elevationFloat,
      // zIndex 없음 — 위 `bar` 주석과 같은 이유.
    },
    plusPressed: {opacity: 0.8},
  });
