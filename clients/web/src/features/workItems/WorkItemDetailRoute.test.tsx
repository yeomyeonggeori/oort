// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { workItemFromWire } from "@momo/core/features/workItems/model";
import { ApiError } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// #7270: `/work/{number}` — 네 상태(받는 중 · 실패 · 찾을 수 없음 · 받은 것)와 ← · Esc.

const api = vi.hoisted(() => ({ getWorkItem: vi.fn(), listWorkToolLines: vi.fn(), removeWorkToolLine: vi.fn() }));
const roster = vi.hoisted(() => ({ state: {} as { directory: unknown; data?: unknown[]; isError: boolean } }));
vi.mock("@momo/core/features/workItems/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/workItems/api")>()),
  getWorkItem: (...args: unknown[]) => api.getWorkItem(...args),
  listWorkToolLines: (...args: unknown[]) => api.listWorkToolLines(...args),
  removeWorkToolLine: (...args: unknown[]) => api.removeWorkToolLine(...args),
}));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/workspace/useWorkspace")>()),
  useChannels: () => ({ data: [{ id: "ch-1", workspaceId: "w", kind: "public", name: "채널-하나", muted: false }] }),
  useDirectory: () => roster.state,
}));

import { WorkItemDetailRoute } from "./WorkItemDetailRoute";

const ME = "00000000-0000-7000-8000-000000000101";
const item = {
  id: "wi-1", number: 7, title: "업무 제목 하나", homeChannelId: "ch-1", status: "planned",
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
  Object.assign(api, { getWorkItem: vi.fn(), listWorkToolLines: vi.fn(), removeWorkToolLine: vi.fn() });
  roster.state = { directory: makeDirectory([]), data: [], isError: false };
  where.path = "";
  where.state = null;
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
    const $ = await mount("/work/7");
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
    const $ = await mount("/work/7");
    expect($("work-item-not-found")).toBeNull();
    expect($("work-item-load-failed")?.textContent).toContain("업무를 불러오지 못했어요.");
    expect($("work-item-load-failed")?.querySelector("button")?.textContent).toContain("다시 시도");
  });
  it("받는 동안은 높이 지키는 막대", async () => {
    api.getWorkItem.mockReturnValue(new Promise(() => undefined));
    const $ = await mount("/work/7");
    expect($("work-item-loading")).not.toBeNull();
  });
  it("받은 업무는 상세로, 채널 이름까지", async () => {
    api.getWorkItem.mockResolvedValue(item);
    const $ = await mount("/work/7");
    expect($("work-item-detail")?.querySelector("h1")?.textContent).toBe("업무 제목 하나");
    expect($("prop-channel")?.textContent).toContain("채널-하나");
    expect(api.getWorkItem).toHaveBeenCalledWith("w", 7);
  });
  it("채널 칸이 없는 응답도 상세로 열리고 채널 줄만 없다 (#8084)", async () => {
    api.getWorkItem.mockResolvedValue(workItemFromWire({
      id: "wi-1", number: 7, title: "업무 제목 하나", state: "open", assigneeMemberId: ME,
      requestedByMemberId: ME, onBehalfOfMemberId: ME, createdAtMs: Date.UTC(2026, 11, 11),
    }));
    const $ = await mount("/work/7");
    expect($("work-item-detail")?.querySelector("h1")?.textContent).toBe("업무 제목 하나");
    expect($("prop-channel")).toBeNull();
  });
  it("createdVia 응답은 새로 열고 다시 읽어도 dev만 1개, 앱·누락·닫은 길만 dev는 0개 (#7458)", async () => {
    const wire = (extra: Record<string, unknown> = {}) => workItemFromWire({
      id: "wi-1", number: 7, title: "업무 제목 하나", homeChannelId: "ch-1", state: "open",
      assigneeMemberId: ME, doerMemberId: null, requestedByMemberId: ME, onBehalfOfMemberId: ME,
      createdAtMs: Date.UTC(2026, 11, 11), closedAtMs: null, ...extra,
    });
    const resetMount = () => {
      if (root) act(() => root?.unmount());
      root = null;
      host?.remove();
      host = null;
    };
    api.getWorkItem.mockResolvedValue(wire({ createdVia: "dev" }));
    const first = await mount("/work/7");
    expect(first("prop-request")?.querySelectorAll('[data-marker="cli"]').length).toBe(1);
    expect(first("prop-request")?.textContent?.match(/명령줄에서 만듦/g)?.length).toBe(1);
    resetMount();

    // 새로 열고 다시 읽어도 같은 표식이 1개 유지된다.
    const reopened = await mount("/work/7");
    expect(reopened("prop-request")?.querySelectorAll('[data-marker="cli"]').length).toBe(1);
    expect(reopened("prop-request")?.textContent?.match(/명령줄에서 만듦/g)?.length).toBe(1);
    resetMount();

    for (const neg of [{ createdVia: null }, {}, { state: "done", createdVia: null, closedVia: "dev" }]) {
      api.getWorkItem.mockResolvedValue(wire(neg));
      const $ = await mount("/work/7");
      expect($("prop-request")?.querySelectorAll('[data-marker="cli"]').length).toBe(0);
      expect($("prop-request")?.textContent).not.toContain("명령줄에서 만듦");
      resetMount();
    }
  });
});

