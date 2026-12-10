// @vitest-environment jsdom
// #6804: 웹 스레드 답글의 배선. ① 실패한 뒤 글을 고치지 않고 다시 누르면 실패한 그 열쇠로 나간다. ② 입력창이 붙든 10초 동안은 다시 보내도 되는
// 실패를 같은 열쇠로 스스로 다시 보낸다(판정 · 간격은 채널의 보내기 줄과 같은 코어). 시계는 가짜다.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import type { SendBundleMessage } from "@momo/core/features/expressions/sendBundle";
import { retryPlan, sendQuietly, type FailedThreadReply } from "./threadReplyRetry";

const where = { channelId: "c1", rootId: "r1" };
const text = (clientMsgId: string, body: string): SendBundleMessage => ({ clientMsgId, body, role: "text" });
const planned = [text("new-1", "답글")];
const failed: FailedThreadReply = { ...where, messages: [text("old-1", "답글")], attachmentIds: ["f1"], suppressUnfurl: false };

describe("고치지 않고 다시 누르면 같은 열쇠", () => {
  it("같은 스레드 · 같은 글 · 같은 첨부 · 같은 링크 선택이면 실패한 열쇠를 쓴다", () => {
    expect(retryPlan(planned, failed, where, ["f1"], false)).toBe(failed.messages);
  });

  it("글 · 첨부 · 링크 선택 · 스레드 중 하나라도 다르면 새 열쇠(짠 그대로)", () => {
    expect(retryPlan([text("new-1", "고친 답글")], failed, where, ["f1"], false)).toEqual([text("new-1", "고친 답글")]);
    expect(retryPlan(planned, failed, where, [], false)).toBe(planned);
    expect(retryPlan(planned, failed, where, ["f1"], true)).toBe(planned);
    expect(retryPlan(planned, failed, { ...where, rootId: "r2" }, ["f1"], false)).toBe(planned);
    expect(retryPlan(planned, null, where, ["f1"], false)).toBe(planned);
  });
});

describe("입력창이 붙든 10초 동안 스스로 다시 보낸다", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const deps = (online: boolean | null = true) => ({
    now: () => Date.now(),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    random: () => 0,
    deviceOnline: () => online,
  });

  it("닿지 못함 두 번 뒤 성공: 요청 3건(0 · 0.4 · 1.2초), 같은 요청 함수(같은 열쇠)로 끝난다", async () => {
    const at: number[] = [];
    const t0 = Date.now();
    let n = 0;
    const attempt = vi.fn(async () => {
      at.push(Date.now() - t0);
      n += 1;
      if (n < 3) throw new NetworkError("unreachable", 15_000);
      return { id: "reply" };
    });
    const done = sendQuietly(attempt, deps());
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(done).resolves.toEqual({ id: "reply" });
    expect(at).toEqual([0, 400, 1_200]);
  });

  it("10초 안에 끝나지 않으면 마지막 실패를 던진다(그 뒤 요청 0건)", async () => {
    const attempt = vi.fn(async () => {
      throw new NetworkError("unreachable", 15_000);
    });
    const done = sendQuietly(attempt, deps()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await done).toBeInstanceOf(NetworkError);
    // 0 · 0.4 · 1.2 · 2.8 · 6.0초 - 다음(12.4초)은 10초 밖이라 내지 않는다.
    expect(attempt).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempt).toHaveBeenCalledTimes(5);
  });

  it("거절(4xx)은 다시 보내지 않고 곧바로 던진다", async () => {
    const attempt = vi.fn(async () => {
      throw new ApiError(404, "gone");
    });
    const done = sendQuietly(attempt, deps()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    expect(await done).toBeInstanceOf(ApiError);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("서버가 직접 낸 5xx는 세 번째에 던진다", async () => {
    const attempt = vi.fn(async () => {
      throw new ApiError(500, "boom");
    });
    const done = sendQuietly(attempt, deps()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toBeInstanceOf(ApiError);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("답이 오지 않는 요청은 마감(15초)에 끝나고, 그때는 10초가 지나 다시 내지 않는다", async () => {
    const attempt = vi.fn(() => new Promise<never>(() => undefined));
    const done = sendQuietly(attempt, deps()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await done).toBeInstanceOf(NetworkError);
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
