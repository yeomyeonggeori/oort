// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import * as cards from "@/features/timeline/lazyRowCards";
import { channelsQueryKey } from "@/features/workspace/useWorkspace";
import { preloadWhenIdle } from "@/lib/preloadWhenIdle";
import { PreloadAfterChannels } from "./PreloadAfterChannels";

vi.mock("@/lib/preloadWhenIdle", () => ({ preloadWhenIdle: vi.fn() }));

it("이 공간의 목록을 받은 뒤에만 카드 조각을 모두 예약하고 떠나면 멈춘다", async () => {
  const client = new QueryClient();
  const stop = vi.fn();
  vi.mocked(preloadWhenIdle).mockReturnValue(stop);
  client.setQueryData(channelsQueryKey("other"), []);
  const view = render(
    <QueryClientProvider client={client}>
      <PreloadAfterChannels workspaceId="here" />
    </QueryClientProvider>
  );
  expect(client.isFetching()).toBe(0);
  expect(preloadWhenIdle).not.toHaveBeenCalled();
  client.setQueryData(channelsQueryKey("here"), []);
  await waitFor(() => expect(preloadWhenIdle).toHaveBeenCalledWith(expect.arrayContaining([
    cards.StartCards, cards.AttachmentList, cards.UnfurlCards, cards.UnfurlCard, cards.AgentCard,
    cards.ArtifactCard, cards.MemoryReceiptChip, cards.RunProposalCards, cards.MissedSummary,
  ]), 2_000));
  view.unmount();
  expect(stop).toHaveBeenCalledOnce();
  client.clear();
});