describe("도구가 남긴 줄 (#8080)", () => {
  const note = (id: string, text: string, createdAtMs: number) => ({ id, kind: "note", text, linkId: null, createdAtMs });
  const settle = async () => { for (let i = 0; i < 10; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

  it("값이 없으면 아무것도 서지 않고 묻지도 않는다", async () => {
    api.getWorkItem.mockResolvedValue(item);
    const $ = await mount("/work/7");
    expect($("work-item-now")?.childElementCount).toBe(0);
    expect(api.listWorkToolLines).not.toHaveBeenCalled();
  });

  it("동료의 업무에는 글과 꼬리표뿐이다", async () => {
    api.getWorkItem.mockResolvedValue({ ...item, assigneeMemberId: "00000000-0000-7000-8000-000000000102", toolReport: { text: "시험을 돌려요", reportedAtMs: null } });
    const $ = await mount("/work/7");
    expect($("work-item-now")?.textContent).toBe("지금시험을 돌려요에이전트 보고");
    expect($("work-item-now")?.querySelector("button")).toBeNull();
    expect(api.listWorkToolLines).not.toHaveBeenCalled();
  });

  it("내 줄은 지우고, 지운 자리에 바로 앞의 줄이 선다", async () => {
    let lines = [note("l1", "길을 붙였어요", 10), note("l2", "시험을 돌려요", 20)];
    api.getWorkItem.mockImplementation(async () => {
      const last = lines.at(-1);
      return { ...item, ...(last ? { toolReport: { text: last.text, reportedAtMs: last.createdAtMs } } : {}) };
    });
    api.listWorkToolLines.mockImplementation(async () => lines);
    api.removeWorkToolLine.mockImplementation(async (_ws: string, _n: number, id: string) => { lines = lines.filter((l) => l.id !== id); });
    const $ = await mount("/work/7");
    expect($("work-report")?.textContent).toContain("앞서 남긴 1줄");
    const removeLatest = async () => {
      const more = $("work-report")!.querySelector<HTMLElement>("[aria-haspopup='menu']")!;
      await act(async () => { more.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
      await act(async () => { document.querySelector<HTMLElement>("[role='menuitem']")!.click(); });
      expect(document.querySelector("[data-testid='work-report-delete']")?.textContent).toContain("이 줄을 지울까요?");
      await act(async () => { await new Promise((r) => setTimeout(r, 550)); });
      await act(async () => { document.querySelector<HTMLElement>("[data-testid='work-report-delete-confirm']")!.click(); });
      await settle();
    };
    await removeLatest();
    expect(api.removeWorkToolLine).toHaveBeenCalledWith("w", 7, "l2");
    expect($("work-report")?.querySelector("p")?.textContent).toBe("길을 붙였어요");
    expect($("work-report")?.textContent).not.toContain("앞서 남긴");
    // 업무에 실려 온 옛 글도 다시 읽는다.
    expect(api.getWorkItem).toHaveBeenCalledTimes(2);
    expect(host!.contains(document.activeElement)).toBe(true);
    // 하나 남은 줄까지 지우면 「지금」이 사라지고, 초점은 이 화면이 받는다.
    await removeLatest();
    expect($("work-item-now")?.childElementCount).toBe(0);
    expect(host!.contains(document.activeElement)).toBe(true);
  });
});

describe("명부", () => {
  it("명부가 오기 전에는 막대만(이름 · 요청 표식을 미리 그리지 않는다)", async () => {
    roster.state = { directory: makeDirectory([]), data: undefined, isError: false };
    api.getWorkItem.mockResolvedValue(item);
    const $ = await mount("/work/7");
    expect($("work-item-loading")).not.toBeNull();
    expect($("work-item-detail")).toBeNull();
  });
  it("명부를 받지 못해도 업무는 그리고, 못 찾은 이름은 사전 낱말", async () => {
    roster.state = { directory: makeDirectory([]), data: undefined, isError: true };
    api.getWorkItem.mockResolvedValue(item);
    const $ = await mount("/work/7");
    expect($("prop-assignee")?.textContent).toContain("떠난 멤버");
  });
});

describe("← · Esc", () => {
  it("Esc는 목록의 같은 줄로", async () => {
    api.getWorkItem.mockResolvedValue(item);
    await mount("/work/7");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(where.path).toBe("/work");
    expect(where.state).toEqual({ workItemFocus: 7 });
  });
  it("←도 같고, 입력 칸 안의 ←는 물러난다", async () => {
    api.getWorkItem.mockResolvedValue(item);
    const $ = await mount("/work/7");
    const input = document.createElement("input");
    host!.append(input);
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })); });
    expect($("work-item-detail")).not.toBeNull();
    expect(where.path).toBe("");
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })); });
    expect(where.path).toBe("/work");
  });
});
