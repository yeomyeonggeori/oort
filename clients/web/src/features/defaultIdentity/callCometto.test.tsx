// @vitest-environment jsdom

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { AddMemberButton } from "@/features/directory/AddMemberDialog";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { CallComettoBand } from "./CallComettoBand";
import { useCallCometto } from "./useCallCometto";

// 코메토 부르기 (#8182): 누구에게 서는가, 무엇을 물을 때만 다시 보내는가, 결과와 다음 걸음이 그 자리에 서는가.

const world = vi.hoisted(() => ({
  members: [] as unknown[],
  probe: 405,
  sent: [] as string[],
  seat: (() => Promise.resolve({})) as (confirm: boolean) => Promise<unknown>,
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    authedRequest: async (path: string, init: RequestInit = {}) => {
      if (!path.endsWith("/default-identity")) throw new actual.ApiError(404, path);
      if (init.method !== "POST") throw new actual.ApiError(world.probe, "probe");
      world.sent.push(String(init.body));
      const body = await world.seat(String(init.body).includes("true"));
      return { status: 200, json: () => body };
    },
  };
});
vi.mock("@/app/session", () => ({
  useSession: () => ({ workspaceId: "w1", session: { member: { id: "me", kind: "human" } } }),
}));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useDirectory: () => ({ directory: actual.makeDirectory(world.members as RosterMember[]), isPending: false }),
  };
});

const me = (role: string) => ({ id: "me", kind: "human", status: "active", displayName: "한지후", handle: "jihu", role, channelIds: [] });
const done = (outcome: string, teamKey: string, displayName = "코메토") => ({
  outcome, teamKey, displayName, agentMemberId: "c", handle: "cometto",
});

let ko: AppLocale;
let path = "";
const Where = () => {
  path = useLocation().pathname;
  return null;
};
function Row() {
  const call = useCallCometto({ onAttach: () => (path = "attach") });
  return call ? <CallComettoBand call={call} /> : null;
}
function show(node: React.ReactNode, role = "admin") {
  world.members = [me(role)];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/directory"]}>
          <Where />
          {node}
        </MemoryRouter>
      </QueryClientProvider>
    </LocaleProvider>
  );
}

beforeAll(async () => {
  ko = await koreanLocale();
});
beforeEach(() => {
  world.probe = 405;
  world.sent = [];
  world.seat = async () => done("seated", "ready");
});
afterEach(cleanup);

const band = (view: ReturnType<typeof render>) => view.findByTestId("call-cometto");
const press = (node: HTMLElement) => fireEvent.click(node.querySelector("button") as HTMLElement);

describe("코메토 부르기", () => {
  it("멤버 · 게스트, 이 길을 모르는 서버에서는 줄이 서지 않는다", async () => {
    for (const [role, probe] of [["member", 405], ["guest", 405], ["owner", 404]] as const) {
      world.probe = probe;
      const view = show(<Row />, role);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(view.queryByTestId("call-cometto"), role).toBeNull();
      cleanup();
    }
  });

  it("한 번 부르고, 키가 없으면 「AI 붙이기」가 같은 단추 자리에 선다", async () => {
    world.seat = async () => done("seated", "missing");
    const view = show(<Row />);
    const row = await band(view);
    expect(row.textContent).toContain("코메토가 아직 없어요.");
    const button = row.querySelector("button") as HTMLElement;
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(row.textContent).toContain("코메토가 왔어요."));
    expect(world.sent).toEqual(["{}"]);
    expect(button.textContent).toBe("AI 붙이기");
    expect(button.isConnected).toBe(true);
    fireEvent.click(button);
    expect(path).toBe("attach");
    expect(world.sent).toHaveLength(1);
  });

  it("전에 껐으면 묻고, 다시 누를 때만 confirm을 보낸다", async () => {
    world.seat = async (confirm) => {
      if (!confirm) throw new ApiError(409, "stopped", "default_identity_stopped");
      return done("returned", "ready");
    };
    const view = show(<Row />);
    const row = await band(view);
    press(row);
    await waitFor(() => expect(row.textContent).toContain("전에 껐어요. 다시 부를까요?"));
    expect(world.sent).toEqual(["{}"]);
    press(row);
    await waitFor(() => expect(row.textContent).toContain("코메토가 돌아왔어요."));
    expect(world.sent).toEqual(["{}", '{"confirm":true}']);
  });

  it("다른 까닭의 거절에는 다시 부르기가 없고, 이어 쓴 팀 AI는 이름을 말한다", async () => {
    world.seat = async () => {
      throw new ApiError(409, "banned", "default_identity_banned");
    };
    let row = await band(show(<Row />));
    press(row);
    await waitFor(() => expect(row.textContent).toContain("차단돼 있어요."));
    expect(row.querySelector("button")).toBeNull();
    cleanup();
    world.seat = async () => done("adopted", "ready", "우리 비서");
    row = await band(show(<Row />));
    press(row);
    await waitFor(() => expect(row.textContent).toBe("있던 팀 AI를 이어 써요 · 우리 비서"));
  });

  it("누른 사이 길이 없어진 서버면 줄이 걷힌다", async () => {
    world.seat = async () => {
      throw new ApiError(404, "gone");
    };
    const view = show(<Row />);
    press(await band(view));
    await waitFor(() => expect(view.queryByTestId("call-cometto")).toBeNull());
  });

  it("멤버 추가: 에이전트 쪽 맨 위에서 부르고, 결과 자리로 초점이 간다", async () => {
    world.seat = async () => done("seated", "missing");
    const view = show(<AddMemberButton role="owner" members={[]} />, "owner");
    fireEvent.click(view.getByTestId("directory-add-member"));
    fireEvent.click(view.getByTestId("add-member-kind-agents"));
    const row = await view.findByTestId("add-member-call-cometto");
    row.focus();
    fireEvent.click(row);
    const result = await band(view);
    await waitFor(() => expect(result.textContent).toContain("코메토가 왔어요."));
    expect(document.activeElement).toBe(result.querySelector("button"));
    press(result);
    await waitFor(() => expect(path).toBe("/ai/team-keys"));
    expect(view.queryByTestId("add-member-dialog")).toBeNull();
  });
});
