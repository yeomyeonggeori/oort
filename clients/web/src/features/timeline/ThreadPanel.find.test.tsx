// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { RealtimeHandle } from "@/lib/realtime";
import { resetEscapeLayers } from "@/design/ui/escapeLayer";
import { ThreadPanel } from "./ThreadPanel";

const fetchThreadReplies = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchThreadReplies,
}));
// 이 시험이 보는 것은 판과 찾기다. 행은 실제 본문만 그린다.
vi.mock("./MessageRow", async () => {
  const { MessageBody } = await import("./MessageBody");
  return {
    MessageRow: ({ message }: { message: Message }) =>
      createElement(
        "article",
        { "data-testid": "timeline-message", "data-message-id": message.id },
        createElement(MessageBody, { body: message.body ?? "", foldKey: message.id })
      ),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const msg = (seq: number, body: string) => ({ id: `m${seq}`, channelId: "ch", seq, body, authorMemberId: "a", createdAtMs: seq }) as Message;
const ROOT = msg(10, "**배포** 일정 공유해요");

let root: Root;
let host: HTMLElement;
let onSubscribed: () => void;
const onClose = vi.fn();
const get = <T extends HTMLElement>(testId: string) => host.querySelector<T>(`[data-testid="${testId}"]`);
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

function key(target: EventTarget, init: KeyboardEventInit) {
  act(() => void target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
}

function type(text: string) {
  const input = get<HTMLInputElement>("find-input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  Element.prototype.scrollIntoView = vi.fn();
  onClose.mockReset();
  fetchThreadReplies.mockReset();
  fetchThreadReplies.mockImplementation(async (_ws, _ch, _root, cursor) =>
    cursor === undefined
      ? { messages: [msg(11, "확인했어요")], nextCursor: 11 }
      : { messages: [msg(12, "배포 점검 끝")] }
  );
  const realtime = {
    subscribeChannel: (_ws: string, _ch: string, handlers: { onSubscribed: () => void }) => {
      onSubscribed = handlers.onSubscribed;
      return () => undefined;
    },
  } as unknown as RealtimeHandle;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(ThreadPanel, {
          workspaceId: "ws",
          channelId: "ch",
          root: ROOT,
          directory: makeDirectory([]),
          channels: [],
          realtime,
          onClose,
        })
      )
    )
  );
  await settle();
  const mac = /mac/i.test(navigator.platform || navigator.userAgent);
  key(get("thread-close")!, { key: "f", code: "KeyF", metaKey: mac, ctrlKey: !mac });
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetEscapeLayers();
});

describe("스레드 안에서 찾기 (#6676)", () => {
  it("⌘F가 이 스레드의 찾기 줄을 열고, 남은 쪽의 답글까지 찾아 강조하고 옮긴다", async () => {
    expect(document.activeElement).toBe(get("find-input"));
    type("배포");
    await settle();
    expect(get("find-position")?.textContent).toBe("1 / 2");
    const marks = [...host.querySelectorAll('[data-testid="find-match"]')];
    expect(marks.map((mark) => mark.closest("article")?.dataset.messageId)).toEqual(["m10", "m12"]);

    key(get("find-input")!, { key: "Enter" });
    expect(get("find-position")?.textContent).toBe("2 / 2");
    // 끝에서는 더 가지 않고, Shift+Enter는 돌아온다.
    key(get("find-input")!, { key: "ArrowUp" });
    expect(get("find-position")?.textContent).toBe("2 / 2");
    key(get("find-input")!, { key: "Enter", shiftKey: true });
    expect(get("find-position")?.textContent).toBe("1 / 2");
  });

  it("찾는 동안 목록을 다시 읽어도 뒤쪽 답글이 빠지지 않는다", async () => {
    type("배포");
    await settle();
    act(() => onSubscribed());
    await settle();
    await settle();
    expect(get("find-position")?.textContent).toBe("1 / 2");
  });

  it("Esc는 찾기 줄만 닫고 강조를 걷는다. 한글 조합 중의 Esc는 아무것도 닫지 않는다", async () => {
    type("배포");
    await settle();
    const input = get("find-input")!;
    act(() => void input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    key(input, { key: "Escape", isComposing: true });
    act(() => void input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
    expect(get("find-bar")).not.toBeNull();

    key(input, { key: "Escape" });
    expect(get("find-bar")).toBeNull();
    expect(get("find-match")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="thread-panel"]')?.contains(document.activeElement)).toBe(true);
  });

  it("없으면 없다고 말하고, 답글을 못 읽었으면 다시 시도할 수 있다", async () => {
    type("없는말");
    await settle();
    expect(get("find-status")?.textContent).toBe("No results");
    fetchThreadReplies.mockRejectedValueOnce(new Error("down"));
    act(() => onSubscribed());
    await settle();
    expect(get("find-trouble")?.dataset.trouble).toBe("error");
    act(() => get("find-retry")!.click());
    await settle();
    expect(get("find-trouble")).toBeNull();
  });
});
