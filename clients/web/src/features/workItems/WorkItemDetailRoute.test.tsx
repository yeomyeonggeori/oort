// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { ApiError } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// #7270: `/work/{number}` — 네 상태(받는 중 · 실패 · 찾을 수 없음 · 받은 것)와 ← · Esc.

const api = vi.hoisted(() => ({ getWorkItem: vi.fn() }));
vi.mock("@momo/core/features/workItems/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/workItems/api")>()),
  getWorkItem: (...args: unknown[]) => api.getWorkItem(...args),
}));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/workspace/useWorkspace")>()),
  useChannels: () => ({ data: [{ id: "ch-1", workspaceId: "w", kind: "public", name: "고객-지원", muted: false }] }),
  useDirectory: () => ({ directory: makeDirectory([]) }),
}));

import { WorkItemDetailRoute } from "./WorkItemDetailRoute";

const ME = "00000000-0000-7000-8000-000000000101";
const item = {
  id: "wi-1", number: 142, title: "로그인 재시도 문구 정리", homeChannelId: "ch-1", status: "planned",
  assigneeMemberId: ME, doerMemberId: null, requestedByMemberId: ME, onBehalfOfMemberId: ME,
  createdAtMs: Date.UTC(2026, 11, 11), closedAtMs: null, pendingHandoff: false, participants: [],
  dots: { inProgress: false, approvalRequested: false },
};

let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
const where = { path: "", state: null as unknown };
function Probe() {
  const loc = useLocation();
  where.path = loc.pathname;
  where.state = loc.state;
  return null;
}
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});
beforeEach(() => {
  api.getWorkItem = vi.fn();
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

async function mount(path: string) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  const session = { workspaceId: "w", connStatus: "connected", session: { member: { id: ME } } } as unknown as SessionContextValue;
  await act(async () => {
    root?.render(createElement(QueryClientProvider, { client },
      createElement(MemoryRouter, { initialEntries: [path] },
        createElement(SessionProvider, { value: session },
          createElement(LocaleProvider, { locale: ko, children: createElement(Routes, null,
            createElement(Route, { path: "/work/:number", element: createElement(WorkItemDetailRoute) }),
            createElement(Route, { path: "/work", element: createElement(Probe) })) })))));
  });
  for (let i = 0; i < 10; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

describe("찾을 수 없음", () => {
  it("서버 404(볼 수 없음 · 없음)는 같은 한 줄, 제목 · 번호를 그리지 않는다", async () => {
    api.getWorkItem.mockRejectedValue(new ApiError(404, "not found"));
    const $ = await mount("/work/142");
    expect($("work-item-not-found")?.querySelector("h1")?.textContent).toBe("업무를 찾을 수 없어요.");
    expect($("work-item-detail")).toBeNull();
    expect($("work-item-load-failed")).toBeNull();
    expect(api.getWorkItem).toHaveBeenCalledTimes(1);
  });
  it("번호가 아닌 주소도 같은 한 줄이고 서버에 묻지 않는다", async () => {
    const $ = await mount("/work/abc");
    expect($("work-item-not-found")?.querySelector("h1")?.textContent).toBe("업무를 찾을 수 없어요.");
    expect(api.getWorkItem).not.toHaveBeenCalled();
  });
});

describe("실패 · 받은 것", () => {
  it("500은 찾을 수 없음이 아니라 이유 + 다시 시도", async () => {
    api.getWorkItem.mockRejectedValue(new ApiError(500, "boom"));
    const $ = await mount("/work/142");
    expect($("work-item-not-found")).toBeNull();
    expect($("work-item-load-failed")?.textContent).toContain("업무를 불러오지 못했어요.");
    expect($("work-item-load-failed")?.querySelector("button")?.textContent).toContain("다시 시도");
  });
  it("받는 동안은 높이 지키는 막대", async () => {
    api.getWorkItem.mockReturnValue(new Promise(() => undefined));
    const $ = await mount("/work/142");
    expect($("work-item-loading")).not.toBeNull();
  });
  it("받은 업무는 상세로, 채널 이름까지", async () => {
    api.getWorkItem.mockResolvedValue(item);
    const $ = await mount("/work/142");
    expect($("work-item-detail")?.querySelector("h1")?.textContent).toBe("로그인 재시도 문구 정리");
    expect($("prop-channel")?.textContent).toContain("고객-지원");
    expect(api.getWorkItem).toHaveBeenCalledWith("w", 142);
  });
});

describe("← · Esc", () => {
  it("Esc는 목록의 같은 줄로", async () => {
    api.getWorkItem.mockResolvedValue(item);
    await mount("/work/142");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(where.path).toBe("/work");
    expect(where.state).toEqual({ workItemFocus: 142 });
  });
  it("←도 같고, 입력 칸 안의 ←는 물러난다", async () => {
    api.getWorkItem.mockResolvedValue(item);
    const $ = await mount("/work/142");
    const input = document.createElement("input");
    host!.append(input);
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })); });
    expect($("work-item-detail")).not.toBeNull();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })); });
    expect(where.path).toBe("/work");
  });
});
