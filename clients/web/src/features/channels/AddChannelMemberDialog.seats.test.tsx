// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { HOSTED_AGENT_SCOPES } from "@momo/core/features/hostedAgents/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AddChannelMemberProvider } from "./AddChannelMemberProvider";
import { AddChannelMemberDialog } from "./LazyAddChannelMemberDialog";
import { useOpenAddChannelMember, type AddChannelMemberTarget } from "./useAddChannelMember";

// 바깥 에이전트를 채널에 앉히기(ADR-0162 증보 20, #8092). 누르는 것이 그 채널의 허락이라, 누르기 전에는 무엇을 읽게 되는지, 누른 뒤에는
// 서버의 답(`hostedApproval`)이 선다. 요청은 `authedRequest`에서 받아 본문까지 잰다. 명부는 진짜 쿼리로 읽어, 다시 읽은 뒤에도 답이 남는지 본다.

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const OTHER_CH = "00000000-0000-7000-8000-000000000202";
const ME = "00000000-0000-7000-8000-000000000101";
const MUSE = "00000000-0000-7000-8000-000000000401";
const HERMES = "00000000-0000-7000-8000-000000000402";
const FIVE = ["agent:port:connect", "agent:inbox:read", "messages:write", "agent:jobs:read", "agent:runs:callback"];

const server = vi.hoisted(() => ({
  offline: false,
  roster: [] as unknown[],
  post: vi.fn(),
  connections: vi.fn(),
  addable: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchRoster: async () => server.roster,
  authedRequest: (...args: unknown[]) => server.post(...args),
}));
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listHostedConnections: (...args: unknown[]) => server.connections(...args),
  listAddableHostedTeamAgents: (...args: unknown[]) => server.addable(...args),
}));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => server.offline, useBrowserOffline: () => server.offline }));

const member = (id: string, over: Partial<RosterMember>): RosterMember => ({
  id, workspaceId: WS, kind: "human", status: "active", displayName: "정하윤", handle: "hayun", role: "owner",
  channelCount: 2, channelIds: [CH, OTHER_CH], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over,
});
const outside = (id: string, displayName: string, handle: string, over: Partial<RosterMember> = {}) =>
  member(id, {
    kind: "agent", displayName, handle, role: undefined, channelIds: [], channelCount: 0,
    executionPlace: "external_connection", classification: "team", classificationStatus: "classified", ownerHumanId: ME, ...over,
  });
