import type {PlainMessageKey} from '@momo/core/i18n';
// =============================================================================
// 폰 온보딩 흐름의 모델 (ADR-0193 D8·D10·D11, ADR-0185 증보 §6, #2819·#2820).
//
// 폰은 새 단계를 만들지 않는다(§6). 같은 연결 경로의 겉만 나눈다.
//
//   P1a 시작 ──[QR로 로그인]──> P1b 카메라 ─> M2 확인 번호 ─────┐
//      └──[주소 · 초대 링크로 들어가기]──> 한 칸 판별              ├─> M3 알림 미리 안내 ─> P3 준비됐어요 ─> 앱
//            ├── 주소 ──> M-b 로그인 ───────────────────────────┤   (M3은 권한이 이미 정해졌으면 건너뜀)
//            └── 초대 ──> M-a 초대 ─────────────────────────────┘
//
// 진행 점은 경로마다 한 줄이다(D10). 첫 화면(M0)에는 점이 없다. M3은 세션이 선
// 뒤라 연결 화면이 이미 내려갔으므로, 어느 경로로 왔는지는 아래 한 칸이 들고
// 간다. 앱을 다시 띄우면 비어 있고, 그때 M3은 점 없이 선다.
//
// M3은 ADR-0204 D4(#3925)로 「어떤 알림을 받을까요?」가 됐다. 예전에는 iOS 허용 창을
// 거부하면 같은 자리에서 「거부 뒤 안내」 한 장이 더 섰다. 그 말은 이제 P3(ADR-0193 증보
// 2026-12-10 D27, #6785)의 알림 한 줄이 한다 — 같은 말을 두 번 하지 않는다. 그동안 키 연결
// 시트가 겹쳐 서지 않게 하는 신호가 아래 `isPhoneOnboardingHeld`(M3 칸 + P3 칸)다.
// =============================================================================

import {
  onboardingDotsLabel,
  type OnboardingDots,
  type OnboardingDotState,
} from '@momo/core/features/onboarding/guide';

type PhoneRoute = 'qr' | 'signIn' | 'join';

type PhoneScreen = 'scan' | 'sas' | 'sign-in' | 'join' | 'notify';

const ROUTE_SCREENS: Readonly<Record<PhoneRoute, readonly PhoneScreen[]>> = {
  qr: ['scan', 'sas', 'notify'],
  signIn: ['sign-in', 'notify'],
  join: ['join', 'notify'],
};

/** 이 경로의 이 화면에 그릴 점. 경로가 모르면(앱 재시작) null이라 점을 숨긴다. */
export function phoneOnboardingDots(
  route: PhoneRoute | null,
  screen: PhoneScreen,
): OnboardingDots | null {
  if (route === null) return null;
  const screens = ROUTE_SCREENS[route];
  const index = screens.indexOf(screen);
  if (index < 0) return null;
  const dots: OnboardingDotState[] = screens.map((_, i) =>
    i < index ? 'done' : i === index ? 'current' : 'todo',
  );
  return {
    total: screens.length,
    current: index + 1,
    dots,
    labelRef: onboardingDotsLabel(screens.length, index + 1),
  };
}

// ---- 연결 화면이 M3에 넘기는 한 칸 ------------------------------------------

let connectedRoute: PhoneRoute | null = null;
/** QR 연결 뒤 기기 키를 한 번 만들고 등록할지(#3026, ADR-0146 개정 D-6 ②). */
let keyEnrollmentArmed = false;

/** 연결 화면이 세션을 세우기 직전에 부른다. */
export function noteConnectRoute(route: PhoneRoute): void {
  connectedRoute = route;
  // QR로 시작했다가 주소 로그인으로 들어오면 풀린다 — 키는 QR 연결의 몫이다.
  keyEnrollmentArmed = route === 'qr';
  // 새로 들어왔다: P3 「준비됐어요」가 이 실행에서 한 번 설 수 있다(D27). 메모리에만 두므로 앱을
  // 다시 켜면 비어 있다 — 다시 켠 앱에는 P3이 서지 않는다.
  setPhoneFinishArmed(true);
}

