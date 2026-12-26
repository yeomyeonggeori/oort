import {requireOptionalNativeModule} from 'expo-modules-core';

// =============================================================================
// 서버의 답을 기기에 두는 자리 (#4253, `modules/momo-answer-store-native`).
//
// 무엇을 두는지는 네이티브가 정한다: 서버가 얼마 동안 두어도 된다고 말한 그림만. 여기서는 사람이 그 서버를 떠났다고 알리는 일만 한다.
// 부품이 없는 판(시험)에서는 아무 일도 하지 않는다.
// =============================================================================

const native = requireOptionalNativeModule<{forget(): void}>('MomoAnswerStore');

/** 세션의 끝: 두었던 그림과 쿠키, 임시 폴더를 지나던 파일을 비운다. 떠나기 전에 부탁한 답은 늦게 와도 남지 않는다. */
export function forgetServerAnswers(): void {
  native?.forget();
}
