import type {PlainMessageKey} from '@momo/core/i18n';
import type {DeviceKeyView} from '../../deviceKey/enrollment';

// =============================================================================
// 「지시 기기」 문장 (#3026 stage 2). 설정·안내라 합니다체다(ADR-0193 D11 — 해요체는
// 코메토의 말과 Face ID 사유 줄의 몫). 맥 쪽 낱말과 맞춘다: 맥 설정 › 기기 ›
// 「지시 서명」, 버튼 「지시 기기로 승인」(`clients/web/.../DeviceKeysBlock.tsx`).
// =============================================================================

export const DEVICE_KEY_TITLE_KEY = 'auth.phoneKey.title';

export type DeviceKeyTone = 'ok' | 'warn' | 'danger' | 'muted';

export interface DeviceKeyCopy {
  /** 줄 끝 알약·프로필 줄의 값. 낱말 하나. */
  badgeKey: PlainMessageKey;
  tone: DeviceKeyTone;
  headlineKey: PlainMessageKey;
  detailKey: PlainMessageKey | null;
  /** 번호 붙은 방법 — 지금은 「QR 연결 필요」만 쓴다(#3129). */
  stepKeys?: readonly PlainMessageKey[];
  /**
   * 보안 경고 한 문장(#3154 M3). 절차 속에 묻히면 안 되는 「하지 말 것」이라 판이
   * 따로 세운다(강조 블록). 없는 상태가 대부분이다.
   */
  warningKey?: PlainMessageKey;
  /** 지문 줄의 이름. 없으면 「지문」. 이전 키의 지문을 보일 때 다르게 부른다. */
  fingerprintLabelKey?: PlainMessageKey;
}

/**
 * 맥에서 QR로 연결하는 방법(#3129, ADR-0146 D-6 증보 「QR 연결로만」). 맥 쪽
 * 낱말과 맞춘다: 설정 › 기기 › 「폰 연결」 카드의 「QR 만들기」
 * (`clients/web/.../DeviceLinkCard.tsx`), 폰 첫 화면의 「QR 찍기」
 * (`WELCOME_QR_LABEL_KEY`). QR은 로그인 전 화면에서만 찍으므로 로그아웃이 가운데 선다.
 */
export const QR_LINK_STEPS: readonly PlainMessageKey[] = [
  'auth.phoneKeySteps.createQr',
  'auth.phoneKeySteps.signOut',
  'auth.phoneKeySteps.scanQr',
];

/**
 * 계보당 폰 키 1개(#3127, ADR-0146 증보 2026-09-29)로 새 키를 못 등록할 때의
 * 방법(#3145). 맥이 이전 키를 끊는 쪽이 먼저, QR로 다시 연결하는 쪽은 문장으로.
 * 맥 낱말과 맞춘다: 설정 › 기기 › 지시 서명, 「지시 권한 끊기」.
 */
export const REVOKE_OLD_KEY_STEPS: readonly PlainMessageKey[] = [
  'auth.phoneKeySteps.openSigning',
  'auth.phoneKeySteps.revokeKey',
];
const AFTER_REVOKE_OLD = 'auth.phoneKeySteps.returnForReplacement';
const AFTER_REVOKE_REFUSED = 'auth.phoneKeySteps.returnToRetry';
/** 계보에 낯선 폰 키가 있을 수 있다 — 승인하면 그 키가 이 계정으로 지시한다. */
export const REFUSED_WARNING =
  'auth.phoneKeySteps.unrecognizedWarning';

/**
 * 맥 화면과 같은 낱말을 쓴다(`DeviceKeysBlock`: 「승인 전」, 「지시 권한 끊기」).
 * `busy` 는 등록이 진행 중인가 — 「아직 지시 기기가 아닙니다」가 실패처럼 읽히지 않게.
 */
