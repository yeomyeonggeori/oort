// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { aiHubSection, glossaryEntry } from "@momo/core/features/ai/aiHubModel";
import { visibleCommands, type CommandContext } from "@momo/core/features/commands/registry";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { koreanLocale } from "@/testing/koLocale";
import { resolveSettingsSection } from "@/features/settings/settingsNav";
import { accountsCard, agentsCard, externalCard, respondingAgentsList, teamKeysCard } from "./aiHubOverviewModel";
import type { RosterMember } from "@momo/core/lib/api";

const settingsApi = vi.hoisted(() => ({ request: vi.fn() }));
const overviewMock = vi.hoisted(() => ({
  mode: "operator" as "operator" | "member",
  mayCreateRole: "owner" as "owner" | "member",
}));
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  settingsRequest: settingsApi.request,
}));

const MOCK_AGENTS: RosterMember[] = [
  {
    id: "a-hermes",
    workspaceId: "w1",
    kind: "agent",
    status: "active",
    displayName: "Hermes",
    handle: "hermes",
    role: "member",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
  },
  {
    id: "a-helper",
    workspaceId: "w1",
    kind: "agent",
    status: "active",
    displayName: "팀 도우미",
    handle: "helper",
    role: "member",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1_790_000_000_000,
    updatedAtMs: 1_790_000_000_000,
  },
];

vi.mock("@/app/session", () => ({
  useSession: () => ({
    workspaceId: "w1",
    session: { member: { id: "m1", kind: "human" } },
  }),
}));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/workspace/useWorkspace", () => ({
  useDirectory: () => ({ isPending: false, directory: { members: MOCK_AGENTS, byId: new Map() } }),
  rosterQueryKey: (ws: string) => ["roster", ws],
}));
vi.mock("@momo/core/features/workspace/directory", () => ({
  memberFor: () => ({ role: overviewMock.mayCreateRole }),
}));
vi.mock("./useAiHubOverview", () => ({
  useAiHubOverview: () => {
    const formatMessage = useFormatMessage();
    const isMember = overviewMock.mode === "member";
    const agents = agentsCard(
      {
        roster: { state: "ok", value: MOCK_AGENTS },
        connections: isMember ? { state: "denied" } : { state: "ok", value: [] },
      },
      formatMessage
    );
    const teamKeys = teamKeysCard(
      isMember
        ? { state: "denied" }
        : { state: "ok", value: { configured: true, format: "anthropic" } },
      formatMessage
    );
    const external = externalCard(
      isMember
        ? {
            apps: { state: "ok", value: 2 },
            incoming: { state: "denied" },
            outgoing: { state: "denied" },
            externalAgents: { state: "denied" },
          }
        : {
            apps: { state: "ok", value: 2 },
            incoming: { state: "ok", value: 1 },
            outgoing: { state: "ok", value: 0 },
            externalAgents: { state: "ok", value: 1 },
          },
      formatMessage
    );
    const accounts = accountsCard({ kind: "web" }, formatMessage);
    const gridCards = [agents, teamKeys, external];
    return {
      gridCards,
      accounts,
      cards: [...gridCards, accounts],
      answeringAgents: respondingAgentsList({
        agents: MOCK_AGENTS,
        connections: isMember ? { state: "denied" } : { state: "ok", value: [] },
        formatMessage,
      }),
      answeringCount: MOCK_AGENTS.length,
      showMemberHero: isMember,
      nudge: false,
    };
  },
}));

const stub = (id: string) => () => createElement("div", { "data-testid": `ai-hub-pane-${id}` }, id);
vi.mock("./AiAccountsPane", () => ({ AiAccountsPane: stub("accounts") }));
vi.mock("./AiAgentsPane", () => ({ AiAgentsPane: stub("agents") }));
vi.mock("./AiExternalPane", () => ({ AiExternalPane: stub("external") }));
vi.mock("./AiTeamKeysPane", () => ({
  AiTeamKeysPane: () =>
    createElement(
      "div",
      { "data-testid": "ai-hub-pane-teamKeys" },
      createElement("h2", null, glossaryEntry(aiHubSection("teamKeys").glossaryId).term)
    ),
}));

