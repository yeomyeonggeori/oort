// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import type { QuickAddCandidate, QuickAddListResult } from "@momo/core/features/hostedAgents/quickAdd";
import {
  hostedSeatRequestsQueryKey,
  hostedTeamQuickAddQueryKey,
} from "@momo/core/features/hostedAgents/api";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { HostedAgentWizard } from "@/features/hostedAgents/LazyHostedAgentWizard";
import { AddChannelMemberProvider } from "./AddChannelMemberProvider";
import { AddChannelMemberDialog } from "./LazyAddChannelMemberDialog";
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
const withdrawSeatMock = vi.fn();
const fetchRosterMock = vi.fn();
const createConnectionMock = vi.fn();

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchRoster: (...args: unknown[]) => fetchRosterMock(...args),
}));

vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listAddableHostedTeamAgents: (...args: unknown[]) => listAddableMock(...args),
  approveHostedTeamAgentQuickAdd: (...args: unknown[]) => approveQuickAddMock(...args),
  getHostedConnection: (...args: unknown[]) => getConnectionMock(...args),
  createHostedConnection: (...args: unknown[]) => createConnectionMock(...args),
  listHostedConnections: (...args: unknown[]) => listConnectionsMock(...args),
  listOwnHostedAgentSeatRequests: (...args: unknown[]) => listOwnSeatRequestsMock(...args),
  requestHostedAgentSeat: (...args: unknown[]) => requestSeatMock(...args),
  withdrawHostedAgentSeatRequest: (...args: unknown[]) => withdrawSeatMock(...args),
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
  // 창은 처음 열 때 받는다(#8029 · #8092). 여기서는 받아 둔 뒤의 동작을 본다.
  await Promise.all([HostedAgentWizard.preload(), AddChannelMemberDialog.preload()]);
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
  createConnectionMock.mockReset();
  listConnectionsMock.mockReset();
  listOwnSeatRequestsMock.mockReset();
  requestSeatMock.mockReset();
  withdrawSeatMock.mockReset();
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
      effectiveReadGrantId: "00000000-0000-7000-8000-000000000701",
      effectiveReadApprovedAtMs: Date.UTC(2026, 2, 10, 9, 15, 0),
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
      effectiveReadGrantId: "00000000-0000-7000-8000-000000000702",
      effectiveReadApprovedAtMs: Date.UTC(2026, 2, 10, 9, 15, 0),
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
    expect(workerCard.textContent).toContain("대화에 글은 쓰지 못해요 · 맡긴 일의 결과를 올려요");
    expect(workerCard.textContent).toContain("워크스페이스를 바꾸자고 제안해요");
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

    const { client } = await mount(ko);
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
    expect(document.querySelector('[data-testid="quick-add-recheck"]')).not.toBeNull();

    // Low #1 회귀: 미확인 중에 빈 목록으로 실제 목록 갱신이 일어나도 카드와 재확인 단추가 남고 승인 재전송은 불가해야 한다.
    await act(async () => {
      await client.invalidateQueries({ queryKey: hostedTeamQuickAddQueryKey(WS, CH_A) });
    });
    await flush();
    expect(listAddableMock).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-testid="quick-add-team-card"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="quick-add-team-button"]')).toBeNull();
    expect(approveQuickAddMock).toHaveBeenCalledTimes(1);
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

  it("#8126: 이 창에서 이어 연 안내를 닫으면 처음 연 단추로 돌아간다", async () => {
    await mount();
    const opener = document.createElement("button");
    host!.append(opener);
    opener.focus();
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="quick-add-connect-other"], [data-testid="quick-add-empty-connect"]')!.click();
    });
    await flush();
    const guide = document.querySelector<HTMLElement>('[data-testid="agent-connect-guide-dialog"]')!;
    await act(async () => {
      guide.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
    expect(document.querySelector('[data-testid="agent-connect-guide-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("#8037: 일반 멤버는 안내에서 연결을 시작할 수 없고 까닭을 읽으며, 눌러도 만들기 요청은 0회다", async () => {
    directoryState.members = directoryState.members.map((member) =>
      member.id === ME ? { ...member, role: "member" } : member
    );
    await mount();
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="quick-add-connect-other"], [data-testid="quick-add-empty-connect"]'
        )!
        .click();
    });
    await flush();
    expect(document.querySelector('[data-testid="guide-admin-only"]')?.textContent).toBe(
      "소유자·관리자만 연결할 수 있어요."
    );
    for (const id of ["guide-connect-grok", "guide-connect-generic"]) {
      const button = document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
      expect(button.getAttribute("aria-disabled"), id).toBe("true");
      expect(button.getAttribute("aria-describedby"), id).toBe("guide-admin-only");
      await act(async () => button.click());
    }
    await flush();
    expect(createConnectionMock).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="hosted-agent-wizard"]')).toBeNull();
    expect(document.querySelector('[data-testid="agent-connect-guide-dialog"]')).not.toBeNull();
  });

  it("#8037: 관리자가 고르면 같은 자리에 연결 창이 서고, 명부와 겹치지 않는 이름으로 만든다. 그만두면 연 자리를 되돌린다", async () => {
    directoryState.members = [
      ...directoryState.members,
      makeMember("00000000-0000-7000-8000-000000000409", { kind: "agent", displayName: "도우미", handle: "agent" }),
    ];
    createConnectionMock.mockRejectedValue(new Error("offline"));
    const onAfterClose = vi.fn();
    await mount();
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents", onAfterClose });
    });
    await flush();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="quick-add-connect-other"]')!.click();
    });
    await flush();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="guide-connect-generic"]')!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="agent-connect-guide-dialog"]')).toBeNull();
    expect(document.querySelector('[data-testid="hosted-agent-wizard"]')).not.toBeNull();
    expect(createConnectionMock).toHaveBeenCalledWith(WS, {
      displayName: "에이전트 2",
      handle: "agent-2",
      authMode: "static_bearer",
    });
    expect(onAfterClose).not.toHaveBeenCalled();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="hosted-close"]')!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="hosted-agent-wizard"]')).toBeNull();
    expect(onAfterClose).toHaveBeenCalledTimes(1);
  });

  it("보안 회귀(r2 High): 기존 읽기 승인 날짜·시각을 서로 다르게 표시하고 승인 전 글 읽기를 알리며, ID·시각 누락 후보는 잠그고 승인 요청 0회를 유지한다", async () => {
    const CONN_1 = "00000000-0000-7000-8000-000000000311";
    const CONN_2 = "00000000-0000-7000-8000-000000000312";
    const CONN_MISSING_SINCE = "00000000-0000-7000-8000-000000000313";
    const CONN_MISSING_HISTORY = "00000000-0000-7000-8000-000000000314";
    const GRANT_1 = "00000000-0000-7000-8000-000000000711";
    const GRANT_2 = "00000000-0000-7000-8000-000000000712";

    const readScopes = ["agent:port:connect", "agent:inbox:read", "messages:read", "messages:write"];
    const sinceEarly = makeCandidate({
      connectionId: CONN_1,
      agentMemberId: "00000000-0000-7000-8000-000000000411",
      agentDisplayName: "Since Early Agent",
      handle: "since-early",
      alreadyChannelMember: true,
      effectiveScopes: readScopes,
      effectiveReadTier: "since_approved",
      effectiveReadGrantId: GRANT_1,
      effectiveReadApprovedAtMs: Date.UTC(2026, 2, 10, 9, 15, 0),
    });
    const sinceLater = makeCandidate({
      connectionId: CONN_2,
      agentMemberId: "00000000-0000-7000-8000-000000000412",
      agentDisplayName: "Since Later Agent",
      handle: "since-later",
      alreadyChannelMember: true,
      effectiveScopes: readScopes,
      effectiveReadTier: "since_approved",
      effectiveReadGrantId: GRANT_2,
      effectiveReadApprovedAtMs: Date.UTC(2026, 8, 24, 18, 40, 0),
    });
    const missingSince = makeCandidate({
      connectionId: CONN_MISSING_SINCE,
      agentMemberId: "00000000-0000-7000-8000-000000000413",
      agentDisplayName: "Missing Since Agent",
      handle: "missing-since",
      alreadyChannelMember: true,
      effectiveScopes: readScopes,
      effectiveReadTier: "since_approved",
      effectiveReadGrantId: null,
      effectiveReadApprovedAtMs: null,
    });
    const missingHistory = makeCandidate({
      connectionId: CONN_MISSING_HISTORY,
      agentMemberId: "00000000-0000-7000-8000-000000000414",
      agentDisplayName: "Missing History Agent",
      handle: "missing-history",
      alreadyChannelMember: true,
      effectiveScopes: readScopes,
      effectiveReadTier: "history",
      effectiveReadGrantId: "00000000-0000-7000-8000-000000000714",
      effectiveReadApprovedAtMs: null,
    });

    listAddableMock.mockResolvedValueOnce(
      makeListOk(CH_A, [sinceEarly, sinceLater, missingSince, missingHistory])
    );
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="quick-add-team-card"]'));
    const cardEarly = cards.find((c) => c.dataset.connectionId === CONN_1)!;
    const cardLater = cards.find((c) => c.dataset.connectionId === CONN_2)!;
    const permEarly = cardEarly.querySelector('[data-testid="quick-add-permission"]')?.textContent ?? "";
    const permLater = cardLater.querySelector('[data-testid="quick-add-permission"]')?.textContent ?? "";

    // 두 시각의 표시 문자열이 실제로 달라야 하며, 지금 추가하기 전의 글도 읽는다는 사실을 밝혀야 한다. 허락의 긴 ID는 「자세히」 안에 선다.
    const grantOf = (card: HTMLElement) => card.querySelector('[data-testid="quick-add-details"] [data-testid="quick-add-read-grant-id"]')?.textContent ?? "";
    expect(permEarly).not.toBe(permLater);
    expect(permEarly).toContain("읽을 수 있는 범위");
    expect(permEarly).toContain("지금 추가하기 전의 글도 읽어요");
    expect(permEarly).not.toContain(GRANT_1);
    expect(grantOf(cardEarly)).toContain(GRANT_1);
    expect(permLater).toContain("지금 추가하기 전의 글도 읽어요");
    expect(grantOf(cardLater)).toContain(GRANT_2);
    expect(cardEarly.querySelector('[data-testid="quick-add-team-button"]')).not.toBeNull();
    expect(cardLater.querySelector('[data-testid="quick-add-team-button"]')).not.toBeNull();

    // ID 또는 시각 누락 후보는 잠금(승인 단추 없음 · 승인 카드와 연결 설정 안내 · 클릭해도 POST 0회).
    for (const connId of [CONN_MISSING_SINCE, CONN_MISSING_HISTORY]) {
      const card = cards.find((c) => c.dataset.connectionId === connId)!;
      expect(card.querySelector('[data-testid="quick-add-team-button"]')).toBeNull();
      const lockedBtn = card.querySelector<HTMLButtonElement>('[data-testid="quick-add-locked-button"]')!;
      expect(lockedBtn).not.toBeNull();
      expect(lockedBtn.disabled).toBe(true);
      expect(card.textContent).toContain("승인 카드나 연결 설정에서 읽을 수 있는 범위를 확인해 주세요");
      await act(async () => {
        lockedBtn.click();
      });
    }
    expect(approveQuickAddMock).toHaveBeenCalledTimes(0);
  });

  it("보안 회귀(QA2 ⑥): 「자세히」가 이미 켜진 팀 기억 읽기를 연결마다 사실대로 말한다", async () => {
    const CONN_ON = "00000000-0000-7000-8000-000000000331";
    const CONN_OFF = "00000000-0000-7000-8000-000000000332";
    listAddableMock.mockResolvedValueOnce(
      makeListOk(CH_A, [
        makeCandidate({ connectionId: CONN_ON, agentMemberId: "00000000-0000-7000-8000-000000000431", handle: "memory-on", existingTeamMemoryGrant: true }),
        makeCandidate({ connectionId: CONN_OFF, agentMemberId: "00000000-0000-7000-8000-000000000432", handle: "memory-off", existingTeamMemoryGrant: false }),
      ])
    );
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    const memoryOf = (connId: string) =>
      document.querySelector(`[data-connection-id="${connId}"] [data-testid="quick-add-details"] [data-testid="quick-add-team-memory"]`)?.textContent;
    expect(memoryOf(CONN_ON)).toBe("팀 기억을 이미 읽을 수 있어요");
    expect(memoryOf(CONN_OFF)).toBe("팀 기억은 읽지 못해요");
  });

  it("보안 회귀(r2 Medium #1): 승인 전 카드에 인증 방식 · 승인 채널 수 변화 · 방 공개 상태 · 부름/일감 수신 · 새 권한 0건 · 표시용 ID를 노출하고 previewToken은 숨긴다", async () => {
    const oauthCandidate = makeCandidate({
      authMode: "oauth",
      approvedChannelCountBefore: 3,
      approvedChannelCountAfter: 4,
      maxApprovedChannels: 50,
      effectiveScopes: ["agent:port:connect", "agent:inbox:read", "agent:jobs:read", "messages:write"],
      canReceiveInbox: true,
      canClaimJobs: true,
    });
    listAddableMock.mockResolvedValueOnce(
      makeListOk(CH_A, [oauthCandidate], {
        channelName: "ops-room",
      })
    );
    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    const card = document.querySelector<HTMLElement>('[data-testid="quick-add-team-card"]')!;
    expect(card.querySelector('[data-testid="quick-add-account-meta"]')?.textContent).toContain("OAuth");
    expect(card.querySelector('[data-testid="quick-add-account-meta"]')?.textContent).toContain("3곳 → 4곳 (최대 50곳)");
    expect(card.querySelector('[data-testid="quick-add-visible-ids"]')?.textContent).toContain(TEAM_AGENT);
    expect(card.querySelector('[data-testid="quick-add-visible-ids"]')?.textContent).toContain(TEAM_CONN);
    expect(card.querySelector('[data-testid="quick-add-channel-meta"]')?.textContent).toMatch(/공개 채널 · 채널 둘러보기에 보임 · 멤버 \d+명 · 게스트 없음 · 기밀 채널 아님 · 보관한 채널 아님/);
    expect(card.querySelector('[data-testid="quick-add-channel-meta"]')?.textContent).toContain(CH_A);
    expect(card.querySelector('[data-testid="quick-add-permission-capabilities"]')?.textContent).toContain("부르면 알림을 받아요 · 맡긴 일을 받아요");
    expect(card.querySelector('[data-testid="quick-add-zero-grants"]')?.textContent).toContain("0개");
    expect(card.querySelector('[data-testid="quick-add-zero-grants"]')?.textContent).toContain("0건");
    expect(card.textContent ?? "").not.toContain("qapv1.secret-preview.mac");
  });

  it("보안 회귀(r2 Medium #2): 개인 요청은 서버 거절이 저장된 대기를 이기고, 명부만 있거나 승인만 있으면 대화로가 재확인을 가리지 않는다", async () => {
    const REQ_ID = "00000000-0000-7000-8000-000000000911";
    // 1. 요청 성공 -> 대기 저장 -> 서버가 거절로 바뀌면 거절 + 다시 요청이 표시돼야 한다.
    requestSeatMock.mockResolvedValueOnce({
      kind: "sent",
      seatRequestId: REQ_ID,
      channelId: CH_A,
      hasGuests: false,
    });
    listOwnSeatRequestsMock
      .mockResolvedValueOnce({ kind: "ok", requests: [] })
      .mockResolvedValueOnce({
        kind: "ok",
        requests: [
          {
            seatRequestId: REQ_ID,
            channelId: CH_A,
            status: "pending",
            requestedAt: "2026-12-16T00:00:00Z",
            decidedAt: null,
          },
        ],
      })
      .mockResolvedValue({
        kind: "ok",
        requests: [
          {
            seatRequestId: REQ_ID,
            channelId: CH_A,
            status: "declined",
            requestedAt: "2026-12-16T00:00:00Z",
            decidedAt: "2026-12-16T00:02:00Z",
          },
        ],
      });

    const { client } = await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="quick-add-personal-button"]')!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="quick-add-personal-no-approver"]')).not.toBeNull();

    // 서버가 declined 로 바뀌어 쿼리가 갱신되면 저장된 pending 이 declined 를 덮어쓰지 않아야 한다.
    await act(async () => {
      await client.invalidateQueries({ queryKey: hostedSeatRequestsQueryKey(WS, ME, MY_CONN) });
    });
    await flush();
    expect(document.querySelector('[data-testid="quick-add-personal-waiting"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-personal-no-approver"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-personal-declined"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="quick-add-personal-button"]')?.textContent).toContain("다시 요청");

    // 2. 명부에만 채널 멤버로 있고 승인은 없는 개인 에이전트: 응답 유실 뒤 재확인 단추가 대화로에 가려지지 않는다.
    directoryState.members = directoryState.members.map((m) =>
      m.id === MY_AGENT ? { ...m, channelIds: [CH_A] } : m
    );
    requestSeatMock.mockResolvedValueOnce({ kind: "failed" });
    listOwnSeatRequestsMock.mockResolvedValue({ kind: "ok", requests: [] });
    await act(async () => {
      openFn!({ id: CH_B, name: "other", kind: "public", initialTab: "agents" });
    });
    await flush();
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    // 명부에만 있고 approvedChannelIds 에 CH_A 가 없으므로 대화로 단추가 뜨지 않고 요청/재확인 흐름이 열린다.
    expect(document.querySelector('[data-testid="quick-add-personal-go-channel"]')).toBeNull();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="quick-add-personal-button"]')!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="quick-add-personal-go-channel"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-personal-recheck"]')).not.toBeNull();
  });

  it("보안 회귀(r2 Medium #3): 승인 요청에서 미지원 또는 기능 꺼짐이 돌아오면 새 목록으로 지원을 확인할 때까지 승인을 잠근다", async () => {
    const secondCandidate = makeCandidate({
      connectionId: "00000000-0000-7000-8000-000000000398",
      agentMemberId: "00000000-0000-7000-8000-000000000498",
      agentDisplayName: "Team Agent 2",
      handle: "team-agent-2",
    });
    listAddableMock
      .mockResolvedValueOnce(makeListOk(CH_A, [makeCandidate(), secondCandidate]))
      .mockResolvedValueOnce(makeListOk(CH_A, [makeCandidate(), secondCandidate]));
    approveQuickAddMock.mockResolvedValueOnce({
      kind: "refused",
      code: "hosted_delivery_disabled",
      status: 409,
    });

    const { client } = await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    const firstBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-team-button"]')!;
    await act(async () => {
      firstBtn.click();
    });
    await flush();

    // 미지원 안내가 켜지고 기존 모든 승인 단추가 잠겨야 한다.
    expect(document.querySelector('[data-testid="quick-add-server-unsupported"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="quick-add-team-button"]')).toBeNull();
    expect(approveQuickAddMock).toHaveBeenCalledTimes(1);

    // 새 목록 응답으로 지원을 다시 확인하면 승인 단추가 복구된다.
    await act(async () => {
      await client.invalidateQueries({ queryKey: hostedTeamQuickAddQueryKey(WS, CH_A) });
    });
    await flush();
    expect(listAddableMock).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-testid="quick-add-server-unsupported"]')).toBeNull();
    expect(document.querySelectorAll('[data-testid="quick-add-team-button"]')).toHaveLength(2);
  });

  it("웹 판정 회귀(High #1): 첫 팀 카드를 추가 완료해도 창을 닫을 때까지 순서가 유지되고 초점이 대화로 단추에 남는다", async () => {
    const grok = makeCandidate({
      connectionId: "00000000-0000-7000-8000-000000000501",
      agentMemberId: "00000000-0000-7000-8000-000000000601",
      agentDisplayName: "그록봇",
      handle: "grokbot",
      verifiedBrandBadge: "grokbot",
    });
    const dots = makeCandidate({
      connectionId: "00000000-0000-7000-8000-000000000502",
      agentMemberId: "00000000-0000-7000-8000-000000000602",
      agentDisplayName: "닷츠",
      handle: "dots",
      verifiedBrandBadge: "dots",
    });
    const muse = makeCandidate({
      connectionId: "00000000-0000-7000-8000-000000000503",
      agentMemberId: "00000000-0000-7000-8000-000000000603",
      agentDisplayName: "뮤즈",
      handle: "muse",
      verifiedBrandBadge: "muse",
    });
    const pickle = makeCandidate({
      connectionId: "00000000-0000-7000-8000-000000000504",
      agentMemberId: "00000000-0000-7000-8000-000000000604",
      agentDisplayName: "피클",
      handle: "pickle",
      verifiedBrandBadge: "pickle",
    });
    listAddableMock
      .mockResolvedValueOnce(makeListOk(CH_A, [grok, dots, muse, pickle]))
      .mockResolvedValue(makeListOk(CH_A, [dots, muse, pickle]));
    approveQuickAddMock.mockResolvedValueOnce({
      kind: "ok",
      data: {
        connectionId: grok.connectionId,
        channelId: CH_A,
        agentMemberId: grok.agentMemberId,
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

    const beforeOrder = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="quick-add-team-card"]')
    ).map((el) => el.dataset.connectionId);
    expect(beforeOrder).toEqual([
      grok.connectionId,
      dots.connectionId,
      muse.connectionId,
      pickle.connectionId,
    ]);

    const firstAddBtn = document.querySelector<HTMLButtonElement>(
      `[data-testid="quick-add-team-button"][data-connection-id="${grok.connectionId}"]`
    )!;
    expect(firstAddBtn.getAttribute("aria-label")).toContain("그록봇(@grokbot)");
    await act(async () => {
      firstAddBtn.focus();
      firstAddBtn.click();
    });
    await flush();

    // 완료 뒤에도 그록봇이 첫 자리에 그대로 남아 있고, 초점이 그 카드의 대화로 단추로 이어진다.
    const afterCards = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="quick-add-team-card"]')
    );
    expect(afterCards.map((el) => el.dataset.connectionId)).toEqual(beforeOrder);
    expect(afterCards[0].querySelector('[data-testid="quick-add-done"]')).not.toBeNull();
    const goBtn = afterCards[0].querySelector<HTMLButtonElement>('[data-testid="quick-add-go-channel"]')!;
    expect(goBtn).not.toBeNull();
    expect(goBtn.getAttribute("aria-label")).toContain("그록봇(@grokbot)");
    expect(document.activeElement).toBe(goBtn);
  });

  it("웹 판정 회귀(High #2 · Medium #1): 검증된 네 제품은 각자 공식 그림과 제품 이름을 쓰고 일반 연결에만 기본 아이콘을 남긴다", async () => {
    const products = [
      makeCandidate({
        connectionId: "00000000-0000-7000-8000-000000000511",
        agentMemberId: "00000000-0000-7000-8000-000000000611",
        agentDisplayName: "그록봇 팀",
        handle: "grok-team",
        verifiedBrandBadge: "grokbot",
        accountLabel: "디자인 팀",
      }),
      makeCandidate({
        connectionId: "00000000-0000-7000-8000-000000000512",
        agentMemberId: "00000000-0000-7000-8000-000000000612",
        agentDisplayName: "뮤즈 팀",
        handle: "muse-team",
        verifiedBrandBadge: "muse",
      }),
      makeCandidate({
        connectionId: "00000000-0000-7000-8000-000000000513",
        agentMemberId: "00000000-0000-7000-8000-000000000613",
        agentDisplayName: "닷츠 팀",
        handle: "dots-team",
        verifiedBrandBadge: "dots",
      }),
      makeCandidate({
        connectionId: "00000000-0000-7000-8000-000000000514",
        agentMemberId: "00000000-0000-7000-8000-000000000614",
        agentDisplayName: "피클 팀",
        handle: "pickle-team",
        verifiedBrandBadge: "pickle",
      }),
      makeCandidate({
        connectionId: "00000000-0000-7000-8000-000000000515",
        agentMemberId: "00000000-0000-7000-8000-000000000615",
        agentDisplayName: "일반 봇",
        handle: "generic-bot",
        verifiedBrandBadge: null,
      }),
    ];
    listAddableMock.mockResolvedValueOnce(makeListOk(CH_A, products));

    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    const verifiedSrcs = new Set<string>();
    for (const [handle, badge, expectedBrand] of [
      ["grok-team", "grokbot", "그록봇"],
      ["muse-team", "muse", "뮤즈"],
      ["dots-team", "dots", "닷츠"],
      ["pickle-team", "pickle", "피클"],
    ] as const) {
      const tile = document.querySelector<HTMLElement>(`[data-testid="quick-add-logo-${handle}"]`)!;
      expect(tile.dataset.brandKind).toBe("verified");
      expect(tile.dataset.brandId).toBe(badge);
      const img = tile.querySelector<HTMLImageElement>("img")!;
      expect(img).not.toBeNull();
      expect(img.getAttribute("src")).toBeTruthy();
      verifiedSrcs.add(img.getAttribute("src")!);
      const card = tile.closest<HTMLElement>('[data-testid="quick-add-team-card"]')!;
      // 제품이 확인됐어도 이 서버 밖에서 돈다는 사실은 함께 선다(QA2 「실행 자리」).
      expect(card.querySelector('[data-testid="quick-add-account-line"]')?.textContent).toContain(`${expectedBrand} · 바깥 연결 · `);
    }
    expect(verifiedSrcs.size).toBe(4);
    expect(
      document
        .querySelector('[data-testid="quick-add-logo-grok-team"]')!
        .closest('[data-testid="quick-add-team-card"]')!
        .querySelector('[data-testid="quick-add-account-line"]')?.textContent
    ).toContain("디자인 팀");

    // 일반 연결은 기본 아이콘과 「바깥 연결」 문구를 유지한다.
    const genericTile = document.querySelector<HTMLElement>('[data-testid="quick-add-logo-generic-bot"]')!;
    expect(genericTile.dataset.brandKind).toBe("default");
    expect(genericTile.querySelector("img")).toBeNull();
    expect(
      genericTile
        .closest('[data-testid="quick-add-team-card"]')!
        .querySelector('[data-testid="quick-add-account-line"]')?.textContent
    ).toContain("바깥 연결");

    // I5-5 제품 안내 창에도 네 제품 공식 그림이 붙고 일반 연결에만 기본 아이콘이 남는다.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="quick-add-connect-other"]')!.click();
    });
    await flush();
    const guideSrcs = new Set<string>();
    for (const [testId, badge] of [
      ["guide-logo-grok", "grokbot"],
      ["guide-logo-muse", "muse"],
      ["guide-logo-dots", "dots"],
      ["guide-logo-pickle", "pickle"],
    ] as const) {
      const tile = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
      expect(tile.dataset.brandKind).toBe("verified");
      expect(tile.dataset.brandId).toBe(badge);
      guideSrcs.add(tile.querySelector("img")!.getAttribute("src")!);
    }
    expect(guideSrcs.size).toBe(4);
    expect(
      document.querySelector<HTMLElement>('[data-testid="guide-logo-generic"]')?.dataset.brandKind
    ).toBe("default");
  });

  it("웹 판정 회귀(High #3 · Medium #2): 대기 카드의 요청 거두기 단추·낭독 이름·초점 이동과 탭 방향키 이동이 동작한다", async () => {
    const REQ_ID = "00000000-0000-7000-8000-000000000955";
    requestSeatMock.mockResolvedValueOnce({
      kind: "sent",
      seatRequestId: REQ_ID,
      channelId: CH_A,
      hasGuests: false,
    });
    withdrawSeatMock
      .mockResolvedValueOnce({ kind: "unsupported" })
      .mockResolvedValueOnce({ kind: "withdrawn", seatRequestId: REQ_ID });

    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "release", kind: "public", initialTab: "agents" });
    });
    await flush();

    // Medium #2: 선택한 에이전트 탭이 roving tabIndex=0이고 방향키로 사람↔에이전트 전환된다.
    const peopleTab = document.querySelector<HTMLButtonElement>('[data-testid="add-member-tab-people"]')!;
    const agentsTab = document.querySelector<HTMLButtonElement>('[data-testid="add-member-tab-agents"]')!;
    expect(agentsTab.tabIndex).toBe(0);
    expect(peopleTab.tabIndex).toBe(-1);
    await act(async () => {
      agentsTab.focus();
      agentsTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(document.activeElement).toBe(peopleTab);
    expect(peopleTab.getAttribute("aria-selected")).toBe("true");
    await act(async () => {
      peopleTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    await flush();
    expect(document.activeElement).toBe(agentsTab);
    expect(agentsTab.getAttribute("aria-selected")).toBe("true");

    // High #3: 추가 요청 -> 대기 카드에 요청 거두기 단추 + 낭독 이름 + 초점 이동
    const reqBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-personal-button"]')!;
    expect(reqBtn.getAttribute("aria-label")).toContain("My Personal Bot(@my-bot)");
    await act(async () => {
      reqBtn.focus();
      reqBtn.click();
    });
    await flush();

    const withdrawBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-personal-withdraw"]')!;
    expect(withdrawBtn).not.toBeNull();
    expect(withdrawBtn.textContent).toContain("요청 거두기");
    expect(withdrawBtn.getAttribute("aria-label")).toBe("My Personal Bot(@my-bot) 요청 거두기");
    expect(document.activeElement).toBe(withdrawBtn);

    // 서버 경로 미지원 응답 시 대기 상태 유지 + 안내 표시
    await act(async () => {
      withdrawBtn.click();
    });
    await flush();
    expect(withdrawSeatMock).toHaveBeenCalledWith(WS, MY_CONN, REQ_ID);
    expect(document.querySelector('[data-testid="quick-add-personal-withdraw"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="quick-add-personal-withdraw-error"]')?.textContent).toContain("요청 거두기");

    // 거두기 성공 시 대기 해제 + 다시 요청 단추로 초점 복귀
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="quick-add-personal-withdraw"]')!.click();
    });
    await flush();
    const restoredReqBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-personal-button"]')!;
    expect(restoredReqBtn).not.toBeNull();
    expect(document.activeElement).toBe(restoredReqBtn);
  });

  it("웹 판정 회귀(High #1): 팀 후보 목록 읽기 실패 시 목록 실패 문구와 다시 시도 단추가 서고, 다시 시도하면 후보가 복구된다", async () => {
    directoryState.members = [
      makeMember(ME, { displayName: "Admin A", handle: "admin-a", role: "owner", channelIds: [CH_A] }),
      makeMember(OTHER_USER, { displayName: "Member B", handle: "member-b", role: "member", channelIds: [CH_A] }),
    ];
    listAddableMock
      .mockResolvedValueOnce({ kind: "failed", status: 503 })
      .mockResolvedValueOnce(makeListOk(CH_A, [makeCandidate()]));

    await mount(ko);
    await act(async () => {
      openFn!({ id: CH_A, name: "ops-room", kind: "public", initialTab: "agents" });
    });
    await flush();

    const failedBanner = document.querySelector<HTMLElement>('[data-testid="quick-add-team-failed"]');
    expect(failedBanner).not.toBeNull();
    expect(failedBanner?.getAttribute("role")).toBe("alert");
    expect(failedBanner?.textContent).toContain("팀 에이전트 목록을 불러오지 못했어요. 다시 시도해 주세요.");
    expect(failedBanner?.textContent).not.toContain("추가됐는지 확인하지 못했어요");
    expect(document.querySelector('[data-testid="quick-add-empty"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-team-section"]')).toBeNull();

    const retryBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-add-team-retry"]')!;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn.disabled).toBe(false);
    expect(retryBtn.textContent).toContain("다시 시도");

    await act(async () => {
      retryBtn.click();
    });
    await flush();

    expect(listAddableMock).toHaveBeenCalledTimes(2);
    expect(listAddableMock).toHaveBeenNthCalledWith(1, WS, CH_A);
    expect(listAddableMock).toHaveBeenNthCalledWith(2, WS, CH_A);
    expect(approveQuickAddMock).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="quick-add-team-failed"]')).toBeNull();
    expect(document.querySelector('[data-testid="quick-add-team-section"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="quick-add-team-card"]')?.textContent).toContain("Team Agent 1");
  });
});
