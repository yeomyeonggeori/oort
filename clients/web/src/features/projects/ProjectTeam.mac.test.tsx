// @vitest-environment jsdom

import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectDetail } from "@momo/core/features/projects/model";

// 맥 앱의 「사람과 에이전트」 (#8080): 「내 컴퓨터」는 화면이 좁아지고 넓어져도 다시 서지 않는다. 다시 서면 돌던 붙이기가 끝난다(`useRepoAttach`).

const world = vi.hoisted(() => ({ mac: true, mounts: 0, unmounts: 0, stands: null as boolean | null }));
vi.mock("@/lib/tauri", async (orig) => ({ ...(await orig<object>()), isMacDesktop: () => world.mac }));
vi.mock("@/app/session", async (orig) => ({ ...(await orig<object>()), useSession: () => ({ workspaceId: "w", session: { member: { id: "me" } } }) }));
vi.mock("./repoAttach/MyComputer", () => ({
  MyComputer: ({ onStands }: { onStands: (stands: boolean) => void }) => {
    useEffect(() => {
      world.mounts += 1;
      return () => { world.unmounts += 1; };
    }, []);
    useEffect(() => { if (world.stands !== null) onStands(world.stands); }, [onStands]);
    return <section><h2>내 컴퓨터</h2></section>;
  },
}));
const { ProjectTeam } = await import("./ProjectTeam");

let columns = "300px 450px";
let resized = () => {};
const project = { id: "p", name: "결제", goal: null, state: "active", archived: false, myRole: "lead" };
const detail = { project, members: [], stages: [], milestones: [] } as unknown as ProjectDetail;
const open = async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ProjectTeam view={{ project, detail, work: [] } as never} views={[]} steps={new Map()} ctx={{ me: "me", directory: { members: [], byId: new Map() } } as never} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  await act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((done) => setTimeout(done, 0)); });
};
const order = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
const width = (next: string) => act(() => { columns = next; resized(); });

beforeEach(() => {
  Object.assign(world, { mac: true, mounts: 0, unmounts: 0, stands: true });
  columns = "300px 450px";
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => (el.classList.contains("project-team") ? ({ gridTemplateColumns: columns } as CSSStyleDeclaration) : real(el, pseudo)));
  vi.stubGlobal("ResizeObserver", class { constructor(tell: () => void) { resized = tell; } observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("좁아지고 넓어져도 다시 서지 않고, 차례도 그대로다", async () => {
  await open();
  const wide = order();
  expect(wide.slice(0, 2)).toEqual(["Agents", "내 컴퓨터"]);
  for (const next of ["320px", "300px 450px", "320px"]) {
    width(next);
    expect(order(), next).toEqual(wide);
  }
  expect([world.mounts, world.unmounts]).toEqual([1, 0]);
  expect(screen.queryByTestId("project-tools")).toBeNull();
});

it("설 수 없으면 설정으로 가는 줄이 돌아오고, 좁을 때 단계가 앞선다", async () => {
  world.stands = false;
  columns = "320px";
  await open();
  expect(screen.getByTestId("project-tools")).not.toBeNull();
  expect(order()[0]).toBe("Who takes each stage");
});

it("웹에서는 받지도 않는다", async () => {
  world.mac = false;
  await open();
  expect(world.mounts).toBe(0);
  expect(screen.getByTestId("project-tools")).not.toBeNull();
});