/** 셸이 QR 연결 직후 한 번 읽는다. 읽지 않고 들여다보기만 한다. */
export function qrKeyEnrollmentArmed(): boolean {
  return keyEnrollmentArmed;
}

/** 셸이 등록을 시작하며 부른다. 같은 연결로 두 번 등록하지 않는다. */
export function consumeQrKeyEnrollment(): void {
  keyEnrollmentArmed = false;
}

/** M3이 읽는다. 읽어도 지우지 않는다(같은 세션 안에서 다시 그려질 수 있다). */
export function lastConnectRoute(): PhoneRoute | null {
  return connectedRoute;
}

/** 로그아웃·시험 정리용. */
export function resetConnectRoute(): void {
  connectedRoute = null;
  keyEnrollmentArmed = false;
  setNotifyPrimerHeld(false);
  setPhoneFinishArmed(false);
}

// ---- M3이 아직 서 있는 동안 (ADR-0204 D4, #3925) -------------------------------
//
// 키 연결 시트(`DeviceKeyLinkGate`)는 M3 다음에 선다. 그런데 그 시트는 네이티브
// `Modal`이라, 푸시 게이트가 `ask`를 벗어나는 순간 무엇이 떠 있든 그 위로 오른다.
// D4 전에는 `ask`를 벗어나면 M3도 곧장 내려가서 겹칠 일이 없었다. 이제 iOS 창을
// 거부하면 M3이 거부 뒤 안내를 한 장 더 들고 서 있으므로, 그 끝까지 시트를 붙든다.
//
// 이 칸은 **[계속]을 누르는 그 이벤트에서** 세운다. 게이트가 `settled`로 바뀐 뒤에
// 효과로 세우면 시트가 그 한 렌더에 먼저 마운트됐다가 내려간다(Modal 깜박임).
// 내리는 때는 M3이 완전히 사라진 때다(허용되었거나, 거부 뒤 안내를 닫았을 때).

let notifyPrimerHeld = false;
const heldListeners = new Set<() => void>();

export function isNotifyPrimerHeld(): boolean {
  return notifyPrimerHeld;
}

/** `useSyncExternalStore`용. 지우는 함수를 돌려준다. */
export function subscribeNotifyPrimerHeld(listener: () => void): () => void {
  heldListeners.add(listener);
  return () => {
    heldListeners.delete(listener);
  };
}

export function setNotifyPrimerHeld(next: boolean): void {
  if (notifyPrimerHeld === next) return;
  notifyPrimerHeld = next;
  for (const listener of [...heldListeners]) listener();
}

// ---- P3 「준비됐어요」 (ADR-0193 증보 2026-12-10 D27, #6785) ------------------------
//
// 폰 흐름의 끝 장이다: P2 알림(물을 때만) → **P3** → 기기 키 시트(QR로 들어온 사람만). P3은 새로
// 들어온 때 한 번 선다. 알림 장이 서지 않은 사람(권한이 이미 정해진 사람)에게도 선다.
//
// 「새로 들어왔다」는 연결 화면이 세션을 세우기 직전에 이 칸을 켜는 것으로 안다(`noteConnectRoute`).
// 셸이 서기 **전에** 켜지므로, 기기 키 시트와 업데이트 소식 시트는 첫 렌더부터 이 칸을 보고 기다린다.
// 효과로 늦게 켜면 시트(네이티브 `Modal`)가 한 렌더 먼저 섰다가 내려간다(위 M3 칸과 같은 까닭).
//
// 내리는 때는 둘이다: 사람이 「oort 시작하기」를 눌렀을 때, 그리고 이 계정이 이 폰에서 이미 P3을
// 본 계정일 때(`phoneOnboardingMarks.ts`). 두 경우 모두 셸의 같은 게이트가 내린다.

let phoneFinishArmed = false;

function setPhoneFinishArmed(next: boolean): void {
  if (phoneFinishArmed === next) return;
  phoneFinishArmed = next;
  for (const listener of [...heldListeners]) listener();
}

