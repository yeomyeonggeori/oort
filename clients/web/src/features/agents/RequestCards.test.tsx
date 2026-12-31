// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentRunProgressFromWire, type AgentRunProgress, type RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { resetSettledApprovalsForTest } from "@/features/timeline/settledApprovals";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { RequestCards } from "./RequestCards";
import { resetRequestCardsForTest } from "./requestCardStore";
import { closeWorkPanel, workPanelSnapshot } from "./workLogStore";

// 부른 글 아래 한 장(#8075)의 단추가 누구에게 서는가. 진행은 진짜 와이어 파서를 지난 값이고 가짜인 것은 네트워크뿐이다. 높이 · 0px ·
// 한 자리 · 읽기 요청 수는 `gates/gate-request-card.mjs`가 실제 앱에서 잰다.

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const AGENT = "00000000-0000-7000-8000-000000000301";
const member = (id: string, kind: "human" | "agent", displayName: string, role = "member") =>
  ({ id, workspaceId: WS, kind, status: "active", role, displayName, handle: displayName, channelIds: [], capabilities: [] }) as unknown as RosterMember;
const directory = makeDirectory([member(ME, "human", "한지후"), member(PEER, "human", "박지훈"), member(AGENT, "agent", "Hermes")]);

function run(bundle: Record<string, unknown> | null = {}, over: Record<string, unknown> = {}): AgentRunProgress {
  const phase = bundle === null ? "running" : "awaiting_approval";
  return agentRunProgressFromWire({
    id: "run", channelId: "channel", agentMemberId: AGENT, phase, status: phase, leaseState: "live", stepCount: 2, latestStage: "로그를 읽는 중", ahead: [],
    createdAtMs: 1, updatedAtMs: 1,
    ...(bundle === null ? {} : { bundle: { approvalId: "approval", status: "pending", decisionMode: "inline", canDecide: true, actionType: "tool_call", intent: "소개를 바꿔도 될까요?", ...bundle } }),
    ...over,
  });
}

let ko!: AppLocale;
let fits = true;
beforeAll(async () => { ko = await koreanLocale(); });
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fits = true;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(() => (fits ? 200 : 400));
});
afterEach(() => {
  cleanup();
  closeWorkPanel();
  resetSettledApprovalsForTest();
  resetRequestCardsForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(current: AgentRunProgress, { viewer = ME, kind = "human" as string | undefined, requester = ME, body = "@Hermes 소개를 바꿔 줘" as string | null } = {}) {
  const onOpenDecision = vi.fn();
  const session = { workspaceId: WS, connStatus: "connected", realtime: null, session: { member: { id: viewer, kind } } } as unknown as SessionContextValue;
  render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SessionProvider value={session}>
          <RequestCards messageId="call" channelId="channel" createdAtMs={0} requesterId={requester} body={body} runs={[current]} standing={new Set([current.id])} directory={directory} onOpenDecision={onOpenDecision} />
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
  return onOpenDecision;
}

describe("부른 글 아래 한 장 (#8075)", () => {
  it("서버가 할 수 있다고 한 사람에게, 물음이 다 보일 때만 승인 · 거부가 선다", () => {
    mount(run());
    expect(screen.getByRole("button", { name: "소개를 바꿔도 될까요? 승인" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "소개를 바꿔도 될까요? 거부" })).toBeTruthy();
    cleanup();
    for (const [name, bundle] of [["카드로 열어야 함", { decisionMode: "open" }], ["서버 모드 없음", { decisionMode: undefined }], ["물음 없음", { intent: undefined }]] as const) {
      const open = mount(run(bundle));
      expect(screen.queryByTestId("request-card-actions"), name).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "열어서 결정" }));
      expect(open).toHaveBeenCalledWith(expect.anything(), "run");
      cleanup();
    }
    fits = false;
    mount(run());
    expect(screen.queryByTestId("request-card-actions")).toBeNull();
    expect(screen.getByRole("button", { name: "열어서 결정" })).toBeTruthy();
  });

  it("못 하는 사람과 사람임을 모르는 세션에는 결정으로 가는 단추가 없다", () => {
    for (const [bundle, kind] of [[{ canDecide: false }, "human"], [{}, "agent"], [{}, "모름"]] as const) {
      mount(run(bundle), { kind });
      expect(screen.queryByTestId("request-card-actions")).toBeNull();
      expect(screen.queryByRole("button", { name: "열어서 결정" })).toBeNull();
      expect(screen.getByTestId("request-card-aside").textContent).toBe("관리자의 승인을 기다려요");
      cleanup();
    }
  });

  it("한 번 누르면 결정이 한 번 나가고 낡은 단추가 다시 서지 않는다", async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ approval_id: "approval", status: "approved" }), { status: 200 }));
    vi.stubGlobal("fetch", send);
    mount(run());
    await act(async () => { fireEvent.click(screen.getByTestId("request-card-approval-approve")); });
    expect(send).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("request-card-actions")).toBeNull();
    expect(screen.getByTestId("request-card-line").textContent).toBe("승인을 기록했어요.");
  });

  it("그만하기는 부른 사람과 관리자에게만 선다. 누르면 진행 과정이 열리는 것은 누구나다", () => {
    mount(run(null));
    expect(screen.getByRole("button", { name: "그만하기, 확인 필요" })).toBeTruthy();
    expect(screen.getByTestId("request-card-who").textContent).toBe("담당 한지후 · Hermes");
    cleanup();
    mount(run(null), { viewer: PEER });
    expect(screen.queryByTestId("agent-work-panel-stop-arm")).toBeNull();
    fireEvent.click(screen.getByTestId("request-card-open"));
    expect(workPanelSnapshot()).toBeNull();
    expect(screen.getByTestId("composer-working-popover").textContent).toContain("로그를 읽는 중");
  });

  it("지운 글의 말은 장의 이름으로 남지 않는다", () => {
    mount(run(null), { body: null });
    expect(screen.getByTestId("request-card-title").textContent).toBe("Hermes");
  });
});
