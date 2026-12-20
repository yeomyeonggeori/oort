import {useFormatMessage} from '../../i18n/useFormatMessage';
import React, {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {StyleSheet, View} from 'react-native';

import {PrimaryButton, Sentence} from '../../design/atoms';
import {PageSheet, usePageSheetClose} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {usePushPrompt} from '../../push/PushProvider';
import {useSession} from '../../session/useSession';
import {
  consumeQrKeyEnrollment,
  isPhoneOnboardingHeld,
  qrKeyEnrollmentArmed,
  subscribePhoneOnboardingHeld,
} from '../onboarding/phoneFlow';
import type {DeviceKeyView} from '../../deviceKey/enrollment';
import {DEVICE_KEY_TITLE_KEY} from './copy';
import {DeviceKeyPanel, hasDeviceKeyAction} from './DeviceKeyPanel';
import {useDeviceKey, type DeviceKeyState} from './useDeviceKey';

// =============================================================================
// QR 연결 직후의 「지시 기기」 (#3026 stage 2, ADR-0146 개정 2026-09-28 D-6 ②).
//
// 「폰은 QR 연결 때 키를 만들어 올린다. QR 연결이 끝나는 시점에 데스크탑에 승인
// 단계를 둔다.」 — 이 폰 쪽 절반이다. 연결 화면이 QR 경로를 적어 두면
// (`noteConnectRoute('qr')`), 셸이 선 직후 한 번:
//
//   1. 키를 만들고(Face ID 창은 뜨지 않는다 — 만들 때가 아니라 서명할 때 묻는다)
//      서버에 등록한다. 등록된 키는 「지시 불가」(unendorsed)로 시작한다.
//   2. 알림 미리 안내(M3)와 끝 장 P3 「준비됐어요」(ADR-0193 증보 2026-12-10 D27)가 끝난 뒤 이 시트를 한 번 띄워 결과와 지문을 보인다 —
//      맥의 승인 창에 같은 지문이 떠 있는 동안 사람이 맞춰 볼 수 있게.
//
// 주소 로그인·초대 참여에는 서지 않는다(키는 QR 연결의 몫이다). 그 길로 들어온
// 폰, 등록이 실패한 폰은 프로필 › 지시 기기에서 등록한다.
//
// 실패·미지원(시뮬레이터)·Face ID 미등록은 판이 그대로 말한다. 대화와 알림은 키와
// 상관없이 쓴다 — 이 시트는 무엇도 막지 않는다.
// =============================================================================

/** 고정 문장은 이것 하나다 — 나머지는 상태마다 판이 말한다(R1 M1: 「맥에서
 *  승인해야 합니다」가 이미 승인된 폰·키를 못 만드는 폰에도 붙었다). */
export const LINK_SHEET_INTRO_KEY = 'auth.phoneKeyLink.finished';
/** #3129 design-review M1: a QR no Mac made links chat and alerts only — 「마쳤습니다」
 *  next to 「QR 연결 필요」 would contradict itself. */
const LINK_SHEET_INTRO_UNLINKED_KEY = 'auth.phoneKeyLink.chatAndAlerts';

/**
 * #3154 L3: 위쪽 문장은 QR 연결의 결과이지 키의 결과가 아니다. 아래 판이 「맥 확인
 * 필요」·「Face ID 필요」·오류를 말하는데 위가 「마쳤습니다」면 한 화면이 스스로
 * 모순된다. 연결도 키도 잘 가는 상태에서만 「마쳤습니다」, 나머지는 어느 쪽에서든
 * 참인 「대화와 알림은 연결됐습니다」다.
 */
export function linkSheetIntroKey(view: DeviceKeyView) {
  switch (view.kind) {
    case 'loading':
    case 'unregistered':
      return LINK_SHEET_INTRO_KEY;
    case 'pending':
    case 'approved':
      return view.biometryOff ? LINK_SHEET_INTRO_UNLINKED_KEY : LINK_SHEET_INTRO_KEY;
    default:
      return LINK_SHEET_INTRO_UNLINKED_KEY;
  }
}

export function DeviceKeyLinkGate(): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const {gate} = usePushPrompt();
  // 첫 연결 흐름(M3 · P3)이 서 있는 동안 붙든다(ADR-0204 D4 #3925, ADR-0193 증보 2026-12-10 D27 #6785). 게이트만 보면
  // M3이 답을 받은 직후나 P3 위로 이 시트가 오른다 — 네이티브 `Modal`이라 무엇이 떠 있든 그 위에 선다.
  const onboardingHeld = useSyncExternalStore(
    subscribePhoneOnboardingHeld,
    isPhoneOnboardingHeld,
    isPhoneOnboardingHeld,
  );
  // 들여다보기만 하고, 소비는 효과에서 한다 — 초기화 함수는 두 번 불릴 수 있다.
  const [armed] = useState(qrKeyEnrollmentArmed);
  const [open, setOpen] = useState(armed);
  const state = useDeviceKey(workspaceId, {poll: open});
  const started = useRef(false);
  const {enroll} = state;

  useEffect(() => {
    if (!armed || started.current) return;
    started.current = true;
    consumeQrKeyEnrollment();
    enroll();
  }, [armed, enroll]);

  if (!open) return null;
  // M3(알림 미리 안내)가 먼저다 — 두 화면이 겹치면 어느 쪽이 무엇을 묻는지
  // 모른다.
  if (gate === 'ask' || gate === 'checking') return null;
  // P3 「준비됐어요」도 먼저다: P3이 닫힌 뒤에 선다(D27 「두 화면이 동시에 서지 않는다」).
  if (onboardingHeld) return null;
  // 알림이 새 입구로 들어와도 이 시트는 걷히지 않는다(`keepOnEntry`, #5058). 이 문은 QR 연결 직후 **한 번** 앱이 세운 것이다:
  // `open` 은 지역 상태라 한 번 닫히면 다시 열 문이 없고(`armed` 는 첫 렌더에서 한 번만 읽는다), `poll: open` 이 멈춰 맥의 승인을
  // 기다리던 일도 함께 끝난다. 사람이 연 시트는 걷혀도 연 문이 남아 있지만 이 시트에는 그 문이 없다. 값은 알림의 메시지가 시트
  // 밑에 서는 것 — 사람이 X 로 닫으면 보인다.
  return (
    <PageSheet
      onClose={() => setOpen(false)}
      accessibilityLabel={formatMessage(DEVICE_KEY_TITLE_KEY)}
      scrimLabel={formatMessage('auth.phoneKeyLink.close')}
      testID="device-key-link-sheet"
      keepOnEntry
    >
      <LinkSheetBody state={state} onClose={() => setOpen(false)} />
    </PageSheet>
  );
}

