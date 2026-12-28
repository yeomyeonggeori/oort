import {blend} from '@momo/core/design/scrim';
import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {viewWithoutRest} from '@momo/core/features/connection/screenState';
import type {RosterMember} from '@momo/core/lib/api';
import type {RealtimeStatus} from '@momo/core/lib/realtimeEvents';
import {
  CONNECTION_MARK,
  CONNECTION_TONE,
  presentConnection,
  type ConnectionPresentation,
} from '@momo/core/features/connection/presentation';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {
  Animated,
  Image,
  type LayoutChangeEvent,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ViewStyle,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {BAR_CONTROL_MAX_SCALE, Sentence} from '../../design/atoms';
import {ComettoMini} from '../../design/brand/ComettoMini';
import {GlassSurface} from '../../design/glass';
import {CONV_ICONS, CONV_ICON_SIZE, HOME_ICONS} from '../../design/icons';
import {usePalette, useStyles} from '../../design/theme';
import {DM_AGENTS, ds2Radius, font, PRESSED_OPACITY, slopTo, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import type {StatusDotTone} from '@momo/core/features/presence/statusDot';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {DmAgentTag, dmAgentTagSize} from '../agents/DmAgentTag';
import {FaceStatusDot} from '../presence/StatusDot';
import {Avatar} from './Avatar';
import {conversationFloor} from './bubble';
import {CONV, headRow} from './convDesign';
import {HeaderActionGroup, type HeaderAction} from '../../design/HeaderActionGroup';
import {HEAD_ADD_ROOM, headAddFits, headerEndWidth, headerLayout, huddleChipWidth, huddleTransitionPillShift, pillStatusWord} from './headerPill';
import type {MenuOrigin} from './MoreMenu';
import {chipShowsMicOff, chipText, HuddleChipSlot, type HuddleJoined} from '../../design/HuddleChip';

// =============================================================================
// 대화 머리 — 목록 위에 각각 뜨는 유리 원·이름 알약 (#4789).
// 안전 영역과 줄 높이는 목록의 위 여백으로 전달한다. 유리 뒤로 목록이 흐르며,
// 연결 띠만 머리 밑에 매달린다. 전체 폭의 재료·테두리는 두지 않는다.
// =============================================================================

/**
 * 머리 오른쪽의 허들 자리가 받는 값(#6423, 시안 19 U9). 폰의 통화 상태(#2768)가 이 값을 채운다 — 머리는 그리기만 하고 통화를 알지 못한다.
 * 안 주면 허들 자리가 서지 않는다(서버에 허들이 꺼져 있다 — 묶음은 찾기 · ⋮ 둘).
 *
 *   `idle`    허들이 열려 있지 않다 — 묶음 첫 칸의 헤드폰. 누르면 시작.
 *   `open`    열렸지만 내가 안 들어갔다 — 같은 칸이 초록 바탕 + 작은 인원 수. 누르면 참가.
 *   `joined`  내가 참가했다 — 헤드폰이 묶음에서 빠져나와 묶음 바로 왼쪽의 칩이 된다(`HuddleChip`). 이 대화가 허들이 열린 그 대화일 때만 준다:
 *             다른 대화 · 홈에서는 `open`/`idle` 을 주고 통화 띠가 말한다(정할 것 26).
 */
export type HuddleSlot =
  | {state: 'idle'; label: string; onPress: () => void; busy?: boolean; disabled?: boolean}
  | {
      state: 'open';
      label: string;
      onPress: () => void;
      /** 지금 통화 중인 인원. */
      count: number;
      /** 낭독 값(「3명 통화 중」). */
      value?: string;
    }
  | HuddleJoined;

export type {HuddleJoined, HuddleLink} from '../../design/HuddleChip';

/** 머리 오른쪽의 「따라가기」 원(스레드 화면, #4890). 스레드 화면만 준다. */
interface FollowSlot {
  /** 접근성 라벨 — **지금 상태를 말로** 하고 누르면 무엇이 되는지 잇는다(「…따라가고 있어요. 누르면 그만 따라가요.」). */
  label: string;
  /** 따라가는 중이면 `bell`, 아니면 빗금이 있는 `bellOff`. 색만으로 말하지 않는다. */
  on: boolean;
  /** 요청이 나가 있다. 흐리게 하지 않고 낭독으로만 알린다(`accessibilityState.busy`). */
  busy?: boolean;
  onPress: () => void;
}

/** 이름 뒤에 이름표로 서는 에이전트들 (#8126, ADR-0217 증보 3). */
export interface HeaderAgents {
  channelId: string;
  /** 명단의 차례. 앞에 설 것은 이름표가 고른다. */
  agents: readonly RosterMember[];
  /** 이름의 낭독(「윤서, 코메토 함께」). */
  spoken: string;
}

export function ConversationHeader({
  title,
  place,
  memberCount,
  kind,
  peerId,
  peerStatusTone = null,
  peerStatusLabel,
  directory,
  onBack,
  onOpenMenu,
  onOpenInfo,
  agents,
  onOpenAgents,
  agentsOpen = false,
  onAddAgent,
  addingAgent = false,
  addAgentRef,
  onOpenSearch,
  searchRow,
  huddle,
  follow,
  band,
  railStatus,
  onReconnect,
  onBannerInset,
  children,
  backLabel ,
  titleTestID = 'conversation-title',
}: {
  title: string;
  /** 이 화면이 **어느 대화의** 것인가(스레드 머리, #8126). 이름 알약의 보조 글로 서고, 모자라면 숨지 않고 줄어든다. */
  place?: string;
  /** 채널 알약의 보조 글 — 짧은 멤버 수(「6명」). 긴 부제(「6명 · 김인턴 참여 중」)는 정보 페이지의 것이다. 모르면 없다. */
  memberCount?: string;
  kind: 'public' | 'private' | 'dm' | undefined;
  /** DM 상대. 있으면 제목 앞에 그 얼굴이 선다. */
  peerId?: string | null;
  /** DM 상대의 상태 점 톤(#4016). 없으면 점이 없다. 판정은 호출자가 core 로 한다. */
  peerStatusTone?: StatusDotTone | null;
  /**
   * 점의 낱말(「꺼짐」 등). 점은 낭독에서 숨으므로 제목 라벨이 이 낱말을 대신 읽는다(홈 DM 줄과 같은 규칙). 눈에는 알약의 보조 글로도 선다
   * (#4319) — 코어의 긴 판정(「조용함 · 마지막 응답 5분 전」)은 ` · ` 앞 낱말만(`pillStatusWord`).
   */
  peerStatusLabel?: string;
  directory: Directory;
  onBack: () => void;
  /**
   * ⋮ 를 누르면 부른다 — 무엇이 열리는가(공용 행동 시트, `ConversationMenuSheet`)는 호출자의 일이다. 없으면 ⋮ 원을 세우지 않는다:
   * 열 것이 없는 원은 누르면 아무 일도 안 하는 버튼이다(허들 자리와 같은 규칙).
   */
  onOpenMenu?: () => void;
  /**
   * 가운데 알약을 누르면 부른다 — 대화·채널 정보 페이지(`ConversationInfoPage`)를 여는 것은 화면의 일이다. 없으면 알약은 **단추가 아니다**:
   * 이름만 선다(누르면 아무 일도 없는 단추는 없다 — ⋮·허들 자리와 같은 규칙).
   */
  onOpenInfo?: () => void;
  /**
   * 함께 있는 에이전트들(#8126). 있으면 이름 뒤에 이름표가 서고, 상태 낱말은 얼굴의 점과 낭독에만 남는다. 이름표는 숨지 않고 이름보다 먼저 준다.
   */
  agents?: HeaderAgents;
  /**
   * 이름(과 이름표)을 누르면 부른다: 함께 있는 에이전트의 판. 받는 것은 알약의 자리(창 좌표, 재지 못했으면 `null`)다. 주면 알약이 둘로 갈린다 — 얼굴은
   * `onOpenInfo`(그 사람의 정보), 나머지는 판이다.
   */
  onOpenAgents?: (pill: MenuOrigin['anchor'] | null) => void;
  agentsOpen?: boolean;
  /**
   * 알약 오른쪽의 ＋(확정 시안 phone-1228 5 B)를 누르면 부른다: 에이전트를 고르는 목록. 받는 것은 알약과 ＋ 한 덩어리의 자리(창 좌표, 재지 못했으면 `null`)다.
   * 없으면 ＋가 서지 않는다. 자리가 모자라면 이름표 → 이름 차례로 줄고 ＋는 남는다.
   */
  onAddAgent?: (head: MenuOrigin['anchor'] | null) => void;
  /** 그 목록이 펴져 있다. */
  addingAgent?: boolean;
  /** 목록이 걷히면 화면을 읽어 주는 기능이 돌아올 자리. */
  addAgentRef?: React.Ref<View>;
  /**
   * 돋보기 원을 누르면 부른다(#5364) — ⋮ 바로 왼쪽에 선다(카카오톡과 같은 자리, owner 11-05). 무엇이 열리는가(머리가 검색 줄로 바뀌고 결과가 이 대화를
   * 덮는다)는 화면의 일이다. 없으면 원을 세우지 않는다: 열 것이 없는 원은 누르면 아무 일도 안 하는 버튼이다(⋮·허들 자리와 같은 규칙).
   */
  onOpenSearch?: () => void;
  /**
   * 주면 머리 줄(뒤로 · 이름 알약 · 원들)의 **자리에** 이 줄이 선다(#5364, 대화 안 검색의 검색 줄). 안전 영역·연결 띠·요약 줄은 그대로 이 머리가 지고
   * (그래서 목록이 비키는 높이가 안 움직인다), 줄만 바뀐다. 줄의 높이는 `CONV.headHeight` 다.
   */
  searchRow?: React.ReactNode;
  huddle?: HuddleSlot;
  /** 스레드 화면의 「따라가기」 원(#4890). 없으면 서지 않는다 — 열 것이 없는 원은 누르면 아무 일도 안 하는 버튼이다. */
  follow?: FollowSlot;
  /**
   * 연결 띠가 말할 것(#5222, 코어 연결 상태 모델의 `presentConnection`). `null` 이면 띠가 없다 — 정상은 문장을 쓰지 않고, 끊긴 첫 1초도
   * 침묵이다(#4949). 문장·마크·행동은 모델이 정하고 이 머리는 그리기만 한다: 「연결 중…」(단추 없음), 끊김의 원인별 문장(오프라인 ·
   * 서버에 닿지 못함 · 실시간만 끊김 · 알 수 없음), 다시 붙은 뒤 2초의 「다시 연결됐어요」. 대화 화면이 연결 상태 공급자에서 읽어 준다.
   * 주지 않으면(`undefined`) 아래 `railStatus` 로 답한다.
   */
  band?: ConnectionPresentation | null;
  /**
   * **공급자가 없는 자리**(격리 하네스·시험·자기 띠를 갖지 않는 스레드 머리)를 위한 소켓 상태 하나. `band` 를 주지 않았을 때만 읽고,
   * 같은 모델을 소켓 상태와 기기 온라인만으로 한 번 돌린 모습을 그린다(`viewWithoutRest`, 웹의 공급자 없는 자리와 같은 규칙):
   * `connected` 는 침묵, 그 밖은 곧바로 「실시간 연결이 끊겼어요」다(기다림 없음 — 틈이 언제 시작했는지 모르는 자리다). 둘 다 없으면 띠가
   * 없다.
   */
  railStatus?: RealtimeStatus;
  /**
   * 끊김 띠를 누르면 부른다(「지금 다시 연결」, #4895) — 화면은 이것을 전송의 `resume` 과 같은 길(`useRealtime().reconnect`)로
   * 잇는다. 모델이 행동을 줄 때만(`band.canReconnect`) 단추가 선다: 「연결 중…」·「오프라인이에요」는 누를 것이 없다. 없으면 띠는
   * 단추가 아니라 문장만 선다(열 것이 없는 단추는 만들지 않는다 — ⋮·허들 자리와 같은 규칙).
   */
  onReconnect?: () => void;
  /**
   * 뜬 띠가 목록 위 가장자리를 가린 높이(pt, 띠 위 여백 포함). 띠가 서면 그 높이, 걷히면 0. 목록의 떠 있는 필이 그
   * 밑에 쌓이도록 화면이 `Timeline.topPillInset` 에 건넨다(#4292).
   */
  onBannerInset?: (inset: number) => void;
  /** 머리 바로 아래의 기존 요약 줄. 연결 띠는 이 줄 아래에 뜬다. */
  children?: React.ReactNode;
  backLabel?: string;
  titleTestID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const formatMessage = useFormatMessage();
  const resolvedBackLabel = backLabel ?? formatMessage('chat.header.back');
  const shown =
    band !== undefined
      ? band
      : railStatus === undefined
        ? null
        : presentConnection(viewWithoutRest(railStatus, true, Date.now()), false);
  // #6027: 대화 머리에서는 오프라인 동안 기존 「오프라인이에요」 알약을 중복으로 세우지 않고,
  // 같은 자리(이름 알약 아래, 흐름 밖 절대 배치)에 좌우로 구르는 한 색 코메토와 「연결 중…」을 보인다.
  const isOfflineBand = shown !== null && shown.tone === CONNECTION_TONE.offline;
  const bannerTitle =
    shown === null
      ? null
      : formatMessage(isOfflineBand ? CONNECTION_KEYS.connecting : shown.title);
  const bannerDetail =
    shown === null || isOfflineBand || shown.detail === null
      ? null
      : formatMessage(shown.detail);
  const reconnectable = shown !== null && shown.canReconnect && onReconnect !== undefined;
  const reconnectLabel = formatMessage(CONNECTION_KEYS.reconnectNow);
  // 띠 안쪽의 곁 표시: 다시 붙는 중이거나 대화 화면 오프라인(#6027)이면 한 색 코메토가 구르고(#8097),
  // 방금 돌아왔으면 확인 표시다. 같은 자리·같은 크기라 마크가 바뀌어도 알약의 높이는 변하지 않는다.
  const bannerBody =
    shown === null ? null : (
      <>
        {shown.mark === CONNECTION_MARK.check ? (
          <View style={styles.bannerMark} testID="connection-check">
            <Image
              accessibilityElementsHidden
              source={CONV_ICONS.check}
              style={[styles.bannerCheck, {tintColor: palette.accentText}]}
            />
          </View>
        ) : (
          <View style={styles.bannerMark}>
            <ComettoMini still={shown.mark === CONNECTION_MARK.still && !isOfflineBand} testID="connection-loader" />
          </View>
        )}
        <Text style={styles.bannerText} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
          {bannerTitle}
        </Text>
      </>
    );
  // 낭독: 단추의 이름은 행동이고, 지금 상태(제목과 그 뒤 설명)는 값으로 따라 읽힌다.
  const bannerSpoken = bannerDetail === null ? bannerTitle : `${bannerTitle}. ${bannerDetail}`;
  const {width: windowWidth, height: windowHeight, fontScale} = useWindowDimensions();
  const [headerHeight, setHeaderHeight] = useState<number | null>(null);
  const onHeaderLayout = useCallback((event: LayoutChangeEvent) => {
    setHeaderHeight(event.nativeEvent.layout.height);
  }, []);

  const onBannerLayout = useCallback(
    (event: LayoutChangeEvent) => onBannerInset?.(event.nativeEvent.layout.height),
    [onBannerInset],
  );
  // 띠가 걷히면 비운다 — 위쪽 필이 사라진 띠 밑 자리에 남지 않게.
  const bannerUp = shown !== null;
  useEffect(() => {
    if (!bannerUp) onBannerInset?.(0);
  }, [bannerUp, onBannerInset]);

  // ---- 가운데 알약 -----------------------------------------------------------
  const isDm = kind === 'dm' && Boolean(peerId);
  const isChannel = kind === 'public' || kind === 'private';
  const hasStatus = peerStatusTone !== null && Boolean(peerStatusLabel);
  // ---- 오른쪽 단추 묶음 · 허들 칩 (#6423) -------------------------------------
  // 차례는 따라가기(스레드) → 허들 → 찾기 → ⋮. 단추가 하나면 원, 둘 이상이면 알약 하나. 허들은 참가하면 묶음에서 빠져나와 칩이 된다.
  // 나갈 때는 칩이 묶음 칸 자리에 다 붙을 때까지(`onExitComplete`) 헤드폰 칸 복귀 · 오른쪽 칸 폭 축소 · 이름 알약 자리 바꿈을 함께 미뤄,
  // 칩과 묶음 헤드폰이 동시에 서거나 칩이 이름 알약을 덮지 않게 한다.
  const joined = huddle?.state === 'joined' ? huddle : null;
  const joinedWidth =
    joined === null ? null : huddleChipWidth({text: chipText(joined), micOff: chipShowsMicOff(joined), fontScale});
  const lastJoinedWidthRef = useRef<number | null>(joinedWidth);
  if (joinedWidth !== null) lastJoinedWidthRef.current = joinedWidth;
  const [chipSlot, setChipSlot] = useState<{wasJoined: boolean; leavingWidth: number | null}>({
    wasJoined: joined !== null,
    leavingWidth: null,
  });
  const hasSearchRow = Boolean(searchRow);
  const isJoined = joined !== null;
  if (hasSearchRow) {
    if (chipSlot.wasJoined !== isJoined || chipSlot.leavingWidth !== null) {
      setChipSlot({wasJoined: isJoined, leavingWidth: null});
    }
  } else if (isJoined) {
    if (!chipSlot.wasJoined || chipSlot.leavingWidth !== null) {
      setChipSlot({wasJoined: true, leavingWidth: null});
    }
  } else if (chipSlot.wasJoined) {
    setChipSlot({wasJoined: false, leavingWidth: lastJoinedWidthRef.current});
  }
  const handleChipExitComplete = useCallback(() => {
    setChipSlot(prev => (prev.wasJoined || prev.leavingWidth === null ? prev : {wasJoined: false, leavingWidth: null}));
  }, []);
  const chipOccupying = isJoined || chipSlot.leavingWidth !== null;
  const hasHuddle = huddle !== undefined || chipOccupying;
  const activeChipWidth = joinedWidth ?? chipSlot.leavingWidth;
  // 허들 값이 없으면 처음부터 Animated.Value · Animated.View · HuddleChipSlot 을 만들지 않는다 —
  // 지금 실제 앱의 허들 없는 대화 화면에서 언마운트 뒤 Animated.View detach 마이크로태스크가 남지 않게 한다.
  const chipProgressRef = useRef<Animated.Value | null>(null);
  if (!hasHuddle) {
    chipProgressRef.current = null;
  } else if (chipProgressRef.current === null) {
    chipProgressRef.current = new Animated.Value(isJoined ? 1 : 0);
  }
  const chipProgress = chipProgressRef.current;
  useEffect(() => {
    if (hasSearchRow && chipProgress !== null) chipProgress.setValue(isJoined ? 1 : 0);
  }, [hasSearchRow, isJoined, chipProgress]);

  const actions: HeaderAction[] = [];
  if (follow) {
    actions.push({
      key: 'follow',
      testID: 'thread-follow',
      iconTestID: 'thread-follow-icon',
      label: follow.label,
      icon: follow.on ? 'bell' : 'bellOff',
      dim: !follow.on,
      busy: follow.busy === true,
      onPress: follow.onPress,
    });
  }
  if (huddle !== undefined && huddle.state !== 'joined' && !chipOccupying) {
    actions.push({
      key: 'huddle',
      testID: 'conversation-huddle',
      label: huddle.label,
      icon: 'headphones',
      value: huddle.state === 'open' ? huddle.value : undefined,
      live: huddle.state === 'open' ? {count: huddle.count} : undefined,
      busy: huddle.state === 'idle' ? huddle.busy : undefined,
      disabled: huddle.state === 'idle' ? huddle.disabled : undefined,
      onPress: huddle.onPress,
    });
  }
  if (onOpenSearch) {
    actions.push({
      key: 'search',
      testID: 'conversation-search',
      label: formatMessage('mobile.convSearch.open'),
      icon: 'search',
      onPress: onOpenSearch,
    });
  }
  if (onOpenMenu) {
    actions.push({
      key: 'menu',
      testID: 'conversation-menu',
      label: formatMessage('chat.header.openMenu'),
      icon: 'kebab',
      onPress: onOpenMenu,
    });
  }
  const endWidth = headerEndWidth({cells: actions.length, chipWidth: activeChipWidth});
  // 보조 글: DM 은 상태 낱말, 채널은 멤버 수. 줄이 모자라면 이름이 이기고 보조 글이 통째로 숨는다(`headerPill.ts`).
  const secondaryText = place !== undefined ? place : agents !== undefined ? null : isDm ? hasStatus ? pillStatusWord(peerStatusLabel) : null : isChannel ? memberCount ?? null : null;
  const tag = agents === undefined ? null : dmAgentTagSize(agents.agents, fontScale);
  const leading = isDm ? CONV.titleFace : CONV.titleGlyph;
  // 펼쳐 둔 동안에는 자리가 바뀌어도 ＋를 거두지 않는다: 목록이 매달린 곳이다.
  const showAdd = onAddAgent !== undefined && (addingAgent || headAddFits({name: title, leading, windowWidth, fontScale, endWidth, tag}));
  const after = showAdd ? HEAD_ADD_ROOM : 0;
  // 이름 알약의 자리: 양쪽 같은 폭으로 들어가면 가운데, 모자라면 뒤로 칸이 뒤로 단추만큼만 남아 왼쪽으로 비킨다(`headerLayout`, 정할 것 28).
  // 다섯 글자의 자리도 없으면 알약의 모양이 바뀐다(`fit`: 좁은 간격 → 얼굴 비킴 → 글자 배율의 끝, #8126).
  const {startWidth, showSecondary, fit, tag: shownTag} = headerLayout({
    name: title,
    secondary: secondaryText,
    leading,
    windowWidth,
    fontScale,
    endWidth,
    tag,
    after,
  });
  // 칩 진입·퇴장 동안 이름 알약이 1프레임에 8pt 튀지 않게 같은 진행값으로 미끄러진다(`huddleTransitionPillShift`).
  const pillShift =
    !chipOccupying || activeChipWidth === null
      ? 0
      : huddleTransitionPillShift({
          name: title,
          secondary: secondaryText,
          leading,
          windowWidth,
          fontScale,
          groupCells: actions.length,
          chipWidth: activeChipWidth,
          hasRestHuddleCell: huddle !== undefined,
          tag,
          after,
        });
  // 알약은 단추 하나라 낭독도 한 문장이다: 이름 · 상태(또는 멤버 수) · 「… 정보 열기」. 점·보조 글은 안쪽에서 숨고 이 이름이 대신 읽는다.
  const infoName = formatMessage( isDm ? 'chat.header.openConversationInfo' : 'chat.header.openChannelInfo',
  );
  const spokenTitle = agents?.spoken ?? title;
  // 멤버 수에는 에이전트도 들어 있다. 이름표가 선 대화의 이름은 사람만 세므로 다른 수를 덧붙이지 않는다.
  const pillLabel = [spokenTitle, isDm ? (hasStatus ? peerStatusLabel : undefined) : agents === undefined ? memberCount : undefined, onOpenAgents ? undefined : infoName]
    .filter(Boolean)
    .join(', ');
  const leadingMark = (
    <>
      {fit.leading === 0 ? null : isDm ? (
        <View style={styles.face} testID="conversation-title-face">
          <Avatar directory={directory} memberId={peerId as string} size={CONV.titleFace} ground="muted" />
          {peerStatusTone !== null ? (
            <FaceStatusDot
              face={CONV.titleFace}
              tone={peerStatusTone}
              kind={memberFor(directory, peerId as string)?.kind === 'agent' ? 'agent' : 'human'}
              testID="conversation-title-status-dot"
            />
          ) : null}
        </View>
      ) : isChannel ? (
        <Image
          accessibilityElementsHidden
          source={kind === 'private' ? HOME_ICONS.lock : HOME_ICONS.hash}
          style={[styles.titleGlyph, {tintColor: palette.text}]}
          testID={`conversation-title-glyph-${kind}`}
        />
      ) : null}
    </>
  );
  const words = (
    <>
      <Text
        accessibilityRole="header"
        accessibilityLabel={
          peerStatusTone !== null && peerStatusLabel ? `${spokenTitle}, ${peerStatusLabel}` : agents !== undefined ? spokenTitle : undefined
        }
        style={[styles.title, place !== undefined && styles.titleWhole]}
        numberOfLines={1}
        ellipsizeMode="tail"
        maxFontSizeMultiplier={Math.min(BAR_CONTROL_MAX_SCALE, fit.nameScale)}
        testID={titleTestID}>
        {title}
      </Text>
      {agents === undefined ? null : <DmAgentTag channelId={agents.channelId} agents={agents.agents} directory={directory} faceOnly={shownTag !== null && shownTag.natural === shownTag.least} style={styles.tag} />}
      {showSecondary || place !== undefined ? (
        <Text
          style={[styles.secondary, place !== undefined && styles.place]}
          numberOfLines={1}
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          testID={place !== undefined ? 'conversation-title-place' : isDm ? 'conversation-title-status' : 'conversation-member-count'}>
          {secondaryText}
        </Text>
      ) : null}
    </>
  );
  const body = (
    <>
      {leadingMark}
      {words}
    </>
  );

  const pillPad = {paddingHorizontal: fit.padX};
  const pillRef = useRef<View>(null);
  const headRef = useRef<View>(null);
  const placeOf = (ref: React.RefObject<View | null>): MenuOrigin['anchor'] | null => {
    // 재기는 바로 답한다 — 답하지 않으면 판은 머리 줄 아래 가운데에 선다.
    let spot: MenuOrigin['anchor'] | null = null;
    ref.current?.measureInWindow?.((x, y, width, height) => {
      if (height > 0) spot = {x, y, width, height};
    });
    return spot;
  };
  const openAgents = () => onOpenAgents?.(placeOf(pillRef));
  const faceOpens = onOpenAgents !== undefined && onOpenInfo !== undefined && isDm && fit.leading > 0;
  const namePill = onOpenAgents ? (
    // 단추 둘이라 알약 자신은 읽히지 않는 상자다(한 단추 안의 단추는 화면 낭독이 닿지 못한다).
    <View ref={pillRef} collapsable={false} style={[styles.pill, styles.split]} testID="conversation-agents-pill">
      <GlassSurface radius={ds2Radius.pill} style={StyleSheet.absoluteFill} testID="conversation-info-glass" />
      {faceOpens ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatMessage('chat.shell.openProfile', {name: title})}
          onPress={onOpenInfo}
          hitSlop={PILL_SLOP}
          style={({pressed}) => [styles.part, {paddingLeft: fit.padX, paddingRight: CONV.headPillGap / 2}, pressed && styles.partPressed]}
          testID="conversation-title-face-button">
          {leadingMark}
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={pillLabel}
        accessibilityState={{expanded: agentsOpen}}
        onPress={openAgents}
        hitSlop={PILL_SLOP}
        style={({pressed}) => [styles.part, styles.namePart, {paddingLeft: faceOpens ? CONV.headPillGap / 2 : fit.padX, paddingRight: fit.padX}, pressed && styles.partPressed]}
        testID="dm-agents-button">
        {faceOpens ? null : leadingMark}
        {words}
      </Pressable>
    </View>
  ) : onOpenInfo ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={pillLabel}
      onPress={onOpenInfo}
      hitSlop={PILL_SLOP}
      style={({pressed}) => [styles.pill, pillPad, pressed && styles.pillPressed]}
      testID="conversation-info-button">
      <GlassSurface radius={ds2Radius.pill} style={StyleSheet.absoluteFill} testID="conversation-info-glass" />
      {body}
    </Pressable>
  ) : (
    <GlassSurface radius={ds2Radius.pill} style={[styles.pill, styles.titleLine, pillPad]} testID="conversation-title-line">
      {body}
    </GlassSurface>
  );
  const centerPill =
    !showAdd ? (
      namePill
    ) : (
      <View ref={headRef} collapsable={false} pointerEvents="box-none" style={styles.withAdd} testID="conversation-name-and-add">
        <View pointerEvents="box-none" style={styles.beforeAdd}>
          {namePill}
        </View>
        <Pressable
          ref={addAgentRef}
          accessibilityRole="button"
          accessibilityLabel={formatMessage('hostedAgents.quickAdd.mentionAddRow')}
          accessibilityState={{expanded: addingAgent}}
          onPress={() => onAddAgent(placeOf(headRef))}
          style={styles.add}
          testID="conversation-add-agent">
          {({pressed}) => (
            <View style={[styles.addFace, pressed && styles.circlePressed]} testID="conversation-add-agent-face">
              <GlassSurface radius={DM_AGENTS.add / 2} style={StyleSheet.absoluteFill} testID="conversation-add-agent-glass" />
              <Image source={CONV_ICONS.plus} style={[styles.addGlyph, {tintColor: addingAgent ? palette.text : palette.icon}]} />
            </View>
          )}
        </Pressable>
      </View>
    );

  return (
    <View testID="conversation-header" pointerEvents="box-none" onLayout={onHeaderLayout} style={[styles.root, {paddingTop: insets.top}]}>
      {/* 정적인 공간 페이드다. 불투명도 애니메이션은 유리 조상에 걸지 않는다. */}
      <View pointerEvents="none" style={[styles.statusFade, statusBand(palette, insets.top, windowHeight)]} testID="conversation-status-fade" />
      {searchRow ?? (
      <View pointerEvents="box-none" style={[styles.row, {gap: fit.gap}]} testID="conversation-header-row">
        <View pointerEvents="box-none" style={[styles.slot, {width: startWidth}]} testID="conversation-header-start">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={resolvedBackLabel}
            onPress={onBack}
            hitSlop={CIRCLE_SLOP}
            style={({pressed}) => [styles.circle, pressed && styles.circlePressed]}
            testID="header-back">
            <GlassSurface radius={CONV.circle / 2} style={StyleSheet.absoluteFill} testID="header-back-glass" />
            <Image
              source={CONV_ICONS.left}
              style={[styles.backGlyph, {tintColor: palette.text}]}
            />
          </Pressable>
        </View>
        {hasHuddle && chipProgress !== null ? (
          <AnimatedHeaderCenter style={styles.center} pillShift={pillShift} progress={chipProgress}>
            {centerPill}
          </AnimatedHeaderCenter>
        ) : (
          <View pointerEvents="box-none" style={styles.center} testID="conversation-header-center">
            {centerPill}
          </View>
        )}
        <View pointerEvents="box-none" style={[styles.slot, styles.slotEnd, {width: endWidth}]} testID="conversation-header-end">
          {hasHuddle ? (
            <HuddleChipSlot
              huddle={joined}
              width={joinedWidth}
              onExitComplete={handleChipExitComplete}
              progress={chipProgress ?? undefined}
            />
          ) : null}
          <HeaderActionGroup actions={actions} />
        </View>
      </View>
      )}
      {children}
      {shown !== null ? (
        // 머리 밑 가장자리에 매달려 목록 위에 뜬다. 문장이 아닌 띠 바깥은 손을 받지 않는다 — 알약 밑의 메시지가
        // 눌려야 한다. 끊김일 때만 알약 **자신**이 단추다(#4895): 층은 `box-none` 이라 손을 받는 것은 알약뿐이다.
        <View
          pointerEvents={reconnectable ? 'box-none' : 'none'}
          onLayout={onBannerLayout}
          style={[styles.bannerLayer, {top: headerHeight ?? insets.top + CONV.headHeight}, headerHeight === null && styles.bannerUnmeasured]}
          testID="connection-banner-layer">
          {reconnectable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={reconnectLabel}
              // 이름은 행동(「지금 다시 연결」)이고, 지금 상태(「연결이 끊겼어요」 …)는 값으로 따라 읽힌다.
              accessibilityValue={{text: bannerSpoken ?? ''}}
              accessibilityLiveRegion="polite"
              onPress={onReconnect}
              hitSlop={BANNER_SLOP}
              style={({pressed}) => [
                styles.banner,
                styles.bannerActionable,
                pressed && styles.bannerPressed,
              ]}
              testID="connection-banner">
              {bannerBody}
              {/* 행동의 이름이 눈에도 보인다(#4982). 예전에는 이름이 낭독 라벨에만 있어서 띠가 단추인 줄 알 수 없었다. 이 캡슐은 그림일 뿐
                  누르는 것은 띠 전체다(눌림 높이도 띠가 진다). */}
              <View style={styles.bannerAction} testID="connection-banner-action">
                <Sentence style={styles.bannerActionText} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
                  {reconnectLabel}
                </Sentence>
              </View>
            </Pressable>
          ) : (
            <View
              accessibilityRole="text"
              accessibilityLiveRegion="polite"
              style={styles.banner}
              testID="connection-banner">
              {bannerBody}
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

/**
 * 허들이 켜진 대화 머리에서만 세우는 가운데 칸 — 허들 값이 없을 때는 `useReduceMotion` · `Animated.View` 를 아예 만들지 않아
 * 언마운트 뒤 RN `Animated.View` 의 detach 마이크로태스크가 남지 않는다(#6423).
 *
 * iOS Fabric 에서 `NativeAnimatedModule.setAnimatedNodeValue` 는 `queueFlushedOperationBlock` 으로 즉시 `updateAnimations` 를
 * 돌려 Fabric 의 레이아웃 트랜잭션(`endWidth` 변경)과 서로 다른 프레임에 들어갈 수 있다(#6448). 기존처럼 `translateX` 를
 * `pillShift × (1 − progress)` 로 두면 첫 참가 직후 `setValue(+8)` 가 새 칸 폭보다 먼저 들어가 이름 알약이 1~2프레임 +8pt 튀고,
 * 퇴장 완료에서도 `setValue(0)` 과 칸 폭 복귀가 어긋날 수 있다.
 *
 * 대신 참가 · 퇴장 중 레이아웃 오프셋(`left: effectiveShift`)으로 시작 자리 보정을 Fabric 트랜잭션에 묶고,
 * 네이티브 변환은 `−effectiveShift × clamp(progress, 0, 1)` 로 0 에서 출발해 0 으로 돌아오게 한다:
 *   · 진입 0ms(`progress = 0`): `endWidth` 증가와 `left: +effectiveShift` 가 같은 Fabric 트랜잭션에서 서로 상쇄되고
 *     네이티브 `translateX` 는 0 을 유지해, 배치와 네이티브 갱신이 어느 순서로 들어가도 이름 알약이 움직임 시작 자리를 넘지 않는다.
 *   · 퇴장 완료(`progress = 0`): 300ms 끝에서 네이티브 `translateX` 는 이미 0 이고 `endWidth` 축소와 `left: 0` 이 같은
 *     트랜잭션에서 상쇄돼, 나간 뒤 +8pt 고정(#6423)과 완료 프레임 어긋남이 모두 생기지 않는다.
 *   · `progress > 0` 인 상태에서 `effectiveShift` 가 바뀌는 경우(긴 이름 · 움직임 줄이기 · 칩 폭 변경)를 위해 `shift` 는
 *     네이티브 `Animated.Value` 하나로 유지하고 값이 바뀔 때만 `setValue` 로 덮는다.
 */
function AnimatedHeaderCenter({
  style,
  pillShift,
  progress,
  children,
}: {
  style: ViewStyle;
  pillShift: number;
  progress: Animated.Value;
  children: React.ReactNode;
}): React.JSX.Element {
  const reduceMotion = useReduceMotion();
  const effectiveShift = reduceMotion ? 0 : pillShift;
  const shiftRef = useRef<Animated.Value | null>(null);
  if (shiftRef.current === null) {
    shiftRef.current = new Animated.Value(effectiveShift, {useNativeDriver: true});
  }
  const shift = shiftRef.current;
  const lastShiftRef = useRef(effectiveShift);
  const motion = useMemo(
    () => ({
      transform: [
        {
          translateX: Animated.multiply(
            shift,
            progress.interpolate({
              inputRange: [0, 1],
              outputRange: [0, -1],
              extrapolate: 'clamp',
            }),
          ),
        },
      ],
    }),
    [shift, progress],
  );
  useLayoutEffect(() => {
    if (lastShiftRef.current === effectiveShift) return;
    lastShiftRef.current = effectiveShift;
    shift.setValue(effectiveShift);
  }, [shift, effectiveShift]);
  return (
    <Animated.View
      pointerEvents="box-none"
      style={[style, {left: effectiveShift}, motion]}
      testID="conversation-header-center">
      {children}
    </Animated.View>
  );
}

/** 원이 누르는 자리(44)보다 작을 때 한 변에 모자란 몫. 칸(`slot`)이 줄 높이를 다 쓰고 옆으로는 머리 여백과 칸 사이가 있어 잘리지 않는다. */
const CIRCLE_SLOP = slopTo(CONV.circle);
/** 알약도 같다 — 위아래만. 가로는 이미 넉넉하다. */
const PILL_SLOP = {top: CIRCLE_SLOP, bottom: CIRCLE_SLOP} as const;

/**
 * 끊김 띠(눌리는 알약)의 가로 여유. RN 의 `hitSlop` 은 **부모 경계를 넘지 못해서**(RN 문서) 아래로는 벌 수 없다 — 층이 알약에서 끝난다.
 * 그래서 예전의 눌림 높이는 약 36(알약 29 + 위 여유 7)에서 멈췄고, 44 에 못 미쳤다(#4982). 이제 세로는 슬롭이 아니라 알약의 상자가 지는
 * `minHeight: TOUCH_TARGET`(`bannerActionable`)이다: 층의 높이가 늘면 `onBannerInset`(`onLayout` 이 잰 값)이 그대로 따라간다.
 * 여기 남은 것은 옆 여유뿐이다(층이 화면 폭이라 넉넉하다).
 */
const BANNER_SLOP = {left: space.md, right: space.md} as const;

/** 연결 띠의 표시가 차지하는 한 변(pt): 12pt 문장 한 줄 옆이다. 코메토(24)는 2pt 씩 물려 서서 알약의 높이를 키우지 않는다. */
const BANNER_MARK_SIZE = 20;

/** 대화 바탕이 위 색에서 바닥색까지 건너오는 폭(창 높이의 몫). `ConversationScreen` · `ThreadPanel` 의 `screen` 과 같은 값이다. */
const GROUND_SPAN = 0.25;

/**
 * 시계와 단추 뒤의 띠 (#8126). 단추의 아래 끝까지는 지나가는 글을 다 덮고, 떠 있는 날짜 알약이 시작하는 자리에서 0이 된다 — 띠는 알약보다 위에 그려지므로 더
 * 내려가면 알약을 가린다. 색은 높이마다 그 자리의 바탕색이다: 한 색으로 칠하면 바탕과 어긋나 끝에 선이 선다.
 */
export function statusBand(color: Palette, top: number, windowHeight: number): Pick<ViewStyle, 'height' | 'experimental_backgroundImage'> {
  const rowEnd = top + CONV.headHeight;
  // 사진 바탕은 한 색이 아니라서 덮으면 사진 위에 판이 선다. 옅은 그늘만 둔다.
  if (color.backdrop === 'image') return {height: rowEnd, experimental_backgroundImage: `linear-gradient(180deg, ${color.canvasTop}, transparent)`};
  const solid = top + (CONV.headHeight + CONV.circle) / 2;
  const end = rowEnd + CONV.dayFloatTop;
  // 유리 알약은 제 아래 끝 바로 밑의 빛까지 머금는다. 앞쪽을 진하게 두어야 밝은 사진이 그 밑에 와도 알약의 작은 글이 4.5를 지킨다.
  const mid = solid + (end - solid) * 0.7;
  const ground = (y: number) => blend(conversationFloor(color), color.canvasTop, Math.min(1, y / (windowHeight * GROUND_SPAN)));
  return {
    height: end,
    experimental_backgroundImage: `linear-gradient(180deg, ${color.canvasTop} 0px, ${ground(solid)} ${solid}px, ${ground(mid)}f2 ${mid}px, ${ground(end)}00 ${end}px)`,
  };
}

/** 이름 알약의 안: 얼굴 · 이름 · 이름표가 한 줄로 서는 틈. */
const inPill = {flexDirection: 'row', alignItems: 'center', gap: CONV.headPillGap} as const;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    statusFade: {position: 'absolute', top: 0, left: 0, right: 0},
    row: headRow,
    circle: {
      width: CONV.circle,
      height: CONV.circle,
      borderRadius: CONV.circle / 2,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationRest,
    },
    circlePressed: {borderColor: color.textFaint},
    backGlyph: {width: CONV.glyph, height: CONV.glyph},
    icon20: {width: CONV_ICON_SIZE.kebab, height: CONV_ICON_SIZE.kebab},
    // 양쪽 칸의 폭은 `headerLayout` 이 정한다(인라인): 이름이 들어가면 같은 폭이라 알약이 정말 가운데에 서고, 모자라면 뒤로 칸이 뒤로 단추만큼만 남아
    // 알약이 왼쪽으로 비킨다. 뒤로의 칸은 왼쪽 정렬, 오른쪽 칸은 칩 · 묶음이 오른쪽 끝에 붙고 칩과 묶음 사이 8(`chipGap`)은 칩이 오른쪽 바깥 여백으로 진다(`HuddleChip`).
    slot: {flexDirection: 'row', alignItems: 'center', gap: CONV.headGap, minHeight: TOUCH_TARGET},
    slotEnd: {justifyContent: 'flex-end', gap: 0},
    center: {flex: 1, minWidth: 0, minHeight: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
    // 동작이 없는 이름은 같은 유리 재료지만 단추 역할·누름을 갖지 않는다.
    titleLine: {
      ...inPill,
      maxWidth: '100%',
      minHeight: CONV.circle,
    },
    // 가운데 알약 — 원(뒤로·⋮)과 같은 유리 재료다. 최소 높이가 원과 같아 머리 줄(62)이 움직이지 않는다.
    pill: {
      ...inPill,
      maxWidth: '100%',
      minHeight: CONV.circle,
      borderRadius: ds2Radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationRest,
    },
    pillPressed: {borderColor: color.textFaint},
    // 얼굴과 이름이 따로 눌리는 알약(#8126). 사이의 틈은 두 단추가 나눠 갖는다.
    split: {gap: 0},
    part: {...inPill, minHeight: CONV.circle},
    namePart: {flexShrink: 1, minWidth: 0},
    partPressed: {opacity: PRESSED_OPACITY},
    // 이름 알약과 ＋ 한 덩어리(#8126). 모자라면 알약이 줄고 ＋는 그대로다. 누르는 자리 44 는 ＋의 상자 자신이고, 그림(34)보다 넓은 만큼 이웃과 겹쳐 선다.
    withAdd: {flexDirection: 'row', alignItems: 'center', maxWidth: '100%'},
    beforeAdd: {flexShrink: 1, minWidth: 0},
    add: {
      width: TOUCH_TARGET,
      height: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      marginLeft: DM_AGENTS.addGap - slopTo(DM_AGENTS.add),
      marginRight: -slopTo(DM_AGENTS.add),
    },
    addFace: {
      width: DM_AGENTS.add,
      height: DM_AGENTS.add,
      borderRadius: DM_AGENTS.add / 2,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationRest,
    },
    addGlyph: {width: DM_AGENTS.addGlyph, height: DM_AGENTS.addGlyph},
    // 이름과의 사이는 줄의 틈(8)이 아니라 6 이다.
    tag: {marginLeft: DM_AGENTS.tagBefore - CONV.headPillGap},
    face: {width: CONV.titleFace, height: CONV.titleFace},
    titleGlyph: {width: CONV.titleGlyph, height: CONV.titleGlyph},
    title: {
      flexShrink: 1,
      fontSize: CONV.titleSize,
      fontWeight: '700',
      letterSpacing: CONV.titleTracking,
      color: color.text,
    },
    // 보조 글은 줄어들지 않는다(`flexShrink: 0`) — 줄어드는 것은 이름이다. 모자라면 규칙(`pillShowsSecondary`)이 통째로 숨긴다.
    secondary: {flexShrink: 0, fontSize: font.meta, color: color.textMuted},
    // 스레드 머리는 거꾸로다: 「스레드」는 짧고 늘 온전하며, 긴 대화 이름이 줄어든다.
    place: {flexShrink: 1},
    titleWhole: {flexShrink: 0},
    // 머리 뿌리: 뒤 형제(목록)보다 위에 그려져야 매달린 띠가 목록 밑으로 숨지 않는다. 뿌리의 크기는 띠가
    // 서든 말든 같다(띠는 아래 `bannerLayer` 가 흐름 밖에서 진다).
    // **이 `zIndex` 는 호출자가 틀로 봉인해야 한다**: RN 새 아키텍처에서 `zIndex` 는 형제의 그리기·누르기 순서를 트리 순서보다 앞세우므로,
    // 머리가 `Screen` 직속이면 뒤에 서는 전면 덮개(스레드 · 고정 목록 · 작업 목록) **위로** 올라온다. `ConversationScreen` 은 머리 · 목록을
    // `collapsable={false}` 틀 하나에 담아 이 `zIndex` 가 틀 안에서만 겨루게 한다(시험이 잠근다).
    root: {zIndex: 1},
    // RN Yoga 호환 모드의 절대 % 위치는 부모의 안쪽 높이를 기준으로 삼아 안전 영역 패딩을 빠뜨린다.
    // onLayout 이 알린 전체 높이(안전 영역·머리·요약 줄)를 pt 로 써서 부모의 아래 끝에 건다.
    bannerLayer: {
      position: 'absolute',
      left: 0,
      right: 0,
      alignItems: 'center',
      // 긴 문장(다른 언어 · 큰 글자)이 화면 가장자리에 닿지 않게 알약의 폭을 한계 안에 둔다.
      paddingHorizontal: space.md,
    },
    // 첫 배치가 알려 오기 전에는 이름 위에 한 프레임도 그리지 않는다. 흐름 밖이라 측정 높이는 같다.
    bannerUnmeasured: {opacity: 0},
    banner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      marginTop: space.sm,
      paddingHorizontal: space.md,
      paddingVertical: space.xs,
      borderRadius: ds2Radius.pill,
      backgroundColor: color.surfaceMuted,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      // 이제 행 위에 뜬다 — 이 알약은 컨트롤이 아니라 상태라 테두리가 아니라 **고도**로 층임을 말한다. 같은 자리의 `FloatingDayPill`·같은
      // 파일의 머리 원형 버튼과 같은 토큰이다: 다크에서도 보이도록 윗면 하이라이트와 짙은 그림자가 이미 따로 정의돼 있다(옛
      // `shadowOpacity` 레시피의 검정 18% 는 어두운 바닥 위에서 3단계밖에 못 누른다).
      boxShadow: color.elevationRest,
    },
    // 눌리는 띠(끊김)의 눌림 — 머리 알약·원과 같은 자리의 같은 토큰이다(`pillPressed`).
    bannerPressed: {borderColor: color.textFaint},
    // 눌리는 띠는 엄지 높이(44)를 상자 자신이 진다. 문장만 서는 띠(연결 중)는 예전 높이 그대로다.
    bannerActionable: {minHeight: TOUCH_TARGET},
    // 행동의 이름 캡슐 — 문장 옆에 서는 은은한 단추 모양(신호색 연한 면 + 신호 글자).
    bannerAction: {
      flexShrink: 1,
      paddingHorizontal: space.md,
      paddingVertical: space.xs,
      borderRadius: ds2Radius.pill,
      backgroundColor: color.accentSurface,
    },
    bannerActionText: {fontSize: font.meta, color: color.accentText, fontWeight: '600'},
    bannerText: {fontSize: font.meta, color: color.text, fontWeight: '600', flexShrink: 1},
    // 확인 표시 자리: 로더와 같은 한 변이라 마크가 바뀌어도 알약의 높이가 변하지 않는다.
    bannerMark: {
      width: BANNER_MARK_SIZE,
      height: BANNER_MARK_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
    },
    bannerCheck: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check},
  });
