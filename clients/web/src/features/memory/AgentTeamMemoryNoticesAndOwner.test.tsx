// @vitest-environment jsdom

import { act, createElement, useEffect, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type MembershipRole, type RosterMember } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import type { TeamMemoryAdminNotice } from "@momo/core/features/inbox/serverInbox";
import type { AgentTeamMemoryGrant } from "@momo/core/features/memory/agentGrantsModel";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ShellNavProvider } from "@/app/shellNav";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { TeamMemoryNoticesSection } from "@/features/inbox/TeamMemoryNoticesSection";
import {
  canShowWebTeamMemoryNotices,
  filterWebTeamMemoryNotices,
} from "@/features/inbox/teamMemoryNoticesModel";
import { AgentTeamMemoryProfileRow } from "./AgentTeamMemoryProfileRow";
import { AgentTeamMemoryGrantsSection } from "./AgentTeamMemoryGrantsSection";
import { MemorySettingsRoute } from "./MemorySettingsRoute";

const WS = "00000000-0000-7000-8000-000000000001";
const ADMIN_ID = "00000000-0000-7000-8000-000000000101";
const OWNER_ID = "00000000-0000-7000-8000-000000000102";
const MEMBER_ID = "00000000-0000-7000-8000-000000000103";
const GUEST_ID = "00000000-0000-7000-8000-000000000104";
const AGENT_ID = "00000000-0000-7000-8000-000000000201";
const NOTICE_READING_ID = "00000000-0000-7000-8000-000000000301";
const NOTICE_CALL_ID = "00000000-0000-7000-8000-000000000302";

const listAgentTeamMemoryGrants = vi.hoisted(() => vi.fn());
const getAgentTeamMemoryGrant = vi.hoisted(() => vi.fn());
const grantAgentTeamMemory = vi.hoisted(() => vi.fn());
const revokeAgentTeamMemory = vi.hoisted(() => vi.fn());
const putAgentTeamMemoryOwnerOptOut = vi.hoisted(() => vi.fn());
const getMemorySettings = vi.hoisted(() => vi.fn());
const getMemoryNotice = vi.hoisted(() => vi.fn());
const fetchRoster = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/features/memory/agentGrantsApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/memory/agentGrantsApi")>();
  return {
    ...actual,
    listAgentTeamMemoryGrants: (ws: string) =>
      listAgentTeamMemoryGrants(ws) as Promise<{ agents: AgentTeamMemoryGrant[] }>,
    getAgentTeamMemoryGrant: (ws: string, agentId: string) =>
      getAgentTeamMemoryGrant(ws, agentId) as Promise<AgentTeamMemoryGrant>,
    grantAgentTeamMemory: (ws: string, agentId: string) =>
      grantAgentTeamMemory(ws, agentId) as Promise<{ grant: AgentTeamMemoryGrant; changed: boolean }>,
    revokeAgentTeamMemory: (ws: string, agentId: string) =>
      revokeAgentTeamMemory(ws, agentId) as Promise<{ grant: AgentTeamMemoryGrant; changed: boolean }>,
    putAgentTeamMemoryOwnerOptOut: (ws: string, agentId: string, optedOut: boolean) =>
      putAgentTeamMemoryOwnerOptOut(ws, agentId, optedOut) as Promise<{
        grant: AgentTeamMemoryGrant;
        changed: boolean;
      }>,
  };
});

vi.mock("@momo/core/features/memory/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/memory/api")>();
  return {
    ...actual,
    getMemorySettings: (ws: string) => getMemorySettings(ws) as Promise<unknown>,
    getMemoryNotice: (ws: string) => getMemoryNotice(ws) as Promise<unknown>,
  };
});

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchRoster: (ws: string) => fetchRoster(ws) as Promise<RosterMember[]>,
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
let en: AppLocale;

async function englishLocale(): Promise<AppLocale> {
  return createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
}

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
  en = await englishLocale();
});

beforeEach(() => {
  listAgentTeamMemoryGrants.mockReset();
  getAgentTeamMemoryGrant.mockReset();
  grantAgentTeamMemory.mockReset();
  revokeAgentTeamMemory.mockReset();
  putAgentTeamMemoryOwnerOptOut.mockReset();
  getMemorySettings.mockReset();
  getMemoryNotice.mockReset();
  fetchRoster.mockReset();
});

