// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountsInput } from "./aiHubOverviewModel";

// 개요의 「내 도구」 카드와 맨 위 「챙길 것」 카드가 함께 쓰는 이 기기 감지(#6742).

const shell = vi.hoisted(() => ({ detect: vi.fn(), tauri: true }));
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    get IS_TAURI() {
      return shell.tauri;
    },
  };
});
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  detectLocalHarnesses: (...args: unknown[]) => shell.detect(...args),
}));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
const seen: AccountsInput[] = [];

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  shell.tauri = true;
  shell.detect.mockReset().mockResolvedValue([{ id: "codex", installed: true, auth: "needs_login" }]);
  seen.length = 0;
});
afterEach(() => {
  onlineManager.setOnline(true);
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mountTwoReaders(client: QueryClient) {
  const { useOverviewToolsInput } = await import("./useOverviewTools");
  function Reader() {
    seen.push(useOverviewToolsInput());
    return null;
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(createElement(QueryClientProvider, { client }, createElement(Reader), createElement(Reader)));
  });
}

describe("useOverviewToolsInput — 개요 두 카드가 한 감지를 나눠 쓴다", () => {
  it("데스크탑: 두 카드가 함께 서도 셸 감지는 한 번이고, 개요를 다시 열면 새로 묻는다", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountTwoReaders(client);
    await waitFor(() =>
      expect(seen.at(-1)).toEqual({ kind: "desktop", probes: [{ id: "codex", installed: true, auth: "needs_login" }] })
    );
    expect(shell.detect).toHaveBeenCalledTimes(1);
    expect(shell.detect).toHaveBeenCalledWith();

    act(() => root?.unmount());
    root = null;
    host?.remove();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    shell.detect.mockResolvedValue([{ id: "codex", installed: true, auth: "logged_in" }]);
    await mountTwoReaders(client);
    await waitFor(() =>
      expect(seen.at(-1)).toEqual({ kind: "desktop", probes: [{ id: "codex", installed: true, auth: "logged_in" }] })
    );
    expect(shell.detect).toHaveBeenCalledTimes(2);
  });

  it("데스크탑 · 오프라인: 서버가 아니라 이 기기에 묻는 읽기라 감지는 멈추지 않는다", async () => {
    onlineManager.setOnline(false);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountTwoReaders(client);
    await waitFor(() =>
      expect(seen.at(-1)).toEqual({ kind: "desktop", probes: [{ id: "codex", installed: true, auth: "needs_login" }] })
    );
    expect(shell.detect).toHaveBeenCalledTimes(1);
  });

  it("브라우저: 셸을 부르지 않고 web", async () => {
    shell.tauri = false;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountTwoReaders(client);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(seen.every((input) => input.kind === "web")).toBe(true);
    expect(shell.detect).not.toHaveBeenCalled();
  });
});
