// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import type { QuickAddCandidate, QuickAddListResult } from "@momo/core/features/hostedAgents/quickAdd";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AddChannelMemberProvider } from "./AddChannelMemberDialog";
import { useOpenAddChannelMember, type AddChannelMemberTarget } from "./useAddChannelMember";

// #7506 AI-U1: 웹·데스크탑 에이전트 초대 I1~I5, 보안 경계(팀원 0 노출 · 미확인 제품 기본 아이콘 ·
// 자기 승인 단추 없음 · 채널 전환 응답 폐기 · 중복 탭 · 응답 유실 재조회 · 다국어).

const WS = "00000000-0000-7000-8000-000000000001";
const CH_A = "00000000-0000-7000-8000-000000000201";
const CH_B = "00000000-0000-7000-8000-000000000202";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER_USER = "00000000-0000-7000-8000-000000000102";
const TEAM_CONN = "00000000-0000-7000-8000-000000000301";
const TEAM_AGENT = "00000000-0000-7000-8000-000000000401";
const MY_CONN = "00000000-0000-7000-8000-000000000302";
const MY_AGENT = "00000000-0000-7000-8000-000000000402";
const OTHER_AGENT = "00000000-0000-7000-8000-000000000403";

const listAddableMock = vi.fn();
const approveQuickAddMock = vi.fn();
const getConnectionMock = vi.fn();
const listConnectionsMock = vi.fn();
const listOwnSeatRequestsMock = vi.fn();
const requestSeatMock = vi.fn();
const fetchRosterMock = vi.fn();

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchRoster: (...args: unknown[]) => fetchRosterMock(...args),
}));

vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listAddableHostedTeamAgents: (...args: unknown[]) => listAddableMock(...args),
  approveHostedTeamAgentQuickAdd: (...args: unknown[]) => approveQuickAddMock(...args),
  getHostedConnection: (...args: unknown[]) => getConnectionMock(...args),
  listHostedConnections: (...args: unknown[]) => listConnectionsMock(...args),
  listOwnHostedAgentSeatRequests: (...args: unknown[]) => listOwnSeatRequestsMock(...args),
  requestHostedAgentSeat: (...args: unknown[]) => requestSeatMock(...args),
}));

const offlineState = { value: false };
vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => offlineState.value,
  useBrowserOffline: () => offlineState.value,
}));

function makeMember(id: string, patch: Partial<RosterMember>): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "Member",
    handle: "member",
    role: "member",
    channelCount: 1,
    channelIds: [CH_A],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...patch,
  };
}

function makeCandidate(patch: Partial<QuickAddCandidate> = {}): QuickAddCandidate {
  return {
    connectionId: TEAM_CONN,
    agentMemberId: TEAM_AGENT,
    agentDisplayName: "Team Agent 1",
    handle: "team-agent-1",
    classification: "team",
    executionPlace: "external_connection",
    verifiedBrandBadge: null,
    authMode: "static_bearer",
    approvedChannelCountBefore: 1,
    approvedChannelCountAfter: 2,
    maxApprovedChannels: 50,
    effectiveScopes: ["agent:inbox:read", "agent:port:connect", "messages:write"],
    effectiveReadTier: "none",
    effectiveReadGrantId: null,
    effectiveReadApprovedAtMs: null,
    canWriteMessages: true,
    canReportRuns: false,
    canReceiveInbox: true,
    canClaimJobs: false,
    canProposeWorkspaceActions: false,
    existingTeamMemoryGrant: false,
    newlyGrantedScopesCount: 0,
    newlyGrantedTeamMemoryCount: 0,
    newlyGrantedReadTierUpgradesCount: 0,
    newlyGrantedTeammateCallCount: 0,
    jobsEnqueuedOnApprove: 0,
    alreadyChannelMember: false,
    reSeat: false,
    previewToken: "qapv1.secret-preview.mac",
    expiresAtMs: 1797345300000,
    ...patch,
  };
}

