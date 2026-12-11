import React from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';

import {PrimaryButton, Sentence} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {ObjetSlot} from '../../design/objet/ObjetSlot';
import {usePalette, useStyles} from '../../design/theme';
import {font, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {OnboardingPhoneScreen, OnboardingTopBar} from './OnboardingControls';
import {
  PHONE_FINISH_MAC_AGENT_DETAIL_KEY,
  PHONE_FINISH_NOTIFY_OFF_KEY,
  PHONE_FINISH_NOTIFY_ON_KEY,
  PHONE_FINISH_START_KEY,
  PHONE_FINISH_TITLE_KEY,
  PHONE_MAC_AGENT_TITLE_KEY,
} from './phoneFlow';

// =============================================================================
// P3 「준비됐어요」 — 폰 온보딩의 끝 장 (ADR-0193 증보 2026-12-10 D27 · D22, 시안 온보딩 프로토타입 12-10 P3, #6785).
//
//   그림 자리(오브제 `flag`, 큰) · 제목 · 알림 한 줄 · 「에이전트 연결은 맥 앱에서」 카드 · 주 단추 「oort 시작하기」
//
// - 알림 한 줄은 부르는 쪽이 넘기는 **시스템에서 읽은 값**(`notificationsAllowed`)으로만 고른다. 허용됐으면 「알림 허용됨」,
//   그 밖(거부 · 정하지 않음 · 창이 뜨지 못함)은 「알림은 프로필 › 알림에서 켜요」다. 예전 「거부 뒤 안내」 장의 말이 이 줄로 합쳐졌다.
// - 폰에서 에이전트를 연결하는 단추 · 로그인 단추는 없다(D27 「안내만」). 이 장의 단추는 「oort 시작하기」 하나다.
// - 그림은 이름으로 부른다(D22). 그 이름의 그림이 아직 없으면 같은 크기의 빈 자리다(`ObjetSlot`).
// - 주 단추는 스크롤 밖 바닥에 붙는다(`pinBottom`): 가장 작은 폰 · 가장 큰 글자에서도 첫 화면에 보인다.
// - 진행 점은 없다: 끝 장이고, 경로마다의 점 줄(`phoneFlow.ts` `ROUTE_SCREENS`)은 알림 장에서 끝난다.
// =============================================================================

export function PhoneFinish({
  notificationsAllowed,
  onStart,
}: {
  /** 시스템에서 읽은 알림 권한이 허용인가(`PushProvider` 게이트가 `granted`). */
  notificationsAllowed: boolean;
  onStart: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const notifyLine = formatMessage(
    notificationsAllowed ? PHONE_FINISH_NOTIFY_ON_KEY : PHONE_FINISH_NOTIFY_OFF_KEY,
  );
  return (
    <OnboardingPhoneScreen
      testID="phone-finish"
      top={<OnboardingTopBar dots={null} />}
      mainStyle={styles.main}
      pinBottom
      bottom={
        <PrimaryButton
          label={formatMessage(PHONE_FINISH_START_KEY)}
          onPress={onStart}
          testID="phone-finish-start"
        />
      }
    >
      <View style={styles.hero}>
        <ObjetSlot name="flag" size="large" />
      </View>
      <Text style={styles.title} accessibilityRole="header" testID="phone-finish-title">
        {formatMessage(PHONE_FINISH_TITLE_KEY)}
      </Text>
      <View
        style={[styles.chip, notificationsAllowed && styles.chipOn]}
        accessible
        accessibilityRole="text"
        accessibilityLabel={notifyLine}
        testID={notificationsAllowed ? 'phone-finish-notify-on' : 'phone-finish-notify-off'}
      >
        {notificationsAllowed ? (
          <Image
            source={CONV_ICONS.check}
            style={[styles.check, {tintColor: palette.ok}]}
            accessibilityIgnoresInvertColors
          />
        ) : null}
        <Sentence style={styles.chipText}>{notifyLine}</Sentence>
      </View>
      <MacAgentNote
        detail={formatMessage(PHONE_FINISH_MAC_AGENT_DETAIL_KEY)}
        testID="phone-finish-mac-agent"
      />
    </OnboardingPhoneScreen>
  );
}

/**
 * 「에이전트 연결은 맥 앱에서」 카드의 몸 — P3과 P4(첫 화면)가 같은 제목 키를 쓴다. 설명 한 줄만 장마다 다르다
 * (P3 「맥 앱에서 연결하면 폰에서도 부를 수 있어요」 · P4 「맥 앱에서 연결하면 여기에 나타나요」). 단추는 없다 — 안내만.
 */
export function MacAgentNote({
  detail,
  trailing,
  testID,
}: {
  detail: string;
  /** P4의 닫기 단추 자리. P3에는 없다. */
  trailing?: React.ReactNode;
  testID: string;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const title = formatMessage(PHONE_MAC_AGENT_TITLE_KEY);
  return (
    <View style={styles.note} testID={testID}>
      <ObjetSlot name="laptop" size="medium" />
      <View
        style={styles.noteText}
        accessible
        accessibilityLabel={`${title}. ${detail}`}
      >
        <Sentence style={styles.noteTitle} testID={`${testID}-title`}>
          {title}
        </Sentence>
        <Sentence style={styles.noteDetail} testID={`${testID}-detail`}>
          {detail}
        </Sentence>
      </View>
      {trailing}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 간격은 뼈대의 기본(`PHONE_OB.mainGap`)을 그대로 쓴다.
    main: {alignItems: 'center'},
    hero: {alignItems: 'center'},
    title: {
      color: color.text,
      fontSize: font.title,
      fontWeight: '700',
      textAlign: 'center',
    },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.xs,
      paddingHorizontal: space.md,
      paddingVertical: space.xs,
      borderRadius: radius.pill,
      backgroundColor: color.surfaceMuted,
      maxWidth: '100%',
    },
    chipOn: {backgroundColor: color.surface},
    check: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check},
    chipText: {flexShrink: 1, color: color.textMuted, fontSize: font.label},
    note: {
      alignSelf: 'stretch',
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.md,
      padding: space.lg,
      borderRadius: radius.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      backgroundColor: color.surface,
    },
    noteText: {flex: 1, gap: space.xs},
    noteTitle: {color: color.text, fontSize: font.body, fontWeight: '600'},
    noteDetail: {color: color.textMuted, fontSize: font.label},
  });
