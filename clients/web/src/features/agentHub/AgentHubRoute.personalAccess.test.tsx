// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@momo/core/lib/api";
import type { AgentProfile, MembershipRole, RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentProfileDialog } from "@/features/routing/AgentProfileDialog";
import { AgentHubRoute } from "./AgentHubRoute";

vi.mock("@momo/core/lib/api", async (orig) => ({ ...(await orig<typeof import("@momo/core/lib/api")>()), fetchRoster: vi.fn(), fetchAgentProfile: vi.fn(), fetchAgentAllowedModels: vi.fn(), fetchAgentToolCatalog: vi.fn() }));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (orig) => ({ ...(await orig<typeof import("@momo/core/features/capabilities/serverSurfaces")>()), isSurfaceProvided: (id: string) => id === "hostedAgentPairing" }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const [OWNER, ADMIN, MATE, AGENT] = ["101", "102", "103", "301"].map((n) => `00000000-0000-7000-8000-000000000${n}`) as [string, string, string, string];
const PRIVATE_MODEL = "personal-model-alpha";
const PRIVATE_PROMPT = "비공개 개인 지시문";
const person = (id: string, displayName: string, role: MembershipRole): RosterMember => ({
  id, workspaceId: WS, kind: "human", status: "active", displayName, handle: displayName, role,
  channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});
const personalAgent: RosterMember = {
  id: AGENT, workspaceId: WS, kind: "agent", status: "active", displayName: "지후 비서", handle: "jihu-bot",
  ownerHumanId: OWNER, owner: { id: OWNER, displayName: "한지후" }, classification: "personal",
  classificationStatus: "classified", executionPlace: "shared_runner", brain: "team_key", callableBy: "everyone",
  agentModel: PRIVATE_MODEL, tagline: "일정을 정리해요", capabilities: ["read_channel"], paused: false,
  channelCount: 1, channelIds: [], createdAtMs: 0, updatedAtMs: 0,
};
const ROSTER = [person(OWNER, "한지후", "member"), person(ADMIN, "관리자", "owner"), person(MATE, "팀원", "member"), personalAgent];
const PROFILE: AgentProfile = {
  agentMemberId: AGENT, workspaceId: WS, instructions: PRIVATE_PROMPT, modelPref: PRIVATE_MODEL,
  enabledTools: ["web"], triggers: { mention: true }, paused: false, version: 1, updatedBy: OWNER, updatedAtMs: 1,
};
const mkSession = (id: string, displayName: string): SessionContextValue => ({
  session: { accessToken: "a", refreshToken: "r", member: { id, workspaceId: WS, kind: "human", displayName, handle: displayName }, realtimeWebSocketUrl: "wss://example.test/ws" },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
});

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
const mount = (session: SessionContextValue, client: QueryClient, node: ReactNode = createElement(AgentHubRoute)) => {
  if (!host) { host = document.createElement("div"); document.body.append(host); root = createRoot(host); }
  act(() => {
    root?.render(createElement(LocaleProvider, { locale: ko, children: createElement(MemoryRouter, { initialEntries: [`/agents?agent=${AGENT}`] },
      createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, node))) }));
  });
};
const q = (id: string) => document.querySelector(`[data-testid='${id}']`);

beforeAll(async () => { ko = await koreanLocale(); env.IS_REACT_ACT_ENVIRONMENT = true; window.HTMLElement.prototype.scrollIntoView ??= () => undefined; });
beforeEach(() => {
  vi.mocked(api.fetchRoster).mockReset().mockResolvedValue(ROSTER);
  vi.mocked(api.fetchAgentProfile).mockReset().mockResolvedValue(PROFILE);
  vi.mocked(api.fetchAgentAllowedModels).mockReset().mockResolvedValue([PRIVATE_MODEL]);
  vi.mocked(api.fetchAgentToolCatalog).mockReset().mockResolvedValue({ kind: "ready", tools: [] });
});
afterEach(() => { if (root) act(() => root?.unmount()); host?.remove(); root = null; host = null; document.body.innerHTML = ""; });