export function LinkSheetBody({
  state,
  onClose,
  initialScrollY,
}: {
  state: DeviceKeyState;
  onClose: () => void;
  /** 캡처 전용(#3154 M1): 큰 글씨에서 시트를 스크롤한 자리를 사진으로 남긴다. */
  initialScrollY?: number;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const slideClose = usePageSheetClose() ?? onClose;
  return (
    <View style={styles.root}>
      {/* 머리는 공용 `SheetHeader`(#4318): 글자 「닫기」 대신 오른쪽 원형 X. 이름은 「지시 기기 닫기」 그대로다. */}
      <SheetHeader
        title={formatMessage(DEVICE_KEY_TITLE_KEY)}
        closeLabel={formatMessage('auth.phoneKeyLink.close')}
        closeTestID="device-key-link-close"
        onClose={slideClose}
      />
      {/* 몸은 공용 `SheetScroll`(#4612) — 맨 위에서 끌어내리면 시트가 따라오고(스크롤 넘겨받기), 위 여백·홈 인디케이터 아래 바닥
          여백·고무줄 없음이 다른 시트와 같다. 패널의 카드가 스스로 가로 여백을 지므로 호스트의 기본 가로 여백만 걷는다. */}
      <SheetScroll
        contentOffset={initialScrollY ? {x: 0, y: initialScrollY} : undefined}
        contentContainerStyle={styles.content}
        testID="device-key-link-scroll"
      >
        <Sentence style={styles.intro} testID="device-key-link-intro">
          {formatMessage(linkSheetIntroKey(state.view))}
        </Sentence>
        <DeviceKeyPanel state={state} />
        {/* 다음 행동이 있으면 판의 채움 버튼이 주인이다 — 닫기는 머리의 「닫기」
            하나로 충분하다(R1 M2). 할 일이 없을 때만 「확인」이 선다. */}
        {hasDeviceKeyAction(state) ? null : (
          <View style={styles.done}>
            <PrimaryButton
              label={formatMessage('auth.phoneKeyLink.done')}
              onPress={slideClose}
              testID="device-key-link-done"
            />
          </View>
        )}
      </SheetScroll>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1},
    // `SheetScroll` 의 기본(가로 여백 SAFE_GUTTER·위 여백·gap lg) 위에 얹는다: 가로 여백은 패널의 카드가 진다(이중 인셋 방지 — 시험이
    // 잰다), 카드 사이 숨은 이 시트가 원래 쓰던 xl 이다.
    content: {paddingHorizontal: 0, gap: space.xl},
    intro: {
      fontSize: font.body,
      color: color.text,
      lineHeight: line.body,
      paddingHorizontal: SAFE_GUTTER + space.xs,
    },
    done: {paddingHorizontal: SAFE_GUTTER},
  });
