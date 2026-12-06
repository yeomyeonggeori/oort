import React from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';
import {HEAD_MAX_SCALE} from '../../design/atoms';
import {HuddleCapsule, HuddleRoundButton, PressSurface} from '../../design/huddleParts';
import {usePalette, useStyles} from '../../design/theme';
import {
  ds2Radius,
  font,
  line,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useNow} from '../../lib/useNow';
import {bandKind, formatElapsed, participantCount, type BandKind, type CallView} from './callModel';
import {HUDDLE_ICONS, huddleIconSize} from './huddleIcons';

// =============================================================================
// 통화 띠 — 통화가 열린 대화가 아닌 곳(다른 대화 · 홈)의 머리 바로 아래 (#2768, 시안 19 U4 ① · U8).
//
// 시안 `.pstrip`: 좌우 12, 높이 50, 반경 25(알약), 면 `surface` + 선 + 뜬 그림자. 앞의 34 원 안에 헤드폰(초록 = 통화 중, 노랑 =
// 다시 연결 · 끊김, 회색 = 연결 중), 가운데 채널 이름 + 한 줄 상태, 오른쪽에 **마이크 · 나가기**를 띠에서 바로. 상태마다 오른쪽이 다르다:
//   연결 중 → 「취소」 · 다시 연결하는 중 → 마이크 · 나가기(누르는 데 방해되지 않게 그대로) · 끊김 → 「다시 참가」
//   듣기만 → 「마이크 허용」(시스템 설정을 연다) · 나가기 · 혼자 있어요 → 마이크 · 나가기(끝은 내가 나갈 때)
// 띠 전체를 누르면 통화 화면이 올라온다(연결 중 · 끊김은 통화 화면이 비어 있으니 띠가 누르는 곳이 아니다).
// 어디에 서는가(대화 안에서는 서지 않는다)는 `bandShownFor`, 위치는 호스트(`HuddleBandHost`)가 정한다.
// =============================================================================

/** 띠 높이(시안 50)와 앞 원(34)·단추(34). 눌리는 자리는 `hitSlop`으로 44를 채운다. */
export const BAND = {height: 50, circle: 34, button: 34} as const;