describe("개인 에이전트 역할별 노출과 읽기 차단 (#7815 ①)", () => {
  it.each([["비주인 관리자", ADMIN, "관리자"], ["다른 팀원", MATE, "팀원"]])("%s에게 읽기·편집·숨긴 필드 0건, 공개 명부 유지", async (_label, id, name) => {
    mount(mkSession(id, name), new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    await waitFor(() => expect(q("agent-identity-card")).not.toBeNull());
    expect([api.fetchAgentProfile, api.fetchAgentAllowedModels, api.fetchAgentToolCatalog].map((fn) => vi.mocked(fn).mock.calls.length)).toEqual([0, 0, 0]);
    for (const h of ["agent-identity-edit", "agent-hub-pause", "agent-hub-profile-save", "agent-hub-instructions",
      "agent-hub-model-summary", "agent-hub-effort-summary", "agent-hub-channels", "agent-hub-schedule", "agent-hub-tab-connection"]) expect(q(h), h).toBeNull();
    expect(document.body.textContent).not.toContain(PRIVATE_MODEL);
    expect(document.body.textContent).not.toContain(PRIVATE_PROMPT);
    expect([q("agent-identity-name")?.textContent, q("agent-identity-tagline")?.textContent, q("agent-hub-lifecycle")?.textContent]).toEqual(["지후 비서", "일정을 정리해요", "활성"]);
    expect(q("agent-hub-owner-summary")?.textContent).toContain("한지후");
    expect(document.body.textContent).toContain("read_channel");
  });
  it("주인은 같은 경로로 읽기에 성공하고 비주인 관리자로 바꾸면 캐시·편집이 즉시 사라진다", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount(mkSession(OWNER, "한지후"), client);
    await waitFor(() => expect(q("agent-hub-instructions")).not.toBeNull());
    expect(api.fetchAgentProfile).toHaveBeenCalledWith(WS, AGENT);
    expect([q("agent-identity-edit"), q("agent-hub-tab-connection")].every(Boolean)).toBe(true);
    expect((q("agent-hub-instructions") as HTMLTextAreaElement).value).toBe(PRIVATE_PROMPT);
    vi.mocked(api.fetchAgentProfile).mockClear();
    mount(mkSession(ADMIN, "관리자"), client);
    await waitFor(() => expect(q("agent-hub-instructions")).toBeNull());
    expect(api.fetchAgentProfile).toHaveBeenCalledTimes(0);
    expect([q("agent-identity-edit"), q("agent-hub-tab-connection")]).toEqual([null, null]);
    expect(document.body.textContent).not.toContain(PRIVATE_MODEL);
    expect(document.body.textContent).not.toContain(PRIVATE_PROMPT);
  });
  it("AgentProfileDialog에서도 비주인 관리자의 개인 설정 읽기와 저장 단추를 차단한다", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["roster", WS], ROSTER);
    mount(mkSession(ADMIN, "관리자"), client, createElement(AgentProfileDialog, { agentMemberId: AGENT, onOpenChange: () => undefined }));
    await waitFor(() => expect(q("agent-profile-dialog")).not.toBeNull());
    expect([vi.mocked(api.fetchAgentProfile).mock.calls.length, vi.mocked(api.fetchAgentAllowedModels).mock.calls.length]).toEqual([0, 0]);
    expect(q("agent-profile-save")).toBeNull();
    expect(document.body.textContent).not.toContain(PRIVATE_MODEL);
  });
  it("명부 로딩 중에는 주인 캐시가 남아 있어도 요청 0건·닫기 전용 스켈레톤으로 fail-closed 한다", async () => {
    let resolveRoster!: (rows: RosterMember[]) => void;
    vi.mocked(api.fetchRoster).mockImplementation(() => new Promise<RosterMember[]>((resolve) => { resolveRoster = resolve; }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // 직전 주인 세션의 캐시가 남아 있는 상황
    client.setQueryData(["agent-profile", WS.toLowerCase(), AGENT.toLowerCase()], PROFILE);
    client.setQueryData(["routing", "allowed-models", WS.toLowerCase(), AGENT.toLowerCase()], [PRIVATE_MODEL]);
    mount(mkSession(ADMIN, "관리자"), client, createElement(AgentProfileDialog, { agentMemberId: AGENT, onOpenChange: () => undefined }));
    await waitFor(() => expect(q("agent-profile-skeleton")).not.toBeNull());
    expect([vi.mocked(api.fetchAgentProfile).mock.calls.length, vi.mocked(api.fetchAgentAllowedModels).mock.calls.length]).toEqual([0, 0]);
    expect(q("agent-profile-save")).toBeNull();
    expect(q("agent-profile-cancel")).not.toBeNull();
    expect(document.body.textContent).not.toContain(PRIVATE_MODEL);
    expect(document.body.textContent).not.toContain(PRIVATE_PROMPT);
    await act(async () => { resolveRoster(ROSTER); });
    await waitFor(() => expect(q("agent-profile-skeleton")).toBeNull());
    expect([vi.mocked(api.fetchAgentProfile).mock.calls.length, vi.mocked(api.fetchAgentAllowedModels).mock.calls.length]).toEqual([0, 0]);
    expect(q("agent-profile-save")).toBeNull();
    expect(document.body.textContent).not.toContain(PRIVATE_MODEL);
  });
  it("명부 도착 뒤 주인으로 확인되면 그제야 읽기와 저장 단추를 연다", async () => {
    let resolveRoster!: (rows: RosterMember[]) => void;
    vi.mocked(api.fetchRoster).mockImplementation(() => new Promise<RosterMember[]>((resolve) => { resolveRoster = resolve; }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount(mkSession(OWNER, "한지후"), client, createElement(AgentProfileDialog, { agentMemberId: AGENT, onOpenChange: () => undefined }));
    await waitFor(() => expect(q("agent-profile-skeleton")).not.toBeNull());
    expect([vi.mocked(api.fetchAgentProfile).mock.calls.length, vi.mocked(api.fetchAgentAllowedModels).mock.calls.length]).toEqual([0, 0]);
    expect(q("agent-profile-save")).toBeNull();
    await act(async () => { resolveRoster(ROSTER); });
    await waitFor(() => expect(q("agent-profile-save")).not.toBeNull());
    expect(api.fetchAgentProfile).toHaveBeenCalledWith(WS, AGENT);
  });
  it("명부에 없는 에이전트도 fail-closed로 읽기와 저장 단추를 막는다", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["roster", WS], ROSTER);
    const missingId = "00000000-0000-7000-8000-000000000399";
    mount(mkSession(ADMIN, "관리자"), client, createElement(AgentProfileDialog, { agentMemberId: missingId, onOpenChange: () => undefined }));
    await waitFor(() => expect(q("agent-profile-dialog")).not.toBeNull());
    expect([vi.mocked(api.fetchAgentProfile).mock.calls.length, vi.mocked(api.fetchAgentAllowedModels).mock.calls.length]).toEqual([0, 0]);
    expect(q("agent-profile-save")).toBeNull();
    expect(q("agent-profile-skeleton")).toBeNull();
  });
});
