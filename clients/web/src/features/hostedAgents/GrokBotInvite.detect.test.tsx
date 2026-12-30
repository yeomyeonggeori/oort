// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { GrokBotInvite } from "./GrokBotInvite";

// #8092: 이 줄은 그록봇만 권한다. 다른 비서만 있는 맥에서는 읽는 중 줄도, 오류 띠도, 연결 목록 요청도 없다.
// 다 읽은 뒤의 모습만 보면 고치기 전에도 비어 있으므로, 읽는 동안과 못 읽었을 때를 함께 본다.

const probe = vi.hoisted(() => ({ probes: [] as unknown[] }));
vi.mock("./useHostedAgentProbe", () => ({
  useHostedAgentProbe: () => ({ desktop: true, ready: true, probes: probe.probes }),
}));
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listHostedConnections: vi.fn(),
}));

const WS = "00000000-0000-7000-8000-000000000001";
const session = {
  session: { member: { id: "00000000-0000-7000-8000-000000000101", workspaceId: WS, displayName: "이서연", handle: "seoyeon" } },
  workspaceId: WS,
} as unknown as SessionContextValue;

let host: HTMLElement;
let root: Root;
const onLaunch = vi.fn();

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.mocked(listHostedConnections).mockReset();
  onLaunch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function mount(found: readonly string[], members: readonly RosterMember[] = []) {
  probe.probes = ["muse", "dots", "grok"].map((id) => ({ id, bundlePresent: found.includes(id), processRunning: false }));
  act(() => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(
          SessionProvider,
          { value: session },
          createElement(GrokBotInvite, { mayCreate: true, offline: false, members, onLaunch })
        )
      )
    );
  });
}

const settle = () => act(() => new Promise((done) => setTimeout(done, 10)));

const answers = [
  ["읽는 동안", () => new Promise(() => {})],
  ["못 읽었을 때", () => Promise.reject(new ApiError(503, "HTTP 503"))],
  ["읽은 뒤", () => Promise.resolve({ connections: [] })],
] as const;

describe.each([
  ["뮤즈만", ["muse"]],
  ["닷츠만", ["dots"]],
  ["없음", []],
])("%s 있는 맥", (_name, found) => {
  it.each(answers)("%s: 아무것도 그리지 않고 묻지도 않는다", async (_when, answer) => {
    vi.mocked(listHostedConnections).mockImplementation(answer);
    mount(found);
    await settle();
    expect(host.innerHTML).toBe("");
    expect(listHostedConnections).not.toHaveBeenCalled();
  });
});

describe.each([
  ["그록봇만", ["grok"]],
  ["셋 다", ["muse", "dots", "grok"]],
])("%s 있는 맥", (_name, found) => {
  it("읽는 동안과 못 읽었을 때를 지금처럼 말한다", async () => {
    let fail: (error: Error) => void = () => {};
    vi.mocked(listHostedConnections).mockReturnValue(new Promise((_, reject) => (fail = reject)));
    mount(found);
    await settle();
    expect(q("grokbot-invite-loading")).not.toBeNull();
    await act(async () => fail(new ApiError(503, "HTTP 503")));
    await waitFor(() => expect(q("grokbot-invite-error")).not.toBeNull());
  });

  it("그록봇 하나만 권하고, 누르면 그록봇으로 연다", async () => {
    vi.mocked(listHostedConnections).mockResolvedValue({ connections: [] });
    mount(found);
    await waitFor(() => expect(q("grokbot-invite")).not.toBeNull());
    expect(host.textContent).toBe("그록봇을 팀에 초대할까요?팀에 초대하기");
    act(() => fireEvent.click(q("grokbot-invite-action") as HTMLElement));
    expect(onLaunch.mock.calls[0]?.[0]).toEqual({
      presetId: "grok", displayName: "이서연's Grok Bot", handle: "seoyeon-grokbot", seedNumber: 1, autoAdvance: "create",
    });
  });

  it("남이 데려온 그록봇이 있어도 권하고, 내가 데려왔으면 침묵한다 (#8092)", async () => {
    const agent = (ownerHumanId: string, handle: string) =>
      ({ id: "a1", workspaceId: WS, kind: "agent", status: "active", displayName: "그록봇", handle, ownerHumanId, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 1, updatedAtMs: 1 }) as RosterMember;
    vi.mocked(listHostedConnections).mockResolvedValue({
      connections: [{ id: "c1", agentMemberId: "a1", status: "active", authMode: "static_bearer", audience: "/v1/mcp/agent-port", approvedChannelIds: [], approvedScopes: [], createdAtMs: 1, updatedAtMs: 1 }],
    });
    mount(found, [agent("00000000-0000-7000-8000-000000000102", "doyun-grokbot")]);
    await waitFor(() => expect(q("grokbot-invite")).not.toBeNull());
    mount(found, [agent("00000000-0000-7000-8000-000000000101", "seoyeon-grokbot")]);
    await waitFor(() => expect(q("grokbot-invite")).toBeNull());
  });
});
