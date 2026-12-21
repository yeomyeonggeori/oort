import {ApiError} from '@momo/core/lib/api';
import {
  isHuddleUnsupportedStatus,
  huddleRetryDelaySeconds,
} from '@momo/core/features/huddles/huddleModel';
import type {AudioRoute, HuddlePeerState} from './callModel';

// =============================================================================
// 통화 런타임 인터페이스 (#2768 1단계, 시안 19 U4).
//
// 폰의 통화 부품(@livekit/react-native · @livekit/react-native-webrtc)은 2단계에서 이 모양 뒤에 꽂힌다. 웹의
// `huddleRuntime.ts`의 `HuddleAudioSession` · `ConnectHuddleAudioOptions`와 같은 이름 · 같은 뜻이라, 세션의 흐름(연결 중 →
// 참가 / 끊김 / 듣기만 / 취소)이 두 표면에서 같다. 이 파일은 통화 부품을 가져오지 않는다.
//
// 1단계의 구현은 둘뿐이다:
//   - `null`(= 「아직 연결되지 않음」): 실제 앱의 기본값. 세션은 런타임이 없으면 단추 · 띠 · 참가 단추를 하나도 그리지 않는다.
//   - 가짜 런타임: `measure/huddleFakeRuntime.ts`. 시험과 측정 표면만 쓴다(제품 번들에 들어가지 않는다).
// =============================================================================

export interface HuddleAudioSession {
  /** 마이크가 실렸는가. 거짓이면 듣기만 한다(권한 거부 · 장치 없음). `setMicrophoneMuted(false)`가 발행을 다시 시도한다. */
  microphonePublished: boolean;
  disconnect: () => Promise<void>;
  setMicrophoneMuted: (muted: boolean) => Promise<void>;
  /** 소리 나갈 곳을 바꾼다. 2단계에서 `AudioSession.selectAudioOutput` · 시스템 선택기에 잇는다. 1단계 가짜는 기록만 한다. */
  setAudioRoute?: (route: AudioRoute) => Promise<void>;
  /** 내 마이크가 싣는 소리의 크기 0~1. 통화 화면의 「내 소리」 띠가 읽는다. */
  readInputLevel?: () => number;
}

export interface ConnectHuddleAudioOptions {
  livekitUrl: string;
  token: string;
  onDisconnected: () => void;
  onReconnecting?: () => void;
  onReconnected?: () => void;
  /** 통화 서버가 아는 참가자(말하는 사람 · 마이크 켜짐)가 바뀔 때마다 전체 목록. 붙은 직후에도 한 번. */
  onPeersChanged?: (peers: HuddlePeerState[]) => void;
  /** 붙는 중인 참가를 그만둔다(연결 중 취소 · 로그아웃). 마이크 허용을 기다리는 동안이라도 방을 닫고 연결은 `AbortError`로 끝난다. */
  signal?: AbortSignal;
}

export interface HuddleCallRuntime {
  connectHuddleAudio: (options: ConnectHuddleAudioOptions) => Promise<HuddleAudioSession>;
}

// ---- 오류 읽기 ----------------------------------------------------------------

export type CallErrorKind =
  | 'unconfigured'
  | 'retry-later'
  | 'membership'
  | 'full'
  | 'expired'
  | 'connection'
  | 'microphone'
  | 'aborted'
  | 'unknown';

/** 통화 부품이 던지는 오류의 이름(웹 런타임의 `HuddleMicrophoneError`와 같은 이름). */
export const MICROPHONE_ERROR_NAME = 'HuddleMicrophoneError';
export const TOKEN_EXPIRED_ERROR_NAME = 'HuddleTokenExpiredBeforeConnectError';

/**
 * 오류를 읽는 폰의 한 길. 코어 `huddleErrorKind`를 쓰지 않는 까닭: 그 함수는 `error instanceof DOMException`을 거치는데,
 * 폰의 JS 엔진에 `DOMException`이 없으면 `ReferenceError`가 난다(없는 전역을 `instanceof`의 오른쪽에 쓴 것). 이름과 상태 코드만 읽는다.
 */
export function callErrorKind(error: unknown): CallErrorKind {
  if (error instanceof ApiError) {
    if (error.status === 409 && error.code === 'huddle_full') return 'full';
    if (huddleRetryDelaySeconds(error) !== undefined) return 'retry-later';
    if (isHuddleUnsupportedStatus(error.status)) return 'unconfigured';
    if (error.status === 403) return 'membership';
    return 'unknown';
  }
  if (!(error instanceof Error)) return 'unknown';
  if (error.name === 'AbortError') return 'aborted';
  if (error.name === TOKEN_EXPIRED_ERROR_NAME) return 'expired';
  if (error.name === MICROPHONE_ERROR_NAME || error.name === 'NotAllowedError') {
    return 'microphone';
  }
  const message = error.message.toLowerCase();
  if (message.includes('permission') || message.includes('denied') || message.includes('microphone')) {
    return 'microphone';
  }
  return 'unknown';
}