/** P3이 이 실행에서 아직 설 수 있는가(새로 들어왔고 아직 끝나지 않았다). */
export function isPhoneFinishArmed(): boolean {
  return phoneFinishArmed;
}

/** P3을 끝낸다. 「oort 시작하기」와, 이미 본 계정의 게이트가 부른다. 알림 장(P2)이 P3을 건너뛸 일은 없다. */
export function settlePhoneFinish(): void {
  setPhoneFinishArmed(false);
}

/**
 * 첫 연결 흐름(알림 장 · P3)이 아직 화면을 쥐고 있는가. 기기 키 시트 · 업데이트 소식 시트가 읽는다:
 * 둘 다 네이티브 `Modal`이라 이 흐름 위로 오르면 두 화면이 겹친다(D27 「두 화면이 동시에 서지 않는다」).
 */
export function isPhoneOnboardingHeld(): boolean {
  return notifyPrimerHeld || phoneFinishArmed;
}

/** `useSyncExternalStore`용. 알림 장 칸과 P3 칸이 같은 듣는 이 목록을 쓴다. */
export const subscribePhoneOnboardingHeld = subscribeNotifyPrimerHeld;

// ---- M3을 보일지 (ADR-0193 D8, #2820) ---------------------------------------

/** expo `IosAuthorizationStatus.NOT_DETERMINED`. UNAuthorizationStatus.notDetermined. */
const IOS_NOT_DETERMINED = 0;

/**
 * 아직 아무도 묻지 않았을 때만 M3을 보인다.
 *
 * `status`만으로는 모자란다. expo는 iOS의 provisional(3)·ephemeral(4)을 일반
 * `status`에서 `undetermined`로 접는다
 * (`ExpoNotificationsPermissionsRequester.swift` `makePermissionsResult`의
 * `default:` 가지). 그 둘은 이미 정해진 권한이라 M3을 건너뛰어야 하므로 iOS 원래
 * 값을 본다. iOS 값이 없으면(안드로이드·시험 대역) 일반 `status`로 판정한다.
 */
interface PermissionSnapshot {
  /** expo `PermissionStatus` 값(`'granted' | 'denied' | 'undetermined'`). */
  status: string;
  granted: boolean;
  /** iOS `UNAuthorizationStatus` 원래 값. */
  ios?: {status?: number} | null;
}

export function shouldAskNotifications(settings: PermissionSnapshot): boolean {
  if (settings.granted) return false;
  if (settings.status !== 'undetermined') return false;
  const iosStatus = settings.ios?.status;
  if (iosStatus === undefined || iosStatus === null) return true;
  return iosStatus === IOS_NOT_DETERMINED;
}

// ---- 문장 --------------------------------------------------------------------
// 코메토의 말은 해요체 한 문장, 폼 라벨·오류는 합니다체다(D11).

/** M0 / P1a 시작 · P1b 카메라 · 주소·초대 한 칸 (#6728). */
export const WELCOME_TAGLINE_KEY = 'auth.entry.tagline';
export const WELCOME_LINE_KEY = 'connect.phoneWelcome.line';
export const WELCOME_QR_LABEL_KEY = 'connect.phoneWelcome.scan';
export const WELCOME_ADDRESS_ENTRY_LABEL_KEY = 'connect.phoneWelcome.enterByAddressOrInvite';
export const SCANNER_CLOSE_LABEL_KEY = 'connect.phoneWelcome.scannerClose';
export const ENTRY_TITLE_KEY = 'connect.phoneWelcome.entryTitle';
export const ENTRY_DETAIL_KEY = 'connect.phoneWelcome.entryDetail';
export const ENTRY_PLACEHOLDER_KEY = 'connect.phoneWelcome.entryPlaceholder';
export const ENTRY_CLAIM_UNSUPPORTED_KEY = 'connect.phoneWelcome.entryClaimUnsupported';
export const BACK_TO_ENTRY_HINT_KEY = 'connect.phoneWelcome.backToEntryHint';

