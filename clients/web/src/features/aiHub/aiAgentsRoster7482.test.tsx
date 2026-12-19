// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, fetchRoster, type RosterMember } from "@momo/core/lib/api";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { fetchAgentUsage, type AgentUsageResponse } from "@momo/core/features/settings/agentUsage";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AiAgentsPane } from "./AiAgentsPane";
import { AiHubOverview } from "./AiHubOverview";

vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return { ...actual, get IS_TAURI() { return false; }, get SUBSCRIPTION_AGENTS_BUILD_FLAG() { return true; } };
});
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, fetchRoster: vi.fn(), listPlugins: vi.fn(async () => ({ plugins: [] })) };
});
vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return { ...actual, fetchWorkspace: vi.fn(), fetchProviderLink: vi.fn(async () => ({ configured: true, format: "anthropic" })) };
});
vi.mock("@momo/core/features/settings/cohostedAgent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/cohostedAgent")>();
  return { ...actual, fetchCohostedStatus: vi.fn(async () => ({ kind: "absent" })) };
});
vi.mock("@momo/core/features/settings/eventSubscriptions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/eventSubscriptions")>();
  return { ...actual, listEventSubscriptions: vi.fn(async () => []) };
});
vi.mock("@momo/core/features/webhooks/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/webhooks/api")>();
  return { ...actual, listWebhooks: vi.fn(async () => []) };
});
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>();
  return { ...actual, listHostedConnections: vi.fn() };
});
vi.mock("@momo/core/features/settings/agentUsage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/agentUsage")>();
  return { ...actual, fetchAgentUsage: vi.fn() };
});
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));

const WS_A = "00000000-0000-7000-8000-000000000001";
const WS_B = "00000000-0000-7000-8000-000000000002";
const WS_C = "00000000-0000-7000-8000-000000000003";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";

const person = (id: string, name: string, role: RosterMember["role"], ws = WS_A): RosterMember => ({
  id, workspaceId: ws, kind: "human", status: "active", displayName: name, handle: name.toLowerCase(), role,
  channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});
const bot = (id: string, name: string, extra: Partial<RosterMember> = {}, ws = WS_A): RosterMember => ({
  ...person(id, name, undefined, ws), kind: "agent", handle: id, paused: false, ...extra,
});

function makeSession(workspaceId: string): SessionContextValue {
  return {
    session: {
      accessToken: "access", refreshToken: "refresh",
      member: { id: ME, workspaceId, kind: "human", displayName: "한지후", handle: "jihu" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
  };
}

const act_ = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let koLocale: AppLocale;

const q = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
async function until(testId: string) {
  return waitFor(() => {
    const el = q(testId);
    if (!el) throw new Error(`missing ${testId}`);
    return el;
  });
}

function unmountTree() {
  if (root) act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
}

function renderTree(node: React.ReactNode, options: { path?: string; workspaceId?: string; english?: boolean; client?: QueryClient } = {}) {
  const client = options.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ws = options.workspaceId ?? WS_A;
  if (!host) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  const inner = createElement(
    MemoryRouter,
    { initialEntries: [options.path ?? "/ai/agents"] },
    createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: makeSession(ws) }, node))
  );
  act(() => {
    root?.render(options.english ? inner : createElement(LocaleProvider, { locale: koLocale, children: inner }));
  });
  return client;
}

beforeAll(async () => {
  act_.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  window.HTMLElement.prototype.scrollIntoView ??= () => undefined;
});

