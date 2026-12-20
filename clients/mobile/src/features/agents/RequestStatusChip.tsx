import {requestWord} from '@momo/core/features/agents/runPhase';
import {triggerChipFaces, type TriggerChip} from '@momo/core/features/agents/triggerChip';
import {
  REQUEST_BUNDLE_FACE,
  type RequestBundleState,
} from '@momo/core/features/timeline/requestBundle';
import React, {useContext, useRef} from 'react';
import {
  Image,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ImageSourcePropType,
} from 'react-native';
import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {CONV_ICONS} from '../../design/icons';
import {font, line, slopTo, space, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {SideMetaRoom} from '../conversation/BubbleSideMeta';

// Lucide(ISC), 셸과 같은 24 viewBox·1.8 선의 1/2/3배 래스터예요.
export const ICONS: Record<string, ImageSourcePropType> = {
  CircleDot: require('../../design/icons/request-loop/circle-dot.png'),
  ShieldQuestion: require('../../design/icons/request-loop/shield-question.png'),
  Ban: require('../../design/icons/request-loop/ban.png'),
  Octagon: require('../../design/icons/request-loop/octagon.png'),
  CircleX: require('../../design/icons/request-loop/circle-x.png'),
  Check: CONV_ICONS.check,
  Clock: CONV_ICONS.clock,
};

/** 낱말의 어림 폭(글자 크기의 배수). 칸 안 칩이 낱말을 세울지 아이콘만 남길지 가를 때만 쓴다. */
function wordEms(word: string): number {
  let ems = 0;
  for (const ch of word) ems += ch === ' ' ? 0.3 : ch.charCodeAt(0) < 0x80 ? 0.6 : 1;
  return ems;
}

export function RequestStateFace({
  state,
}: {
  state: RequestBundleState;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const face = REQUEST_BUNDLE_FACE[state];
  return (
    <View style={styles.face} testID={`request-state-${state}`}>
      <Image
        source={ICONS[face.icon]}
        style={[styles.icon, styles[face.tone]]}
        accessible={false}
      />
      <Text style={styles.word}>{requestWord(state, formatMessage)}</Text>
    </View>
  );
}

export function RequestStatusChip({
  chip,
  sentence,
  onOpen,
  reserve = true,
  inSlot = false,
  testID = 'request-status-chip',
}: {
  chip: TriggerChip;
  sentence?: string;
  onOpen?: (source: React.RefObject<View | null>) => void;
  /**
   * 폭을 가장 긴 낱말에 맞춰 **미리 잡는가**. 머리 줄의 칩은 이름·시각 곁에 서므로 예약하고(기본), 줄의 맨 끝에 서는 칩(스레드 요약 줄의
   * 「작업 중」)은 서고 져도 이웃 글자가 움직이지 않으므로 예약하지 않는다(웹 `reserve={false}`). 높이는 어느 쪽이든 고정이다.
   */
  reserve?: boolean;
  /**
   * 내 글의 말풍선 옆 칸(`BubbleSideMeta`)에 서는가(#6187, owner 2026-12-03 결정 2). 칸은 좁아서 **칸 전용 짧은 낱말**을 입고, 그래도 칸의 폭
   * (`SideMetaRoom`)에 안 들어가면(좁은 폰 · 큰 글자 · 긴 번역) **아이콘만** 남긴다. 어느 경우에도 칩은 칸 밖(화면 여백 16 바깥)으로 나가지
   * 않는다. 낭독 라벨은 긴 문장 그대로다.
   */
  inSlot?: boolean;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const chipLongestWord = Math.max(...triggerChipFaces(formatMessage).map(face => face.word.length));
  const room = useContext(SideMetaRoom);
  const {fontScale} = useWindowDimensions();
  const source = useRef<View | null>(null);
  const scale = Math.min(fontScale, BAR_CONTROL_MAX_SCALE);
  const height = line.meta * scale;
  const style = [
    styles.chip,
    {
      height,
      // 칩의 폭은 **어떤 낱말이 서 있든** 코어가 말하는 가장 긴 낱말(`triggerChipFaces`)의 폭이다 — 낱말이 바뀌어도(받음 → 가져감 →
      // 작업 중) 머리 줄의 이름·시각 자리가 움직이지 않는다. 낱말이 번역으로 길어져도 코어 목록이 따라간다. 성공으로 끝나면
      // 이 칩 자체가 서지 않는다(#5382, 코어 `triggerChip` → null).
      ...(reserve ? {width: font.meta * scale * chipLongestWord + line.meta + space.sm} : {}),
    },
    // 칸 안의 칩은 칸보다 넓어지지 않는다 — 셈이 빗나가도 낱말이 줄지 아이콘이 칸 밖으로 밀리지 않는다.
    inSlot ? styles.chipInSlot : null,
  ];
  const icon =
    chip.mark === 'ban'
      ? 'Ban'
      : chip.mark === 'clock'
      ? 'Clock'
      : chip.mark === 'cross'
      ? 'CircleX'
      : chip.kind === 'approval'
      ? 'ShieldQuestion'
      : 'CircleDot';
  // 칸 전용 짧은 낱말: 긴 낱말만 사전의 짧은 낱말로 바꾼다(나머지는 이미 한두 낱말이라 그대로).
  const word = inSlot && chip.kind === 'uncollected' ? formatMessage('chat.row.chipShortUncollected') : chip.word;
  // 칸의 폭에 낱말이 안 들어가면 아이콘만. 글자 폭은 어림이다(한글 ≈ 글자 크기, 로마자 · 숫자 ≈ 0.6, 띄어쓰기 ≈ 0.3) — 빗나가도 칩은 칸 밖으로
  // 나가지 않는다(아래 `chipInSlot`).
  const iconOnly =
    inSlot === true && room !== undefined && room < line.meta + space.xs + font.meta * scale * wordEms(word);
  const content = (
    <>
      <Image
        source={ICONS[icon]}
        style={[styles.icon, styles[chip.tone]]}
        accessible={false}
      />
      {iconOnly ? null : (
        <Text
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          numberOfLines={1}
          style={[styles.word, inSlot && styles.wordInSlot]}
          testID={inSlot ? `${testID}-word` : undefined}
        >
          {word}
        </Text>
      )}
    </>
  );
  const label = `${chip.label}${sentence ? `: ${sentence}` : ''}`;
  return onOpen ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      ref={source}
      onPress={() => onOpen(source)}
      hitSlop={{top: slopTo(height), bottom: slopTo(height)}}
      style={style}
      testID={testID}
    >
      {content}
    </Pressable>
  ) : (
    <View
      accessible
      accessibilityLabel={label}
      style={style}
      testID={testID}
    >
      {content}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    face: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    chip: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    chipInSlot: {maxWidth: '100%'},
    icon: {width: line.meta, height: line.meta, resizeMode: 'contain', flexShrink: 0},
    word: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    wordInSlot: {flexShrink: 1},
    working: {tintColor: color.warn},
    muted: {tintColor: color.textMuted},
    warn: {tintColor: color.warn},
    ok: {tintColor: color.ok},
    danger: {tintColor: color.danger},
  });
