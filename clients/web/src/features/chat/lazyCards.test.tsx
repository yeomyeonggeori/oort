// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { COMMAND_SUGGEST_PROP_KEY } from "@momo/core/features/timeline/commandSuggest";

// 제안 카드의 묶음을 기다리는 동안 대화를 세우지 않는 규칙 (#8029).

const received = vi.hoisted(() => ({ finish: () => {}, fail: () => {} }));
vi.mock("./SettingsOpenCard", () => new Promise((resolve, reject) => {
  received.finish = () => resolve({ CommandSuggestion: () => null });
  received.fail = () => reject(new TypeError("refused"));
}));

const message = (channelId: string, suggests: boolean) =>
  ({ id: `${channelId}-${suggests}`, channelId, props: suggests ? { [COMMAND_SUGGEST_PROP_KEY]: {} } : {} }) as unknown as Message;

let Room: (props: { messages: Message[]; ready?: boolean }) => React.ReactNode;
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  const { useHoldForSuggestions } = await import("./lazyCards");
  Room = ({ messages, ready = true }) => <output data-testid="held">{String(useHoldForSuggestions(messages, ready))}</output>;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const held = () => screen.getByTestId("held").textContent;
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

it("제안이 없는 대화는 기다리지 않는다", () => {
  render(<Room messages={[message("a", false)]} />);
  expect(held()).toBe("false");
});

it("제안이 있는 대화는 카드가 올 때까지 뼈대로 두고, 오면 함께 세운다", async () => {
  render(<Room messages={[message("a", false), message("a", true)]} />);
  expect(held()).toBe("true");
  await settle();
  received.finish();
  await settle();
  expect(held()).toBe("false");
});

it("4초를 넘기거나 받지 못하면 글부터 세운다", async () => {
  const view = render(<Room messages={[message("a", true)]} />);
  act(() => vi.advanceTimersByTime(4_000));
  expect(held()).toBe("false");
  view.rerender(<Room messages={[message("b", true)]} />);
  expect(held()).toBe("true");
  await settle();
  received.fail();
  await settle();
  expect(held()).toBe("false");
});

it("이미 선 대화에 제안이 와도 다시 가리지 않는다: 글이 있던 대화도, 비어 있던 대화도", () => {
  const view = render(<Room messages={[message("a", false)]} />);
  view.rerender(<Room messages={[message("a", false), message("a", true)]} />);
  expect(held()).toBe("false");
  view.unmount();
  const empty = render(<Room messages={[]} />);
  empty.rerender(<Room messages={[message("c", true)]} />);
  expect(held()).toBe("false");
});
