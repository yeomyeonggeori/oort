import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../lib/api";
import { findAnswer } from "./findAnswer";

const fetchMessages = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (original) => ({ ...(await original<typeof import("../../lib/api")>()), fetchMessages }));

const message = (id: string, seq: number, rootId?: string) => ({ id, seq, ...(rootId === undefined ? {} : { rootId }) }) as Message;
afterEach(() => vi.clearAllMocks());

describe("답이 서 있는 자리 찾기", () => {
  it("스레드 답글이면 앞쪽에 있는 뿌리까지 찾는다", async () => {
    fetchMessages
      .mockResolvedValueOnce({ messages: [message("ANSWER", 300, "root")], nextBefore: 200 })
      .mockResolvedValueOnce({ messages: [message("root", 120)], nextBefore: 100 });
    const found = await findAnswer("ws", "ch", "answer");
    expect(found?.message.seq).toBe(300);
    expect(found?.root?.seq).toBe(120);
    expect(fetchMessages).toHaveBeenLastCalledWith("ws", "ch", { limit: 200, before: 200 });
  });

  it("채널에 선 글이면 뿌리가 없고, 더 읽지 않는다", async () => {
    fetchMessages.mockResolvedValue({ messages: [message("answer", 300)], nextBefore: 200 });
    expect(await findAnswer("ws", "ch", "answer")).toEqual({ message: message("answer", 300), root: null });
    expect(fetchMessages).toHaveBeenCalledOnce();
  });

  it("없는 글을 찾아 끝없이 걷지 않는다", async () => {
    fetchMessages.mockImplementation(async (_ws, _ch, query) => ({ messages: [message("other", 1)], nextBefore: (query.before ?? 1_000) - 1 }));
    expect(await findAnswer("ws", "ch", "answer")).toBeNull();
    expect(fetchMessages).toHaveBeenCalledTimes(8);
  });
});
