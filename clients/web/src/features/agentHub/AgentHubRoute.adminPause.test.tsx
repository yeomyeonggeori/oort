// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@momo/core/lib/api";
import {
  ApiError,
  PERSONAL_AGENT_ADMIN_PAUSED_CODE,
  type AgentProfile,
  type MembershipRole,
  type RosterMember,
} from "@momo/core/lib/api";
import {
  loadMessageCatalog,
  supportedLocales,
  type CatalogLocale,
} from "@momo/core/i18n";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentHubRoute } from "./AgentHubRoute";

vi.mock("@momo/core/lib/api", async (orig) => ({
  ...(await orig<typeof import("@momo/core/lib/api")>()),
  fetchRoster: vi.fn(),
  fetchAgentProfile: vi.fn(),
  fetchAgentAllowedModels: vi.fn(),
  fetchAgentToolCatalog: vi.fn(),
  putAgentPause: vi.fn(),
}));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (orig) => ({
  ...(await orig<typeof import("@momo/core/features/capabilities/serverSurfaces")>()),
  isSurfaceProvided: (id: string) => id === "hostedAgentPairing",
}));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const OWNER = "00000000-0000-7000-8000-000000000101";
const ADMIN = "00000000-0000-7000-8000-000000000102";
const PERSONAL_AGENT_ID = "00000000-0000-7000-8000-000000000301";
const TEAM_AGENT_ID = "00000000-0000-7000-8000-000000000302";

const person = (id: string, displayName: string, role: MembershipRole): RosterMember => ({
  id,
  workspaceId: WS,
  kind: "human",
  status: "active",
  displayName,
  handle: displayName,
  role,
  channelCount: 0,
  channelIds: [],
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
});

const personalAgent: RosterMember = {
  id: PERSONAL_AGENT_ID,
  workspaceId: WS,
  kind: "agent",
  status: "active",
  displayName: "지후 비서",
  handle: "jihu-bot",
  ownerHumanId: OWNER,
  owner: { id: OWNER, displayName: "한지후" },
  classification: "personal",
  classificationStatus: "classified",
  executionPlace: "shared_runner",
  brain: "team_key",
  callableBy: "everyone",
  agentModel: "personal-model-alpha",
  tagline: "일정을 정리해요",
  capabilities: ["read_channel"],
  paused: true,
  channelCount: 1,
  channelIds: [],
  createdAtMs: 0,
  updatedAtMs: 0,
};

const teamAgent: RosterMember = {
  id: TEAM_AGENT_ID,
  workspaceId: WS,
  kind: "agent",
  status: "active",
  displayName: "팀 도우미",
  handle: "team-bot",
  ownerHumanId: ADMIN,
  classification: "team",
  classificationStatus: "classified",
  executionPlace: "same_server",
  brain: "team_key",
  callableBy: "everyone",
  agentModel: "team-model",
  tagline: "팀 작업을 도와요",
  capabilities: [],
  paused: true,
  channelCount: 1,
  channelIds: [],
  createdAtMs: 0,
  updatedAtMs: 0,
};

const ROSTER = [
  person(OWNER, "한지후", "member"),
  person(ADMIN, "관리자", "owner"),
  personalAgent,
  teamAgent,
];

function makeProfile(agentId: string, overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    agentMemberId: agentId,
    workspaceId: WS,
    instructions: "지시문 내용",
    modelPref: "personal-model-alpha",
    enabledTools: [],
    triggers: { mention: true },
    paused: true,
    version: 2,
    updatedBy: ADMIN,
    updatedAtMs: 2,
    ...overrides,
  };
}

