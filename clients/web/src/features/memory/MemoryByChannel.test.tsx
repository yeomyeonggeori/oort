// @vitest-environment jsdom

import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";

const mocks = vi.hoisted(() => ({ topics: vi.fn(), items: vi.fn(), archived: [] as unknown[] }));
vi.mock("@momo/core/features/memory/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/memory/api")>()),
  readWorkspaceMemoryTopicsPage: (...args: unknown[]) => mocks.topics(...args),
  listMemoryItems: (...args: unknown[]) => mocks.items(...args),
}));
const PAY = "00000000-0000-7000-8000-000000000201";
const DESIGN = "00000000-0000-7000-8000-000000000202";
const OLD = "00000000-0000-7000-8000-000000000203";
vi.mock("@/features/workspace/useWorkspace", () => ({
  useChannels: () => ({ groups: { channels: [{ id: "00000000-0000-7000-8000-000000000201", name: "결제" }, { id: "00000000-0000-7000-8000-000000000202", name: "디자인" }], dms: [] } }),
}));
vi.mock("@/features/channels/useChannelArchive", () => ({ useArchivedChannels: () => ({ channels: mocks.archived, pending: false }) }));

import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { MemoryByChannel } from "./MemoryByChannel";

const locale = await koreanLocaleForTest();

const item = (id: string, channelId: string, body: string, at: number) => ({
  id, channelId, spaceKind: "channel", kind: "decision", origin: "curated", body, validFromMs: at, recordedAtMs: at, confidence: 1, sourceCount: 1,
});
const topic = (id: string, channelId: string, name: string, at: number, summary?: string) => ({ id, channelId, depth: 0, name, path: [name], itemCount: 3, latestItemAtMs: at, evidence: [], summary });
const show = () =>
  render(createElement(LocaleProvider, { locale, children: createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
    createElement(MemoryRouter, null, createElement(MemoryByChannel, { workspaceId: "w", memberId: "m", empty: "비어 있음" }))) }));
const groups = async () => (await screen.findAllByTestId("memory-channel-group")).map((g) => [within(g).getByRole("heading").textContent, within(g).getAllByRole("link").length]);

beforeEach(() => {
  mocks.archived = [];
  mocks.topics.mockReset().mockRejectedValue(new ApiError(404, "not found"));
  mocks.items.mockReset().mockResolvedValue({ items: [] });
});
afterEach(cleanup);

it("주제 읽기가 꺼진 서버에서도 저장된 기억이 채널별로, 새것이 있는 채널부터 선다", async () => {
  mocks.items.mockResolvedValue({ items: [
    item("i5", DESIGN, "단추는 둥글게", 500), item("i4", PAY, "두 번 안에 끝낸다", 400), item("i3", PAY, "사진으로도 등록", 300), item("i2", PAY, "해외 카드 먼저", 200), item("i1", PAY, "환불은 뒤", 100),
  ] });
  show();
  // 한 채널에 세 줄과 「더 보기」까지다.
  expect(await groups()).toEqual([["# 디자인", 1], ["# 결제", 4]]);
  expect(screen.getByText("두 번 안에 끝낸다").closest("a")?.getAttribute("href")).toBe(`/memory?channel=${PAY}&item=i4`);
  expect(screen.queryByText("환불은 뒤")).toBeNull();
  expect(screen.getByTestId("memory-channel-more").getAttribute("href")).toBe(`/memory?channel=${PAY}`);
});

it("주제가 있는 채널은 주제로, 아직 없는 채널은 저장된 기억으로 선다", async () => {
  mocks.topics.mockResolvedValue({ channels: [{ channelId: PAY.toUpperCase(), topics: [topic("t1", PAY, "간편결제", 900, "두 번 안에 끝내기로 했어요")] }], hasMore: false, pagesRead: 1 });
  mocks.items.mockResolvedValue({ items: [item("i1", PAY, "두 번 안에 끝낸다", 400), item("i2", DESIGN, "단추는 둥글게", 300)] });
  show();
  await screen.findByText("두 번 안에 끝내기로 했어요");
  await screen.findByText("단추는 둥글게");
  expect(await groups()).toEqual([["# 결제", 1], ["# 디자인", 1]]);
  expect(screen.queryByText("두 번 안에 끝낸다")).toBeNull();
});

it("보관된 채널의 기억은 보관됐다고 말하고, 내가 모르는 채널은 이름을 지어내지 않는다", async () => {
  mocks.archived = [{ id: OLD, name: "옛-출시" }];
  mocks.items.mockResolvedValue({ items: [item("i1", OLD, "끝난 일", 400), item("i2", "00000000-0000-7000-8000-000000000299", "남은 일", 300)] });
  show();
  expect((await groups()).map(([name]) => name)).toEqual(["# 옛-출시 · 보관됨", "채널"]);
});

it("아무것도 없으면 빈 화면이, 못 읽으면 다시 시도가 선다", async () => {
  const { unmount } = show();
  await screen.findByText("비어 있음");
  unmount();
  mocks.items.mockRejectedValue(new ApiError(500, "boom"));
  show();
  await screen.findByTestId("memory-by-channel-error", undefined, { timeout: 4000 });
  await waitFor(() => expect(screen.queryByText("비어 있음")).toBeNull());
});
