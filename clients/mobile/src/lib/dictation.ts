import {requireOptionalNativeModule} from 'expo-modules-core';

// =============================================================================
// 받아쓰기의 네이티브 부품(`modules/momo-dictation-native`)을 부르는 한 곳 (#8098 · #4306, ADR-0232 증보 1).
//
// 소리는 네이티브 안에서 애플의 기기 안 인식기로만 가고 여기로 오지 않는다. 오는 것은 글과 소리의 크기뿐이다. 듣기 한 번마다
// JS 가 번호를 붙이고 모든 사건이 그 번호를 달고 오므로, 버린 듣기의 늦은 글은 아무 데도 들어가지 않는다.
//
// 화면은 이 파일이 아니라 `useDictation` 을 쓴다.
// =============================================================================

/** 마이크와 음성 인식, 두 권한을 합친 답. 하나라도 거절이면 `denied` 다. */
export type DictationPermission = 'granted' | 'denied' | 'undetermined';

/**
 * 듣기가 끝난 까닭. `stopped` 사람이 끝냄 · `limit` 60초가 참 · `left` 앱을 벗어나거나 잠금 · `interrupted` 전화 · 다른 소리 ·
 * 헤드셋이 빠지거나 꽂힘 · `cancelled` 사람이 버림 · `failed` 인식기가 멈춤.
 */
export type DictationEnd = 'stopped' | 'limit' | 'left' | 'interrupted' | 'cancelled' | 'failed';

export interface DictationEvents {
  /** 지금까지 들은 글 전부(덧붙일 조각이 아니다). 확정 전이라 바뀐다. */
  onHeard: {id: number; text: string};
  /** 초당 15번. `level` 0~1, `left` 남은 초. */
  onLevel: {id: number; level: number; left: number};
  /** 마이크가 닫혔고 마지막 말이 확정되는 중이다. */
  onClosing: {id: number; why: DictationEnd};
  /** 듣기 한 번에 꼭 한 번. `text` 가 쓰던 글에 들어갈 확정 글이다. */
  onEnded: {id: number; text: string; why: DictationEnd};
}

export interface MomoDictationNative {
  /** 이 기기가 이 언어를 스스로 알아듣는지와 권한의 지금 값. 아무것도 묻지 않는다. */
  availability(locale: string): Promise<{onDevice: boolean; permission: DictationPermission}>;
  /** 아직 답하지 않은 권한을 묻는다. */
  askPermission(): Promise<DictationPermission>;
  /** 듣기 시작. 기기 안에서 안 되는 언어 · 없는 권한 · 열 수 없는 마이크면 `code` 가 달린 오류로 끝나고 아무것도 듣지 않는다. */
  start(id: number, locale: string): Promise<void>;
  stop(id: number): Promise<void>;
  cancel(id: number): Promise<void>;
  addListener<K extends keyof DictationEvents>(event: K, listener: (event: DictationEvents[K]) => void): {remove(): void};
}

/** 부품이 없는 판(옛 앱 · 시험)에서는 null 이다. */
export const dictationNative = requireOptionalNativeModule<MomoDictationNative>('MomoDictation');

/** 말을 쓰던 글 **뒤에** 붙인다. 쓰던 글은 한 글자도 바꾸지 않고, 사이가 붙어 있을 때만 빈칸 하나를 둔다. */
export function joinSpoken(draft: string, spoken: string): string {
  const words = spoken.trim();
  if (words === '' || draft === '') return draft + words;
  return /\s$/.test(draft) ? draft + words : `${draft} ${words}`;
}
