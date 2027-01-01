// @vitest-environment jsdom
// 켜기 전에 쌓인 글은 목록이 온 뒤 한가할 때 한 번만 묻는다 (#4276).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Channel } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LatestLinesSync } from "./LatestLinesSync";
import { forgetLatestLines, useLatestLines } from "./latestLineStore";

const ROOM = "00000000-0000-4000-8000-000000000001";
const latest = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/sidebar/latest", async (original) => ({
  ...(await original<typeof import("@momo/core/features/sidebar/latest")>()),
  fetchLatestConversations: latest,
}));
vi.mock("@momo/core/lib/api", async (original) => ({
  ...(await original<typeof import("@momo/core/lib/api")>()),
  listChannels: list,
}));

let root: Root;
let text: string | undefined;
function Seen() {
  text = useLatestLines().get(ROOM)?.line?.text;
  return null;
}
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  latest.mockReset().mockResolvedValue({
    [ROOM]: { id: "m5", seq: 5, authorMemberId: "a", createdAtMs: 1, type: "text", edited: false, images: 0, videos: 0, files: 0, text: "켜기 전의 글" },
  });
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  act(() => forgetLatestLines());
  vi.useRealTimers();
});

it("목록이 오기 전에는 묻지 않고, 온 뒤 한가할 때 한 번만 묻는다", async () => {
  let arrive!: (rows: Channel[]) => void;
  list.mockReset().mockReturnValue(new Promise<Channel[]>((done) => (arrive = done)));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const value = { workspaceId: "ws", realtime: null, connStatus: "connected" } as unknown as SessionContextValue;
  act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(SessionProvider, { value }, createElement(LatestLinesSync), createElement(Seen))
        )
      )
    )
  );
  await pass(10_000);
  expect(latest).not.toHaveBeenCalled();
  const rows: Channel[] = [{ id: ROOM, workspaceId: "ws", kind: "public", name: "출시", muted: false }];
  await act(async () => arrive(rows));
  await pass(0);
  expect(latest).not.toHaveBeenCalled();
  await pass(5_000);
  expect(latest).toHaveBeenCalledTimes(1);
  expect(text).toBe("켜기 전의 글");
  // 목록을 다시 읽어도 다시 묻지 않는다.
  await act(async () => client.setQueryData(["channels", "ws"], [...rows]));
  await pass(60_000);
  expect(latest).toHaveBeenCalledTimes(1);
  // 끊겼다 이어져도(목록을 못 읽었다가 다시 읽어도) 다시 묻지 않는다.
  list.mockRejectedValueOnce(new Error("offline"));
  await act(async () => client.invalidateQueries({ queryKey: ["channels", "ws"] }));
  await pass(1_000);
  expect(client.getQueryState(["channels", "ws"])?.status).toBe("error");
  list.mockResolvedValue([...rows]);
  await act(async () => client.invalidateQueries({ queryKey: ["channels", "ws"] }));
  await pass(0);
  expect(client.getQueryState(["channels", "ws"])?.status).toBe("success");
  await pass(60_000);
  expect(latest).toHaveBeenCalledTimes(1);
});
