// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@momo/core/lib/api";
import type { AgentOwnerNotification, AgentProfile, MembershipRole, RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { koreanLocale } from "@/testing/koLocale";
import { AgentHubRoute } from "./AgentHubRoute";

vi.mock("@momo/core/lib/api", async (orig) => ({ ...(await orig<typeof import("@momo/core/lib/api")>()), fetchRoster: vi.fn(), fetchAgentProfile: vi.fn(), fetchAgentAllowedModels: vi.fn(), fetchAgentToolCatalog: vi.fn(), listAgentOwnerNotifications: vi.fn(), renameAgent: vi.fn() }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const [OWNER, ADMIN, MATE, GUEST, AGENT, OTHER_AGENT, AUDIT, NOTE_1] = ["101", "102", "103", "104", "301", "302", "401", "501"].map((n) => `00000000-0000-7000-8000-000000000${n}`) as [string, string, string, string, string, string, string, string];
const SUMMARY = "관리자가 팀 에이전트 이름을 「구이름」에서 「새이름」으로 바꿨어요";
const person = (id: string, displayName: string, role: MembershipRole): RosterMember => ({ id, workspaceId: WS, kind: "human", status: "active", displayName, handle: displayName, role, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 });
const teamAgent = (extra: Partial<RosterMember> = {}): RosterMember => ({ id: AGENT, workspaceId: WS, kind: "agent", status: "active", displayName: "새이름", handle: "team-bot", ownerHumanId: OWNER, owner: { id: OWNER, displayName: "주인" }, classification: "team", classificationStatus: "classified", brain: "team_key", callableBy: "everyone", executionPlace: "same_server", tagline: "팀 작업을 도와요", capabilities: [], paused: false, channelCount: 1, channelIds: [], createdAtMs: 0, updatedAtMs: 0, ...extra });
const noticeRow = (extra: Partial<AgentOwnerNotification> = {}): AgentOwnerNotification => ({ id: NOTE_1, workspaceId: WS, agentMemberId: AGENT, actorMemberId: ADMIN, action: "profile_changed", auditLogId: AUDIT, summaryLine: SUMMARY, createdAtMs: 1_734_700_000_000, ...extra });
const PROFILE: AgentProfile = { agentMemberId: AGENT, workspaceId: WS, instructions: "팀 지시", modelPref: "team-model", enabledTools: [], triggers: { mention: true }, paused: false, version: 1, updatedBy: ADMIN, updatedAtMs: 1 };
const mkSession = (id: string, displayName: string): SessionContextValue => ({ session: { accessToken: "a", refreshToken: "r", member: { id, workspaceId: WS, kind: "human", displayName, handle: displayName }, realtimeWebSocketUrl: "wss://example.test/ws" }, workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined });
const mkClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null, host: HTMLElement | null = null, ko: AppLocale, en: AppLocale;
const mount = (session: SessionContextValue, client: QueryClient, locale: AppLocale = ko) => {
  if (!host) { host = document.createElement("div"); document.body.append(host); root = createRoot(host); }
  act(() => { root?.render(createElement(LocaleProvider, { locale, children: createElement(MemoryRouter, { initialEntries: [`/agents?agent=${AGENT}`] }, createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, createElement(AgentHubRoute)))) })); });
};
const unmount = () => { if (root) act(() => root?.unmount()); host?.remove(); root = null; host = null; document.body.innerHTML = ""; };
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid='${id}']`);

beforeAll(async () => {
  ko = await koreanLocale();
  en = await createAppLocale({ readPreference: () => "en-US", writePreference: () => undefined, readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }) }, { loadCatalog: async () => enCatalog, applyLang: () => undefined });
  env.IS_REACT_ACT_ENVIRONMENT = true; window.HTMLElement.prototype.scrollIntoView ??= () => undefined;
});
beforeEach(() => {
  vi.mocked(api.fetchRoster).mockReset().mockResolvedValue([person(OWNER, "주인", "member"), person(ADMIN, "관리자", "admin"), person(MATE, "팀원", "member"), person(GUEST, "게스트", "guest"), teamAgent()]);
  vi.mocked(api.fetchAgentProfile).mockReset().mockResolvedValue(PROFILE);
  vi.mocked(api.fetchAgentAllowedModels).mockReset().mockResolvedValue(["team-model"]);
  vi.mocked(api.fetchAgentToolCatalog).mockReset().mockResolvedValue({ kind: "ready", tools: [] });
  vi.mocked(api.listAgentOwnerNotifications).mockReset().mockResolvedValue([]); vi.mocked(api.renameAgent).mockReset();
});
afterEach(unmount);

describe("팀 프로필 변경 주인 알림 한 줄 표시 (#7902)", () => {
  it("해당 주인에게만 profile_changed summaryLine 한 줄을 보이고 중복·타 동작·타 에이전트를 섞지 않는다", async () => {
    vi.mocked(api.listAgentOwnerNotifications).mockResolvedValue([
      noticeRow({ id: "00000000-0000-7000-8000-000000000599", action: "archived", summaryLine: "보관 알림", createdAtMs: 1_734_700_000_999 }),
      noticeRow({ id: "00000000-0000-7000-8000-000000000598", agentMemberId: OTHER_AGENT, summaryLine: "다른 에이전트", createdAtMs: 1_734_700_000_998 }),
      noticeRow(), noticeRow({ id: NOTE_1.toUpperCase(), summaryLine: "중복 무시" }),
    ]);
    mount(mkSession(OWNER, "주인"), mkClient());
    await waitFor(() => expect(q("agent-profile-change-notice")).not.toBeNull());
    expect(api.listAgentOwnerNotifications).toHaveBeenCalledWith(WS, expect.objectContaining({ agentMemberId: AGENT }));
    expect([document.querySelectorAll("[data-testid='agent-profile-change-notice']").length, q("agent-profile-change-notice")?.textContent]).toEqual([1, SUMMARY]);
    expect(document.body.textContent).not.toMatch(/보관 알림|다른 에이전트/);
  });
  it.each([["비주인 관리자", ADMIN, "관리자"], ["일반 팀원", MATE, "팀원"], ["게스트", GUEST, "게스트"]])("%s는 개인 알림 0줄·호출 0건이고 거절·실패 편집이 완료 알림을 만들지 않는다", async (_label, id, name) => {
    vi.mocked(api.listAgentOwnerNotifications).mockResolvedValue([noticeRow()]);
    vi.mocked(api.renameAgent).mockRejectedValue(new api.ApiError(403, "forbidden"));
    mount(mkSession(id, name), mkClient());
    await waitFor(() => expect(q("agent-identity-card")).not.toBeNull());
    expect([vi.mocked(api.listAgentOwnerNotifications).mock.calls.length, q("agent-profile-change-notice")]).toEqual([0, null]);
    if (q("agent-identity-edit")) {
      act(() => { fireEvent.click(q("agent-identity-edit")!); });
      act(() => { fireEvent.change(q("agent-identity-name-input")!, { target: { value: "거절이름" } }); fireEvent.click(q("agent-identity-save")!); });
      await waitFor(() => expect(q("agent-identity-error")).not.toBeNull());
      expect(q("agent-profile-change-notice")).toBeNull();
    }
  });
  it("양도·계정 교체·권한 회수 뒤 늦은 200 응답을 버리고 0줄을 유지한다", async () => {
    let resolveLate!: (rows: AgentOwnerNotification[]) => void;
    vi.mocked(api.listAgentOwnerNotifications).mockImplementation(() => new Promise((r) => { resolveLate = r; }));
    const c1 = mkClient(); mount(mkSession(OWNER, "주인"), c1);
    await waitFor(() => expect(q("agent-profile-change-notice-loading")).not.toBeNull());
    act(() => { c1.setQueryData(["roster", WS], [person(OWNER, "주인", "member"), person(ADMIN, "관리자", "admin"), teamAgent({ ownerHumanId: undefined, owner: undefined })]); });
    await act(async () => { resolveLate([noticeRow()]); });
    expect(q("agent-profile-change-notice")).toBeNull(); unmount();
    const c2 = mkClient();
    vi.mocked(api.listAgentOwnerNotifications).mockImplementation(() => new Promise((r) => { resolveLate = r; }));
    mount(mkSession(OWNER, "주인"), c2);
    await waitFor(() => expect(q("agent-profile-change-notice-loading")).not.toBeNull());
    mount(mkSession(ADMIN, "관리자"), c2);
    await act(async () => { resolveLate([noticeRow()]); });
    expect(q("agent-profile-change-notice")).toBeNull(); unmount();
    vi.mocked(api.listAgentOwnerNotifications).mockRejectedValue(new api.ApiError(403, "revoked"));
    mount(mkSession(OWNER, "주인"), mkClient());
    await waitFor(() => expect(q("agent-profile-change-notice-loading")).toBeNull());
    expect([q("agent-profile-change-notice"), q("agent-profile-change-notice-error")]).toEqual([null, null]);
  });
  it("빈·불러오는 중·실패·정상 네 상태, 다시 시도 초점 복귀, 영어 사전(한글 누출 0)을 확인한다", async () => {
    vi.mocked(api.listAgentOwnerNotifications).mockResolvedValueOnce([]);
    mount(mkSession(OWNER, "주인"), mkClient(), en);
    await waitFor(() => expect(q("agent-identity-card")).not.toBeNull());
    await waitFor(() => expect(q("agent-profile-change-notice-loading")).toBeNull());
    expect([q("agent-profile-change-notice"), q("agent-profile-change-notice-error")]).toEqual([null, null]); unmount();
    let settle!: (rows: AgentOwnerNotification[]) => void;
    vi.mocked(api.listAgentOwnerNotifications).mockRejectedValueOnce(new api.ApiError(500, "boom")).mockImplementationOnce(() => new Promise((r) => { settle = r; }));
    mount(mkSession(OWNER, "주인"), mkClient(), en);
    await waitFor(() => expect(q("agent-profile-change-notice-error")).not.toBeNull());
    expect(q("agent-profile-change-notice-error")?.textContent).not.toMatch(/[가-힣]/);
    const retryBtn = q("agent-profile-change-notice-error")?.querySelector("button") as HTMLButtonElement;
    retryBtn.focus(); act(() => fireEvent.click(retryBtn));
    await waitFor(() => expect(q("agent-profile-change-notice-loading")).not.toBeNull());
    await act(async () => { settle([noticeRow()]); });
    await waitFor(() => expect(q("agent-profile-change-notice")).not.toBeNull());
    expect([document.activeElement, q("agent-profile-change-notice-region")?.getAttribute("aria-label")]).toEqual([q("agent-profile-change-notice-region"), "Admin profile change notice"]);
  });
});
