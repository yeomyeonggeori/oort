// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { openExternalUrl } from "@/lib/tauri";
import { OauthConnectDialog } from "./OauthConnectDialog";

// #8092: 맥 앱에서도 「ChatGPT 열기」가 산다. 셸은 https만 밖으로 내보내므로 웹 화면이고, 셸의 여는 길을 탄다(웹뷰 안에서 옮겨 가지 않는다).
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  isDesktop: () => true,
  openExternalUrl: vi.fn(async () => true),
}));

const WS = "00000000-0000-7000-8000-000000000001";
const session = { session: { member: { id: "00000000-0000-7000-8000-000000000101", workspaceId: WS } }, workspaceId: WS } as unknown as SessionContextValue;
const now = Date.now();
const pending = {
  id: "00000000-0000-4000-8000-000000000001", agentMemberId: "00000000-0000-4000-8000-000000000002", status: "pairing_pending", authMode: "oauth",
  audience: "/v1/mcp/agent-port", approvedChannelIds: [], approvedScopes: [], createdAtMs: now, updatedAtMs: now,
} as const;
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("맥 앱의 「ChatGPT 열기」 (#8092)", () => {
  it("복사한 뒤의 주 단추이고, 누르면 셸이 ChatGPT의 플러그인 화면을 연다", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    const seed = { displayName: "Dots", handle: "dots", number: 1 };
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(
      createElement(QueryClientProvider, { client: new QueryClient() },
        createElement(SessionProvider, { value: session },
          createElement(MemoryRouter, null,
            createElement(OauthConnectDialog, {
              open: true, onOpenChange: () => {}, resume: { ...pending, approvedChannelIds: [], approvedScopes: [] }, dots: { seed, next: () => seed },
            }))))
    ));
    await act(async () => fireEvent.click(q("oauth-copy") as HTMLElement));
    const open = q("oauth-open-chatgpt")!;
    expect(open.className).toContain("bg-primary");
    expect(open.getAttribute("href")).toBe("https://chatgpt.com/plugins");
    // 웹뷰가 스스로 옮겨 가지 않게 막았는가(`fireEvent`는 막히면 거짓을 준다).
    let followed = true;
    act(() => { followed = fireEvent.click(open); });
    expect(followed).toBe(false);
    expect(vi.mocked(openExternalUrl).mock.calls).toEqual([["https://chatgpt.com/plugins"]]);
  });
});
