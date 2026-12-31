// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { createDeferred } from "@momo/core/testkit";
import { AttachmentList, useHoldForRowCards } from "./lazyRowCards";

const received = createDeferred<void>();
vi.mock("./AttachmentList", async () => {
  await received.promise;
  return { AttachmentList: () => null };
});

const directory = makeDirectory([]);
function messages(photo: boolean) {
  return [{ id: "m", channelId: "c", authorMemberId: "a", type: "text", body: "hello", attachments: photo ? [{}] : [] }] as unknown as Message[];
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("이미 읽던 대화에 사진이 와도 다시 가리지 않는다", () => {
  const view = renderHook((photo) => useHoldForRowCards(messages(photo), true, directory), { initialProps: false });
  expect(view.result.current).toBe(false);
  view.rerender(true);
  expect(view.result.current).toBe(false);
});

it("받는 데 4초가 넘으면 사진을 기다리지 않고 글을 보여 준다", () => {
  vi.useFakeTimers();
  const view = renderHook(() => useHoldForRowCards(messages(true), true, directory));
  expect(view.result.current).toBe(true);
  act(() => vi.advanceTimersByTime(4000));
  expect(view.result.current).toBe(false);
});

it("첫 사진이 있는 대화는 첨부 목록을 받는 동안만 기다리고, 미리 받은 뒤에는 바로 선다", async () => {
  const usePhotoHold = () => useHoldForRowCards(messages(true), true, directory);
  const view = renderHook(usePhotoHold);
  expect(view.result.current).toBe(true);
  await act(async () => {
    received.resolve();
    await AttachmentList.preload();
  });
  expect(view.result.current).toBe(false);
  expect(renderHook(usePhotoHold).result.current).toBe(false);
});
