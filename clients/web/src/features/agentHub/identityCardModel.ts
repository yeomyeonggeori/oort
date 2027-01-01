import { ApiError } from "@momo/core/lib/api";

// 에이전트 프로필 카드의 판정 (#3821, #3729 흡수). 화면은 이 파일의 답만 그린다. 누가 고칠 수 있는지는
// 폰과 같은 코어 판정(`canEditAgentIdentity`)이다.

/**
 * 까닭이 정해진 거절을 해요체 한 문장으로. 서버 문장은 영어이므로 상태로 갈라 말한다. 그 밖의 실패는 `null` 이고
 * 화면이 「저장하지 못했어요 · 다시」로 말한다.
 */
export function renameErrorCopy(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  switch (error.status) {
    case 400:
      return "이름은 비어 있지 않아야 하고 100자를 넘을 수 없어요. 다시 적어 주세요.";
    case 403:
      return "이 에이전트의 소유자나 관리자만 이름을 바꿀 수 있어요.";
    case 404:
      return "에이전트를 찾을 수 없어요. 목록을 새로 고친 뒤 다시 시도해 주세요.";
    case 409:
      return "다른 멤버가 쓰고 있거나 비슷해 보이는 이름이에요. 다른 이름으로 적어 주세요.";
    default:
      return null;
  }
}

/** 입력이 저장할 만한 변경인가: 앞뒤 공백을 걷은 값이 비지 않고 현재 이름과 달라야 한다. */
export function renameDraftState(
  draft: string,
  current: string
): { name: string; savable: boolean } {
  const name = draft.trim();
  return { name, savable: name !== "" && name !== current.trim() };
}
