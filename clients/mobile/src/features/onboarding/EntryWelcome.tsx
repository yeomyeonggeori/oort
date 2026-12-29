import React, {useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, StyleSheet, View} from 'react-native';

import {OutlineButton, Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, homeLook, radius, space, type Palette} from '../../design/tokens';
import {EntryScene} from './EntryScene';
import {ENTRY_ACTIONS} from './entrySceneLayout';
import {OnboardingPhoneScreen} from './OnboardingControls';

// =============================================================================
// 폰 첫 화면 한 장 (#8126, owner 확정 시안 「하늘 가득」 2026-12-25): 화면 전체의 장면 위에 언어와 단추만 선다.
//
// - 평소에는 문장이 없다. 화면의 이름은 읽는 말로만 남고, 그 자리는 글자와 코메토가 선 가운데다.
// - 알릴 것이 있으면(카메라를 못 쓸 때 · QR로 연결하지 못했을 때 · 다른 서버의 것일 때 · 인터넷이 없을 때) 단추 위에 카드 한 장이 선다. 하늘 위의 글이 아니라
//   카드의 글이라 어느 하늘에서나 읽히고, 카드가 크면 글자와 코메토가 비켜선다(`entrySceneLayout.ts`).
// =============================================================================

export interface EntryNotice {
  line: string;
  /** 없으면 한 줄로 끝난다. */
  detail?: string;
  retry?: {label: string; onPress: () => void};
  testID: string;
}

export function EntryWelcome({
  name,
  notice,
  top,
  bottom,
  paused,
  hold,
  children,
}: {
  /** 화면의 이름. 보이지 않고 읽히기만 한다. */
  name: string;
  notice: EntryNotice | null;
  top: React.ReactNode;
  bottom: React.ReactNode;
  /** 다른 화면이 덮고 있다. */
  paused: boolean;
  /** 링크가 곧 다음 걸음을 열 수 있다. */
  hold: boolean;
  children?: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const [actions, setActions] = useState<number>(ENTRY_ACTIONS);
  const [card, setCard] = useState(0);

  // iOS에는 live region이 없다: 서 있는 화면에서 말이 바뀌면 바뀐 말을 한 번 알린다.
  const spoken = notice ? [notice.line, notice.detail].filter(Boolean).join(' ') : name;
  const said = useRef(spoken);
  useEffect(() => {
    if (said.current === spoken) return;
    said.current = spoken;
    AccessibilityInfo.announceForAccessibility(spoken);
  }, [spoken]);

  return (
    <OnboardingPhoneScreen
      testID="connect-welcome"
      mainStyle={styles.main}
      top={top}
      pinBottom
      onPinnedHeight={setActions}
      decoration={<EntryScene expression={notice ? 'flustered' : 'idle'} actions={actions} notice={notice ? card : 0} paused={paused} hold={hold} />}
      bottom={bottom}>
      {children}
      {notice ? (
        <View onLayout={({nativeEvent: {layout}}) => setCard(layout.height)} style={styles.card} testID={notice.testID}>
          <View accessible accessibilityRole="header" accessibilityLabel={spoken} style={styles.words}>
            <Sentence style={styles.line}>{notice.line}</Sentence>
            {notice.detail === undefined ? null : <Sentence style={styles.detail}>{notice.detail}</Sentence>}
          </View>
          {notice.retry ? (
            <View style={styles.retry}>
              <OutlineButton label={notice.retry.label} size="small" onPress={notice.retry.onPress} testID={`${notice.testID}-retry`} />
            </View>
          ) : null}
        </View>
      ) : (
        <View accessible accessibilityRole="header" accessibilityLabel={name} style={styles.name} testID="welcome-name" />
      )}
    </OnboardingPhoneScreen>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    main: {justifyContent: 'flex-end'},
    name: {flex: 1},
    card: {
      gap: space.md,
      paddingVertical: space.md,
      paddingHorizontal: space.lg,
      borderRadius: radius.card,
      backgroundColor: homeLook(color).lift,
      boxShadow: color.elevationRest,
    },
    words: {gap: space.xs},
    line: {fontSize: font.body, fontWeight: '600', color: color.text},
    detail: {fontSize: font.label, color: color.textMuted},
    retry: {alignItems: 'flex-start'},
  });
