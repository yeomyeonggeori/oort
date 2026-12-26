// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { AgentRunProgress, Approval, Channel, RosterMember } from "@momo/core/lib/api";
import { emptySidebarPrefs } from "@momo/core/features/sidebar/sidebarSections";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ShellNavProvider } from "@/app/shellNav";
import { resetRunProgress, startRunProgress } from "@/features/agents/agentRunProgressStore";
import {
  markAgentWorking,
  resetAgentWorking,
  type AgentWorkingSignal,
} from "@/features/agents/agentWorkingSignal";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { Sidebar } from "./Sidebar";

// =============================================================================
// 채널 줄의 점 (#8066, 시안 W1). 내가 답할 물음이 있는 대화의 줄에는 낱말 대신 점 하나가 서고, 남의 결정을 기다리는 대화에는 아무것도
// 서지 않으며, 도는 일은 예전대로 「작업 중」이다. 진짜 `Sidebar`를 그리고 원장은 진짜 쿼리 경로(`fetchApprovals`), 자격은 진짜 진행
// 저장소(`startRunProgress`)로 들어온다.
// =============================================================================

const api = vi.hoisted(() => ({ fetchApprovals: vi.fn(), listWorkWaiting: vi.fn() }));
vi.mock("@momo/core/features/projects/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/projects/api")>();
  return { ...actual, listWorkWaiting: api.listWorkWaiting };
});
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, fetchApprovals: api.fetchApprovals };
});

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const CH_ENGINE = "00000000-0000-7000-8000-000000000201";
const AGENT = "00000000-0000-7000-8000-000000000301";

vi.mock("@/features/workspace/useAddWorkspace", () => ({
  useOpenAddWorkspace: () => () => undefined,
}));

vi.mock("@/features/channels/useCreateChannel", () => ({
  useOpenCreateChannel: () => () => undefined,
  useCreateChannelOpen: () => false,
}));

vi.mock("@/features/emoji/useHoverNone", () => ({
  useHoverNone: () => false,
}));

vi.mock("./ProfileCard", () => ({
  ProfileCard: () => createElement("span", { "data-testid": "profile-card" }),
}));

vi.mock("./WorkspaceRail", () => ({
  WorkspaceRail: () =>
    createElement("div", { "data-testid": "workspace-rail" }),
}));

vi.mock("@/app/ShortcutHelpDialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/ShortcutHelpDialog")>()),
  ShortcutHelpDialog: () => null,
}));

vi.mock("@/features/drafts/DraftsNavItem", () => ({
  DraftsNavItem: () => null,
}));

// 새 DM 모달의 문은 셸(NewDmProvider)이 내리는 동사다. 이 시험은 셸 없이 그리므로 문만 막아 둔다.
vi.mock("@/features/directory/useNewDm", () => ({
  useOpenNewDm: () => () => undefined,
  useNewDmOpen: () => false,
}));

const engine: Channel = {
  id: CH_ENGINE,
  workspaceId: WS,
  kind: "public",
  name: "엔진",
  muted: false,
};

const self: RosterMember = {
  id: MEMBER_ID,
  workspaceId: WS,
  kind: "human",
  status: "active",
  displayName: "시험 사용자",
  handle: "tester",
  role: "owner",
  channelCount: 1,
  channelIds: [CH_ENGINE],
  capabilities: [],
  createdAtMs: 1_800_000_000_000,
  updatedAtMs: 1_800_000_000_000,
};

const agent: RosterMember = {
  id: AGENT,
  workspaceId: WS,
  kind: "agent",
  status: "active",
  displayName: "달무리봇",
  handle: "dalmuri-bot",
  channelCount: 1,
  channelIds: [CH_ENGINE],
  capabilities: [],
  createdAtMs: 1_800_000_000_000,
  updatedAtMs: 1_800_000_000_000,
};

const directory = makeDirectory([self, agent]);
const channelsQuery = {
  isLoading: false,
  isPending: false,
  error: null as Error | null,
  refetch: () => undefined,
  groups: { channels: [engine], dms: [] as Channel[] },
  data: [engine] as Channel[],
};

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => channelsQuery,
    useDirectory: () => ({ directory, isPending: false, isLoading: false }),
    useReadStates: () => ({
      byChannel: new Map(),
      isPending: false,
      error: null,
    }),
  };
});

vi.mock("@momo/core/features/sidebar/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/sidebar/api")>();
  return {
    ...actual,
    fetchSidebarPrefs: async () => emptySidebarPrefs(),
    putSidebarPrefs: async (_ws: string, prefs: unknown) => prefs,
  };
});

