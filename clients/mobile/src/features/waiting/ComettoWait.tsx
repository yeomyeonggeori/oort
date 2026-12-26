import {WAIT_SIZE} from '@momo/core/features/waiting/roller';
import React, {useEffect} from 'react';
import {AccessibilityInfo, StyleSheet, View} from 'react-native';

import {Sentence} from '../../design/atoms';
import {ComettoLoader, type ComettoLoaderProps} from '../../design/brand/ComettoLoader';
import {useStyles, usePalette} from '../../design/theme';
import {font, line, space, type Palette} from '../../design/tokens';

// =============================================================================
// 본문 가운데의 기다림: 별을 굴리는 코메토(156)와 그 아래의 말 한 줄 (#8097, 확정 시안 logo-motion B). 켜기와 대화 열기가 쓴다.
//
// 말은 느리거나 끊겼을 때만 있고, 그림의 자리를 밀지 않는다. 물러날 때는 말이 먼저 걷힌다 — 그 자리에 이미 내용이 섰다.
// 화면을 읽어 주는 기능에는 말이 설 때 한 번 알린다(iOS 에는 live region 이 없다).
// =============================================================================

export interface WaitWords {
  readonly title: string;
  readonly detail?: string;
}

export function ComettoWait({words, children, ...loader}: Omit<ComettoLoaderProps, 'size' | 'ink'> & {
  words: WaitWords | null;
  /** 말 아래의 단추. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const palette = usePalette();
  const styles = useStyles(buildStyles);
  const shown = loader.act === 'leave' ? null : words;
  const spoken = shown === null ? null : [shown.title, shown.detail].filter(Boolean).join('. ');
  useEffect(() => {
    if (spoken !== null) AccessibilityInfo.announceForAccessibility(spoken);
  }, [spoken]);
  return (
    <View pointerEvents="box-none" style={styles.box}>
      <ComettoLoader {...loader} ink={palette.textMuted} />
      {shown === null ? null : (
        <View pointerEvents="box-none" style={styles.words}>
          <Sentence style={styles.title}>{shown.title}</Sentence>
          {shown.detail === undefined ? null : <Sentence style={styles.detail}>{shown.detail}</Sentence>}
          {children}
        </View>
      )}
    </View>
  );
}

/** 말이 접히는 폭. */
const WORDS_WIDE = 270;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    box: {width: WAIT_SIZE.hero, height: WAIT_SIZE.hero},
    words: {
      position: 'absolute',
      top: WAIT_SIZE.hero + space.xl - space.xs,
      left: (WAIT_SIZE.hero - WORDS_WIDE) / 2,
      width: WORDS_WIDE,
      alignItems: 'center',
    },
    title: {fontSize: font.body, lineHeight: line.body, fontWeight: '600', textAlign: 'center', color: color.text},
    detail: {marginTop: space.xs, fontSize: font.label, lineHeight: line.label, textAlign: 'center', color: color.textMuted},
  });
