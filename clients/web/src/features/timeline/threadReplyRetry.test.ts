// @vitest-environment jsdom
// #6804 → #6897: 웹 스레드 답글의 배선. ① 실패한 뒤 글을 고치지 않고 다시 누르면 실패한 그 열쇠로 나간다. ② 입력창은 보내기 줄을 지켜보기만 한다:
// 확정 · 실패 · 조용한 기간(10초)의 끝을 한 번 알리고, 입력창이 내려간 뒤에는 그 입력창 쪽을 부르지 않는다(저장소 정리만 간다). 다시 보낼지 ·
// 간격 · 요청 수는 줄(`sendLine.test.ts`의 「스레드 답글」)이 잰다. 시계는 가짜다.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Message } from "@momo/core/lib/api";
import type { SendBundleMessage } from "@momo/core/features/expressions/sendBundle";
import type { SendLine, SendLineEvent } from "./sendLine";
import { retryPlan, watchThreadReply, type FailedThreadReply, type ThreadReplyEnd } from "./threadReplyRetry";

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

/** 줄 흉내: 상태 · 마지막 오류를 시험이 정하고 사건을 시험이 낸다. 지켜보기가 읽는 네 손만 있다. */
function fakeLine() {
  const states = new Map<string, "active" | "failed" | "rejected" | null>();
  const errors = new Map<string, unknown>();
  const listeners = new Set<(event: SendLineEvent) => void>();
  const line = {
    stateOf: (id: string) => states.get(id) ?? null,
    lastError: (id: string) => errors.get(id),
    subscribe(listener: (event: SendLineEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as SendLine;
  const fire = (event: SendLineEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  return {
    line,
    listeners,
    set(id: string, state: "active" | "failed" | "rejected" | null, error?: unknown) {
      states.set(id, state);
      if (error !== undefined) errors.set(id, error);
      fire({ type: "changed" });
    },
    confirm(id: string) {
      states.set(id, null);
      fire({ type: "confirmed", message: { id: `m-${id}` } as Message, row: { clientMsgId: id } as never });
    },
  };
}

function recorder() {
  const ends: ThreadReplyEnd[] = [];
  const views: Array<[number, boolean]> = [];
  const stores: Array<[number, boolean, boolean]> = [];
  return {
    ends,
    views,
    stores,
    handlers: {
      view: {
        confirmed: (index: number, _m: Message, last: boolean) => views.push([index, last]),
        ended: (end: ThreadReplyEnd) => ends.push(end),
      },
      store: (index: number, _m: Message, last: boolean, held: boolean) => stores.push([index, last, held]),
    },
  };
}

describe("입력창은 보내기 줄을 지켜보기만 한다 (#6897)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("묶음 두 통이 차례로 확정되면 한 번 `sent`, 저장소 정리는 두 번(마지막만 last) - 그 뒤 구독은 거둔다", () => {
    const fake = fakeLine();
    fake.set("a", "active");
    fake.set("b", "active");
    const rec = recorder();
    watchThreadReply(fake.line, ["a", "b"], rec.handlers);
    fake.confirm("a");
    expect(rec.ends).toEqual([]);
    fake.confirm("b");
    expect(rec.ends).toEqual([{ type: "sent" }]);
    expect(rec.views).toEqual([[0, false], [1, true]]);
    expect(rec.stores).toEqual([[0, false, false], [1, true, false]]);
    expect(fake.listeners.size).toBe(0);
  });

  it("거절로 남으면 그 통의 차례와 마지막 오류 그대로 `failed`(문장은 부르는 쪽이 코어 판정으로 고른다)", () => {
    const fake = fakeLine();
    fake.set("a", "active");
    const rec = recorder();
    watchThreadReply(fake.line, ["a"], rec.handlers);
    const gone = new ApiError(404, "gone");
    fake.set("a", "rejected", gone);
    expect(rec.ends).toEqual([{ type: "failed", index: 0, cause: gone }]);
    expect(fake.listeners.size).toBe(0);
  });

  it("확정 없이 줄에서 사라지면 실패다(조용히 끝나지 않는다)", () => {
    const fake = fakeLine();
    fake.set("a", "active");
    const rec = recorder();
    watchThreadReply(fake.line, ["a"], rec.handlers);
    fake.set("a", null);
    expect(rec.ends).toEqual([{ type: "failed", index: 0, cause: undefined }]);
  });

  it("10초 안에 끝나지 않으면 `quiet` 한 번 - 그 뒤의 확정은 입력창 쪽을 부르지 않고, 글을 쥔 입력창이라 저장소도 비우지 않는다(held)", async () => {
    const fake = fakeLine();
    fake.set("a", "active");
    const rec = recorder();
    watchThreadReply(fake.line, ["a"], rec.handlers);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(rec.ends).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(rec.ends).toEqual([{ type: "quiet", index: 0, cause: undefined }]);
    fake.confirm("a");
    expect(rec.ends).toHaveLength(1);
    expect(rec.views).toEqual([]);
    expect(rec.stores).toEqual([[0, true, true]]);
  });

  it("입력창이 내려간 뒤(`detach`): 입력창 쪽은 한 번도 부르지 않고(조용한 기간도 없음), 확정되면 저장소는 정리한다", async () => {
    const fake = fakeLine();
    fake.set("a", "active");
    const rec = recorder();
    const watch = watchThreadReply(fake.line, ["a"], rec.handlers);
    watch.detach();
    await vi.advanceTimersByTimeAsync(60_000);
    fake.confirm("a");
    expect(rec.ends).toEqual([]);
    expect(rec.views).toEqual([]);
    expect(rec.stores).toEqual([[0, true, false]]);
    expect(fake.listeners.size).toBe(0);
  });
});