vi.mock(
  "@momo/core/features/settings/notificationRules",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@momo/core/features/settings/notificationRules")
      >();
    return {
      ...actual,
      fetchNotificationRules: async () => ({
        dnd: false,
        mentionOverridesMute: false,
      }),
    };
  },
);

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    fetchWorkspace: async () => ({
      id: WS,
      slug: "dawn",
      name: "새벽",
      updatedAtMs: 1_800_000_000_000,
      roleLabels: {},
      welcomeAgentMemberId: null,
      welcomePrompt: "",
    }),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
// 낱말은 화면 언어 사전에서 와요. 이 시험은 한국어 낱말을 단정하므로 한국어 언어 객체로 감싸요.
let ko: AppLocale;

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: MEMBER_ID,
        workspaceId: WS,
        kind: "human",
        displayName: "시험 사용자",
        handle: "tester",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

async function mountSidebar(ledger: Approval[]): Promise<HTMLElement> {
  // 서버처럼 답한다: `status=pending` 쪽은 결정 대기인 행만 돌려준다.
  api.fetchApprovals.mockImplementation(
    async (_workspaceId: string, status: string) =>
      ledger.filter((approval) => approval.status === status),
  );
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    mountedRoot?.render(
      createElement(
        LocaleProvider,
        // props 타입이 children을 요구한다. 실제 자식은 셋째 인자가 덮어쓴다.
        { locale: ko, children: null },
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: sessionValue() },
            createElement(
              ShellNavProvider,
              {
                value: {
                  isMobile: false,
                  drawerOpen: false,
                  openDrawer: () => undefined,
                  closeDrawer: () => undefined,
                },
              },
              createElement(
                MemoryRouter,
                { initialEntries: ["/"] },
                createElement(Sidebar, {
                  onOpenQuickSwitcher: () => undefined,
                  channelPaneCollapsed: false,
                  treeHidden: false,
                }),
              ),
            ),
          ),
        ),
      ),
    );
    await Promise.resolve();
  });
  return host;
}

/** 레일이 말하는 열린 턴: 서버 프레임이 `running` 이라고 한 에이전트. */
function railTurn(over: Partial<AgentWorkingSignal> = {}): AgentWorkingSignal {
  return {
    memberId: AGENT,
    channelId: CH_ENGINE,
    state: "working",
    source: "run",
    runId: "run-301",
    startedAtMs: Date.now() - 30_000,
    headlines: ["설계 문서 읽는 중"],
    lastActivityAtMs: Date.now(),
    ...over,
  };
}

function waitingApproval(over: Partial<Approval> = {}): Approval {
  return {
    id: "ap-301",
    workspaceId: WS,
    runId: "run-301",
    channelId: CH_ENGINE,
    requestedBy: AGENT,
    actionType: "tool_call",
    status: "pending",
    expiresAtMs: Date.now() + 3_600_000,
    createdAtMs: Date.now(),
    ...over,
  } as Approval;
}

/** 원장 응답이 도착해 화면이 다시 그려질 때까지, 한 번에 act 하나씩 흘려 보내며 기다린다(act 밖 갱신 경고 없이). */
const eventually = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    check();
  });

/** 「업무」 줄의 점(#8081): 채널 점과 같은 물음에서 나온다. */
const workDot = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-testid="nav-work"] [data-testid="row-dot"]');
const dot = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-testid="channel-ask-dot"]');
const badge = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-testid="agent-turn-badge"]');

/** 서버의 run 진행: 이 승인을 보는 사람이 결정할 수 있는가. */
let stopProgress: (() => void) | null = null;
async function progressSays(canDecide: boolean) {
  const run: AgentRunProgress = {
    id: "run-301",
    channelId: CH_ENGINE,
    agentMemberId: AGENT,
    status: "awaiting_approval",
    phase: "awaiting_approval",
    leaseState: "live",
    stepCount: 1,
    ahead: [],
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
    bundle: { approvalId: "ap-301", status: "pending", decisionMode: "inline", canDecide, actionType: "tool_call", intent: "스테이징에 배포해서 확인할까요?" },
  };
  await act(async () => {
    stopProgress = startRunProgress({ workspaceId: WS, channelIds: [CH_ENGINE], realtime: null, fetchProgress: async () => [run] });
    await Promise.resolve();
  });
}

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

beforeEach(() => {
  resetAgentWorking();
  api.fetchApprovals.mockReset();
  api.listWorkWaiting.mockReset().mockResolvedValue({ confirmations: [], arrivals: [] });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  stopProgress?.();
  stopProgress = null;
  resetRunProgress();
  resetAgentWorking();
  vi.unstubAllGlobals();
});