export function HuddleBand({
  call,
  title,
  onOpen,
  onToggleMute,
  onLeave,
  onCancel,
  onRejoin,
  onAllowMicrophone,
}: {
  call: CallView;
  /** 채널 이름(「# 디자인」). 호출자가 채널 목록에서 푼다. */
  title: string;
  onOpen: () => void;
  onToggleMute: () => void;
  onLeave: () => void;
  onCancel: () => void;
  onRejoin: () => void;
  /** 「마이크 허용」 — 시스템 설정을 연다. */
  onAllowMicrophone: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const now = useNow(1_000);
  const kind = bandKind(call);
  const startedAtMs = call.huddle?.startedAtMs ?? now;
  const elapsed = formatElapsed(startedAtMs, now);
  const count = participantCount(call);

  const stateWord =
    kind === 'connecting'
      ? formatMessage('huddles.bar.connecting')
      : kind === 'reconnecting'
        ? formatMessage('huddles.bar.reconnecting')
        : kind === 'listenOnly'
          ? formatMessage('huddles.bar.listenOnly')
          : '';
  const sub =
    kind === 'connecting'
      ? formatMessage('mobile.huddleBand.connectingHint')
      : kind === 'lost'
        ? formatMessage('mobile.huddleBand.lost')
        : kind === 'alone'
          ? formatMessage('mobile.huddleBand.alone', {elapsed})
          : kind === 'joined'
            ? formatMessage('mobile.huddleBand.meta', {elapsed, count})
            : formatMessage('huddles.bar.meta', {elapsed, state: stateWord});
  const warm = kind === 'reconnecting' || kind === 'lost';
  const pending = kind === 'connecting';
  const openable = kind !== 'connecting' && kind !== 'lost';
  const spoken = `${title}. ${sub}`;

  const body = (
    <>
      <View
        style={[styles.circle, warm ? styles.circleWarm : pending ? styles.circlePending : styles.circleLive]}
        importantForAccessibility="no">
        <Image
          source={HUDDLE_ICONS.headphones18}
          style={[
            styles.circleGlyph,
            {tintColor: warm ? palette.warn : pending ? palette.textMuted : palette.ok},
          ]}
        />
      </View>
      <View style={styles.text}>
        <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={styles.title}>
          {title}
        </Text>
        <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={styles.sub}>
          {sub}
        </Text>
      </View>
    </>
  );

  return (
    <View
      accessibilityLabel={spoken}
      accessibilityLiveRegion="polite"
      style={styles.band}
      testID="huddle-band">
      {openable ? (
        <PressSurface
          accessibilityRole="button"
          accessibilityLabel={spoken}
          accessibilityHint={formatMessage('mobile.huddleBand.openCall')}
          onPress={onOpen}
          style={styles.open}
          testID="huddle-band-open">
          {body}
        </PressSurface>
      ) : (
        <View style={styles.open}>{body}</View>
      )}
      <BandActions
        kind={kind}
        muted={call.muted}
        onToggleMute={onToggleMute}
        onLeave={onLeave}
        onCancel={onCancel}
        onRejoin={onRejoin}
        onAllowMicrophone={onAllowMicrophone}
      />
    </View>
  );
}

function BandActions({
  kind,
  muted,
  onToggleMute,
  onLeave,
  onCancel,
  onRejoin,
  onAllowMicrophone,
}: {
  kind: BandKind;
  muted: boolean;
  onToggleMute: () => void;
  onLeave: () => void;
  onCancel: () => void;
  onRejoin: () => void;
  onAllowMicrophone: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  if (kind === 'connecting') {
    return (
      <HuddleCapsule
        label={formatMessage('mobile.huddleBand.cancel')}
        onPress={onCancel}
        testID="huddle-band-cancel"
      />
    );
  }
  if (kind === 'lost') {
    return (
      <HuddleCapsule
        label={formatMessage('mobile.huddleBand.rejoin')}
        onPress={onRejoin}
        testID="huddle-band-rejoin"
      />
    );
  }
  const micLabel = formatMessage(muted ? 'huddles.control.microphoneOn' : 'huddles.control.microphoneOff');
  return (
    <View style={styles.actions}>
      {kind === 'listenOnly' ? (
        <HuddleCapsule
          label={formatMessage('huddles.bar.allowMicrophone')}
          onPress={onAllowMicrophone}
          testID="huddle-band-allow-microphone"
        />
      ) : (
        <HuddleRoundButton
          source={muted ? HUDDLE_ICONS.micOff20 : HUDDLE_ICONS.mic20}
          glyph={huddleIconSize('mic20')}
          size={BAND.button}
          tone={muted ? 'danger' : 'plain'}
          tint={muted ? palette.dangerText : palette.text}
          label={micLabel}
          selected={muted}
          hitSlop={TOUCH_TARGET - BAND.button}
          onPress={onToggleMute}
          testID="huddle-band-mic"
        />
      )}
      <HuddleRoundButton
        source={HUDDLE_ICONS.phoneOff20}
        glyph={huddleIconSize('phoneOff20')}
        size={BAND.button}
        tone="danger"
        tint={palette.dangerText}
        label={formatMessage('huddles.control.leave')}
        hitSlop={TOUCH_TARGET - BAND.button}
        onPress={onLeave}
        testID="huddle-band-leave"
      />
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    band: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: BAND.height,
      paddingVertical: space.xs + 2,
      paddingLeft: space.sm,
      paddingRight: space.xs + 2,
      borderRadius: ds2Radius.pill,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationFloat,
    },
    open: {flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: space.sm},
    circle: {
      width: BAND.circle,
      height: BAND.circle,
      borderRadius: ds2Radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    circleLive: {backgroundColor: color.okSurface},
    circleWarm: {backgroundColor: color.warnSurface},
    circlePending: {backgroundColor: color.surfaceMuted},
    circleGlyph: {width: huddleIconSize('headphones18'), height: huddleIconSize('headphones18')},
    text: {flex: 1, minWidth: 0},
    title: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text},
    sub: {fontSize: font.meta, lineHeight: 15, color: color.textMuted, fontVariant: ['tabular-nums']},
    actions: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
  });

