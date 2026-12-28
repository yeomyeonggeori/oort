// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { PANEL_MOTION } from "@/design/motion";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

// 스레드 판을 처음 열 때 받는 동안의 자리 (#8029). 받은 뒤의 판은 `ThreadPanel.*.test.tsx`가 본다.

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchThreadReplies: () => Promise.resolve({ messages: [] }),
}));
vi.mock("./MessageRow", () => ({ MessageRow: () => <div data-testid="thread-root-row" /> }));
vi.mock("./ThreadComposer", () => ({ ThreadComposer: () => null }));
const gate = vi.hoisted(() => ({ asked: 0, open: () => {} }));
vi.mock("./ThreadPanel", async (importOriginal) => {
  gate.asked += 1;
  await new Promise<void>((resolve) => { gate.open = resolve; });
  return importOriginal<typeof import("./ThreadPanel")>();
});

const ko = await koreanLocale();
const ROOT = { id: "00000000-0000-7000-8000-000000000301", channelId: "c", seq: 1, authorMemberId: "a", body: "첫 글", type: "text", state: "sent", createdAtMs: 1, hlcTs: 1, hlcCount: 0 } as Message;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
let Panel: typeof import("./LazyThreadPanel").ThreadPanel;

beforeEach(async () => {
  vi.resetModules();
  gate.asked = 0;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: true, media, addEventListener() {}, removeEventListener() {} }));
  Panel = (await import("./LazyThreadPanel")).ThreadPanel;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Host() {
  const [root, setRoot] = useState<Message | null>(null);
  return (
    <>
      {/* 좁은 창에서 채널은 판에 덮여 `inert`다: 그 안의 초점은 몸으로 떨어진다. */}
      <button type="button" data-testid="open" onClick={() => setRoot(ROOT)}>답글</button>
      <Panel workspaceId="w" channelId="c" root={root} directory={makeDirectory([])} channels={[]} onClose={() => setRoot(null)} />
    </>
  );
}
const mount = () =>
  render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Host /></QueryClientProvider>
    </LocaleProvider>
  );

it("열기 전에는 받지 않는다. 받는 동안 같은 자리에 닫을 수 있는 뼈대가 서고, Esc로 닫으면 연 단추로 돌아간다", async () => {
  mount();
  await settle();
  expect(gate.asked).toBe(0);
  const opener = screen.getByTestId("open");
  opener.focus();
  fireEvent.click(opener);
  const frame = screen.getByTestId("thread-panel-loading");
  expect(frame.className).toContain("thread-pane");
  expect(frame.querySelectorAll('[data-testid="skeleton-row"]').length).toBeGreaterThan(0);
  const close = frame.querySelector("button")!;
  close.focus();
  fireEvent.keyDown(close, { key: "Escape" });
  expect(screen.queryByTestId("thread-panel-loading")).toBeNull();
  await settle();
  expect(document.activeElement).toBe(opener);
});

it("뼈대가 섰던 판은 다시 미끄러져 들어오지 않고, 닫으면 뼈대를 연 단추로 돌아간다", async () => {
  mount();
  const opener = screen.getByTestId("open");
  opener.focus();
  fireEvent.click(opener);
  opener.blur();
  await settle();
  gate.open();
  await vi.waitFor(() => expect(screen.queryByTestId("thread-panel")).not.toBeNull(), 15_000);
  expect(screen.queryByTestId("thread-panel-loading")).toBeNull();
  const moving = PANEL_MOTION.split(/\s+/)[0]!;
  expect([...screen.getByTestId("thread-panel").querySelectorAll("[data-state]")].some((part) => part.classList.contains(moving))).toBe(false);
  await settle();
  fireEvent.click(screen.getByTestId("thread-close"));
  await vi.waitFor(() => expect(document.activeElement).toBe(opener), 5_000);
}, 30_000);
