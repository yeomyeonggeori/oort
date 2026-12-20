import { ApiError } from "@momo/core/lib/api";
import {
  MEMBER_AVATAR_MAX_BYTES,
  MEMBER_AVATAR_MIMES,
} from "@momo/core/lib/api";
import type { PlainMessageKey } from "@momo/core/i18n";

// 내 프로필 사진(ADR-0161 증보 2026-10-01, #3277)의 말: 서버를 부르기 전의 검사와
// 서버가 돌려주는 코드별 해요체 문구. 화면은 이 모듈이 돌려준 사전 키를 그 자리의 언어로 그린다.

/** 파일을 고른 직후, 서버를 부르기 전에 거른다. 통과하면 `null`. */
export function memberAvatarPickError(file: {
  type: string;
  size: number;
}): PlainMessageKey | null {
  if (!(MEMBER_AVATAR_MIMES as readonly string[]).includes(file.type)) {
    return "settings.avatar.typeInvalid";
  }
  if (file.size <= 0) return "settings.avatar.empty";
  if (file.size > MEMBER_AVATAR_MAX_BYTES) {
    return "settings.avatar.tooLarge";
  }
  return null;
}

const GENERIC = "settings.avatar.uploadFailed" satisfies PlainMessageKey;

/** 업로드·완료 단계의 서버 오류를 사람 말로. */
export function memberAvatarUploadError(error: unknown): PlainMessageKey {
  if (!(error instanceof ApiError)) return GENERIC;
  switch (error.status) {
    case 413:
      return "settings.avatar.tooLarge";
    case 422:
      return "settings.avatar.unusable";
    case 409:
      return "settings.avatar.conflict";
    case 429:
      return "settings.avatar.tooOften";
    default:
      return GENERIC;
  }
}

export function memberAvatarRemoveError(): PlainMessageKey {
  return "settings.avatar.removeFailed";
}