const mkSession = (id: string, displayName: string): SessionContextValue => ({
  session: {
    accessToken: "a",
    refreshToken: "r",
    member: { id, workspaceId: WS, kind: "human", displayName, handle: displayName },
    realtimeWebSocketUrl: "wss://example.test/ws",
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
});

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;

async function localeFor(locale: CatalogLocale): Promise<AppLocale> {
  const catalog = await loadMessageCatalog(locale);
  return createAppLocale(
    {
      readPreference: () => locale,
      writePreference: () => undefined,
      readDevice: () => ({ languages: [locale], timeZone: "Asia/Seoul" }),
    },
    { loadCatalog: async () => catalog, applyLang: () => undefined }
  );
}

const mount = (
  session: SessionContextValue,
  agentId = PERSONAL_AGENT_ID,
  locale: AppLocale = ko,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) => {
  if (!host) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  act(() => {
    root?.render(
      createElement(
        LocaleProvider,
        {
          locale,
          children: createElement(
            MemoryRouter,
            { initialEntries: [`/agents?agent=${agentId}`] },
            createElement(
              QueryClientProvider,
              { client },
              createElement(SessionProvider, { value: session }, createElement(AgentHubRoute))
            )
          ),
        }
      )
    );
  });
  return client;
};

const q = (id: string) => document.querySelector(`[data-testid='${id}']`);

beforeAll(async () => {
  ko = await koreanLocale();
  env.IS_REACT_ACT_ENVIRONMENT = true;
  window.HTMLElement.prototype.scrollIntoView ??= () => undefined;
});

beforeEach(() => {
  vi.mocked(api.fetchRoster).mockReset().mockResolvedValue(ROSTER);
  vi.mocked(api.fetchAgentProfile).mockReset();
  vi.mocked(api.fetchAgentAllowedModels).mockReset().mockResolvedValue(["personal-model-alpha"]);
  vi.mocked(api.fetchAgentToolCatalog).mockReset().mockResolvedValue({ kind: "ready", tools: [] });
  vi.mocked(api.putAgentPause).mockReset();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = "";
});

describe("에이전트 목록의 둘째 줄 (#8092)", () => {
  it("개인의 것과 데려온 것은 주인의 이름까지, 우리 서버가 팀에 내주는 것은 핸들만 말한다. 코메토의 화면에는 관리 주체도 없다", async () => {
    const muse = (id: string, handle: string, ownerHumanId: string): RosterMember =>
      ({ ...teamAgent, id, displayName: "뮤즈", handle, ownerHumanId, brain: "external", executionPlace: "external_connection" });
    const cometto: RosterMember = { ...teamAgent, id: "cometto", displayName: "코메토", handle: "cometto", defaultIdentity: true };
    vi.mocked(api.fetchRoster).mockResolvedValue([...ROSTER, muse("m1", "jihu-muse", OWNER), muse("m2", "admin-muse", ADMIN), cometto]);
    vi.mocked(api.fetchAgentProfile).mockResolvedValue(makeProfile("cometto"));
    mount(mkSession(OWNER, "한지후"), "cometto");
    const lines = () => [...document.querySelectorAll('[data-testid="agent-hub-row-line"]')].map((node) => node.textContent).sort();
    await waitFor(() => expect(lines()).toHaveLength(5));
    expect(lines()).toEqual(["@admin-muse · 관리자", "@cometto", "@jihu-bot · 한지후 · 나만", "@jihu-muse · 한지후", "@team-bot"]);
    await waitFor(() => expect(q("agent-hub-instructions")).not.toBeNull());
    expect(q("agent-hub-owner-summary")).toBeNull();
  });
});

describe("관리자가 멈춘 개인 에이전트 재개 잠금 (#7996)", () => {
  it("관리자 중지(pausedByAdmin: true)일 때 편집 가능한 주인 화면에 이유를 보이고 재개 단추만 잠근다", async () => {
    vi.mocked(api.fetchAgentProfile).mockResolvedValue(
      makeProfile(PERSONAL_AGENT_ID, { paused: true, pausedByAdmin: true })
    );

    mount(mkSession(OWNER, "한지후"));
    await waitFor(() => expect(q("agent-hub-pause")).not.toBeNull());
    await waitFor(() => expect((q("agent-hub-instructions") as HTMLTextAreaElement).disabled).toBe(false));

    const button = q("agent-hub-pause") as HTMLButtonElement;
    const reason = q("agent-hub-pause-lock-reason") as HTMLElement | null;
    expect(button.textContent).toContain("에이전트 재개");
    expect(button.disabled).toBe(true);
    expect(reason).not.toBeNull();
    expect(reason?.getAttribute("data-lock-kind")).toBe("admin_paused");
    expect(reason?.textContent).toContain("관리자");
    expect(button.getAttribute("aria-describedby")).toBe(reason?.id);

    act(() => {
      button.click();
    });
    expect(api.putAgentPause).toHaveBeenCalledTimes(0);
  });

  it("pausedByAdmin 구분값이 없는 서버에서는 확인 전까지 재개 단추를 잠그고 이유를 알린다", async () => {
    vi.mocked(api.fetchAgentProfile).mockResolvedValue(
      makeProfile(PERSONAL_AGENT_ID, { paused: true })
    );

    mount(mkSession(OWNER, "한지후"));
    await waitFor(() => expect(q("agent-hub-pause")).not.toBeNull());
    await waitFor(() => expect((q("agent-hub-instructions") as HTMLTextAreaElement).disabled).toBe(false));

    const button = q("agent-hub-pause") as HTMLButtonElement;
    const reason = q("agent-hub-pause-lock-reason") as HTMLElement | null;
    expect(button.textContent).toContain("에이전트 재개");
    expect(button.disabled).toBe(true);
    expect(reason).not.toBeNull();
    expect(reason?.getAttribute("data-lock-kind")).toBe("unverified");
    expect(reason?.textContent).toContain("확인 전에는 재개");
    expect(button.getAttribute("aria-describedby")).toBe(reason?.id);

    act(() => {
      button.click();
    });
    expect(api.putAgentPause).toHaveBeenCalledTimes(0);
  });

  it("양성 대조: 주인이 직접 멈춘 경우(pausedByAdmin: false)에는 재개 단추가 열리고 호출된다", async () => {
    vi.mocked(api.fetchAgentProfile).mockResolvedValue(
      makeProfile(PERSONAL_AGENT_ID, { paused: true, pausedByAdmin: false })
    );
    vi.mocked(api.putAgentPause).mockResolvedValue(
      makeProfile(PERSONAL_AGENT_ID, { paused: false, pausedByAdmin: false })
    );

    mount(mkSession(OWNER, "한지후"));
    await waitFor(() => expect((q("agent-hub-pause") as HTMLButtonElement | null)?.disabled).toBe(false));

    const button = q("agent-hub-pause") as HTMLButtonElement;
    expect(button.textContent).toContain("에이전트 재개");
    expect(q("agent-hub-pause-lock-reason")).toBeNull();

    act(() => {
      button.click();
    });
    await waitFor(() =>
      expect(api.putAgentPause).toHaveBeenCalledWith(WS, PERSONAL_AGENT_ID, false)
    );
  });

  it("양성 대조: 구분값이 없는 서버여도 활성 상태(paused: false)의 일시정지는 열려 있다", async () => {
    vi.mocked(api.fetchRoster).mockResolvedValue([
      person(OWNER, "한지후", "member"),
      { ...personalAgent, paused: false },
    ]);
    vi.mocked(api.fetchAgentProfile).mockResolvedValue(
      makeProfile(PERSONAL_AGENT_ID, { paused: false })
    );
    vi.mocked(api.putAgentPause).mockResolvedValue(
      makeProfile(PERSONAL_AGENT_ID, { paused: true })
    );

    mount(mkSession(OWNER, "한지후"));
    await waitFor(() => expect((q("agent-hub-pause") as HTMLButtonElement | null)?.disabled).toBe(false));

    const button = q("agent-hub-pause") as HTMLButtonElement;
    expect(button.textContent).toContain("에이전트 일시정지");
    expect(q("agent-hub-pause-lock-reason")).toBeNull();

    act(() => {
      button.click();
    });
    await waitFor(() =>
      expect(api.putAgentPause).toHaveBeenCalledWith(WS, PERSONAL_AGENT_ID, true)
    );
  });

  it("양성 대조: 팀 에이전트는 관리자 중지 상태에서도 공간 관리자의 재개가 잠기지 않는다", async () => {
    vi.mocked(api.fetchAgentProfile).mockResolvedValue(
      makeProfile(TEAM_AGENT_ID, { paused: true, pausedByAdmin: true })
    );

    mount(mkSession(ADMIN, "관리자"), TEAM_AGENT_ID);
    await waitFor(() => expect((q("agent-hub-pause") as HTMLButtonElement | null)?.disabled).toBe(false));

    expect(q("agent-hub-pause-lock-reason")).toBeNull();
  });

  it("경합 시 서버가 409 personal_agent_admin_paused로 거절하면 즉시 재개를 잠그고 이유를 보이며 프로필을 다시 읽는다", async () => {
    let personalProfileReads = 0;
    vi.mocked(api.fetchAgentProfile).mockImplementation(async (_ws, agentId) => {
      if (agentId.toLowerCase() === PERSONAL_AGENT_ID) {
        personalProfileReads += 1;
        return makeProfile(PERSONAL_AGENT_ID, {
          paused: true,
          pausedByAdmin: personalProfileReads >= 2,
        });
      }
      return makeProfile(agentId, { paused: false, pausedByAdmin: false });
    });
    vi.mocked(api.putAgentPause).mockRejectedValueOnce(
      new ApiError(
        409,
        "this personal agent was stopped by a workspace administrator",
        PERSONAL_AGENT_ADMIN_PAUSED_CODE
      )
    );

    mount(mkSession(OWNER, "한지후"));
    await waitFor(() => expect((q("agent-hub-pause") as HTMLButtonElement | null)?.disabled).toBe(false));

    act(() => {
      (q("agent-hub-pause") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(q("agent-hub-pause-lock-reason")?.getAttribute("data-lock-kind")).toBe("admin_paused")
    );
    expect((q("agent-hub-pause") as HTMLButtonElement).disabled).toBe(true);
    expect(q("agent-hub-pause-error")).toBeNull();
    await waitFor(() => expect(personalProfileReads).toBeGreaterThanOrEqual(2));
  });

  it.each(supportedLocales as readonly CatalogLocale[])(
    "언어 %s에서 관리자 중지 사유를 사전 문구로 표시하고 재개 단추를 잠근다",
    async (code) => {
      vi.mocked(api.fetchAgentProfile).mockResolvedValue(
        makeProfile(PERSONAL_AGENT_ID, { paused: true, pausedByAdmin: true })
      );
      const appLocale = await localeFor(code);
      const expected = appLocale.service.formatMessage("directory.agentPause.adminPausedReason");
      mount(mkSession(OWNER, "한지후"), PERSONAL_AGENT_ID, appLocale);
      await waitFor(() => expect(q("agent-hub-pause-lock-reason")).not.toBeNull());
      expect((q("agent-hub-pause") as HTMLButtonElement).disabled, code).toBe(true);
      expect(q("agent-hub-pause-lock-reason")?.textContent, code).toBe(expected);
    }
  );
});
