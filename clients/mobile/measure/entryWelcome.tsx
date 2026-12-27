import {useFormatMessage} from '../src/i18n/useFormatMessage';
import React from 'react';
import {DEVICE_LINK_RETRY_KEY, DEVICE_LINK_SETTINGS_KEY, DEVICE_LINK_UNREACHABLE_KEY} from '@momo/core/features/auth/deviceLinkModel';
import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {PrimaryButton} from '../src/design/atoms';
import {EntryScene} from '../src/features/onboarding/EntryScene';
import {ENTRY_ACTIONS} from '../src/features/onboarding/entrySceneLayout';
import {EntryWelcome, type EntryNotice} from '../src/features/onboarding/EntryWelcome';
import {OnboardingLink, OnboardingLinkRow, OnboardingTopBar} from '../src/features/onboarding/OnboardingControls';
import {
  CAMERA_DENIED_DETAIL_KEY,
  CAMERA_DENIED_LINE_KEY,
  LINK_FAILED_LINE_KEY,
  OFFLINE_LINE_KEY,
  WELCOME_ADDRESS_ENTRY_LABEL_KEY,
  WELCOME_LINE_KEY,
  WELCOME_QR_LABEL_KEY,
} from '../src/features/onboarding/phoneFlow';
import {LanguageChip} from '../src/i18n/LanguageChip';
import ConnectScreen from '../src/screens/ConnectScreen';

// =============================================================================
// #8126 폰 첫 화면. `LIGHT-` 접두사로 라이트, 끝의 `-EN` 으로 영어.
//
//   ENTRY           배송되는 `ConnectScreen` 그대로(로그아웃한 사람의 첫 걸음)
//   ENTRY-DENIED    카메라를 막은 뒤
//   ENTRY-FAILED    QR로 연결하지 못한 뒤(다시 찍기 단추까지: 카드가 가장 큰 자리)
//   ENTRY-OFFLINE   인터넷이 없을 때
//   ENTRY-BARE      글과 단추를 걷은 장면만. 하늘 위의 글이 선 자리의 대비를 잴 때 쓴다
//
// 가운데의 셋은 시뮬레이터에 심을 수 없는 값(카메라 권한 · 네트워크)이라 배송되는 `EntryWelcome` 에 알림을 건넨다.
// =============================================================================

export function EntryWelcomeSurface({which}: {which: string}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  if (which === '') return <ConnectScreen />;
  if (which === 'bare') return <EntryScene expression="idle" actions={ENTRY_ACTIONS} notice={0} paused={false} hold={false} />;
  const denied = which === 'denied';
  const notice: EntryNotice = denied
    ? {line: formatMessage(CAMERA_DENIED_LINE_KEY), detail: formatMessage(CAMERA_DENIED_DETAIL_KEY), testID: 'qr-permission-denied'}
    : which === 'failed'
      ? {
          line: formatMessage(LINK_FAILED_LINE_KEY),
          detail: formatMessage(DEVICE_LINK_UNREACHABLE_KEY),
          retry: {label: formatMessage(DEVICE_LINK_RETRY_KEY), onPress: () => {}},
          testID: 'device-link-failure',
        }
      : {line: formatMessage(OFFLINE_LINE_KEY), detail: formatMessage(CONNECTION_KEYS.bootOfflineQrDetail), testID: 'connect-offline'};
  return (
    <EntryWelcome
      name={formatMessage(WELCOME_LINE_KEY)}
      notice={notice}
      paused={false}
      hold={false}
      top={<OnboardingTopBar dots={null} right={<LanguageChip />} />}
      bottom={
        <>
          <PrimaryButton label={formatMessage(denied ? WELCOME_ADDRESS_ENTRY_LABEL_KEY : WELCOME_QR_LABEL_KEY)} onPress={() => {}} />
          <OnboardingLinkRow>
            <OnboardingLink label={formatMessage(denied ? DEVICE_LINK_SETTINGS_KEY : WELCOME_ADDRESS_ENTRY_LABEL_KEY)} onScene onPress={() => {}} />
          </OnboardingLinkRow>
        </>
      }
    />
  );
}
