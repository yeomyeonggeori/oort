// @vitest-environment jsdom

import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Member } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { tileFocusTarget } from "@/features/sidebar/workspaceTileActions";
import { LeaveWorkspaceDialog } from "./LeaveWorkspaceDialog";

// =============================================================================
// #7173 r1 — 레일 타일 메뉴가 여는 나가기 확인 창: 성공이면 `onLeft`(남은 워크스페이스로)만, 마지막 소유자 409면 아무것도
// 하지 않음, `onLeft`가 없는 자리(프로필 메뉴)는 예전처럼 로그아웃, 닫히면 초점이 그 타일로.
// =============================================================================

const leaveWorkspace = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, leaveWorkspace: (...a: unknown[]) => leaveWorkspace(...a) };
});

const logout = vi.fn();

function Harness({ onLeft, withTile = false, send }: { onLeft?: () => void; withTile?: boolean; send?: () => Promise<unknown> }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      {withTile && (
        <button type="button" data-workspace-slot="2" data-testid="tile-2">
          B
        </button>
      )}
      <LeaveWorkspaceDialog
        open={open}
        onOpenChange={setOpen}
        workspaceId="w"
        workspaceName="Design"
        opener={withTile ? tileFocusTarget(2) : null}
        body="Rail body sentence"
        onLeft={onLeft}
        send={send}
      />
    </>
  );
}

function mount(props: { onLeft?: () => void; withTile?: boolean; send?: () => Promise<unknown> }) {
  const member: Member = { id: "u", workspaceId: "w", kind: "human", displayName: "Member", handle: "k" };
  const session: SessionContextValue = {
    session: { accessToken: "a", refreshToken: "r", member, realtimeWebSocketUrl: "wss://example.test/ws" },
    workspaceId: "w",
    realtime: null,
    connStatus: "connected",
    logout,
    replaceSessionMember: () => undefined,
  };
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
      <SessionProvider value={session}>
        <Harness {...props} />
      </SessionProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  leaveWorkspace.mockReset().mockResolvedValue({ memberId: "u", status: "left" });
  logout.mockReset();
});
afterEach(() => cleanup());

describe("LeaveWorkspaceDialog — 레일 타일 메뉴의 갈래", () => {
  it("성공하면 onLeft만 한 번(로그아웃 0), 본문은 넘긴 문장이다", async () => {
    const onLeft = vi.fn();
    const view = mount({ onLeft });
    expect(view.getByTestId("workspace-leave-dialog").textContent).toContain("Rail body sentence");
    fireEvent.click(view.getByTestId("workspace-leave-dialog-confirm"));
    await waitFor(() => expect(onLeft).toHaveBeenCalledTimes(1));
    expect(leaveWorkspace).toHaveBeenCalledWith("w");
    expect(logout).not.toHaveBeenCalled();
  });

  it("마지막 소유자 409면 onLeft 0 · 로그아웃 0이고 까닭을 말한다", async () => {
    leaveWorkspace.mockRejectedValue(new ApiError(409, "last owner"));
    const onLeft = vi.fn();
    const view = mount({ onLeft });
    fireEvent.click(view.getByTestId("workspace-leave-dialog-confirm"));
    await waitFor(() => expect(view.queryByTestId("workspace-leave-dialog-last-owner")).not.toBeNull());
    expect(onLeft).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });

  it("대조: onLeft가 없는 자리(프로필 메뉴)는 성공하면 예전처럼 로그아웃한다", async () => {
    const view = mount({});
    fireEvent.click(view.getByTestId("workspace-leave-dialog-confirm"));
    await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
  });

  it("쉬는 칸의 쓰기(send)를 넘기면 그것만 보낸다: 성공이면 onLeft 1 · 지금 칸 leaveWorkspace 0 (#7188)", async () => {
    const onLeft = vi.fn();
    const send = vi.fn(async () => ({ memberId: "u", status: "left" }));
    const view = mount({ onLeft, send });
    fireEvent.click(view.getByTestId("workspace-leave-dialog-confirm"));
    await waitFor(() => expect(onLeft).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledTimes(1);
    expect(leaveWorkspace).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });

  it("쉬는 칸의 쓰기가 마지막 소유자 409면 onLeft 0 · 로그아웃 0이고 까닭을 말한다 (#7188)", async () => {
    const onLeft = vi.fn();
    const view = mount({ onLeft, send: () => Promise.reject(new ApiError(409, "last owner")) });
    fireEvent.click(view.getByTestId("workspace-leave-dialog-confirm"));
    await waitFor(() => expect(view.queryByTestId("workspace-leave-dialog-last-owner")).not.toBeNull());
    expect(onLeft).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });

  it("취소로 닫으면 초점이 그 타일로 돌아온다", async () => {
    const view = mount({ onLeft: vi.fn(), withTile: true });
    fireEvent.click(view.getByTestId("workspace-leave-dialog-cancel"));
    await waitFor(() => expect(view.queryByTestId("workspace-leave-dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(view.getByTestId("tile-2")));
  });
});