const OPERATOR_COHOSTED_STATUS = {
  schema: "momo.cohosted_agent.status.v0",
  declaration: "ready",
  endpointLabel: "http://hermes.internal:8642/v1",
  toolsLockAttested: false,
  connectable: false,
};

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: AppLocale;
let enLocale: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  enLocale = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

let root: Root | null = null;
let host: HTMLElement | null = null;

const OPERATOR_COHOSTED_CONNECTED = {
  schema: "momo.cohosted_agent.status.v0",
  declaration: "ready",
  endpointLabel: "http://hermes.internal:8642/v1",
  toolsLockAttested: true,
  connectable: false,
  connectedAgentId: "a-hermes",
};

const OPERATOR_COHOSTED_MODELS = {
  schema: "momo.cohosted_agent.models.v0",
  agentId: "a-hermes",
  pinned: true,
  current: { provider: "openai-codex", model: "gpt-5.6-sol" },
  providers: [
    {
      provider: "openai-codex",
      models: [{ id: "gpt-5.6-sol", featured: true, current: true }],
    },
    {
      provider: "anthropic",
      models: [{ id: "claude-sonnet-5-5", featured: true, current: false }],
    },
  ],
};

beforeEach(() => {
  overviewMock.mode = "operator";
  overviewMock.mayCreateRole = "owner";
  settingsApi.request.mockReset();
  settingsApi.request.mockResolvedValue(OPERATOR_COHOSTED_STATUS);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mountAt(path: string, locale: AppLocale = koLocale): Promise<HTMLElement> {
  const { AiHubRoute } = await import("./AiHubRoute");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: [path] },
            createElement(Routes, null, createElement(Route, { path: "ai/*", element: createElement(AiHubRoute) }))
          )
        ),
      })
    );
  });
  return host;
}

