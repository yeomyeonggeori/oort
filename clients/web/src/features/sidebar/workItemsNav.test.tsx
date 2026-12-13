// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { NeedsMe } from "@momo/core/features/inbox/needsMe";

// 업무 원장 표시를 켠 사이드바 · 레일(#7271): 줄 이름은 「업무」이고, `/work`에 없는 세션 「응답 필요」 표지는 그 줄에 달지 않는다.
vi.mock("@momo/core/features/workItems/model", async (orig) => ({ ...(await orig<object>()), WORK_ITEMS_LEDGER_ENABLED: true }));
vi.mock("@/features/workbench/local/paneAttention", () => ({ useLocalPaneAttention: () => [] }));
vi.mock("@/features/scheduled/useScheduled", () => ({ useScheduled: () => ({ surface: "absent" }) }));
vi.mock("@/features/drafts/DraftsNavItem", () => ({ DraftsNavItem: () => null }));
vi.mock("@/features/workspace/useAddWorkspace", () => ({ useOpenAddWorkspace: () => () => undefined }));
vi.mock("./useWorkspaceAvatar", () => ({ useWorkspaceAvatar: () => undefined }));
vi.mock("@/features/emoji/useHoverNone", () => ({ useHoverNone: () => false }));

import { SidebarDestinations } from "./SidebarDestinations";
import { WorkspaceRail } from "./WorkspaceRail";
import { destinationMarks } from "./sidebarBadge";

afterEach(cleanup);

const NEEDS: NeedsMe = { total: 2, panes: 2 } as unknown as NeedsMe;
const ACTIVE = { inbox: false, directory: false, ai: false, agents: false, work: false } as never;

describe("업무 원장을 켠 사이드바 「업무」 줄 (#7271)", () => {
  it("펼친 줄: 이름은 업무, 세션 응답 필요 배지 · 문장이 없다", () => {
    const view = render(<MemoryRouter><SidebarDestinations active={ACTIVE} needsMe={NEEDS} /></MemoryRouter>);
    const row = view.getByTestId("nav-work");
    expect(row.textContent).toContain("Work");
    expect(row.getAttribute("aria-label")).toBeNull();
    expect(row.textContent).not.toContain("2");
  });

  it("접힌 레일: 이름은 업무, 점 · 배지가 없다", () => {
    const marks = destinationMarks({ needsMe: NEEDS, unreadChannels: 0, doneUnseen: true, failedUnseen: true });
    const view = render(
      <MemoryRouter>
        <WorkspaceRail workspace={{ name: "w", isPending: false, isError: false }} workspaceId="w" active={null} collapsed marks={marks} />
      </MemoryRouter>
    );
    expect(view.getByTestId("rail-work").textContent).toBe("Work");
    expect(view.getByTestId("rail-work").getAttribute("aria-label")).toBeNull();
    expect(view.queryByTestId("rail-work-dot")).toBeNull();
    expect(view.queryByTestId("rail-work-badge")).toBeNull();
  });
});
