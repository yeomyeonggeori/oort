import { describe, expect, it } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import { ERROR_MESSAGE_UNREACHABLE } from "@momo/core/features/settings/model";
import { INVITE_ISSUE_ERROR_KEY, inviteIssueErrorCopy } from "./inviteIssueError";
import { koreanFormatMessage } from "@/testing/koLocale";

// #5221: 초대 링크를 만들지 못했을 때 화면은 서버의 영어 문장을 말하지 않는다. 이 화면의 안내(무엇이 안 됐고 어디서 다시 하는지)가
// 문장이고, 서버가 답한 상태는 진단용 보조(detail)로만 남는다. 응답이 없던 실패는 분류 문장이다.

describe("inviteIssueErrorCopy", () => {
  // 지키는 것: 서버가 준 문장(영어 검증 문장·내부 사정)은 어떤 상태에서도 문장으로 나가지 않는다.
  it("서버가 답한 거절은 서버의 문장이 아니라 이 화면의 안내를 말하고 상태는 보조로만 남긴다", () => {
    for (const [status, wire] of [
      [400, "maxUses must be between 1 and 100"],
      [429, "too many invites"],
      [503, "HTTP 503"],
    ] as const) {
      const copy = inviteIssueErrorCopy(new ApiError(status, wire));
      expect(copy.key).toBe(INVITE_ISSUE_ERROR_KEY);
      expect(copy.message).toBeUndefined();
      const sentence = koreanFormatMessage(INVITE_ISSUE_ERROR_KEY);
      expect(sentence).toBe("초대 링크를 만들지 못했어요. 설정 › 멤버와 초대에서 다시 시도하세요.");
      expect(sentence).not.toContain(wire === "HTTP 503" ? "HTTP" : wire);
      expect(copy.detail).toBe(wire === "HTTP 503" ? "HTTP 503" : `HTTP ${status}`);
    }
  });

  // 지키는 것: 응답이 없던 실패는 닫힌 분류 문장이다.
  it("응답이 없던 실패는 서버에 닿지 못함 문장이다", () => {
    expect(inviteIssueErrorCopy(new NetworkError("unreachable", 15_000))).toEqual({
      message: ERROR_MESSAGE_UNREACHABLE,
      detail: undefined,
    });
  });

  // 지키는 것: 서버가 까닭을 대고 거절하면 그 까닭을 사전의 말로 옮긴다(서버 영어도, 「다시 시도하세요」도 아니다).
  it.each([
    [400, "guest_invites_paused", "게스트 초대는 채널별 초대가 준비될 때까지 잠시 멈춰 있어요."],
    [403, "invite_owner_required", "관리자 초대는 소유자만 만들 수 있어요."],
    [400, "admin_invite_one_person", "관리자 초대는 한 명만 들어올 수 있어요."],
    [400, "admin_invite_expiry_too_far", "관리자 초대는 7일까지만 쓸 수 있어요."],
    [400, "invite_expiry_too_far", "초대는 30일까지만 쓸 수 있어요."],
    [403, undefined, "초대 링크는 워크스페이스 소유자나 관리자만 발급할 수 있어요."],
  ])("%i %s 은 그 까닭을 말한다", (status, code, sentence) => {
    const copy = inviteIssueErrorCopy(new ApiError(status, "server's own English", code));
    expect(copy.key && koreanFormatMessage(copy.key)).toBe(sentence);
    expect(copy.message).toBeUndefined();
  });
});
