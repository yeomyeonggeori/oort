import type { PlainMessageKey } from "@momo/core/i18n";
import { ApiError } from "@momo/core/lib/api";
import { errorMessageKey } from "@momo/core/features/settings/model";
import { inviteRefusalKey } from "@momo/core/features/settings/inviteShare";

// =============================================================================
// Invite issue failure copy. Shared by settings › 멤버와 초대, the member tab's
// 멤버 추가 and onboarding S2 so a 5xx without a body never paints "HTTP 503" as
// the sentence.
//
// 서버가 까닭을 대고 거절하면(400 · 403) 그 까닭을 사전의 말로 옮긴다(`inviteRefusalKey`, ADR-0243 D13): 관리자 초대는 소유자만 ·
// 한 명 · 7일, 그 밖의 초대는 30일, 게스트 초대는 멈춤(ADR-0128 D1). 화면이 그런 초대를 권하지 않아도 낡은 탭과 방금 바뀐 역할로는
// 닿는 길이다. 서버의 영어 문장은 쓰지 않는다. 사전 키는 호출한 화면이 `formatMessage`로 읽는다.
// =============================================================================

export const INVITE_ISSUE_ERROR_KEY = "settings.invite.issueFailed";

/** The diagnostic status line kept beside the sentence (a protocol token, the same in every language). */
function httpStatusLine(status: number): string {
  return `HTTP ${status}`;
}

export type InviteIssueErrorCopy = { key: PlainMessageKey; detail?: string };

export function inviteIssueErrorCopy(error: unknown): InviteIssueErrorCopy {
  const refusal = inviteRefusalKey(error);
  if (refusal !== null) return { key: refusal };
  // 서버 원문 대신 상태 번호로만 진단용 보조 문구를 만든다.
  if (error instanceof ApiError) {
    return { key: INVITE_ISSUE_ERROR_KEY, detail: httpStatusLine(error.status) };
  }
  return { key: errorMessageKey(error) };
}