export function deviceKeyCopy(view: DeviceKeyView, busy = false): DeviceKeyCopy {
  // 승인은 됐지만 Face ID 를 지금 못 쓴다 — 「지시할 수 있습니다」라고 말하면 거짓이다.
  if (
    (view.kind === 'approved' || view.kind === 'pending') &&
    view.biometryOff
  ) {
    return {
      badgeKey: 'auth.phoneKeyBadge.faceId',
      tone: 'warn',
      headlineKey: 'auth.phoneKeyFaceId.headline',
      detailKey:
        view.kind === 'approved'
          ? 'auth.phoneKeyFaceId.approvedDetail'
          : 'auth.phoneKeyFaceId.pendingDetail',
    };
  }
  if (view.kind === 'reconnect') {
    // #3103: live and still approved, but its sign-in ended — it signs
    // nothing until it moves. Never 「승인됨」 (that would be a lie).
    if (busy) {
      return {
        badgeKey: 'auth.phoneKeyBadge.reconnecting',
        tone: 'muted',
        headlineKey: 'auth.phoneKeyReconnect.reconnecting',
        detailKey: 'auth.phoneKeyReconnect.verifyFaceId',
      };
    }
    return {
      badgeKey: 'auth.phoneKeyBadge.reconnect',
      tone: 'warn',
      headlineKey: 'auth.phoneKeyReconnect.headline',
      detailKey: view.biometryOff
        ? 'auth.phoneKeyReconnect.enableFaceId'
        : 'auth.phoneKeyReconnect.verifyOnce',
    };
  }
  if (view.kind === 'unregistered' && busy) {
    return {
      badgeKey: 'auth.phoneKeyBadge.registering',
      tone: 'muted',
      headlineKey: 'auth.phoneKeyRegister.registering',
      detailKey: null,
    };
  }
  switch (view.kind) {
    case 'replaceBlocked':
      return view.reason === 'oldKey'
        ? {
            badgeKey: 'auth.phoneKeyBadge.checkMac',
            tone: 'warn',
            headlineKey: 'auth.phoneKeyReplacement.oldKeyHeadline',
            detailKey: 'auth.phoneKeyReplacement.oldKeyDetail',
            stepKeys: [...REVOKE_OLD_KEY_STEPS, AFTER_REVOKE_OLD],
            fingerprintLabelKey: 'auth.phoneKeyFingerprint.previous',
          }
        : {
            badgeKey: 'auth.phoneKeyBadge.checkMac',
            tone: 'warn',
            headlineKey: 'auth.phoneKeyReplacement.refusedHeadline',
            detailKey: 'auth.phoneKeyReplacement.refusedDetail',
            warningKey: REFUSED_WARNING,
            stepKeys: [...REVOKE_OLD_KEY_STEPS, AFTER_REVOKE_REFUSED],
          };
    case 'unlinked':
      return view.reason === 'notFromMac'
        ? {
            badgeKey: 'auth.phoneKeyBadge.qrRequired',
            tone: 'warn',
            headlineKey: 'auth.phoneKeyQr.macQrHeadline',
            detailKey:
              'auth.phoneKeyQr.macQrDetail',
            stepKeys: QR_LINK_STEPS,
          }
        : {
            badgeKey: 'auth.phoneKeyBadge.qrRequired',
            tone: 'warn',
            headlineKey: 'auth.phoneKeyQr.headline',
            detailKey:
              'auth.phoneKeyQr.detail',
            stepKeys: QR_LINK_STEPS,
          };
    case 'loading':
      return {
        badgeKey: 'common.state.checking',
        tone: 'muted',
        headlineKey: 'auth.phoneKeyStatus.checking',
        detailKey: null,
      };
    case 'unsupported':
      return {
        badgeKey: 'auth.phoneKeyBadge.unavailable',
        tone: 'muted',
        headlineKey: 'auth.phoneKeyStatus.unsupported',
        detailKey:
          'auth.phoneKeyStatus.secureEnclave',
      };
    case 'misconfigured':
      return {
        badgeKey: 'auth.phoneKeyBadge.unavailable',
        tone: 'muted',
        headlineKey: 'auth.phoneKeyStatus.misconfigured',
        detailKey: 'auth.phoneKeyStatus.teamBuild',
      };
    case 'biometryOff':
      return {
        badgeKey: 'auth.phoneKeyBadge.faceId',
        tone: 'warn',
        headlineKey: 'auth.phoneKeyFaceId.notEnabledHeadline',
        detailKey:
          'auth.phoneKeyFaceId.notEnabledDetail',
      };
    case 'invalidated':
      return {
        badgeKey: 'auth.phoneKeyBadge.invalidated',
        tone: 'danger',
        headlineKey: 'auth.phoneKeyStatus.invalidated',
        detailKey:
          'auth.phoneKeyStatus.replaceKey',
      };
    case 'unregistered':
      return {
        badgeKey: 'auth.phoneKeyBadge.unregistered',
        tone: 'muted',
        headlineKey: 'auth.phoneKeyRegister.headline',
        detailKey: 'auth.phoneKeyRegister.detail',
      };
    case 'pending':
      return {
        badgeKey: 'auth.phoneKeyBadge.pending',
        tone: 'warn',
        headlineKey: 'auth.phoneKeyStatus.pending',
        detailKey: 'auth.phoneKeyStatus.approveOnMac',
      };
    case 'approved':
      return {
        badgeKey: 'auth.phoneKeyBadge.approved',
        tone: 'ok',
        headlineKey: 'auth.phoneKeyStatus.approved',
        detailKey: 'auth.phoneKeyStatus.verifyEachTime',
      };
    case 'revoked':
      return {
        badgeKey: 'auth.phoneKeyBadge.revoked',
        tone: 'danger',
        headlineKey: 'auth.phoneKeyStatus.revoked',
        detailKey:
          'auth.phoneKeyStatus.approveAgain',
      };
    case 'serverError':
      return {
        badgeKey: 'auth.phoneKeyBadge.unknown',
        tone: 'muted',
        headlineKey: 'auth.phoneKeyStatus.serverError',
        detailKey: 'auth.phoneKeyStatus.retryConnection',
      };
    case 'localError':
      return {
        badgeKey: 'auth.phoneKeyBadge.unknown',
        tone: 'muted',
        headlineKey: 'auth.phoneKeyStatus.localError',
        detailKey: 'auth.phoneKeyStatus.retryLater',
      };
  }
}

/** 끊긴 키인데 Face ID 도 지금 못 쓸 때 덧붙이는 한 줄(키는 그대로다). */
export const BIOMETRY_OFF_NOTE =
  'auth.phoneKeyFaceId.revokedNote';

export const FINGERPRINT_LABEL = 'auth.phoneKeyFingerprint.label';
export const FINGERPRINT_HINT = 'auth.phoneKeyFingerprint.hint';

export const ACTION = {
  enroll: 'auth.phoneKeyAction.enroll',
  reenroll: 'auth.phoneKeyAction.reenroll',
  replace: 'auth.phoneKeyAction.replace',
  openSettings: 'auth.phoneKeyAction.openSettings',
  recheck: 'common.action.checkAgain',
  retry: 'common.action.retry',
  busy: 'auth.phoneKeyBadge.registering',
  reconnect: 'auth.phoneKeyAction.reconnect',
  reconnectBusy: 'auth.phoneKeyBadge.reconnecting',
} as const;
