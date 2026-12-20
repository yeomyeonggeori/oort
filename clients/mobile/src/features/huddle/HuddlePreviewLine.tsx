import React from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';
import {HEAD_MAX_SCALE} from '../../design/atoms';
import {usePalette, useStyles} from '../../design/theme';
import {font, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {previewNamesRef, type ChannelHuddleSummary} from './callModel';
import {HUDDLE_ICONS} from './huddleIcons';

/**
 * 홈 목록 한 줄의 미리보기 자리가 허들 중일 때 말하는 것(#2768, 시안 19 U2 「폰 홈 목록」): 초록 헤드폰 + 「통화 중 · 박도윤, 한서연 외 1명」.
 * 사이드바 값(`active_huddle`: 인원 + 얼굴 최대 셋, D-H6)을 그대로 쓰고, 이름은 호출자가 멤버 명부로 풀어 넘긴다. 값이 없으면(옛 서버 · 허들 없음)
 * 호출자가 이 부품을 세우지 않는다 — 기존 미리보기 줄이 그대로다.
 */
export function HuddlePreviewLine({summary}: {summary: ChannelHuddleSummary}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const ref = previewNamesRef(summary);
  const names = formatMessage(ref.key, ref.values as never);
  return (
    <View style={styles.row} testID="huddle-preview-line">
      <Image
        accessibilityElementsHidden
        source={HUDDLE_ICONS.headphones18}
        style={[styles.glyph, {tintColor: palette.ok}]}
      />
      <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={styles.text}>
        {formatMessage('mobile.huddlePreview.live', {names})}
      </Text>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {flexDirection: 'row', alignItems: 'center', gap: space.xs + 2},
    glyph: {width: font.meta, height: font.meta},
    text: {flex: 1, fontSize: font.meta, color: color.ok},
  });
