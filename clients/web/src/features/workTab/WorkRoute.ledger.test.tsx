// @vitest-environment jsdom

import { createElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// 기능 표시를 켠 `/work`(#7271): 새 주소만 업무 목록, 옛 주소(view · who)와 격자 · 콘솔은 그대로.
const shell = { desktop: false };
vi.mock("@momo/core/features/workItems/model", async (orig) => ({ ...(await orig<object>()), WORK_ITEMS_LEDGER_ENABLED: true }));
vi.mock("@/lib/tauri", async (orig) => ({ ...(await orig<object>()), isDesktop: () => shell.desktop }));
const stub = (id: string) => () => createElement("div", { "data-testid": id });
vi.mock("@/features/workItems/WorkItemsRoute", () => ({ WorkItemsRoute: stub("items") }));
vi.mock("@/features/workTab/jobs/WorkJobsRoute", () => ({ WorkJobsRoute: stub("jobs") }));
vi.mock("@/features/workbench/agent/ConnectedTerminalDock", () => ({ ConnectedTerminalDock: stub("dock") }));
vi.mock("@/features/workConsole/WorkConsoleRoute", () => ({ WorkConsoleRoute: stub("console") }));
vi.mock("@/features/capabilities/SurfaceGate", () => ({ SurfaceRoute: ({ children }: { children: never }) => children }));
const { WorkRoute } = await import("./WorkRoute");

const shown = (entry: string) => {
  const view = render(createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Routes, null, createElement(Route, { path: "/work", element: createElement(WorkRoute) }))));
  return view.container.firstElementChild?.getAttribute("data-testid");
};

afterEach(() => {
  cleanup();
  shell.desktop = false;
});

describe("업무 원장 표시를 켠 /work (#7271)", () => {
  it.each([
    ["/work", "items"],
    ["/work?tab=team", "items"],
    ["/work?view=team", "jobs"],
    ["/work?who=team", "jobs"],
    ["/work?view=console", "console"],
  ])("%s → %s", (entry, want) => expect(shown(entry)).toBe(want));

  it("데스크탑 격자 주소는 그대로 격자다", () => {
    shell.desktop = true;
    expect(shown("/work?view=terminals")).toBe("dock");
  });
});