function unmountHost() {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
}

afterEach(() => {
  unmountHost();
  document.body.innerHTML = "";
});

function rosterMember(over: Partial<RosterMember> & { id: string }): RosterMember {
  return {
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "구성원",
    handle: "member",
    role: "member",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const ADMIN_MEMBER = rosterMember({
  id: ADMIN_ID,
  displayName: "관리자",
  handle: "admin",
  role: "admin",
});

const OWNER_MEMBER = rosterMember({
  id: OWNER_ID,
  displayName: "소유자",
  handle: "owner-user",
  role: "member",
});

const OTHER_MEMBER = rosterMember({
  id: MEMBER_ID,
  displayName: "팀원",
  handle: "teammate",
  role: "member",
});

const GUEST_MEMBER = rosterMember({
  id: GUEST_ID,
  displayName: "손님",
  handle: "guest",
  role: "guest",
});

const PERSONAL_AGENT = rosterMember({
  id: AGENT_ID,
  kind: "agent",
  displayName: "서기 에이전트",
  handle: "scribe",
  role: "member",
  ownerHumanId: OWNER_ID,
});

const DIRECTORY = makeDirectory([
  ADMIN_MEMBER,
  OWNER_MEMBER,
  OTHER_MEMBER,
  GUEST_MEMBER,
  PERSONAL_AGENT,
]);

function makeGrant(over: Partial<AgentTeamMemoryGrant> = {}): AgentTeamMemoryGrant {
  return {
    agentId: AGENT_ID,
    handle: "scribe",
    displayName: "서기 에이전트",
    status: "active",
    classification: "personal",
    classificationStatus: "classified",
    owner: { id: OWNER_ID, displayName: "소유자" },
    invocationScope: "workspace",
    callableBy: "teammates",
    executionPlace: "same_server",
    authLocation: "server_vault",
    modelLicenseOwner: "owner",
    grantState: "granted",
    adminGranted: true,
    grantedByMemberId: ADMIN_ID,
    ownerOptedOut: false,
    canReadTeamMemory: true,
    ...over,
  };
}

function makeSession(memberId: string): SessionContextValue {
  return {
    session: {
      accessToken: "t",
      refreshToken: "r",
      expiresInSec: 3600,
      realtimeWebSocketUrl: "ws://localhost",
      member: {
        id: memberId,
        workspaceId: WS,
        kind: "human",
        displayName: "사용자",
        handle: "user",
      },
    } as unknown as SessionContextValue["session"],
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function renderWithProviders(
  element: ReactElement,
  {
    locale = ko,
    memberId = ADMIN_ID,
    initialEntries = ["/"],
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, retryDelay: 0 },
        mutations: { retry: false },
      },
    }),
  }: {
    locale?: AppLocale;
    memberId?: string;
    initialEntries?: string[];
    queryClient?: QueryClient;
  } = {}
) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <LocaleProvider locale={locale}>
        <QueryClientProvider client={queryClient}>
          <SessionProvider value={makeSession(memberId)}>
            <ShellNavProvider
              value={{
                isMobile: false,
                drawerOpen: false,
                openDrawer: () => undefined,
                closeDrawer: () => undefined,
              }}
            >
              <MemoryRouter initialEntries={initialEntries}>{element}</MemoryRouter>
            </ShellNavProvider>
          </SessionProvider>
        </QueryClientProvider>
      </LocaleProvider>
    );
  });
  return { queryClient };
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("AC1 · 올리는 날 알림(G3)과 관리자 권한 경계", () => {
  it("음성/양성 대조: 소유자·관리자에게만 알림이 열리고 멤버·게스트·미확인 역할에게는 0건이다", () => {
    const notice: TeamMemoryAdminNotice = {
      id: NOTICE_READING_ID,
      kind: "teammate_call_enabled",
      summaryLine: "팀 기억 허용을 골라 주세요",
      createdAtMs: Date.now() - 60_000,
      readAtMs: null,
    };

    const allowedRoles: MembershipRole[] = ["owner", "admin"];
    for (const role of allowedRoles) {
      const canShow = canShowWebTeamMemoryNotices({
        teamMemoryProvided: true,
        directoryReady: true,
        role,
      });
      expect(canShow, `role=${role}`).toBe(true);
      expect(filterWebTeamMemoryNotices([notice], "all", canShow)).toHaveLength(1);
      expect(filterWebTeamMemoryNotices([notice], "task", canShow)).toHaveLength(1);
      expect(filterWebTeamMemoryNotices([notice], "unread", canShow)).toHaveLength(1);
      expect(filterWebTeamMemoryNotices([notice], "dm", canShow)).toHaveLength(0);
    }

    const blockedRoles: (MembershipRole | undefined)[] = ["member", "guest", undefined];
    for (const role of blockedRoles) {
      const canShow = canShowWebTeamMemoryNotices({
        teamMemoryProvided: true,
        directoryReady: true,
        role,
      });
      expect(canShow, `blocked role=${String(role)}`).toBe(false);
      expect(filterWebTeamMemoryNotices([notice], "all", canShow)).toHaveLength(0);
    }

    expect(
      canShowWebTeamMemoryNotices({
        teamMemoryProvided: false,
        directoryReady: true,
        role: "admin",
      })
    ).toBe(false);
    expect(
      canShowWebTeamMemoryNotices({
        teamMemoryProvided: true,
        directoryReady: false,
        role: "admin",
      })
    ).toBe(false);
  });

  it("읽기 알림을 누르면 AI의 팀 기억으로 간다", async () => {
    const readingNotice: TeamMemoryAdminNotice = {
      id: NOTICE_READING_ID,
      kind: "agent_default_reading", agentMemberId: AGENT_ID,
      summaryLine: "기억을 읽기 시작했어요",
      createdAtMs: Date.now() - 120_000,
      readAtMs: null,
    };

    const onOpenAllowlist = vi.fn();
    renderWithProviders(
      createElement(TeamMemoryNoticesSection, {
        notices: [readingNotice],
        directory: DIRECTORY,
        offline: false,
        onOpenAllowlist,
        onRevoke: async () => undefined,
      })
    );

    const row = document.querySelector<HTMLButtonElement>(
      `[data-testid="inbox-team-memory-notice-${NOTICE_READING_ID}"]`
    );
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("팀 기억");
    expect(row?.textContent).toContain("기억을 읽기 시작했어요");
    expect(row?.getAttribute("href")).toBe("/ai/memory#agent-grants");
    expect(
      document.querySelector(`[data-testid="inbox-team-memory-revoke-${NOTICE_READING_ID}"]`)
    ).toBeNull();

    act(() => {
      row?.click();
    });
    expect(onOpenAllowlist).toHaveBeenCalledTimes(1);
    expect(onOpenAllowlist).toHaveBeenCalledWith(readingNotice);
  });

  it("허용 목록(#agent-grants)으로 들어오면 해당 구획으로 초점이 이동한다", async () => {
    fetchRoster.mockResolvedValue([ADMIN_MEMBER, OWNER_MEMBER, PERSONAL_AGENT]);
    getMemorySettings.mockResolvedValue({
      workspace: { enabled: true, paused: false, resetEpoch: 0 },
      me: { paused: false },
    });
    getMemoryNotice.mockResolvedValue({
      enabled: true,
      paused: false,
      summary: { configured: true, provider: { id: "openai", name: "OpenAI" }, modelId: "gpt-4o-mini" },
      embeddings: { model: "local-bge" },
      sends: ["channel_message_text"],
      neverSends: ["human_direct_messages"],
    });
    listAgentTeamMemoryGrants.mockResolvedValue({ agents: [makeGrant()] });

    let observedHash = "";
    function LocationSpy() {
      const loc = useLocation();
      useEffect(() => {
        observedHash = loc.hash;
      }, [loc.hash]);
      return null;
    }

    renderWithProviders(
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: "/memory/settings",
          element: createElement(
            "div",
            null,
            createElement(LocationSpy),
            createElement(MemorySettingsRoute)
          ),
        })
      ),
      { initialEntries: ["/memory/settings#agent-grants"], memberId: ADMIN_ID }
    );

    await flush();
    expect(observedHash).toBe("#agent-grants");
    const section = document.getElementById("agent-grants");
    expect(section).not.toBeNull();
    expect(section?.contains(document.activeElement)).toBe(true);
  });
});

