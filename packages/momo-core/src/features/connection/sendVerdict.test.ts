import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import { NetworkError, type RestOutcome } from "../../lib/http";
import { isSendRequestOutcome, judgeSendFailure, sendFailureKindOfReason } from "./sendVerdict";

// 실패 판정 한 곳(#6720). 상태 코드는 글자 그대로 단정한다.

describe("보내기 실패의 갈래", () => {
  it("응답 없음 · 시간 초과는 다시 보낸다(기기가 꺼져 있으면 오프라인 이유)", () => {
    expect(judgeSendFailure(new NetworkError("unreachable", 15_000), true)).toEqual({ action: "retry", reason: "server" });
    expect(judgeSendFailure(new NetworkError("timeout", 15_000), null)).toEqual({ action: "retry", reason: "server" });
    expect(judgeSendFailure(new NetworkError("unreachable", 15_000), false)).toEqual({ action: "retry", reason: "offline" });
  });

  it("502 · 504 · 코드 없는 503 · 408은 다시 보낸다", () => {
    for (const status of [502, 504, 503, 408]) {
      expect(judgeSendFailure(new ApiError(status, "x"), true)).toEqual({ action: "retry", reason: "server" });
    }
  });

  it("429는 서버가 말한 초를 따르고, 말하지 않았으면 사다리를 따른다", () => {
    expect(judgeSendFailure(new ApiError(429, "x", "rate_limited", 3), true)).toEqual({ action: "retryAfter", waitMs: 3_000 });
    expect(judgeSendFailure(new ApiError(429, "x"), true)).toEqual({ action: "retry", reason: "busy" });
  });

  it("그 밖의 5xx(500, 코드 있는 503)는 세 번까지만", () => {
    expect(judgeSendFailure(new ApiError(500, "x"), true)).toEqual({ action: "retryLimited" });
    expect(judgeSendFailure(new ApiError(503, "x", "storage_unavailable"), true)).toEqual({ action: "retryLimited" });
  });

  it("그 밖의 4xx는 다시 보내지 않고, 갈래는 상태 코드로만 가른다", () => {
    expect(judgeSendFailure(new ApiError(403, "x"), true)).toEqual({ action: "reject", reason: "forbidden" });
    expect(judgeSendFailure(new ApiError(404, "x"), true)).toEqual({ action: "reject", reason: "notFound" });
    for (const status of [400, 401, 409, 413, 422]) {
      expect(judgeSendFailure(new ApiError(status, "x"), true)).toEqual({ action: "reject", reason: "rejected" });
    }
  });

  it("나가기 전 대화의 글(409 message_before_leave)은 조용히 지운다. 같은 코드라도 409가 아니면 아니다", () => {
    expect(judgeSendFailure(new ApiError(409, "x", "message_before_leave"), true)).toEqual({ action: "drop" });
    expect(judgeSendFailure(new ApiError(500, "x", "message_before_leave"), true)).toEqual({ action: "retryLimited" });
  });

  it("알 수 없는 오류는 다시 보내지 않는다", () => {
    expect(judgeSendFailure(new Error("boom"), true)).toEqual({ action: "fail" });
  });

  it("이유를 지금의 원인 한 줄로 접는다", () => {
    expect(sendFailureKindOfReason("offline")).toBe("offline");
    expect(sendFailureKindOfReason("server")).toBe("server");
    expect(sendFailureKindOfReason("busy")).toBe("rejected");
    expect(sendFailureKindOfReason("forbidden")).toBe("rejected");
    expect(sendFailureKindOfReason("unknown")).toBeNull();
  });
});

describe("보내기 길의 REST 결과", () => {
  const outcome = (method: string, target: string): RestOutcome => ({ kind: "response", at: 0, method, target, status: 201 });
  it("POST …/channels/{id}/messages만 보내기 길이다", () => {
    expect(isSendRequestOutcome(outcome("POST", "http://s/v1/workspaces/w/channels/c/messages"))).toBe(true);
    expect(isSendRequestOutcome(outcome("GET", "http://s/v1/workspaces/w/channels/c/messages"))).toBe(false);
    expect(isSendRequestOutcome(outcome("POST", "http://s/v1/workspaces/w/messages/m/unfurls"))).toBe(false);
    expect(isSendRequestOutcome(outcome("GET", "http://s/healthz"))).toBe(false);
  });
});
