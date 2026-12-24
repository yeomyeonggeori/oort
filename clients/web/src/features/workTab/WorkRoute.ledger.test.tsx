// @vitest-environment jsdom

import { createElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// 기능 표시를 켠 `/work`(#7271 · #7292): 업무 목록, 옛 주소(view · who)는 업무 목록의 같은 탭으로 옮기고 격자 · 콘솔은 그대로.
const shell = { desktop: false };
vi.mock("@momo/core/features/workItems/model", async (orig) => ({ ...(await orig<object>()), WORK_ITEMS_LEDGER_ENABLED: true }));
vi.mock("@/lib/tauri", async (orig) => ({ ...(await orig<object>()), isDesktop: () => shell.desktop }));
const stub = (id: string) => () => createElement("div", { "data-testid": id });
vi.mock("@/features/workItems/WorkItemsRoute", () => ({ WorkItemsRoute: stub("items") }));
vi.mock("@/features/workTab/jobs/WorkJobsRoute", () => ({ WorkJobsRoute: stub("jobs") }));
vi.mock("@/features/workbench/agent/ConnectedTerminalDock", () => ({ ConnectedTerminalDock: stub("dock") }));
vi.mock("@/features/workConsole/WorkConsoleRoute", () => ({ WorkConsoleRoute: stub("console") }));
vi.mock("@/features/capabilities/SurfaceGate", () => ({ SurfaceRoute: ({ children }: { children: never }) => children }));
vi.mock("@/app/session", async (orig) => ({ ...(await orig<object>()), useSession: () => ({ workspaceId: "w" }) }));
vi.mock("@/features/projects/useProjects", () => ({ useProjectsEntry: () => "jobs" }));
const { WorkRoute } = await import("./WorkRoute");

const where = { search: "" };
function Probe() {
  where.search = useLocation().search;
  return null;
}
const shown = (entry: string) => {
  const view = render(createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Probe), createElement(Routes, null, createElement(Route, { path: "/work", element: createElement(WorkRoute) }))));
  return view.container.querySelector("[data-testid]")?.getAttribute("data-testid");
};

afterEach(() => {
  cleanup();
  shell.desktop = false;
});

describe("업무 원장 표시를 켠 /work (#7271)", () => {
  it.each([
    ["/work", "items"],
    ["/work?tab=team", "items"],
    ["/work?view=console", "console"],
    // 세션 카드 깊은 링크는 옛 화면의 서랍이 받는다(옮기지 않음).
    ["/work?view=team&card=s1", "jobs"],
  ])("%s → %s", (entry, want) => expect(shown(entry)).toBe(want));

  // #7292: 옛 「작업」 주소는 옛 화면이 아니라 업무 목록의 같은 탭이다(주소를 바꿔 쓴다).
  it.each([
    ["/work?view=team", "?tab=team"],
    ["/work?who=team", "?tab=team"],
    ["/work?who=mine&view=team", ""],
    ["/work?view=mine", ""],
    ["/work?who=team&doer=agent", "?doer=agent&tab=team"],
  ])("옛 주소 %s → 업무 목록 %s", (entry, search) => {
    expect(shown(entry)).toBe("items");
    expect(where.search).toBe(search);
  });

  it("데스크탑 격자 주소는 그대로 격자다", () => {
    shell.desktop = true;
    expect(shown("/work?view=terminals")).toBe("dock");
  });
});