function makeListOk(
  channelId: string,
  candidates: QuickAddCandidate[],
  channelPatch: Partial<{
    channelName: string;
    hasGuests: boolean;
    isConfidential: boolean;
    eligibleForQuickAdd: boolean;
    ineligibleReason: "has_guests" | "is_confidential" | "archived" | "dm" | null;
  }> = {}
): QuickAddListResult {
  return {
    kind: "ok",
    data: {
      channel: {
        channelId,
        channelName: "ops-room",
        kind: "public",
        browseListed: true,
        memberCount: 4,
        hasGuests: false,
        isConfidential: false,
        archived: false,
        eligibleForQuickAdd: true,
        ineligibleReason: null,
        ...channelPatch,
      },
      maxApprovedChannels: 50,
      candidates,
    },
  };
}

const directoryState = {
  members: [] as RosterMember[],
  isPending: false,
  error: null as Error | null,
};

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useDirectory: () => ({
      directory: makeDirectory(directoryState.members),
      isPending: directoryState.isPending,
      error: directoryState.error,
      refetch: vi.fn(),
    }),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let ko: AppLocale;
let en: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
let openFn: ((target: AddChannelMemberTarget) => void) | null = null;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

beforeEach(() => {
  offlineState.value = false;
  listAddableMock.mockReset();
  approveQuickAddMock.mockReset();
  getConnectionMock.mockReset();
  listConnectionsMock.mockReset();
  listOwnSeatRequestsMock.mockReset();
  requestSeatMock.mockReset();
  fetchRosterMock.mockReset();
  directoryState.isPending = false;
  directoryState.error = null;
  directoryState.members = [
    makeMember(ME, { displayName: "Admin A", handle: "admin-a", role: "owner", channelIds: [CH_A, CH_B] }),
    makeMember(OTHER_USER, { displayName: "Member B", handle: "member-b", role: "member", channelIds: [CH_A] }),
    makeMember(MY_AGENT, {
      kind: "agent",
      displayName: "My Personal Bot",
      handle: "my-bot",
      executionPlace: "external_connection",
      ownerHumanId: ME,
      channelIds: [],
    }),
    makeMember(OTHER_AGENT, {
      kind: "agent",
      displayName: "Someone Else Bot",
      handle: "other-bot",
      executionPlace: "external_connection",
      ownerHumanId: OTHER_USER,
      channelIds: [],
    }),
  ];
  listAddableMock.mockResolvedValue(makeListOk(CH_A, [makeCandidate()]));
  getConnectionMock.mockResolvedValue({
    connection: {
      id: TEAM_CONN,
      agentMemberId: TEAM_AGENT,
      status: "active",
      authMode: "static_bearer",
      audience: "/v1/mcp/agent-port",
      approvedChannelIds: [],
      approvedScopes: ["agent:port:connect", "agent:inbox:read", "messages:write"],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
  });
  fetchRosterMock.mockImplementation(async () => directoryState.members);
  listConnectionsMock.mockResolvedValue({
    connections: [
      {
        id: MY_CONN,
        agentMemberId: MY_AGENT,
        status: "active",
        authMode: "static_bearer",
        audience: "/v1/mcp/agent-port",
        approvedChannelIds: [],
        approvedScopes: ["agent:port:connect", "agent:inbox:read", "messages:write"],
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    ],
  });
  listOwnSeatRequestsMock.mockResolvedValue({ kind: "ok", requests: [] });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  openFn = null;
  document.body.innerHTML = "";
});

function Harness() {
  openFn = useOpenAddChannelMember();
  return createElement("div", { "data-testid": "harness" });
}

async function mount(locale: AppLocale = ko) {
  const session: SessionContextValue = {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "Admin A", handle: "admin-a" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  await act(async () => {
    root?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: session },
            createElement(
              MemoryRouter,
              null,
              createElement(AddChannelMemberProvider, null, createElement(Harness))
            )
          )
        ),
      })
    );
    await Promise.resolve();
  });
  return { client };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("AddChannelMemberDialog 에이전트 칸 (#7506 I1~I5)", () => {
  it("I1-c · I2-c · I4-1: 팀 관리자가 1탭으로 팀 에이전트를 추가하고 비밀값 미노출 · 미확인 로고 기본 아이콘을 유지한다", async () => {
    approveQuickAddMock.mockResolvedValue({
      kind: "ok",
      data: {
        connectionId: TEAM_CONN,
        channelId: CH_A,
        agentMemberId: TEAM_AGENT,
        approvedChannelCount: 2,
        effectiveReadTier: "none",
        effectiveReadGrantId: null,
        effectiveReadApprovedAtMs: null,
        reSeated: false,
        jobsEnqueued: 0,
      },
    });
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    // verifiedBrandBadge가 null인 일반 연결은 기본 아이콘만 쓴다(AC #2).
    const logo = document.querySelector<HTMLElement>('[data-testid="quick-add-logo-team-agent-1"]')!;
    expect(logo.dataset.brandKind).toBe("default");
    // previewToken은 화면 어디에도 노출되지 않는다(AC #3 · #5).
    expect(document.body.textContent ?? "").not.toContain("qapv1.secret-preview.mac");
    // 남의 개인 에이전트는 노출 0건.
    expect(document.body.textContent ?? "").not.toContain("Someone Else Bot");

    // 1탭으로 추가 -> 창은 열린 채 완료 카드 + "대화로"
    const addBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-team-button"]')!;
    await act(async () => {
      addBtn.click();
    });
    await flush();

    expect(approveQuickAddMock).toHaveBeenCalledTimes(1);
    expect(approveQuickAddMock).toHaveBeenCalledWith(WS, CH_A, TEAM_CONN, "qapv1.secret-preview.mac");
    expect(document.querySelector('[data-testid="quick-add-done"]')?.textContent).toContain("#ops-room에 들어왔어요");
    expect(document.querySelector('[data-testid="quick-add-go-channel"]')).not.toBeNull();
  });

  it("I2-d 보안 음성 대조: 일반 팀원은 팀 빠른 추가 API를 호출하지 않고 승인 단추도 보지 못한다", async () => {
    directoryState.members = directoryState.members.map((m) =>
      m.id === ME ? { ...m, role: "member" } : m
    );
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "release", kind: "public", initialTab: "agents" });
    });
    await flush();

    expect(listAddableMock).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="quick-add-team-button"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-member-team-notice"]')).not.toBeNull();
    // 본인 개인 에이전트만 보인다.
    expect(document.querySelectorAll('[data-testid="quick-add-personal-card"]')).toHaveLength(1);
    expect(document.body.textContent ?? "").not.toContain("Someone Else Bot");
  });

  it("I3-e · I4-5: 개인용 추가 요청 1탭 -> 자기 승인 단추 없음 · 다른 관리자 없으면 경고 표시", async () => {
    requestSeatMock.mockResolvedValue({
      kind: "sent",
      seatRequestId: "00000000-0000-7000-8000-000000000901",
      channelId: CH_A,
      hasGuests: false,
    });
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "release", kind: "public", initialTab: "agents" });
    });
    await flush();

    const reqBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-personal-button"]')!;
    await act(async () => {
      reqBtn.click();
    });
    await flush();

    expect(requestSeatMock).toHaveBeenCalledTimes(1);
    expect(requestSeatMock).toHaveBeenCalledWith(WS, MY_CONN, CH_A);
    // 다른 공간 관리자가 채널에 없으므로 I4-5 경고 표시 + 자기 승인 단추 0개
    expect(document.querySelector('[data-testid="quick-add-personal-no-approver"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="quick-add-personal-button"]')).toBeNull();
    expect(document.body.textContent ?? "").toContain("내 요청은 내가 승인할 수 없어요.");
  });

  it("I4-3 중복 탭 1회 축약 · I4-6 응답 유실 시 서버 재조회 후 미확인이면 다시 확인 표시", async () => {
    let resolvePost!: (value: unknown) => void;
    approveQuickAddMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePost = resolve; })
    );
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "release", kind: "public", initialTab: "agents" });
    });
    await flush();

    const addBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-team-button"]')!;
    await act(async () => {
      addBtn.click();
      addBtn.click();
    });
    expect(approveQuickAddMock).toHaveBeenCalledTimes(1);

    // 응답 유실({ kind: "failed" }) -> 서버 재조회 -> 멤버십 미확인이므로 완료가 아닌 unconfirmed + 다시 확인
    await act(async () => {
      resolvePost({ kind: "failed" });
    });
    await flush();

    expect(document.querySelector('[data-testid="quick-add-done"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-unconfirmed"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="quick-add-recheck"]')).not.toBeNull();
  });

  it("AC #5 방 전환 시 이전 채널의 지연 응답과 닫기 콜백의 핸들 오염을 모두 차단한다", async () => {
    let resolveA!: (value: unknown) => void;
    approveQuickAddMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveA = resolve; })
    );
    listAddableMock.mockImplementation(async (_ws: string, ch: string) =>
      makeListOk(ch, [makeCandidate()])
    );
    const onAfterCloseA = vi.fn();
    const onAfterCloseB = vi.fn();
    await mount(ko);
    await act(async () => {
      openFn!({
        id: CH_A,
        name: "ops-room",
        kind: "public",
        initialTab: "agents",
        onAfterClose: onAfterCloseA,
      });
    });
    await flush();

    const addBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-team-button"]')!;
    await act(async () => {
      addBtn.click();
    });

    // CH_A 응답 전에 CH_B로 전환
    await act(async () => {
      openFn!({
        id: CH_B,
        name: "other",
        kind: "public",
        initialTab: "agents",
        onAfterClose: onAfterCloseB,
      });
    });
    await flush();

    // CH_A의 지연 성공 응답 도착 -> 화면과 상위 창의 addedHandleRef 모두 오염되면 안 됨!
    await act(async () => {
      resolveA({
        kind: "ok",
        data: {
          connectionId: TEAM_CONN,
          channelId: CH_A,
          agentMemberId: TEAM_AGENT,
          approvedChannelCount: 2,
          effectiveReadTier: "none",
          effectiveReadGrantId: null,
          effectiveReadApprovedAtMs: null,
          reSeated: false,
          jobsEnqueued: 0,
        },
      });
    });
    await flush();

    expect(document.querySelector('[data-testid="quick-add-done"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-team-button"]')).not.toBeNull();

    // CH_B 창을 닫을 때 CH_A의 핸들이 전달되지 않아야 한다(Medium #2).
    const closeBtn = document.querySelector<HTMLButtonElement>('[data-testid="add-member-close"]')!;
    await act(async () => {
      closeBtn.click();
    });
    await flush();
    expect(onAfterCloseB).toHaveBeenCalledTimes(1);
    expect(onAfterCloseB).toHaveBeenCalledWith({});
  });

  it("보안 회귀(High #1): 허용 B(결과 게시 가능 · 지난 대화 읽기 · 작업 제안)를 사실대로 표시하고 설명 불가 조합은 잠근다", async () => {
    const allowedBHistory = makeCandidate({
      connectionId: TEAM_CONN,
      handle: "worker-b",
      agentDisplayName: "Team Worker B",
      effectiveScopes: [
        "agent:port:connect",
        "agent:jobs:read",
        "agent:runs:callback",
        "messages:read",
        "workspace:propose",
      ],
      effectiveReadTier: "history",
      canWriteMessages: false,
      canReportRuns: true,
      canReceiveInbox: false,
      canClaimJobs: true,
      canProposeWorkspaceActions: true,
    });
    const unexplainable = makeCandidate({
      connectionId: "00000000-0000-7000-8000-000000000399",
      agentMemberId: "00000000-0000-7000-8000-000000000499",
      handle: "read-only-bad",
      agentDisplayName: "Bad Scope Agent",
      effectiveScopes: ["agent:port:connect", "agent:inbox:read", "messages:read"],
      effectiveReadTier: "history",
      canWriteMessages: false,
      canReportRuns: false,
      canReceiveInbox: true,
      canClaimJobs: false,
      canProposeWorkspaceActions: false,
    });
    listAddableMock.mockResolvedValueOnce(makeListOk(CH_A, [allowedBHistory, unexplainable]));
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="quick-add-team-card"]'));
    expect(cards).toHaveLength(2);
    const workerCard = cards.find((c) => c.dataset.connectionId === TEAM_CONN)!;
    expect(workerCard.textContent).toContain("지난 대화를 읽어요");
    expect(workerCard.textContent).toContain("일반 글 쓰기 불가 · 일감 결과 글 게시 가능");
    expect(workerCard.textContent).toContain("작업 제안 가능");
    expect(workerCard.textContent).not.toContain("읽기 전용");
    expect(workerCard.querySelector('[data-testid="quick-add-team-button"]')).not.toBeNull();

    const badCard = cards.find((c) => c.dataset.connectionId === unexplainable.connectionId)!;
    expect(badCard.querySelector('[data-testid="quick-add-team-button"]')).toBeNull();
    const lockedBtn = badCard.querySelector<HTMLButtonElement>('[data-testid="quick-add-locked-button"]')!;
    expect(lockedBtn).not.toBeNull();
    expect(lockedBtn.disabled).toBe(true);
  });

  it("보안 회귀(High #2): 이미 채널 멤버인 미승인 후보에는 승인을 허용하고, 응답 유실 복구는 최신 approvedChannelIds와 활성 명부 둘 다 확인하며 카드를 유지한다", async () => {
    const memberUnapproved = makeCandidate({ alreadyChannelMember: true });
    // 첫 조회는 후보 1건, 이후 재조회에서는 후보에서 사라진 상황(예: 미결 승인/상한 등)을 재현한다.
    listAddableMock
      .mockResolvedValueOnce(makeListOk(CH_A, [memberUnapproved]))
      .mockResolvedValue(makeListOk(CH_A, []));
    // 에이전트는 이미 채널 멤버이지만 연결의 approvedChannelIds에는 아직 CH_A가 없다.
    directoryState.members = [
      ...directoryState.members,
      makeMember(TEAM_AGENT, { kind: "agent", displayName: "Team Agent 1", handle: "team-agent-1", channelIds: [CH_A] }),
    ];
    fetchRosterMock.mockResolvedValue(directoryState.members);
    getConnectionMock.mockResolvedValueOnce({
      connection: {
        id: TEAM_CONN,
        agentMemberId: TEAM_AGENT,
        status: "active",
        authMode: "static_bearer",
        audience: "/v1/mcp/agent-port",
        approvedChannelIds: [],
        approvedScopes: ["agent:port:connect", "agent:inbox:read", "messages:write"],
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    });
    approveQuickAddMock.mockResolvedValueOnce({ kind: "failed" });

    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "private-ops", kind: "private", initialTab: "agents" });
    });
    await flush();

    // 이미 채널 멤버여도 승인 단추가 살아 있어야 한다(대화로 단추가 아님!).
    expect(document.querySelector('[data-testid="quick-add-go-channel"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-member-needs-approval"]')).not.toBeNull();
    const addBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-team-button"]')!;
    expect(addBtn).not.toBeNull();

    // 승인 응답 유실 -> approvedChannelIds 미확인이므로 완료가 아닌 미확인 + 카드·재확인 단추 유지!
    await act(async () => {
      addBtn.click();
    });
    await flush();

    expect(document.querySelector('[data-testid="quick-add-done"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-unconfirmed"]')).not.toBeNull();
    const recheckBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-recheck"]')!;
    expect(recheckBtn).not.toBeNull();

    // 재확인 1차: 연결은 승인됐으나 명부 재조회가 실패하면 이전 캐시로 완료 처리하지 않는다!
    getConnectionMock.mockResolvedValueOnce({
      connection: {
        id: TEAM_CONN,
        agentMemberId: TEAM_AGENT,
        status: "active",
        authMode: "static_bearer",
        audience: "/v1/mcp/agent-port",
        approvedChannelIds: [CH_A],
        approvedScopes: ["agent:port:connect", "agent:inbox:read", "messages:write"],
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    });
    fetchRosterMock.mockRejectedValueOnce(new Error("roster failed"));
    await act(async () => {
      recheckBtn.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="quick-add-done"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-recheck"]')).not.toBeNull();

    // 재확인 2차: 연결 approvedChannelIds와 최신 명부 활성 멤버십 둘 다 확인되면 완료로 전환된다.
    getConnectionMock.mockResolvedValueOnce({
      connection: {
        id: TEAM_CONN,
        agentMemberId: TEAM_AGENT,
        status: "active",
        authMode: "static_bearer",
        audience: "/v1/mcp/agent-port",
        approvedChannelIds: [CH_A],
        approvedScopes: ["agent:port:connect", "agent:inbox:read", "messages:write"],
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    });
    fetchRosterMock.mockResolvedValueOnce(directoryState.members);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="quick-add-recheck"]')!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="quick-add-done"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="quick-add-go-channel"]')).not.toBeNull();
  });

  it("보안 회귀(Medium #1): 제한 응답에 후보가 섞이거나 추가 권한/일감 수가 0이 아니면 승인 단추를 잠근다", async () => {
    // 1. 제한 채널 응답에 후보가 섞여 들어온 경우 -> 승인 단추 0개
    listAddableMock.mockResolvedValueOnce(
      makeListOk(CH_A, [makeCandidate()], {
        hasGuests: true,
        eligibleForQuickAdd: false,
        ineligibleReason: "has_guests",
      })
    );
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "partner", kind: "public", initialTab: "agents" });
    });
    await flush();

    expect(document.querySelector('[data-testid="quick-add-restricted-banner"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="quick-add-team-button"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-team-card"]')).toBeNull();

    // 2. 추가 권한·일감 수가 0이 아닌 후보 -> 잠금 단추, 승인 불가
    listAddableMock.mockResolvedValueOnce(
      makeListOk(CH_B, [makeCandidate({ newlyGrantedScopesCount: 1 })])
    );
    await act(async () => {
      openFn!({ id: CH_B, name: "ops-2", kind: "public", initialTab: "agents" });
    });
    await flush();
    expect(document.querySelector('[data-testid="quick-add-team-button"]')).toBeNull();
    const lockedBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-locked-button"]')!;
    expect(lockedBtn).not.toBeNull();
    expect(lockedBtn.disabled).toBe(true);
  });

  it("보안 회귀(Medium #2): 역할 미확인 또는 해당 채널 비참여 상태에서는 initialTab='agents'여도 에이전트 요청 화면을 열지 않는다", async () => {
    // 역할 미확인(명부 비어 있음)
    directoryState.members = [];
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();
    expect(document.querySelector('[data-testid="channel-agent-invite-tab"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-personal-button"]')).toBeNull();

    // 활성 멤버이지만 CH_B에 참여하지 않은 상태
    directoryState.members = [
      makeMember(ME, { displayName: "Member A", handle: "member-a", role: "member", channelIds: [CH_A] }),
      makeMember(MY_AGENT, {
        kind: "agent",
        displayName: "My Personal Bot",
        handle: "my-bot",
        executionPlace: "external_connection",
        ownerHumanId: ME,
        channelIds: [],
      }),
    ];
    await act(async () => {
      openFn!({ id: CH_B, name: "other-room", kind: "public", initialTab: "agents" });
    });
    await flush();
    expect(document.querySelector('[data-testid="channel-agent-invite-tab"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-personal-button"]')).toBeNull();
  });

  it("I5-1 게스트 방 · I5-5 제품 안내(시험 중 제품 단추 0) · I4-8 서버 미지원 · 영어 화면 한글 0", async () => {
    listAddableMock.mockResolvedValueOnce(
      makeListOk(CH_A, [], {
        hasGuests: true,
        eligibleForQuickAdd: false,
        ineligibleReason: "has_guests",
      })
    );
    await mount(en);
    await act(async () => {
      openFn!({ id: CH_A, name: "partner", kind: "public", initialTab: "agents" });
    });
    await flush();

    const dialog = document.querySelector<HTMLElement>('[data-testid="add-channel-member-dialog"]')!;
    expect(dialog.textContent ?? "").not.toMatch(/[가-힣]/);
    expect(document.querySelector('[data-testid="quick-add-restricted-banner"]')?.getAttribute("data-reason")).toBe("has_guests");
    expect(document.querySelector('[data-testid="quick-add-team-section"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-personal-guests"]')).not.toBeNull();

    // I5-5 제품 안내 창 열기 -> 시험 중(뮤즈 · 닷츠 · 피클) 단추 0개
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="quick-add-connect-other"]')!.click();
    });
    await flush();
    const testing = document.querySelector<HTMLElement>('[data-testid="agent-guide-testing"]')!;
    expect(testing.querySelectorAll("button")).toHaveLength(0);
    expect(document.querySelector('[data-testid="agent-connect-guide-dialog"]')?.textContent ?? "").not.toMatch(/[가-힣]/);
  });
});