/** M0에서 카메라가 거부됐을 때(M1 거부, 당황). */
export const CAMERA_DENIED_LINE_KEY = 'connect.phoneWelcome.cameraDenied';
export const CAMERA_DENIED_DETAIL_KEY = 'connect.phoneWelcome.cameraDeniedDetail';

/** M0에서 연결 코드가 실패했을 때(당황). 까닭은 아래 배너의 core 문장이 말한다. */
export const LINK_FAILED_LINE_KEY = 'connect.phoneWelcome.linkFailed';

/** M0에서 네트워크가 없을 때(당황). */
export const OFFLINE_LINE_KEY = 'auth.connectGuide.offline';

/** M2 (시안 프레임 7, 이슈 #2819 Acceptance). */
export const SAS_LINE_KEY = 'connect.phoneVerification.question';
export const SAS_DETAIL_KEY = 'connect.phoneVerification.safetyHint';
export const SAS_CANCEL_LABEL_KEY = 'common.action.cancel';
export const SAS_MISMATCH_LABEL_KEY = 'connect.phoneVerification.mismatch';

/** M-b. */
export const SIGN_IN_LINE_KEY = 'connect.phoneSignIn.line';

/**
 * M3 (ADR-0204 D4, #3925 — ADR-0193 D8의 문장을 **이 증보가 바꾼다**).
 *
 * D8은 한 가지 질문(「에이전트가 나를 부를 때 알려 드릴까요?」)과 알림 예시 한 장이었다.
 * D4는 같은 자리를 「어떤 알림을 받을까요?」로 넓힌다: 종류 미리 보기 셋과 작업 끝남
 * 스위치 하나. 그 문장에 맞춰 질문과 아래 안내도 새로 적었다.
 *
 * D8에서 **바뀌지 않은 것**이 이 화면의 뼈대다.
 *   - iOS 허용 창 앞의 버튼은 [계속] 하나다(Apple HIG). 「허용」·「나중에」처럼 시스템
 *     버튼과 헷갈리거나 창을 건너뛰는 라벨을 두지 않는다. 스위치는 버튼이 아니다.
 *   - 거부해도 앱은 온전히 쓴다(심사 지침 4.5.4). 거부 뒤에는 어디서 켜는지만 말한다.
 *   - 표시 조건은 iOS 권한이 미결정일 때뿐이다(`shouldAskNotifications`).
 */
export const NOTIFY_LINE_KEY = 'onboarding.phoneNotifications.question';
// 두 문장을 줄로 나눈다: 한 문단으로 두면 둘째 줄에 「있어요.」만 남는다(390 캡처).
export const NOTIFY_DETAIL_KEY =
  'onboarding.phoneNotifications.permissionDetail';
export const NOTIFY_CONTINUE_LABEL_KEY = 'auth.navigation.continue';

/**
 * P3 「준비됐어요」 (ADR-0193 증보 2026-12-10 D27, #6785). 예전 「거부 뒤 안내」(ADR-0204 D4
 * 「거부하면 「프로필 › 알림에서 켤 수 있어요」」)의 말은 알림 한 줄(`PHONE_FINISH_NOTIFY_OFF_KEY`)이
 * 맡는다. 알림 한 줄은 **시스템에서 읽은 권한**으로 고른다(앞 장에서 무엇을 눌렀는지가 아니다).
 *
 * 「에이전트 연결은 맥 앱에서」 제목은 P3 카드와 P4(첫 화면) 카드 두 곳이 **같은 키**를
 * 읽는다(`PHONE_MAC_AGENT_TITLE_KEY`, 둘 다 `MacAgentNote`) — 같은 사실을 두 곳에서 다른 말로 하지 않는다.
 */
export const PHONE_FINISH_TITLE_KEY = 'onboarding.phoneFinish.title';
export const PHONE_FINISH_NOTIFY_ON_KEY = 'onboarding.phoneFinish.notificationsOn';
export const PHONE_FINISH_NOTIFY_OFF_KEY = 'onboarding.phoneFinish.notificationsOff';
export const PHONE_FINISH_START_KEY = 'onboarding.phoneFinish.start';
export const PHONE_MAC_AGENT_TITLE_KEY = 'onboarding.phoneFinish.macAgentTitle';
export const PHONE_FINISH_MAC_AGENT_DETAIL_KEY = 'onboarding.phoneFinish.macAgentDetail';