describe("AI 허브 라우트 — 한 줄 탭과 Hermes 카드 자리 (시안 10 H1, #6554)", () => {
  it("탭 줄(nav)은 1개, 탭은 5개(개요 · 에이전트 · 모델과 키 · 외부 연결 ┊ 내 도구), 「에이전트」 탭은 1개, 알약 꼴은 0개다", async () => {
    const el = await mountAt("/ai/external");
    const navs = [...el.querySelectorAll("nav")];
    expect(navs).toHaveLength(1);
    expect(el.querySelector('[data-testid="ai-hub-top-tabs"]')).toBeNull();
    expect(navs[0]?.getAttribute("aria-label")).toBe("AI 구획");

    const tabs = [...el.querySelectorAll<HTMLAnchorElement>('[data-testid="ai-hub-tabs"] a[data-underline-tab]')];
    expect(tabs).toHaveLength(5);
    expect(tabs.map((a) => a.textContent)).toEqual(["개요", "에이전트", "모델과 키", "외부 연결", "내 도구"]);
    expect(tabs.filter((a) => a.textContent === "에이전트")).toHaveLength(1);

    const current = tabs.filter((a) => a.getAttribute("aria-current") === "page");
    expect(current).toHaveLength(1);
    expect(current[0]?.textContent).toBe("외부 연결");

    // 알약 꼴 탭 0개
    for (const tab of tabs) {
      const classes = tab.className.split(/\s+/);
      expect(classes).not.toContain("rounded-full");
      expect(classes).not.toContain("bg-primary");
      expect(classes).not.toContain("bg-surface-muted");
      expect(classes).not.toContain("bg-accent-soft");
      expect(classes).not.toContain("h-pill");
    }

    // 「내 도구」가 줄의 마지막이고 구분선 뒤 · 사람 아이콘과 함께 선다
    const endGroup = el.querySelector("[data-underline-tab-end]");
    const divider = endGroup?.querySelector("[data-underline-tab-divider]");
    const trailingTab = endGroup?.querySelector<HTMLAnchorElement>('a[data-underline-tab-role="trailing"]');
    expect(endGroup).not.toBeNull();
    expect(divider).not.toBeNull();
    expect(trailingTab).toBe(tabs[tabs.length - 1]);
    expect(trailingTab?.textContent).toBe("내 도구");
    expect(trailingTab?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(
      (divider as Element).compareDocumentPosition(trailingTab as Element) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("영어 로케일에서도 한 줄 탭 다섯 칸이 사전 키로 렌더된다", async () => {
    const el = await mountAt("/ai/team-keys", enLocale);
    const tabs = [...el.querySelectorAll<HTMLAnchorElement>('[data-testid="ai-hub-tabs"] a[data-underline-tab]')];
    expect(tabs.map((a) => a.textContent)).toEqual([
      "Overview",
      "Agents",
      "Models and keys",
      "External connections",
      "My tools",
    ]);
    expect(tabs.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent)).toEqual([
      "Models and keys",
    ]);
  });

  it.each([
    ["/ai", "ai-hub-overview", "개요"],
    ["/ai/accounts", "ai-hub-pane-accounts", "내 도구"],
    ["/ai/team-keys", "ai-hub-pane-teamKeys", "모델과 키"],
    ["/ai/agents", "ai-hub-pane-agents", "에이전트"],
    ["/ai/external", "ai-hub-pane-external", "외부 연결"],
    ["/ai/external/apps", "ai-hub-pane-external", "외부 연결"],
    ["/ai/unknown", "ai-hub-overview", "개요"],
    ["/ai/accounts/unknown", "ai-hub-overview", "개요"],
  ])("주소 %s 는 %s 표식을 1개 그리고 %s 탭 하나만 현재 자리로 고른다", async (path, markerTestId, activeLabel) => {
    const el = await mountAt(path);
    expect(el.querySelectorAll(`[data-testid="${markerTestId}"]`)).toHaveLength(1);
    const current = [...el.querySelectorAll('[data-testid="ai-hub-tabs"] [aria-current="page"]')];
    expect(current).toHaveLength(1);
    expect(current[0]?.textContent).toBe(activeLabel);
  });

  it("탭 이름은 「모델과 키」이고 그 탭 안 카드 제목 「팀 AI 키」와 용어집 낱말은 그대로다", async () => {
    const teamKeysEl = await mountAt("/ai/team-keys");
    expect(teamKeysEl.querySelector('[data-testid="ai-hub-tab-teamKeys"]')?.textContent).toBe("모델과 키");
    expect(teamKeysEl.querySelector('[data-testid="ai-hub-pane-teamKeys"] h2')?.textContent).toBe("팀 AI 키");
    expect(glossaryEntry("teamAiKey").term).toBe("팀 AI 키");
  });

  it("운영자의 가짜 서버 답에서 「같은 서버의 Hermes」 카드 수: 개요 1 · 모델과 키 1 · 에이전트 0 · 외부 연결 0 · 내 도구 0", async () => {
    const expected: Array<[string, number, string]> = [
      ["/ai", 1, "ai-hub-overview"],
      ["/ai/team-keys", 1, "ai-hub-pane-teamKeys"],
      ["/ai/agents", 0, "ai-hub-pane-agents"],
      ["/ai/external", 0, "ai-hub-pane-external"],
      ["/ai/external/apps", 0, "ai-hub-pane-external"],
      ["/ai/accounts", 0, "ai-hub-pane-accounts"],
      ["/ai/unknown", 1, "ai-hub-overview"],
    ];

    for (const [path, count, paneTestId] of expected) {
      settingsApi.request.mockReset();
      settingsApi.request.mockResolvedValue(OPERATOR_COHOSTED_STATUS);
      const el = await mountAt(path);
      if (count === 1) {
        await waitFor(() => expect(el.querySelectorAll('[data-testid="ai-cohosted"]')).toHaveLength(1));
        const card = el.querySelector('[data-testid="ai-cohosted"]')!;
        const pane = el.querySelector(`[data-testid="${paneTestId}"]`)!;
        expect(card.compareDocumentPosition(pane) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(card.parentElement?.firstElementChild).toBe(card);
      } else {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(el.querySelectorAll('[data-testid="ai-cohosted"]'), path).toHaveLength(0);
        expect(settingsApi.request, path).not.toHaveBeenCalled();
      }
      act(() => root?.unmount());
      el.remove();
      root = null;
      host = null;
    }
  });

  it("운영자가 아닌 멤버의 답(403)에서는 다섯 구획 어디에서도 Hermes 카드가 0이다", async () => {
    for (const path of ["/ai", "/ai/team-keys", "/ai/agents", "/ai/external", "/ai/accounts"]) {
      settingsApi.request.mockReset();
      settingsApi.request.mockRejectedValue(new ApiError(403, "forbidden"));
      const el = await mountAt(path);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(el.querySelectorAll('[data-testid="ai-cohosted"]'), path).toHaveLength(0);
      act(() => root?.unmount());
      el.remove();
      root = null;
      host = null;
    }
  });

  it("/ai 는 개요: 구획 카드 격자(에이전트 · 모델과 키 · 외부 연결)와 격자 아래 한 줄 「내 도구」, 전후 같은 주소", async () => {
    const el = await mountAt("/ai");
    const grid = el.querySelector('[data-testid="ai-hub-section-grid"]')!;
    const gridTitles = [...grid.querySelectorAll('[data-testid^="ai-hub-card-"]')].map(
      (n) => n.querySelector("h2")?.textContent
    );
    expect(gridTitles).toEqual(["에이전트", "모델과 키", "외부 연결"]);

    const personalCard = el.querySelector('[data-testid="ai-hub-card-accounts"]')!;
    expect(grid.contains(personalCard)).toBe(false);
    expect(personalCard.querySelector("h2")?.textContent).toBe("내 도구");
    expect(personalCard.querySelector('[data-testid="ai-hub-personal-chip"]')?.textContent).toBe("나만 써요");

    const hrefs = [...el.querySelectorAll('a[data-testid^="ai-hub-open-"]')].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/ai/agents", "/ai/team-keys", "/ai/external", "/ai/accounts"]);
    const openLabels = [...el.querySelectorAll('a[data-testid^="ai-hub-open-"]')].map((a) =>
      a.getAttribute("aria-label")
    );
    expect(openLabels).toEqual(["에이전트 열기", "모델과 키 열기", "외부 연결 열기", "내 도구 열기"]);
    expect(new Set(openLabels).size).toBe(4);
    for (const card of el.querySelectorAll('[data-testid^="ai-hub-card-"]')) {
      expect(card.getAttribute("role")).toBe("group");
    }
    expect(el.querySelector('[data-testid="ai-hub-create-agent"]')?.getAttribute("href")).toBe("/ai/agents?create=1");
  });

  it("운영자 개요(시안 10 H2): 밑줄 글 링크 0 · 주 단추 1 · 칩 꼴 1 · 구획 카드 전부 공용 Card · 모델 고르개 앞 라벨 0", async () => {
    settingsApi.request.mockImplementation((path: string) => {
      if (path.endsWith("/cohosted-agent/models")) return Promise.resolve(OPERATOR_COHOSTED_MODELS);
      if (path.endsWith("/cohosted-agent")) return Promise.resolve(OPERATOR_COHOSTED_CONNECTED);
      return Promise.resolve({ connections: [] });
    });
    const el = await mountAt("/ai");
    await waitFor(() => expect(el.querySelector('[data-testid="ai-cohosted-model-select"]')).not.toBeNull());

    // 제목은 AI, 머리 오른쪽 끝에 주 단추 「에이전트 만들기」 하나뿐이다
    expect(el.querySelector("h1")?.textContent).toBe("AI");
    const primaryButtons = [...el.querySelectorAll("a, button")].filter((node) =>
      node.className.split(/\s+/).includes("bg-primary")
    );
    expect(primaryButtons).toHaveLength(1);
    expect(primaryButtons[0]?.getAttribute("data-testid")).toBe("ai-hub-create-agent");

    // 밑줄 글 링크 0
    const underlinedLinks = [...el.querySelectorAll("a, button")].filter((node) =>
      node.className.split(/\s+/).includes("underline")
    );
    expect(underlinedLinks).toHaveLength(0);

    // 구획 카드와 머리 카드가 모두 공용 Card 부품이다
    const cards = [...el.querySelectorAll('[data-testid="ai-cohosted"], [data-testid^="ai-hub-card-"]')];
    expect(cards.length).toBeGreaterThanOrEqual(5);
    for (const card of cards) {
      expect(card.hasAttribute("data-ui-card"), card.getAttribute("data-testid") ?? "").toBe(true);
    }

    // 칩의 꼴은 StatusChip 하나(모서리 6 칩 0 · 알약 칩 0 · 모든 칩에 낱말 있음)
    const chips = [...el.querySelectorAll("[data-status-chip]")];
    expect(chips.length).toBeGreaterThanOrEqual(4);
    for (const chip of chips) {
      const classes = chip.className.split(/\s+/);
      expect(classes).toContain("rounded-md");
      expect(classes).not.toContain("rounded-sm");
      expect(classes).not.toContain("rounded-full");
      expect(chip.textContent?.trim().length).toBeGreaterThan(0);
    }

    // 모델 고르개 앞에 보이는 라벨 0, 권한 표시는 「운영자만 바꿔요」, 도움말과 다른 에이전트 줄 존재
    const modelRow = el.querySelector('[data-testid="ai-cohosted-model-current"]')!;
    const select = modelRow.querySelector('[data-testid="ai-cohosted-model-select"]')!;
    expect(modelRow.querySelectorAll("label")).toHaveLength(0);
    expect(modelRow.firstElementChild?.contains(select)).toBe(true);
    expect(select.getAttribute("aria-label")).toBe("답하는 모델 고르기");
    expect(el.querySelector('[data-testid="ai-cohosted-model-permission"]')?.textContent).toBe("운영자만 바꿔요");
    expect(el.querySelector('[data-testid="ai-cohosted-model-help"]')?.textContent).toBe(
      "바꾸면 다음 답부터 새 모델로 나가요."
    );
    expect(el.querySelector('[data-testid="ai-cohosted-other-agents"]')?.textContent).toContain("다른 에이전트");
    expect(el.querySelector('[data-testid="ai-cohosted-other-agents"]')?.textContent).toContain("팀 도우미");
  });

  it("운영자가 아닌 멤버 개요(403): 키 값 0 · 모델 이름 0 · 모델 고르개 0 · 권한 표시 자리마다 정확함", async () => {
    overviewMock.mode = "member";
    overviewMock.mayCreateRole = "member";
    settingsApi.request.mockRejectedValue(new ApiError(403, "forbidden"));

    const el = await mountAt("/ai");
    await waitFor(() => expect(el.querySelector('[data-testid="ai-hub-hero-member"]')).not.toBeNull());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // 운영자 전용 Hermes 카드와 모델 고르개가 0이다
    expect(el.querySelectorAll('[data-testid="ai-cohosted"]')).toHaveLength(0);
    expect(el.querySelectorAll('[data-testid="ai-cohosted-model-select"]')).toHaveLength(0);
    expect(el.querySelectorAll('[role="combobox"]')).toHaveLength(0);

    // 키 값 · 모델 이름이 화면 어디에도 없다
    const text = el.textContent ?? "";
    expect(text).not.toContain("gpt-5.6-sol");
    expect(text).not.toContain("claude-sonnet-5-5");
    expect(text).not.toContain("Anthropic");
    expect(text).not.toContain("sk-");

    // 답하는 에이전트 수 · 이름과 안내 한 줄만 보인다
    const memberHero = el.querySelector('[data-testid="ai-hub-hero-member"]')!;
    expect(memberHero.textContent).toContain("답하는 에이전트");
    expect(memberHero.textContent).toContain("2명");
    expect(memberHero.textContent).toContain("Hermes");
    expect(memberHero.textContent).toContain("팀 도우미");
    expect(el.querySelector('[data-testid="ai-hub-hero-operator-note"]')?.textContent).toBe(
      "어떤 모델로 답하는지는 운영자가 정해요."
    );

    // 권한 표시 낱말이 자리마다 맞다(서버 몫 = 운영자만 바꿔요, 워크스페이스 몫 = 소유자·관리자만 바꿔요, 뒤바뀐 자리 0)
    const teamKeyPerm = el.querySelector('[data-testid="ai-hub-permission-teamKeys"]')!;
    const externalPerm = el.querySelector('[data-testid="ai-hub-permission-external"]')!;
    expect(teamKeyPerm.getAttribute("data-permission-scope")).toBe("operator");
    expect(teamKeyPerm.textContent).toBe("운영자만 바꿔요");
    expect(externalPerm.getAttribute("data-permission-scope")).toBe("workspaceAdmin");
    expect(externalPerm.textContent).toBe("소유자·관리자만 바꿔요");
  });

  it("⌘K의 AI 구획 줄과 설정 › AI의 문이 닿는 주소는 전후가 같다", () => {
    const commands = visibleCommands({
      showDrafts: true,
      canCreateChannel: true,
      isSurfaceProvided: () => true,
      agents: [],
      canOpenLocalCard: () => false,
    });
    const targets: Record<string, string> = {};
    for (const id of ["nav.ai", "nav.ai.accounts", "nav.ai.teamKeys", "nav.ai.agents", "nav.ai.external"]) {
      const cmd = commands.find((c) => c.id === id);
      expect(cmd, id).toBeDefined();
      const navigate = vi.fn();
      const ctx: CommandContext = {
        navigate,
        openCreateChannel: vi.fn(),
        openAgentProfile: vi.fn(),
        openLocalCard: vi.fn(() => false),
        session: { memberId: "m1" },
        workspaceId: "w1",
      };
      cmd?.run(ctx);
      targets[id] = navigate.mock.calls[0]?.[0] as string;
    }
    expect(targets).toEqual({
      "nav.ai": "/ai",
      "nav.ai.accounts": "/ai/accounts",
      "nav.ai.teamKeys": "/ai/team-keys",
      "nav.ai.agents": "/ai/agents",
      "nav.ai.external": "/ai/external",
    });
    expect(resolveSettingsSection("ai")).toEqual({ kind: "ai-hub", path: "/ai/accounts" });
  });

  it("영어 화면의 「내 도구」 경로에서 탭과 낭독 이름에 한글이 없다", async () => {
    const el = await mountAt("/ai/accounts", enLocale);
    const nav = el.querySelector('[data-testid="ai-hub-tabs"]');
    expect(nav?.getAttribute("aria-label")).toBe("AI sections");
    const tabs = [...el.querySelectorAll<HTMLAnchorElement>('[data-testid="ai-hub-tabs"] a[data-underline-tab]')];
    expect(tabs.map((a) => a.textContent)).toEqual([
      "Overview",
      "Agents",
      "Models and keys",
      "External connections",
      "My tools",
    ]);
    expect(tabs.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent)).toEqual([
      "My tools",
    ]);
    expect(el.textContent).not.toMatch(/[가-힣]/);
    for (const node of el.querySelectorAll("[aria-label]")) {
      expect(node.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
    }
  });

  it("영어 개요(운영자 · 멤버)는 가짜 서버 에이전트 이름을 빼면 한글이 0이고 열기 링크 넷의 낭독 이름이 서로 다르다", async () => {
    const textWithoutFixtureAgents = (rootEl: HTMLElement) => {
      const clone = rootEl.cloneNode(true) as HTMLElement;
      for (const avatar of clone.querySelectorAll('[data-testid="member-avatar"]')) avatar.remove();
      return (clone.textContent ?? "").replaceAll("팀 도우미", "");
    };
    settingsApi.request.mockImplementation((path: string) => {
      if (path.endsWith("/cohosted-agent/models")) return Promise.resolve(OPERATOR_COHOSTED_MODELS);
      if (path.endsWith("/cohosted-agent")) return Promise.resolve(OPERATOR_COHOSTED_CONNECTED);
      return Promise.resolve({ connections: [] });
    });
    const opEl = await mountAt("/ai", enLocale);
    await waitFor(() => expect(opEl.querySelector('[data-testid="ai-cohosted-model-select"]')).not.toBeNull());
    const opOpenLabels = [...opEl.querySelectorAll('a[data-testid^="ai-hub-open-"]')].map((a) =>
      a.getAttribute("aria-label")
    );
    expect(opOpenLabels).toEqual([
      "Open Agents",
      "Open Models and keys",
      "Open External connections",
      "Open My tools",
    ]);
    expect(new Set(opOpenLabels).size).toBe(4);
    expect(textWithoutFixtureAgents(opEl)).not.toMatch(/[가-힣]/);
    for (const node of opEl.querySelectorAll("[aria-label]")) {
      expect(node.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
    }
    act(() => root?.unmount());
    opEl.remove();
    root = null;
    host = null;

    overviewMock.mode = "member";
    overviewMock.mayCreateRole = "member";
    settingsApi.request.mockRejectedValue(new ApiError(403, "forbidden"));
    const memberEl = await mountAt("/ai", enLocale);
    await waitFor(() => expect(memberEl.querySelector('[data-testid="ai-hub-hero-member"]')).not.toBeNull());
    expect(textWithoutFixtureAgents(memberEl)).not.toMatch(/[가-힣]/);
    for (const node of memberEl.querySelectorAll("[aria-label]")) {
      expect(node.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
    }
    expect(memberEl.querySelector('[data-testid="ai-hub-hero-member"]')?.getAttribute("role")).toBe("group");
  });
});
