import React from 'react';
import {StyleSheet, View} from 'react-native';
import {PageSheet, usePageSheetAction} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {ChoiceRow, GroupCard, RowIcon, SheetScroll} from '../../design/sheetParts';
import {Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {AudioRoute} from './callModel';
import {HUDDLE_ICONS} from './huddleIcons';

// =============================================================================
// 소리 나갈 곳 시트 (#2768, 시안 19 U4 「소리 나갈 곳 고르기」, 정할 것 「가」).
//
// 통화 화면의 「소리」 단추가 여는 공용 시트(`PageSheet`, 날 `Modal` 아님). iPhone · 스피커 · 블루투스 셋 중 하나를 고르면 시트가 닫힌다.
// 1단계는 **고르는 화면과 모델까지**다: 고른 값은 세션의 `route`에 기록되고, 실제 전환(iPhone = 시스템 기본 · 스피커 = 강제 스피커 · 블루투스
// = 시스템 선택기)은 2단계가 런타임의 `setAudioRoute`에 잇는다(iOS의 `AudioSession.getAudioOutputs`는 두 값뿐이라 블루투스는 시스템 선택기).
// =============================================================================

export const AUDIO_ROUTES: readonly AudioRoute[] = ['iphone', 'speaker', 'bluetooth'];

/** 「소리」 칸이 지금 나가는 곳을 말하는 사전 키. */
export function routeNameKey(
  route: AudioRoute
): 'mobile.huddleRoute.iphone' | 'mobile.huddleRoute.speaker' | 'mobile.huddleRoute.bluetooth' {
  return route === 'iphone'
    ? 'mobile.huddleRoute.iphone'
    : route === 'speaker'
      ? 'mobile.huddleRoute.speaker'
      : 'mobile.huddleRoute.bluetooth';
}

export function AudioRouteSheet({
  route,
  onSelect,
  onClose,
}: {
  route: AudioRoute;
  onSelect: (route: AudioRoute) => void;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <PageSheet
      height="fit"
      onClose={onClose}
      accessibilityLabel={formatMessage('mobile.huddleRoute.title')}
      scrimLabel={formatMessage('mobile.huddleRoute.close')}
      testID="huddle-route-sheet">
      <RouteBody route={route} onSelect={onSelect} onClose={onClose} />
    </PageSheet>
  );
}

function RouteBody({
  route,
  onSelect,
  onClose,
}: {
  route: AudioRoute;
  onSelect: (route: AudioRoute) => void;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const act = usePageSheetAction();
  const detail: Record<AudioRoute, string> = {
    iphone: formatMessage('mobile.huddleRoute.iphoneHint'),
    speaker: formatMessage('mobile.huddleRoute.speakerHint'),
    bluetooth: formatMessage('mobile.huddleRoute.bluetoothHint'),
  };
  const icon = {
    iphone: HUDDLE_ICONS.smartphone22,
    speaker: HUDDLE_ICONS.volume22,
    bluetooth: HUDDLE_ICONS.bluetooth22,
  } as const;
  return (
    <>
      <SheetHeader
        title={formatMessage('mobile.huddleRoute.title')}
        closeLabel={formatMessage('mobile.huddleRoute.close')}
        onClose={onClose}
      />
      <SheetScroll>
        <Sentence style={styles.hint}>{formatMessage('mobile.huddleRoute.hint')}</Sentence>
        <View accessibilityRole="radiogroup">
          <GroupCard inset="icon">
            {AUDIO_ROUTES.map(candidate => (
              <ChoiceRow
                key={candidate}
                title={formatMessage(routeNameKey(candidate))}
                detail={detail[candidate]}
                selected={route === candidate}
                leading={<RowIcon source={icon[candidate]} />}
                onPress={() => act(() => onSelect(candidate))}
                testID={`huddle-route-${candidate}`}
                checkTestID={`huddle-route-${candidate}-check`}
              />
            ))}
          </GroupCard>
        </View>
      </SheetScroll>
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    hint: {fontSize: font.meta, color: color.textMuted, paddingHorizontal: space.lg, paddingBottom: space.sm},
  });