/** P4 첫 화면 (D27). 카드는 닫을 수 있고, 줄은 내 개인 에이전트 줄 아래에 선다. */
export const PHONE_HOME_MAC_AGENT_DETAIL_KEY = 'onboarding.phoneHome.macAgentDetail';
export const PHONE_HOME_MAC_AGENT_CLOSE_KEY = 'onboarding.phoneHome.macAgentClose';
export const PHONE_HOME_AGENT_ANSWERS_KEY = 'onboarding.phoneHome.agentAnswersWhenMacOn';

// ---- 종류 미리 보기 (ADR-0204 D4) ---------------------------------------------
// 「항상 와요」는 종류별로 끌 수 없는 알림이다(승인 요청·멘션·DM). 끌 수 있는 것은 작업
// 끝남 하나이고, 그 이름은 core가 프로필과 함께 읽는 `PUSH_WORK_COMPLETE_LABEL`이다.
export const NOTIFY_ALWAYS_LABEL_KEY = 'onboarding.phoneNotifications.always';
export const NOTIFY_APPROVAL_LABEL_KEY = 'onboarding.phoneNotifications.approval';
export const NOTIFY_APPROVAL_NOTE_KEY = 'onboarding.phoneNotifications.approvalNote';
export const NOTIFY_MENTION_LABEL_KEY = 'onboarding.phoneNotifications.mentions';

/**
 * 승인 알림의 버튼 모양. 실제 버튼의 제목이다(`push/categories.ts`의 `APPROVE_ACTION`·
 * `REJECT_ACTION`). 미리 보기가 실제와 다른 버튼을 보이면 거짓이라 시험이 둘을 대조한다.
 */
export const NOTIFY_APPROVE_BUTTON_KEY = 'timeline.approval.approve';
export const NOTIFY_REJECT_BUTTON_KEY = 'timeline.approval.reject';

/**
 * 알림 예시 카드. **사람 이름을 넣지 않는다**(누구의 폰에서나 참이어야 한다). 제목은
 * 에이전트 이름이거나 고정 문구다.
 *
 * 문구는 실제 알림이 쓰는 꼴을 따른다.
 *   - 승인 요청: 서버가 쓰는 카드 본문 「승인 요청: {제목}」(`momo-agent` `actions.rs`).
 *     예시 액션은 잠금 화면에서 결정할 수 있는 것이어야 한다(ADR-0204 D7: 한 번 보이는
 *     비밀을 내는 링크 발급·호스트 권한은 「열어서 결정」이라 이 약속과 맞지 않는다).
 *   - 작업 끝남: 알림 확장(NSE)의 고정 문구 `PushWorkRunDoneCopy`
 *     (`ios/MomoPushKit/PushNotification.swift`). 시험이 Swift 원문과 대조한다.
 *   - 멘션·답: 에이전트가 쓴 메시지가 제목(작성자)과 본문으로 그대로 뜬다.
 */
export interface NotifySample {
  titleKey: PlainMessageKey;
  bodyKey: PlainMessageKey;
}
export const NOTIFY_SAMPLES: Readonly<
  Record<'approval' | 'work' | 'mention', NotifySample>
> = {
  approval: {titleKey: 'onboarding.phoneNotificationSample.author', bodyKey: 'onboarding.phoneNotificationSample.approvalBody'},
  work: {titleKey: 'onboarding.phoneNotificationSample.workTitle', bodyKey: 'onboarding.phoneNotificationSample.workBody'},
  mention: {
    titleKey: 'onboarding.phoneNotificationSample.author',
    bodyKey: 'onboarding.phoneNotificationSample.mentionBody',
  },
};
export const NOTIFY_SAMPLE_TIME_KEY = 'onboarding.phoneNotificationSample.now';