const connection = (agentMemberId: string, approvedScopes: readonly string[], status = "active") => ({
  id: agentMemberId.replace("4", "3"), agentMemberId, status, authMode: "static_bearer", audience: "/v1/mcp/agent-port",
  approvedChannelIds: [], approvedScopes, createdAtMs: 1, updatedAtMs: 1,
});
const addableOk = (candidates: unknown[] = [], channel: Record<string, unknown> = {}) => ({
  kind: "ok",
  data: {
    channel: {
      channelId: CH, channelName: "배송", kind: "public", browseListed: true, memberCount: 2, hasGuests: false, isConfidential: false,
      archived: false, eligibleForQuickAdd: true, ineligibleReason: null, ...channel,
    },
    maxApprovedChannels: 50, candidates,
  },
});
/** 기본 권한의 연결은 서버가 바로 넣기 후보로 준다. */
const candidate = (agentMemberId: string, agentDisplayName: string, handle: string) => ({
  connectionId: agentMemberId.replace("4", "3"), agentMemberId, agentDisplayName, handle, classification: "team", executionPlace: "external_connection",
  verifiedBrandBadge: null, authMode: "static_bearer", approvedChannelCountBefore: 1, approvedChannelCountAfter: 2, maxApprovedChannels: 50,
  effectiveScopes: ["agent:inbox:read", "agent:port:connect", "messages:write"], effectiveReadTier: "none", effectiveReadGrantId: null,
  effectiveReadApprovedAtMs: null, canWriteMessages: true, canReportRuns: false, canReceiveInbox: true, canClaimJobs: false,
  canProposeWorkspaceActions: false, existingTeamMemoryGrant: false, newlyGrantedScopesCount: 0, newlyGrantedTeamMemoryCount: 0,
  newlyGrantedReadTierUpgradesCount: 0, newlyGrantedTeammateCallCount: 0, jobsEnqueuedOnApprove: 0, alreadyChannelMember: false, reSeat: false,
  previewToken: "fixture-preview", expiresAtMs: 1_797_345_300_000,
});
/** 서버가 앉힌 뒤의 답. 그 뒤의 명부에는 그 에이전트가 채널에 있다. */
const seats = (memberId: string, hostedApproval?: unknown) => async () => {
  server.roster = (server.roster as RosterMember[]).map((row) => (row.id === memberId ? { ...row, channelIds: [CH], channelCount: 1 } : row));
  const membership = { id: "m1", workspaceId: WS, channelId: CH, memberId, role: "member", joinedAtMs: 1 };
  return { json: () => ({ membership, hostedApproval }) };
};

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
let openFn: ((target: AddChannelMemberTarget) => void) | null = null;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  await AddChannelMemberDialog.preload();
  ko = await koreanLocale();
});
beforeEach(() => {
  server.offline = false;
  server.roster = [member(ME, {}), outside(MUSE, "뮤즈", "muse")];
  server.post.mockReset();
  server.connections.mockReset().mockResolvedValue({ connections: [connection(MUSE, HOSTED_AGENT_SCOPES)] });
  server.addable.mockReset().mockResolvedValue(addableOk());
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

function Harness() {
  openFn = useOpenAddChannelMember();
  return null;
}
const settle = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
async function open(initialTab: "people" | "agents", onAfterClose?: AddChannelMemberTarget["onAfterClose"]) {
  const session: SessionContextValue = {
    session: {
      accessToken: "a", refreshToken: "r", realtimeWebSocketUrl: "wss://example.test/connection/websocket",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "정하윤", handle: "hayun" },
    },
    workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(
          QueryClientProvider,
          { client: new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } }) },
          createElement(
            SessionProvider,
            { value: session },
            createElement(MemoryRouter, null, createElement(AddChannelMemberProvider, null, createElement(Harness)))
          )
        ),
      })
    )
  );
  await settle();
  act(() => openFn!({ id: CH, name: "배송", kind: "public", initialTab, onAfterClose }));
  await settle();
}
const all = (testId: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
const one = (testId: string) => all(testId)[0] ?? null;
const words = (testId: string) => all(testId).map((node) => node.textContent);
const press = async (node: HTMLElement | null) => {
  node!.focus();
  act(() => node!.click());
  await settle();
};
const NO_GUESS = /지난 대화까지|이어진 답만/;

describe("에이전트 칸: 바로 넣기 후보가 아닌 팀의 바깥 에이전트 (#8092)", () => {
  it("누르기 전에 무엇을 읽게 되는지 말하고, 앉힌 뒤에는 들어왔다고 말하며, 명부를 다시 읽어도 제자리에 남는다", async () => {
    server.post.mockImplementation(seats(MUSE, { approved: true, effectiveReadTier: "history" }));
    const closed = vi.fn();
    await open("agents", closed);
    expect(one("quick-add-team-section")!.textContent).toContain("팀 에이전트 1");
    expect(words("seat-reads")).toEqual(["#배송의 지난 대화까지 읽어요"]);
    expect(one("outside-seat-row")!.textContent).toContain("뮤즈팀용");
    // 누구의 것인지도 말한다(#8092).
    expect(one("outside-seat-owner")!.textContent).toMatch(/^@\S+ · \S+$/);

    const add = one("outside-seat-add")!;
    expect(add.textContent).toBe("이 채널에 추가");
    await press(add);
    expect(server.post).toHaveBeenCalledTimes(1);
    expect(server.post).toHaveBeenCalledWith(`/v1/workspaces/${WS}/channels/${CH}/members`, {
      method: "POST",
      body: JSON.stringify({ memberId: MUSE, role: "member" }),
    });
    expect(words("seat-result")).toEqual(["#배송에 들어왔어요"]);
    expect(one("seat-result")!.getAttribute("role")).toBe("status");
    expect(one("seat-reads")).toBeNull();

    // 누른 단추가 그대로 「대화로」가 되어 초점이 창 밖으로 떨어지지 않는다.
    const go = one("quick-add-go-channel")!;
    expect(document.activeElement).toBe(go);
    expect(go.textContent).toBe("대화로");
    await press(go);
    expect(one("add-channel-member-dialog")).toBeNull();
    expect(closed).toHaveBeenCalledWith({ addedAgentHandle: "muse" });
  });

  it.each([
    ["서버가 허락하지 않았다", { approved: false, reason: "channel_not_eligible" }],
    ["답에 칸이 없는 옛 서버", undefined],
  ])("%s: 앉기는 했고, 처음 부를 때 묻는다고 말한다", async (_what, hostedApproval) => {
    server.post.mockImplementation(seats(MUSE, hostedApproval));
    await open("agents");
    await press(one("outside-seat-add"));
    expect(words("seat-result")).toEqual(["처음 부를 때 한 번 물어요"]);
    expect(document.body.textContent).not.toContain("#배송에 들어왔어요");
    expect(one("quick-add-go-channel")).not.toBeNull();
  });

  it("지난 대화 읽기가 없는 연결은 부른 글과 이어진 답만이고, 아직 들어오지 않은 연결은 서지 않는다", async () => {
    server.roster = [...server.roster, outside(HERMES, "헤르메스", "hermes")];
    server.connections.mockResolvedValue({ connections: [connection(MUSE, FIVE), connection(HERMES, HOSTED_AGENT_SCOPES, "pairing_pending")] });
    await open("agents");
    expect(words("seat-reads")).toEqual(["부른 글과 이어진 답만 읽어요"]);
    expect(all("outside-seat-row")).toHaveLength(1);
  });

  it("창을 닫은 사이에 들어온 에이전트는 다시 열면 바로 선다: 조금 전에 읽은 연결 목록을 믿지 않는다", async () => {
    server.connections.mockResolvedValue({ connections: [connection(MUSE, HOSTED_AGENT_SCOPES, "pairing_pending")] });
    await open("agents");
    expect(one("outside-seat-row")).toBeNull();
    await press(one("add-member-close"));
    server.connections.mockResolvedValue({ connections: [connection(MUSE, HOSTED_AGENT_SCOPES)] });
    act(() => openFn!({ id: CH, name: "배송", kind: "public", initialTab: "agents" }));
    await settle();
    expect(words("seat-reads")).toEqual(["#배송의 지난 대화까지 읽어요"]);
  });

  it("바로 넣기 카드가 있는 에이전트는 한 번만 서고, 전 권한 연결이 그 다음 줄이다", async () => {
    server.roster = [...server.roster, outside(HERMES, "헤르메스", "hermes")];
    server.connections.mockResolvedValue({ connections: [connection(MUSE, HOSTED_AGENT_SCOPES), connection(HERMES, FIVE)] });
    server.addable.mockResolvedValue(addableOk([candidate(HERMES, "헤르메스", "hermes")]));
    await open("agents");
    const group = one("quick-add-team-section")!;
    expect(group.textContent).toContain("팀 에이전트 2");
    const rows = Array.from(group.querySelectorAll<HTMLElement>('[data-testid="quick-add-team-card"], [data-testid="outside-seat-row"]'));
    expect(rows.map((row) => row.dataset.testid)).toEqual(["quick-add-team-card", "outside-seat-row"]);
    expect(rows.map((row) => /헤르메스|뮤즈/.exec(row.textContent ?? "")?.[0])).toEqual(["헤르메스", "뮤즈"]);
  });

  it("연결을 읽지 못했으면 읽는 범위를 짐작해 적지 않고, 넣기는 막지 않는다", async () => {
    server.connections.mockRejectedValue(new ApiError(503, "down"));
    server.post.mockImplementation(seats(MUSE, { approved: true }));
    await open("agents");
    expect(one("outside-seat-row")!.textContent).not.toMatch(NO_GUESS);
    expect(words("seat-reads")).toEqual(["읽을 수 있는 범위를 확인하지 못했어요"]);
    await press(one("outside-seat-add"));
    expect(words("seat-result")).toEqual(["#배송에 들어왔어요"]);
  });

  it("거절되면 까닭이 그 줄에 서고, 읽는 범위도 단추도 그대로다", async () => {
    server.post.mockRejectedValue(new ApiError(403, "workspace owner or admin role required"));
    const closed = vi.fn();
    await open("agents", closed);
    await press(one("outside-seat-add"));
    expect(one("outside-seat-error")!.getAttribute("role")).toBe("alert");
    expect(one("outside-seat-error")!.textContent).not.toBe("");
    expect(words("seat-reads")).toEqual(["#배송의 지난 대화까지 읽어요"]);
    expect(one("outside-seat-add")!.textContent).toBe("이 채널에 추가");
    await press(one("add-member-close"));
    expect(closed).toHaveBeenCalledWith({});
  });

  it("답이 오기 전에 다른 채널에서 다시 열면, 늦은 답은 새 창에 서지 않고 닫을 때도 넣었다고 하지 않는다", async () => {
    let answer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (answer = resolve));
    server.post.mockImplementation(() => held.then(seats(MUSE, { approved: true })));
    const first = vi.fn();
    const second = vi.fn();
    await open("agents", first);
    await press(one("outside-seat-add"));
    act(() => openFn!({ id: OTHER_CH, name: "정산", kind: "public", initialTab: "agents", onAfterClose: second }));
    await settle();
    expect(words("seat-reads")).toEqual(["#정산의 지난 대화까지 읽어요"]);
    answer();
    await settle();
    expect(one("seat-result")).toBeNull();
    expect(one("outside-seat-add")).not.toBeNull();
    await press(one("add-member-close"));
    expect(second).toHaveBeenCalledWith({});
    expect(first).not.toHaveBeenCalled();
  });

  it("연결이 끊긴 동안에는 넣지 않고, 잠긴 단추가 까닭을 가리킨다", async () => {
    server.offline = true;
    await open("agents");
    const add = one("outside-seat-add")!;
    expect(add.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(add.getAttribute("aria-describedby")!)).toBe(one("quick-add-offline"));
    await press(add);
    expect(server.post).not.toHaveBeenCalled();
  });

  it.each([
    ["게스트가 있는 채널", addableOk([], { hasGuests: true, eligibleForQuickAdd: false, ineligibleReason: "has_guests" })],
    ["바로 추가를 모르는 서버", { kind: "unsupported" }],
    ["목록을 못 읽음", { kind: "failed", status: 503 }],
  ])("%s: 바로 넣을 수 없다는 안내 곁에 넣는 단추를 세우지 않는다", async (_what, answer) => {
    server.addable.mockResolvedValue(answer);
    await open("agents");
    expect(one("channel-agent-invite-tab")).not.toBeNull();
    expect(one("outside-seat-row")).toBeNull();
  });

  it("관리자가 아니면 줄도 없고 연결 목록도 읽지 않는다", async () => {
    server.roster = [member(ME, { role: "member" }), outside(MUSE, "뮤즈", "muse")];
    await open("agents");
    expect(one("channel-agent-invite-tab")).not.toBeNull();
    expect(one("outside-seat-row")).toBeNull();
    expect(server.connections).not.toHaveBeenCalled();
  });
});