beforeEach(() => {
  vi.mocked(listHostedConnections).mockResolvedValue({ connections: [] } as never);
  vi.mocked(fetchWorkspace).mockResolvedValue({
    id: WS_A, slug: "team", name: "우리 팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "",
    subscriptionAgentsEnabled: true,
  });
  vi.mocked(fetchAgentUsage).mockResolvedValue({
    range: { from: "2026-10-01T00:00:00Z", to: "2026-10-30T00:00:00Z", bucket: "day" },
    agents: [],
    totals: {
      mine: { runs: 0, reportedRuns: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costMicroUsd: 0, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" },
      shared: { runs: 0, reportedRuns: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costMicroUsd: 0, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" },
      workspace: { runs: 0, reportedRuns: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costMicroUsd: 0, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" },
    },
    hiddenPersonalAgents: 0,
  } as AgentUsageResponse);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("아9 #7482 — 개요 0·1·3명 · 다섯 갈래 명부 · 보안 · 빈/권한 구별", () => {
  it("허용된 대상 0 · 1 · 4명에서 개요 카드에 0 · 1 · 3명이 서고 열기가 명부로 이어진다", async () => {
    const routes = createElement(
      Routes,
      null,
      createElement(Route, { path: "/ai", element: createElement(AiHubOverview) }),
      createElement(Route, { path: "/ai/agents", element: createElement(AiAgentsPane) })
    );

    // 0명
    vi.mocked(fetchRoster).mockResolvedValue([person(ME, "한지후", "member")]);
    renderTree(routes, { path: "/ai" });
    await until("ai-hub-card-agents");
    await waitFor(() => expect(q("ai-hub-card-agents")?.textContent).toContain("0명"));
    expect(document.querySelectorAll('[data-testid^="ai-hub-agents-preview-item-"]')).toHaveLength(0);

    // 1명
    unmountTree();
    vi.mocked(fetchRoster).mockResolvedValue([
      person(ME, "한지후", "member"),
      bot("team-1", "팀 도우미", { brain: "team_key", callableBy: "everyone" }),
    ]);
    renderTree(routes, { path: "/ai" });
    await waitFor(() => expect(document.querySelectorAll('[data-testid^="ai-hub-agents-preview-item-"]')).toHaveLength(1));

    // 4명 → 최대 3명(내 것 → 팀 것 → 팀원의 것) + 「열기」가 명부로 이어짐
    unmountTree();
    vi.mocked(fetchRoster).mockResolvedValue([
      person(ME, "한지후", "member"),
      bot("mate-1", "서연 비서", { brain: "subscription", callableBy: "owner_only", ownerHumanId: OTHER, owner: { id: OTHER, displayName: "서연" } }),
      bot("team-1", "팀 도우미", { brain: "team_key", callableBy: "everyone" }),
      bot("my-local", "내 맥 도우미", { brain: "subscription", callableBy: "owner_only", executionPlace: "local_machine", ownerHumanId: ME, owner: { id: ME, displayName: "한지후" } }),
      bot("my-space", "내 공간 도우미", { brain: "personal_key", callableBy: "owner_only", executionPlace: "shared_runner", ownerHumanId: ME, owner: { id: ME, displayName: "한지후" } }),
    ]);
    renderTree(routes, { path: "/ai" });
    await waitFor(() => expect(document.querySelectorAll('[data-testid^="ai-hub-agents-preview-item-"]')).toHaveLength(3));
    const previewEls = [...document.querySelectorAll<HTMLElement>('[data-testid^="ai-hub-agents-preview-item-"]')];
    const previewIds = previewEls.map((el) => el.getAttribute("data-agent-id"));
    const previewGroups = previewEls.map((el) => el.getAttribute("data-overview-group"));
    expect(previewGroups).toEqual(["mine", "mine", "team"]);
    expect(new Set(previewIds)).toEqual(new Set(["my-local", "my-space", "team-1"]));
    expect(previewIds).not.toContain("mate-1");

    const openLink = q("ai-hub-open-agents");
    expect(openLink?.getAttribute("href")).toBe("/ai/agents");
    act(() => { fireEvent.click(openLink!); });
    await until("ai-hub-pane-agents");
    await until("ai-agents-table");
  });

  it("다섯 갈래에 같은 id가 두 번 나오지 않으며 꺼진 내 컴퓨터 줄에도 이름과 이용권이 남는다", async () => {
    const offlineLocal = bot("my-local", "내 맥 도우미", {
      brain: "subscription",
      callableBy: "owner_only",
      executionPlace: "local_machine",
      hostOnline: false,
      ownerHumanId: ME,
      owner: { id: ME, displayName: "한지후" },
    });
    vi.mocked(fetchRoster).mockResolvedValue([
      person(ME, "한지후", "member"),
      offlineLocal,
      offlineLocal, // 중복 id 입력
      bot("my-space", "내 공간 도우미", { brain: "personal_key", callableBy: "owner_only", executionPlace: "shared_runner", ownerHumanId: ME, owner: { id: ME, displayName: "한지후" } }),
      bot("mate-1", "서연 비서", { brain: "subscription", callableBy: "owner_only", executionPlace: "local_machine", ownerHumanId: OTHER, owner: { id: OTHER, displayName: "서연" } }),
      bot("team-1", "팀 도우미", { brain: "team_key", callableBy: "everyone", executionPlace: "same_server" }),
      bot("ext-1", "바깥 도우미", { brain: "external", callableBy: "everyone", executionPlace: "external_connection" }),
    ]);
    renderTree(createElement(AiAgentsPane));
    await until("ai-agents-table");

    // 다섯 갈래 탭 모두 존재
    expect(
      ["local_machine", "our_space", "teammate_agents", "team_agents", "external"].map(
        (id) => q(`ai-agents-section-tab-${id}`)?.textContent
      )
    ).toEqual(["내 컴퓨터1", "우리 공간1", "팀원의 에이전트1", "팀 에이전트1", "다른 곳1"]);

    // 중복 id 0건
    const renderedIds = [...document.querySelectorAll<HTMLElement>('[data-testid^="ai-agent-row-"]')].map(
      (el) => el.getAttribute("data-agent-id")
    );
    expect(renderedIds).toHaveLength(5);
    expect(new Set(renderedIds).size).toBe(5);

    // 꺼진 내 컴퓨터 줄에도 이름 · 이용권(내 구독) · 맥 꺼짐이 남는다
    expect(q("ai-agent-link-my-local")?.textContent).toBe("내 맥 도우미");
    expect(q("ai-agent-brain-my-local")?.textContent).toContain("내 구독");
    expect(q("ai-agent-status-my-local")?.textContent).toContain("맥 꺼짐");
  });

  it("남의 개인 키 · 이용권 상세 · 연결 정보 노출 0건 및 비공개 칩 · 전환 · 숨긴 수 · 공개 설정 안내 0개", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([
      person(ME, "한지후", "owner"),
      bot("mate-secret", "서연 비서", {
        brain: "subscription",
        callableBy: "owner_only",
        executionPlace: "local_machine",
        agentModel: "claude-secret-model-999",
        authLocation: "secret_vault_path_xyz",
        ownerHumanId: OTHER,
        owner: { id: OTHER, displayName: "서연" },
        tagline: "일정과 메일을 정리해요",
      }),
    ]);
    vi.mocked(listHostedConnections).mockResolvedValue({
      connections: [
        {
          id: "conn-secret-999",
          agentMemberId: "mate-secret",
          invocationScope: "owner_only",
          subscriptionHarness: "codex",
          status: "active",
        },
      ],
    } as never);
    vi.mocked(fetchAgentUsage).mockResolvedValue({
      range: { from: "2026-10-01T00:00:00Z", to: "2026-10-30T00:00:00Z", bucket: "day" },
      agents: [],
      totals: {
        mine: { runs: 0, reportedRuns: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costMicroUsd: 0, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" },
        shared: { runs: 0, reportedRuns: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costMicroUsd: 0, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" },
        workspace: { runs: 0, reportedRuns: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costMicroUsd: 0, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" },
      },
      hiddenPersonalAgents: 3,
    } as AgentUsageResponse);

    renderTree(createElement(AiAgentsPane));
    await until("ai-agents-table");
    const text = q("ai-hub-pane-agents")?.textContent ?? "";

    // 남의 개인 키 · 이용권 상세 · 연결 정보 0건
    expect(text).not.toContain("claude-secret-model-999");
    expect(text).not.toContain("secret_vault_path_xyz");
    expect(text).not.toContain("conn-secret-999");
    expect(text).not.toContain("Codex CLI");

    // 비공개 칩 · 전환 · 숨긴 수 · 공개 설정 안내 0개
    expect(text).not.toMatch(/비공개|Private|숨긴|숨겨진|공개 설정|공개로/);
    expect(document.querySelectorAll('input[type="checkbox"], [role="switch"]')).toHaveLength(0);
  });

  it("빈 명부와 권한 부족을 구별하고 두 상태에서 직전 공간의 행이 0개다", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(fetchRoster).mockImplementation(async (wsId) => {
      if (wsId === WS_A) {
        return [
          person(ME, "한지후", "member", WS_A),
          bot("ws-a-bot", "이전 공간 도우미", { brain: "team_key", callableBy: "everyone" }, WS_A),
        ];
      }
      if (wsId === WS_B) {
        return [person(ME, "한지후", "member", WS_B)];
      }
      throw new ApiError(403, "forbidden");
    });

    // 1) WS_A에서 행이 보임
    renderTree(createElement(AiAgentsPane), { workspaceId: WS_A, client });
    await until("ai-agent-row-ws-a-bot");
    expect(q("ai-agent-row-ws-a-bot")).not.toBeNull();

    // 2) WS_B(빈 명부)로 전환 → 빈 명부 표시, 권한 부족 0, 직전 공간 행 0
    renderTree(createElement(AiAgentsPane), { workspaceId: WS_B, client });
    await until("ai-agents-empty");
    expect(q("ai-agents-forbidden")).toBeNull();
    expect(q("ai-agent-row-ws-a-bot")).toBeNull();
    expect(document.querySelectorAll('[data-testid^="ai-agent-row-"]')).toHaveLength(0);

    // 3) WS_C(403 권한 부족)로 전환 → 권한 부족 표시, 빈 명부 0, 직전 공간 행 0
    renderTree(createElement(AiAgentsPane), { workspaceId: WS_C, client });
    await until("ai-agents-forbidden");
    expect(q("ai-agents-empty")).toBeNull();
    expect(q("ai-agents-error")).toBeNull();
    expect(q("ai-agent-row-ws-a-bot")).toBeNull();
    expect(document.querySelectorAll('[data-testid^="ai-agent-row-"]')).toHaveLength(0);
  });

  it("게스트는 개인 갈래에서 권한 부족, 빈 허용 갈래에서 빈 목록을 구별하고 키보드로 갈래를 이동한다", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([
      person(ME, "한지후", "guest"),
      bot("team-1", "팀 도우미", { brain: "team_key", callableBy: "everyone", executionPlace: "same_server" }),
    ]);
    renderTree(createElement(AiAgentsPane));
    await until("ai-agents-table");

    const allTab = q("ai-agents-section-tab-all")!;
    act(() => {
      allTab.focus();
      fireEvent.keyDown(allTab, { key: "ArrowRight" });
    });
    await until("ai-agents-section-forbidden");
    expect(q("ai-agents-section-forbidden")?.getAttribute("data-section")).toBe("local_machine");
    expect(q("ai-agents-section-empty")).toBeNull();

    const localTab = q("ai-agents-section-tab-local_machine")!;
    act(() => {
      fireEvent.keyDown(localTab, { key: "End" });
    });
    await until("ai-agents-section-empty");
    expect(q("ai-agents-section-empty")?.getAttribute("data-section")).toBe("external");
    expect(q("ai-agents-section-forbidden")).toBeNull();
  });

  it("팀원에게 이름 · 주인 · 실행 자리 · 하는 일이 보이고 주인만 부르는 줄의 호출 허용은 0건이다", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([
      person(ME, "한지후", "member"),
      bot("mate-only", "서연 비서", {
        brain: "subscription",
        callableBy: "owner_only",
        executionPlace: "local_machine",
        hostOnline: true,
        ownerHumanId: OTHER,
        owner: { id: OTHER, displayName: "서연" },
        tagline: "일정과 메일을 정리해요",
      }),
      bot("team-open", "팀 도우미", {
        brain: "team_key",
        callableBy: "everyone",
        executionPlace: "same_server",
        tagline: "팀 질문에 답해요",
      }),
    ]);
    renderTree(createElement(AiAgentsPane));
    await until("ai-agents-table");

    // 이름 · 주인 · 실행 자리 · 하는 일
    expect(q("ai-agent-link-mate-only")?.textContent).toBe("서연 비서");
    expect(q("ai-agent-meta-mate-only")?.textContent).toContain("주인: 서연");
    expect(q("ai-agent-meta-mate-only")?.textContent).toContain("서연 님의 컴퓨터");
    expect(q("ai-agent-work-mate-only")?.textContent).toBe("일정과 메일을 정리해요");

    // 주인만 부르는 줄에서 다른 팀원에게 호출 허용 0건(음성 대조) + 팀 에이전트는 허용(양성 대조)
    expect(q("ai-agent-row-mate-only")?.getAttribute("data-locked")).toBe("true");
    expect(q("ai-agent-row-mate-only")?.getAttribute("data-callable-allowed")).toBe("false");
    expect(q("ai-agent-row-team-open")?.getAttribute("data-locked")).toBeNull();
    expect(q("ai-agent-row-team-open")?.getAttribute("data-callable-allowed")).toBe("true");
  });

  it("영어 화면에서는 새 문구(다섯 갈래 · 실행 자리 · 주인 · 권한 부족)에 한글이 0개다", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([
      person(ME, "Jihu", "guest"),
      bot("team-1", "Team Helper", {
        brain: "team_key",
        callableBy: "everyone",
        executionPlace: "same_server",
        tagline: "Answers team questions",
      }),
    ]);
    renderTree(createElement(AiAgentsPane), { english: true });
    await until("ai-agents-table");
    expect(q("ai-hub-pane-agents")?.textContent ?? "").not.toMatch(/[가-힣]/);

    act(() => { fireEvent.click(q("ai-agents-section-tab-local_machine")!); });
    await until("ai-agents-section-forbidden");
    expect(q("ai-hub-pane-agents")?.textContent ?? "").not.toMatch(/[가-힣]/);

    act(() => { fireEvent.click(q("ai-agents-section-tab-external")!); });
    await until("ai-agents-section-empty");
    expect(q("ai-hub-pane-agents")?.textContent ?? "").not.toMatch(/[가-힣]/);
  });
});
