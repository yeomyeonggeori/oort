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
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import { resolveSettingsSection } from "@/features/settings/settingsNav";
import { accountsCard, agentsCard, externalCard, teamKeysCard, READ_LOADING } from "./aiHubOverviewModel";

const settingsApi = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  settingsRequest: settingsApi.request,
}));

vi.mock("@/app/session", () => ({
  useSession: () => ({
    workspaceId: "w1",
    session: { member: { id: "m1", kind: "human" } },
  }),
}));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/workspace/useWorkspace", () => ({
  useDirectory: () => ({ isPending: false, directory: { members: [], byId: new Map() } }),
  rosterQueryKey: (ws: string) => ["roster", ws],
}));
vi.mock("@momo/core/features/workspace/directory", () => ({
  memberFor: () => ({ role: "owner" }),
}));
vi.mock("./useAiHubOverview", () => ({
  useAiHubOverview: () => ({
    cards: [
      accountsCard({ kind: "web" }, koreanFormatMessage),
      teamKeysCard({ state: "denied" }),
      agentsCard({ roster: { state: "ok", value: [] }, connections: READ_LOADING }),
      externalCard({
        apps: READ_LOADING,
        incoming: READ_LOADING,
        outgoing: READ_LOADING,
        externalAgents: READ_LOADING,
      }),
    ],
    nudge: false,
  }),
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

beforeEach(() => {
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

  it("/ai 는 개요: 용어집 이름의 카드 넷과 구획으로 가는 링크", async () => {
    const el = await mountAt("/ai");
    const cards = [...el.querySelectorAll('[data-testid^="ai-hub-card-"]')].map((n) => n.querySelector("h2")?.textContent);
    expect(cards).toEqual(["내 도구", "팀 AI 키", "에이전트", "외부 연결"]);
    const hrefs = [...el.querySelectorAll('a[data-testid^="ai-hub-open-"]')].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/ai/accounts", "/ai/team-keys", "/ai/agents", "/ai/external"]);
    expect(el.querySelector('[data-testid="ai-hub-create-agent"]')?.getAttribute("href")).toBe("/ai/agents?create=1");
  });

  it("제목은 AI, 부제는 모델 문구", async () => {
    const el = await mountAt("/ai");
    expect(el.querySelector("h1")?.textContent).toBe("AI");
    expect(el.textContent).toContain("누가 어떤 AI를 쓰는지, 누가 부를 수 있는지, 비용이 누구 몫인지 한 곳에서 봐요.");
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
});