describe("AC2 · 팀원 호출 알림(G5): 문구와 확인 없는 즉시 거두기 → 목록 줄 꺼짐", () => {
  it("「팀원 호출」 대신 풀어쓴 문구와 거두기 단추를 보이고, 거두면 확인 창 없이 목록 줄이 꺼짐으로 바뀐다", async () => {
    let serverGrant = makeGrant({ adminGranted: true, grantState: "granted" });
    listAgentTeamMemoryGrants.mockImplementation(async () => ({ agents: [serverGrant] }));
    revokeAgentTeamMemory.mockImplementation(async () => {
      serverGrant = makeGrant({
        adminGranted: false,
        grantState: "revoked",
        revokedByMemberId: ADMIN_ID,
        canReadTeamMemory: false,
      });
      return { grant: serverGrant, changed: true };
    });

    const callNotice: TeamMemoryAdminNotice = {
      id: NOTICE_CALL_ID,
      kind: "teammate_call_enabled",
      agentMemberId: AGENT_ID,
      actorMemberId: OWNER_ID,
      summaryLine: "원본 요약",
      createdAtMs: Date.now() - 30_000,
      readAtMs: null,
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const handleRevoke = async (notice: TeamMemoryAdminNotice) => {
      const res = await revokeAgentTeamMemory(WS, notice.agentMemberId!);
      queryClient.setQueryData<{ agents: AgentTeamMemoryGrant[] }>(
        ["memory", "agent-grants", WS],
        (prev) => prev && { agents: prev.agents.map((row) => (row.agentId === res.grant.agentId ? res.grant : row)) }
      );
      await queryClient.invalidateQueries({ queryKey: ["memory", "agent-grants", WS] });
    };

    renderWithProviders(
      createElement(
        "div",
        null,
        createElement(TeamMemoryNoticesSection, {
          notices: [callNotice],
          directory: DIRECTORY,
          offline: false,
          onOpenAllowlist: () => undefined,
          onRevoke: handleRevoke,
        }),
        createElement(AgentTeamMemoryGrantsSection, {
          workspaceId: WS,
          role: "admin",
          operatorSwitches: { readToolsEnabled: true, offServerDeliveryEnabled: true },
          directory: DIRECTORY,
          offline: false,
          offlineReasonId: "offline-reason",
        })
      ),
      { queryClient, memberId: ADMIN_ID }
    );

    await flush();

    const titleEl = document.querySelector(
      `[data-testid="inbox-team-memory-notice-title-${NOTICE_CALL_ID}"]`
    );
    expect(titleEl?.textContent).toContain("소유자 님의 서기 에이전트 에이전트가 팀원도 부를 수 있게 바뀌었어요");
    expect(document.body.textContent).not.toContain("팀원 호출");

    const listSwitchBefore = document.querySelector<HTMLButtonElement>(
      '[data-testid="memory-agent-grant-switch-scribe"]'
    );
    expect(listSwitchBefore?.getAttribute("aria-checked")).toBe("true");

    const revokeBtn = document.querySelector<HTMLButtonElement>(
      `[data-testid="inbox-team-memory-revoke-${NOTICE_CALL_ID}"]`
    );
    expect(revokeBtn).not.toBeNull();

    await act(async () => {
      revokeBtn?.click();
      await Promise.resolve();
    });
    await flush();

    // 확인 창 없이 한 번에 거두기 호출
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(revokeAgentTeamMemory).toHaveBeenCalledTimes(1);
    expect(revokeAgentTeamMemory).toHaveBeenCalledWith(WS, AGENT_ID);

    // 알림 줄 완료 표시 + 허용 목록의 그 줄이 꺼짐으로 변경
    expect(
      document.querySelector(`[data-testid="inbox-team-memory-revoked-${NOTICE_CALL_ID}"]`)
        ?.textContent
    ).toContain("팀 기억 허용을 취소했어요.");
    const listSwitchAfter = document.querySelector<HTMLButtonElement>(
      '[data-testid="memory-agent-grant-switch-scribe"]'
    );
    expect(listSwitchAfter?.getAttribute("aria-checked")).toBe("false");
    const saved = queryClient.getQueryData<{ agents: AgentTeamMemoryGrant[] }>(["memory", "agent-grants", WS]);
    expect(saved?.agents.find(row => row.agentId === AGENT_ID)?.grantState).toBe("revoked");
  });

  it("거두기 실패 시 닫힌 오류를 줄 곁에 보이고, 오프라인 시 단추가 잠기며 사유를 가리킨다", async () => {
    const callNotice: TeamMemoryAdminNotice = {
      id: NOTICE_CALL_ID,
      kind: "teammate_call_enabled",
      agentMemberId: AGENT_ID,
      actorMemberId: OWNER_ID,
      summaryLine: "원본 요약",
      createdAtMs: Date.now() - 30_000,
      readAtMs: null,
    };

    renderWithProviders(
      createElement(TeamMemoryNoticesSection, {
        notices: [callNotice],
        directory: DIRECTORY,
        offline: false,
        onOpenAllowlist: () => undefined,
        onRevoke: async () => {
          throw new ApiError(403, "raw server detail");
        },
      })
    );

    const revokeBtn = document.querySelector<HTMLButtonElement>(
      `[data-testid="inbox-team-memory-revoke-${NOTICE_CALL_ID}"]`
    );
    await act(async () => {
      revokeBtn?.click();
      await Promise.resolve();
    });
    await flush();

    const err = document.querySelector(
      `[data-testid="inbox-team-memory-revoke-error-${NOTICE_CALL_ID}"]`
    );
    expect(err?.getAttribute("role")).toBe("alert");
    expect(err?.textContent).toContain("서기 에이전트의 팀 기억 허용을 취소하지 못했어요.");
    expect(err?.textContent).not.toContain("raw server detail");

    // 오프라인 상태: 단추 잠김 + aria-describedby
    unmountHost();

    renderWithProviders(
      createElement(TeamMemoryNoticesSection, {
        notices: [callNotice],
        directory: DIRECTORY,
        offline: true,
        offlineReasonId: "inbox-offline-reason",
        onOpenAllowlist: () => undefined,
        onRevoke: async () => undefined,
      })
    );
    const offlineBtn = document.querySelector<HTMLButtonElement>(
      `[data-testid="inbox-team-memory-revoke-${NOTICE_CALL_ID}"]`
    );
    expect(offlineBtn?.disabled).toBe(true);
    expect(offlineBtn?.getAttribute("aria-describedby")).toBe("inbox-offline-reason");
  });
});

describe("AC3 · AC4 · AC5 · 주인의 끄기(G4), 비주인 읽기 전용, 네 상태와 영어 사전", () => {
  it("주인(관리자 미허용): 스위치가 꺼진 채 잠기고 까닭 한 줄과 개인 기억 미실림 문장을 보인다", async () => {
    getAgentTeamMemoryGrant.mockResolvedValue(
      makeGrant({
        adminGranted: false,
        grantState: "not_granted",
        ownerOptedOut: false,
        canReadTeamMemory: false,
      })
    );

    renderWithProviders(
      createElement(AgentTeamMemoryProfileRow, {
        workspaceId: WS,
        agent: PERSONAL_AGENT,
        viewerMemberId: OWNER_ID,
        viewerRole: "member",
        offline: false,
      }),
      { memberId: OWNER_ID }
    );

    await flush();

    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-testid="agent-team-memory-profile-switch"]'
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(toggle?.disabled).toBe(true);

    expect(
      document.querySelector('[data-testid="agent-team-memory-profile-reason"]')?.textContent
    ).toContain("워크스페이스 소유자나 관리자가 아직 허용하지 않아 꺼져 있어요.");
    expect(
      document.querySelector('[data-testid="agent-team-memory-profile-personal-note"]')?.textContent
    ).toContain("1:1 대화에서도 부른 사람의 개인 기억이 실리지 않아요.");

    act(() => {
      toggle?.click();
    });
    expect(putAgentTeamMemoryOwnerOptOut).not.toHaveBeenCalled();
  });

  it("주인(관리자 허용됨): 스위치를 끄고 다시 켤 수 있으며 서버 응답으로 상태가 갱신된다", async () => {
    let serverGrant = makeGrant({
      adminGranted: true,
      grantState: "granted",
      ownerOptedOut: false,
      canReadTeamMemory: true,
    });
    getAgentTeamMemoryGrant.mockImplementation(async () => serverGrant);
    putAgentTeamMemoryOwnerOptOut.mockImplementation(async (_ws, _agentId, optedOut: boolean) => {
      serverGrant = makeGrant({
        adminGranted: true,
        grantState: optedOut ? "owner_opted_out" : "granted",
        ownerOptedOut: optedOut,
        canReadTeamMemory: !optedOut,
      });
      return { grant: serverGrant, changed: true };
    });

    renderWithProviders(
      createElement(AgentTeamMemoryProfileRow, {
        workspaceId: WS,
        agent: PERSONAL_AGENT,
        viewerMemberId: OWNER_ID,
        viewerRole: "member",
        offline: false,
      }),
      { memberId: OWNER_ID }
    );

    await flush();

    const toggle = () =>
      document.querySelector<HTMLButtonElement>('[data-testid="agent-team-memory-profile-switch"]');
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(toggle()?.disabled).toBe(false);

    // 끄기
    await act(async () => {
      toggle()?.click();
      await Promise.resolve();
    });
    await flush();
    expect(putAgentTeamMemoryOwnerOptOut).toHaveBeenNthCalledWith(1, WS, AGENT_ID, true);
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(
      document.querySelector('[data-testid="agent-team-memory-profile-reason"]')?.textContent
    ).toContain("다시 켤 수 있어요.");

    // 다시 켜기
    await act(async () => {
      toggle()?.click();
      await Promise.resolve();
    });
    await flush();
    expect(putAgentTeamMemoryOwnerOptOut).toHaveBeenNthCalledWith(2, WS, AGENT_ID, false);
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  });

  it("주인이 아닌 사람(관리자): 스위치가 값만 보이고 누를 수 없으며, 비주인 비관리자·게스트는 요청 0건으로 숨는다", async () => {
    getAgentTeamMemoryGrant.mockResolvedValue(
      makeGrant({ adminGranted: true, ownerOptedOut: false, canReadTeamMemory: true })
    );

    // 비주인 관리자: 값만 보임(disabled)
    renderWithProviders(
      createElement(AgentTeamMemoryProfileRow, {
        workspaceId: WS,
        agent: PERSONAL_AGENT,
        viewerMemberId: ADMIN_ID,
        viewerRole: "admin",
        offline: false,
      }),
      { memberId: ADMIN_ID }
    );
    await flush();

    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-testid="agent-team-memory-profile-switch"]'
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(toggle?.disabled).toBe(true);
    expect(
      document.querySelector('[data-testid="agent-team-memory-profile-reason"]')?.textContent
    ).toContain("에이전트 소유자만 이 설정을 바꿀 수 있어요.");

    act(() => {
      toggle?.click();
    });
    expect(putAgentTeamMemoryOwnerOptOut).not.toHaveBeenCalled();

    // 비주인 일반 멤버: 요청 0건 · DOM 0건
    unmountHost();
    getAgentTeamMemoryGrant.mockReset();

    renderWithProviders(
      createElement(AgentTeamMemoryProfileRow, {
        workspaceId: WS,
        agent: PERSONAL_AGENT,
        viewerMemberId: MEMBER_ID,
        viewerRole: "member",
        offline: false,
      }),
      { memberId: MEMBER_ID }
    );
    await flush();
    expect(getAgentTeamMemoryGrant).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="agent-team-memory-profile"]')).toBeNull();

    // 게스트: 요청 0건 · DOM 0건
    unmountHost();
    getAgentTeamMemoryGrant.mockReset();

    renderWithProviders(
      createElement(AgentTeamMemoryProfileRow, {
        workspaceId: WS,
        agent: PERSONAL_AGENT,
        viewerMemberId: GUEST_ID,
        viewerRole: "guest",
        offline: false,
      }),
      { memberId: GUEST_ID }
    );
    await flush();
    expect(getAgentTeamMemoryGrant).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="agent-team-memory-profile"]')).toBeNull();
  });

  it("네 상태(로딩·오류+재시도·오프라인)와 키보드 이동, 영어 화면(한글 0자)을 지킨다", async () => {
    // 1. 로딩 상태
    getAgentTeamMemoryGrant.mockReturnValue(new Promise(() => undefined));
    renderWithProviders(
      createElement(AgentTeamMemoryProfileRow, {
        workspaceId: WS,
        agent: PERSONAL_AGENT,
        viewerMemberId: OWNER_ID,
        viewerRole: "member",
        offline: false,
      }),
      { memberId: OWNER_ID }
    );
    expect(
      document.querySelector('[data-testid="agent-team-memory-profile-loading"]')?.getAttribute(
        "role"
      )
    ).toBe("status");

    // 2. 오류 + 재시도 복구
    unmountHost();

    getAgentTeamMemoryGrant
      .mockRejectedValueOnce(new NetworkError("unreachable", 1000))
      .mockRejectedValueOnce(new NetworkError("unreachable", 1000))
      .mockResolvedValueOnce(makeGrant());

    renderWithProviders(
      createElement(AgentTeamMemoryProfileRow, {
        workspaceId: WS,
        agent: PERSONAL_AGENT,
        viewerMemberId: OWNER_ID,
        viewerRole: "member",
        offline: false,
      }),
      { memberId: OWNER_ID }
    );
    await flush();
    expect(
      document.querySelector('[data-testid="agent-team-memory-profile-error"]')?.getAttribute("role")
    ).toBe("alert");

    const retryBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="agent-team-memory-profile-retry"]'
    );
    await act(async () => {
      retryBtn?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[data-testid="agent-team-memory-profile-switch"]')
    ).not.toBeNull();

    // 3. 오프라인 잠금 + 영어 화면 한글 0자
    unmountHost();

    getAgentTeamMemoryGrant.mockResolvedValue(makeGrant());
    renderWithProviders(
      createElement(AgentTeamMemoryProfileRow, {
        workspaceId: WS,
        agent: PERSONAL_AGENT,
        viewerMemberId: OWNER_ID,
        viewerRole: "member",
        offline: true,
        offlineReasonId: "member-profile-offline-reason",
      }),
      { memberId: OWNER_ID, locale: en }
    );
    await flush();

    const enSwitch = document.querySelector<HTMLButtonElement>(
      '[data-testid="agent-team-memory-profile-switch"]'
    );
    expect(enSwitch?.disabled).toBe(true);
    expect(enSwitch?.getAttribute("aria-describedby")).toContain("member-profile-offline-reason");
    const enBlockText =
      document.querySelector('[data-testid="agent-team-memory-profile"]')?.textContent ?? "";
    expect(enBlockText).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);

    // 4. 알림 줄 키보드 ArrowDown 이동
    unmountHost();

    const n1: TeamMemoryAdminNotice = {
      id: NOTICE_READING_ID,
      kind: "agent_default_reading", agentMemberId: AGENT_ID,
      summaryLine: "Team memory",
      createdAtMs: Date.now() - 60_000,
      readAtMs: null,
    };
    const n2: TeamMemoryAdminNotice = {
      id: NOTICE_CALL_ID,
      kind: "teammate_call_enabled",
      agentMemberId: AGENT_ID,
      actorMemberId: OWNER_ID,
      summaryLine: "call",
      createdAtMs: Date.now() - 30_000,
      readAtMs: null,
    };

    renderWithProviders(
      createElement(TeamMemoryNoticesSection, {
        notices: [n1, n2],
        directory: DIRECTORY,
        offline: false,
        onOpenAllowlist: () => undefined,
        onRevoke: async () => undefined,
      }),
      { locale: en }
    );

    const row1 = document.querySelector<HTMLButtonElement>(
      `[data-testid="inbox-team-memory-notice-${NOTICE_READING_ID}"]`
    );
    const row2 = document.querySelector<HTMLButtonElement>(
      `[data-testid="inbox-team-memory-notice-${NOTICE_CALL_ID}"]`
    );
    expect(row1).not.toBeNull();
    expect(row2).not.toBeNull();
    act(() => {
      row1?.focus();
    });
    expect(document.activeElement).toBe(row1);
    act(() => {
      row1?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(row2);
  });
});