describe("사람 칸: 바깥 에이전트의 줄 (#8092)", () => {
  it("같은 한 줄이 서고, 앉힌 뒤의 말은 두 칸이 같다", async () => {
    server.post.mockImplementation(seats(MUSE, { approved: true }));
    await open("people");
    const row = one("add-member-row")!;
    expect(row.textContent).toContain("#배송의 지난 대화까지 읽어요");
    await press(row.querySelector<HTMLElement>('[data-testid="add-member-button"]'));
    expect(one("add-member-present")).not.toBeNull();
    expect(words("seat-result")).toEqual(["#배송에 들어왔어요"]);
    await press(one("add-member-tab-agents"));
    expect(words("seat-result")).toEqual(["#배송에 들어왔어요"]);
  });

  it("연결을 읽는 동안에는 자리만 지키고 넣지 않는다", async () => {
    let answer: (value: unknown) => void = () => undefined;
    server.connections.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await open("people");
    expect(one("seat-line-loading")).not.toBeNull();
    expect(one("add-member-button")).toHaveProperty("disabled", true);
    await act(async () => answer({ connections: [connection(MUSE, HOSTED_AGENT_SCOPES)] }));
    await settle();
    expect(one("seat-line-loading")).toBeNull();
    expect(words("seat-reads")).toEqual(["#배송의 지난 대화까지 읽어요"]);
    expect(one("add-member-button")).toHaveProperty("disabled", false);
  });

  it("이미 채널에 있는 에이전트와 서버가 돌리는 에이전트에는 말이 없다", async () => {
    server.roster = [
      member(ME, {}),
      outside(MUSE, "뮤즈", "muse", { channelIds: [CH] }),
      outside(HERMES, "코메토", "cometto", { executionPlace: "same_server" }),
    ];
    await open("people");
    expect(all("add-member-row")).toHaveLength(2);
    expect(one("seat-reads")).toBeNull();
  });

  it("관리자가 아니면 줄에 말이 없고 연결 목록도 읽지 않는다", async () => {
    server.roster = [member(ME, { role: "member" }), outside(MUSE, "뮤즈", "muse")];
    await open("people");
    expect(all("add-member-row")).toHaveLength(1);
    expect(one("seat-reads")).toBeNull();
    expect(server.connections).not.toHaveBeenCalled();
  });
});
