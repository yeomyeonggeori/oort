// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@momo/core/lib/api";
import type { AgentProfile, RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentProfileDialog } from "@/features/routing/AgentProfileDialog";
import { AgentHubRoute } from "./AgentHubRoute";

// =============================================================================
// 모델은 에이전트의 것이고 바꾸는 곳은 에이전트 화면 하나다 (#8126, ADR-0134 증보 2026-12-28).
// 우리 서버가 돌리는 에이전트는 고르는 칸, 밖에서 붙은 에이전트는 누가 정하는지 한 줄, 서버의 자리 이름은 어디에도 없다.
// =============================================================================

vi.mock("@momo/core/lib/api", async (orig) => ({ ...(await orig<typeof import("@momo/core/lib/api")>()), fetchRoster: vi.fn(), fetchAgentProfile: vi.fn(), fetchAgentAllowedModels: vi.fn(), fetchAgentToolCatalog: vi.fn() }));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (orig) => ({ ...(await orig<typeof import("@momo/core/features/capabilities/serverSurfaces")>()), isSurfaceProvided: () => false }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const COMETTO = "00000000-0000-7000-8000-000000000301";
const DOTS = "00000000-0000-7000-8000-000000000302";
const base = { workspaceId: WS, status: "active" as const, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 };
const ROSTER: RosterMember[] = [
  { ...base, id: ME, kind: "human", displayName: "윤서", handle: "yunseo", role: "owner" },
  { ...base, id: COMETTO, kind: "agent", displayName: "코메토", handle: "cometto", agentModel: "team-ai-default", brain: "team_key", executionPlace: "shared_runner", classification: "team", paused: false },
  { ...base, id: DOTS, kind: "agent", displayName: "닷츠", handle: "dots", agentModel: "hosted-agent", brain: "external", executionPlace: "external_connection", classification: "team", paused: false },
];
const session: SessionContextValue = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "윤서", handle: "yunseo" }, realtimeWebSocketUrl: "wss://example.test/ws" },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
const q = (id: string) => document.querySelector(`[data-testid='${id}']`);
const mount = (agent: string, node: ReactNode = createElement(AgentHubRoute)) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["roster", WS], ROSTER);
  act(() => {
    root?.render(createElement(LocaleProvider, { locale: ko, children: createElement(MemoryRouter, { initialEntries: [`/agents?agent=${agent}`] },
      createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, node))) }));
  });
};

beforeAll(async () => { ko = await koreanLocale(); env.IS_REACT_ACT_ENVIRONMENT = true; window.HTMLElement.prototype.scrollIntoView ??= () => undefined; });
beforeEach(() => {
  vi.mocked(api.fetchRoster).mockReset().mockResolvedValue(ROSTER);
  vi.mocked(api.fetchAgentProfile).mockReset().mockImplementation(async (_ws, id): Promise<AgentProfile> => ({
    agentMemberId: id, workspaceId: WS, instructions: "", enabledTools: [], triggers: { mention: true }, paused: false, version: 1, updatedBy: ME, updatedAtMs: 1,
  }));
  vi.mocked(api.fetchAgentAllowedModels).mockReset().mockImplementation(async (_ws, id) => (id === DOTS ? ["hosted-agent"] : ["team-ai-default", "gpt-6"]));
  vi.mocked(api.fetchAgentToolCatalog).mockReset().mockResolvedValue({ kind: "ready", tools: [] });
});
afterEach(() => { if (root) act(() => root?.unmount()); host?.remove(); root = null; host = null; document.body.innerHTML = ""; });

const noPlaceholder = () => expect(document.body.innerHTML).not.toMatch(/team-ai-default|hosted-agent/);

describe("에이전트 화면의 「쓰는 AI」", () => {
  it("코메토는 고르는 칸이 있고 기본은 「기본 AI를 따라요」다", async () => {
    mount(COMETTO);
    await waitFor(() => expect(q("agent-hub-model-summary")?.textContent).toContain("기본 AI를 따라요"));
    expect(q("agent-hub-ai")?.querySelector("h3")?.textContent).toBe("코메토가 쓰는 AI");
    await waitFor(() => expect(q("agent-hub-routing-model")).not.toBeNull());
    expect(q("agent-hub-model-outside")).toBeNull();
    noPlaceholder();
  });

  it("닷츠는 고르는 칸 대신 누가 모델을 정하는지 한 줄만 말한다", async () => {
    mount(DOTS);
    await waitFor(() => expect(q("agent-hub-model-outside")?.textContent).toBe("닷츠는 ChatGPT가 정한 모델로 답해요"));
    expect(q("agent-pin-section")).toBeNull();
    expect(q("agent-hub-ai")?.querySelectorAll("select, button, input, [role='combobox']")).toHaveLength(0);
    for (const id of ["agent-hub-model-summary", "agent-hub-effort-summary", "agent-hub-routing-model", "agent-hub-routing-effort"]) expect(q(id), id).toBeNull();
    noPlaceholder();
  });

  it("프로필 대화상자도 같다: 닷츠는 한 줄과 닫기, 코메토는 고르는 칸", async () => {
    mount(DOTS, createElement(AgentProfileDialog, { agentMemberId: DOTS, onOpenChange: () => undefined }));
    await waitFor(() => expect(q("agent-profile-dialog")?.textContent).toContain("닷츠는 ChatGPT가 정한 모델로 답해요"));
    expect([q("agent-profile-save"), q("agent-profile-model")]).toEqual([null, null]);
    expect(q("agent-profile-cancel")).not.toBeNull();
    noPlaceholder();
    act(() => root?.unmount());
    root = null;
    mount(COMETTO, createElement(AgentProfileDialog, { agentMemberId: COMETTO, onOpenChange: () => undefined }));
    await waitFor(() => expect(q("agent-profile-save")).not.toBeNull());
    await waitFor(() => expect(q("agent-profile-applied")?.textContent).toContain("모델 기본 AI"));
    noPlaceholder();
  });
});
