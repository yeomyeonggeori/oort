import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React, {useState} from 'react';
import {AccessibilityInfo, Image, Linking, StyleSheet, Text, useWindowDimensions, View, type ImageSourcePropType} from 'react-native';

import {BAR_CONTROL_MAX_SCALE, PrimaryButton, Sentence} from '../../design/atoms';
import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {BUTTON, font, homeLook, line, radius, SAFE_GUTTER, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {APP_STORE_URL, TESTFLIGHT_URL, type AppUpdateOffer} from './feed';

// =============================================================================
// 새 버전 배너 + 업데이트 시트 (#3905).
//
// 업데이트가 있을 때 홈 목록 맨 위와 프로필 시트의 「내 상태」 위 두 자리에 상시 노출한다.
//
// 같은 배너가 두 자리에 선다(홈 목록 맨 위, 프로필 시트의 「내 상태」 위). 닫기·나중에는
// 없다: 새 판이 있는 동안은 서 있고, 최신이 되면 피드가 더 새 판을 말하지 않아 저절로
// 사라진다. 누르면 시트가 어디로 가야 하는지 말한다. 이 앱은 스스로 설치할 수 없다
// (TestFlight·App Store가 설치한다).
//
// 모양은 확정 시안 phone-update-sheet A(owner 2026-12-24): 배너는 앱 아이콘 · 판 이름 · 먹색 단추 한 줄이고, 시트는 할 일 하나(이동처 열기)가 폭 가득한 단추로
// 선다. 빌드 번호는 말하지 않는다 — 사람이 고를 것이 아니다.
// =============================================================================

const APP_ICON = require('../../design/brand/app-icon-notify.png') as ImageSourcePropType;
/** 시안 A: 시트의 아이콘 한 변, 시트 위 끝에서 아이콘까지는 머리의 X 와 겹쳐 선다. */
const HERO_ICON = 80;
/** 실패 문장이 「… 홈 화면에서 / TestFlight 앱을 …」으로 나뉘는 폭(시안). 글자와 함께 넓어진다. */
const FAILURE_WIDTH = 250;

/** 시트가 가리키는 이동처. TestFlight 판이면 TestFlight 앱, 아니면 스토어. */
export function updateDestination(offer: AppUpdateOffer): {url: string; action: PlainMessageKey; body: PlainMessageKey; failure: PlainMessageKey} {
  return offer.testflight
    ? {url: TESTFLIGHT_URL, action: 'mobile.update.testflightOpen', body: 'mobile.update.testflightBody', failure: 'mobile.update.testflightFailed'}
    : {url: APP_STORE_URL, action: 'mobile.update.storeOpen', body: 'mobile.update.storeBody', failure: 'mobile.update.storeFailed'};
}

export function AppUpdateBanner({
  offer,
  onPress,
  testID,
  flush = false,
}: {
  offer: AppUpdateOffer;
  onPress: () => void;
  testID: string;
  /** 호스트(홈 목록)가 이미 가로 여백을 줄 때: 배너가 한 번 더 들이지 않는다. */
  flush?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {version} = offer;
  return (
    <View accessible={false} style={[styles.banner, flush && styles.bannerFlush]} testID={testID}>
      <Image source={APP_ICON} style={styles.icon} accessible={false} />
      <Text style={styles.title} numberOfLines={2} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
        {formatMessage('mobile.update.version', {version})}
      </Text>
      <PrimaryButton
        size="small"
        label={formatMessage('mobile.update.action')}
        accessibilityLabel={formatMessage('mobile.update.actionLabel', {version})}
        onPress={onPress}
        testID={`${testID}-action`}
      />
    </View>
  );
}

export function AppUpdateSheet({
  offer,
  onClose,
}: {
  offer: AppUpdateOffer;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const [failed, setFailed] = useState(false);
  const destination = updateDestination(offer);
  const open = () => {
    setFailed(false);
    Linking.openURL(destination.url).catch(() => {
      setFailed(true);
      AccessibilityInfo.announceForAccessibility(formatMessage(destination.failure));
    });
  };
  // 공용 시트(#4458): 머리의 오른쪽 원형 X · 스크림 · 끌어내리기 · VoiceOver escape 가 모두 같은 슬라이드를 지난다. 단추는 시트를 닫지 않는다:
  // 다른 앱으로 넘어갔다 돌아오면 안내가 그대로 남아 있어야 하고, 열지 못하면 이유가 이 시트 안에서 말해진다.
  return (
    <PageSheet
      height="fit"
      onClose={onClose}
      accessibilityLabel={formatMessage('mobile.update.sheet')}
      scrimLabel={formatMessage('mobile.update.close')}
      scrimTestID="app-update-sheet-backdrop"
      testID="app-update-sheet">
      <SheetScroll contentContainerStyle={styles.body}>
        <Image source={APP_ICON} style={styles.hero} accessible={false} />
        <View style={styles.words}>
          <Text accessibilityRole="header" style={styles.heading}>
            {formatMessage('mobile.update.version', {version: offer.version})}
          </Text>
          <Sentence style={styles.note}>{formatMessage(destination.body)}</Sentence>
        </View>
        <View style={styles.act}>
          <PrimaryButton size="large" label={formatMessage(destination.action)} onPress={open} testID="app-update-open" />
          {failed ? (
            <Sentence accessibilityLiveRegion="polite" style={[styles.failure, {maxWidth: FAILURE_WIDTH * fontScale}]} testID="app-update-sheet-failure">
              {formatMessage(destination.failure)}
            </Sentence>
          ) : null}
        </View>
      </SheetScroll>
      {/* 그림이 머리 줄까지 올라오므로 X 는 본문 위에 떠 있는다. 뒤에 두어 낭독은 판 이름부터다. */}
      <View pointerEvents="box-none" style={styles.header}>
        <SheetHeader closeLabel={formatMessage('mobile.update.close')} closeTestID="app-update-close" />
      </View>
    </PageSheet>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    banner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.md,
      minHeight: TOUCH_TARGET + space.md,
      marginHorizontal: SAFE_GUTTER,
      marginBottom: space.md,
      paddingVertical: space.sm,
      paddingHorizontal: space.md,
      borderRadius: radius.card,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
    },
    // 홈에서는 위의 카드들과 같은 면이다. 설정은 묶음 카드의 면을 따른다.
    bannerFlush: {marginHorizontal: 0, backgroundColor: homeLook(color).lift},
    icon: {width: BUTTON.smallHeight, height: BUTTON.smallHeight, borderRadius: radius.badge},
    title: {flex: 1, fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    header: {position: 'absolute', top: 0, left: 0, right: 0},
    body: {alignItems: 'center', paddingTop: space.xl},
    hero: {width: HERO_ICON, height: HERO_ICON, borderRadius: radius.card},
    words: {alignItems: 'center', gap: space.xs},
    heading: {fontSize: font.title, fontWeight: '700', letterSpacing: -0.02 * font.title, textAlign: 'center', color: color.text},
    note: {fontSize: font.body, lineHeight: line.body, textAlign: 'center', color: color.textMuted},
    // 단추 아래는 홈 막대 자리만 남긴다 — 공용 몸이 더하는 숨을 걷는다(시안).
    act: {alignSelf: 'stretch', gap: space.md, paddingTop: space.md, marginBottom: -space.lg},
    failure: {alignSelf: 'center', fontSize: font.label, lineHeight: line.label, textAlign: 'center', color: color.danger},
  });
