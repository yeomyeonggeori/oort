// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { NeedsMe } from "@momo/core/features/inbox/needsMe";
import type { PaneAttentionEntry } from "@/features/workbench/local/paneAttention";

// 「업무」 줄(#8081): 점은 답할 것이 있을 때만 서고 수는 없다. 끝난 세션은 이 줄의 점이 아니라 그 아래 세션 줄이 말한다.
const pane = vi.hoisted(() => ({ entries: [] as PaneAttentionEntry[] }));
vi.mock("@/features/workbench/local/paneAttentionFeed", () => ({ useLocalPaneAttention: () => pane.entries }));
vi.mock("@/features/scheduled/useScheduled", () => ({ useScheduled: () => ({ surface: "absent" }) }));
vi.mock("@/features/drafts/DraftsNavItem", () => ({ DraftsNavItem: () => null }));
vi.mock("@/features/workspace/useAddWorkspace", () => ({ useOpenAddWorkspace: () => () => undefined }));
vi.mock("./useWorkspaceAvatar", () => ({ useWorkspaceAvatar: () => undefined }));
vi.mock("@/features/emoji/useHoverNone", () => ({ useHoverNone: () => false }));

import { SidebarDestinations } from "./SidebarDestinations";
import { WorkspaceRail } from "./WorkspaceRail";
import { destinationMarks } from "./sidebarBadge";
import { destinationActive } from "./sidebarDestinationsModel";

afterEach(() => {
  cleanup();
  pane.entries = [];
});

const NEEDS: NeedsMe = { approvals: 1, panes: 1, mentions: 0, arrivals: 0, signals: 0, total: 2 };
const NONE: NeedsMe = { approvals: 0, panes: 0, mentions: 0, arrivals: 0, signals: 0, total: 0 };

function drawRow(needsMe: NeedsMe, workAsk: boolean) {
  return render(
    <MemoryRouter>
      <SidebarDestinations active={destinationActive("/", null)} needsMe={needsMe} workAsk={workAsk} />
    </MemoryRouter>
  );
}

function drawRail(needsMe: NeedsMe, workAsk: boolean) {
  return render(
    <MemoryRouter>
      <WorkspaceRail
        workspace={{ name: "w", isPending: false, isError: false }}
        workspaceId="w"
        active={null}
        collapsed
        marks={destinationMarks({ needsMe, unreadChannels: 0, workAsk })}
      />
    </MemoryRouter>
  );
}

describe("「업무」 줄의 점 (#8081)", () => {
  it("답할 것이 있으면 펼친 줄과 접힌 레일 모두 점 하나와 같은 문장이고, 수는 인박스에만 있다", () => {
    const row = drawRow(NEEDS, true);
    const rail = drawRail(NEEDS, true);
    expect(row.getByTestId("nav-work").getAttribute("aria-label")).toBe("Work, Something needs your answer");
    expect(rail.getByTestId("rail-work").getAttribute("aria-label")).toBe("Work, Something needs your answer");
    expect(row.getByTestId("nav-work").querySelector('[data-testid="row-dot"]')).not.toBeNull();
    expect(rail.getByTestId("rail-work-dot").dataset.tone).toBe("amber");
    expect(row.getByTestId("nav-work").textContent).toBe("Work");
    // 접힌 칸에는 글도 수도 없다(#8126). 이름과 뜻은 위의 낭독 이름이 진다.
    expect(rail.getByTestId("rail-work").textContent).toBe("");
    expect(row.getByTestId("nav-inbox").textContent).toContain("2");
    expect(rail.getByTestId("rail-inbox-badge").textContent).toBe("2");
  });

  it("이 기기의 끝난 세션은 「업무」의 점이 되지 않고, 바로 아래 세션 줄이 상태를 말한다", () => {
    pane.entries = [
      { paneId: "p3", status: "done", mark: "failed", signal: "turn-failed", index: 3, name: "빌드 스크립트 정리", atMs: 1_003 },
    ];
    const view = drawRow(NONE, false);
    const work = view.getByTestId("nav-work");
    expect(work.querySelector('[data-testid="row-dot"]')).toBeNull();
    expect(work.getAttribute("aria-label")).toBeNull();
    expect(view.getByTestId("sidebar-live-pane-chip").textContent).toBe("실패");
    expect(work.closest("li")!.nextElementSibling).toBe(view.getByTestId("sidebar-live-pane").closest("li"));
  });
});