// 「업무」 줄의 점은 업무 안에 내가 답할 것이 있을 때 선다(#8126 15번, ADR-0236 증보 가4). 인박스가 이미 읽은 값으로 정한다.
describe("「업무」 줄의 점: 확인할 차례 · 받지 않은 업무 (#8126)", () => {
  const from = { projectId: "00000000-0000-7000-8000-000000000901", projectName: "결제 새로 짓기", byMemberId: AGENT };
  const item = { ...from, number: 3, title: "저장한 카드로 바로 결제" };
  const CASES = [
    ["확인할 차례가 있으면 선다", { confirmations: [{ ...item, stageName: "검토", stepId: "00000000-0000-7000-8000-000000000603", requestedAt: "2026-12-26T00:00:00Z" }], arrivals: [] }, true],
    ["받지 않은 업무가 있으면 선다", { confirmations: [], arrivals: [{ ...item, kind: "assigned", hasDescription: true, textVersion: "v1" }] }, true],
    ["아직 받지 않은 채 되돌아온 업무도 선다", { confirmations: [], arrivals: [{ ...item, kind: "returned", reason: "까닭", hasDescription: false, textVersion: "v1" }] }, true],
    ["이미 받은 업무가 되돌아온 것과 프로젝트에 들어간 것만으로는 서지 않는다", { confirmations: [], arrivals: [{ ...item, kind: "returned", reason: "까닭", hasDescription: null, textVersion: null }, { ...from, kind: "joined" }] }, false],
  ] as const;
  it.each(CASES)("%s: 수는 인박스에만 있고, 새로 묻지 않는다", async (_name, waiting, stands) => {
    api.listWorkWaiting.mockResolvedValue(waiting);
    const host = await mountSidebar([]);
    const count = waiting.confirmations.length + waiting.arrivals.length;
    await eventually(() => expect(host.querySelector('[data-testid="nav-inbox"]')?.textContent).toContain(String(count)));
    expect(workDot(host) !== null).toBe(stands);
    expect(host.querySelector('[data-testid="nav-work"]')?.textContent).toBe("업무");
    expect(host.querySelector('[data-testid="nav-work"]')?.getAttribute("aria-label")).toBe(stands ? "업무, 답할 것이 있어요" : null);
    expect(api.listWorkWaiting).toHaveBeenCalledTimes(1);
  });
});

describe("채널 줄의 점 (#8066)", () => {
  it("내가 답할 물음이 있으면 점 하나가 서고 낱말은 없다: 레일이 「작업 중」이라고 해도 승인 원장이 이긴다", async () => {
    markAgentWorking(railTurn());
    await progressSays(true);
    const host = await mountSidebar([waitingApproval()]);
    await eventually(() => expect(dot(host)).not.toBeNull());
    expect(badge(host)).toBeNull();
    expect(host.textContent).not.toContain("승인 필요");
    // 「업무」에도 점이 서고 수는 없다(수는 인박스). 점의 뜻은 줄의 접근성 이름이 말한다.
    expect(workDot(host)?.dataset.tone).toBe("amber");
    const work = host.querySelector('[data-testid="nav-work"]');
    expect(work?.textContent).toBe("업무");
    expect(work?.getAttribute("aria-label")).toBe("업무, 답할 것이 있어요");
    // 무엇인지는 줄의 접근성 이름이 말한다.
    expect(host.querySelector('[data-testid="channel-ask"]')?.textContent).toContain("달무리봇");
    // 사이드바 카드는 없다.
    expect(host.querySelector('[data-testid="sidebar-now-card"]')).toBeNull();
  });

  it("서버가 「못 한다」고 한 물음(남이 결정할 것)에는 점도 낱말도 없다", async () => {
    markAgentWorking(railTurn());
    await progressSays(false);
    const host = await mountSidebar([waitingApproval()]);
    await eventually(() => expect(badge(host)).toBeNull());
    expect(dot(host)).toBeNull();
    expect(workDot(host)).toBeNull();
    expect(host.querySelector('[data-testid="nav-work"]')?.getAttribute("aria-label")).toBeNull();
    expect(host.textContent).not.toContain("승인 필요");
  });

  it("기한이 지난 물음에는 점이 없다", async () => {
    const host = await mountSidebar([waitingApproval({ expiresAtMs: Date.now() - 60_000 })]);
    await eventually(() => expect(api.fetchApprovals).toHaveBeenCalled());
    expect(dot(host)).toBeNull();
    expect(workDot(host)).toBeNull();
  });

  it("물음이 없으면 도는 일은 예전대로 「작업 중」이다", async () => {
    markAgentWorking(railTurn());
    const host = await mountSidebar([]);
    await eventually(() => expect(badge(host)?.textContent).toContain("작업 중"));
    expect(dot(host)).toBeNull();
  });
});
