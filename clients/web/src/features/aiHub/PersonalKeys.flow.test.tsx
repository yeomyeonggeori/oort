// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, fetchRoster, listChannels, type RosterMember } from "@momo/core/lib/api";
import { listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { fetchProviderChain, fetchProviderLink, fetchWorkspace } from "@momo/core/features/settings/api";
import { fetchProviderDefaultAi } from "@momo/core/features/settings/defaultAi";
import {
  createPersonalKeyAgent,
  issuePersonalKey,
  listMyPersonalKeys,
  listPersonalKeys,
  revokePersonalKey,
  type PersonalKey,
} from "@momo/core/features/ai/personalKeys";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { CONFIRM_ARM_MS } from "@/design/ui/confirm-dialog";
import { AiTeamKeysPane } from "./AiTeamKeysPane";
import { MyPersonalKeysSection } from "./MyPersonalKeysSection";
import { personalKeysQueryPrefix } from "./personalKeysShared";

// =============================================================================
// 개인 API 키 UI (#3469): 운영자 발급·목록·회수, 본인 목록·에이전트 만들기·회수,
// 그리고 키 값이 입력 칸을 떠난 뒤 어디에도 남지 않는다는 것.
// =============================================================================

vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return { ...actual, IS_TAURI: false };
});
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, fetchRoster: vi.fn(), listChannels: vi.fn() };
});
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>();
  return { ...actual, listHostedConnections: vi.fn() };
});
vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return { ...actual, fetchProviderLink: vi.fn(), fetchProviderChain: vi.fn(), fetchWorkspace: vi.fn() };
});
// 키 목록의 길을 모르는 옛 서버(#8099).
vi.mock("@momo/core/features/settings/providerKeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/providerKeys")>();
  const { ApiError: Refused } = await import("@momo/core/lib/api");
  return { ...actual, fetchProviderKeys: () => Promise.reject(new Refused(404, "not found")) };
});
vi.mock("@momo/core/features/settings/defaultAi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/defaultAi")>();
  return { ...actual, fetchProviderDefaultAi: vi.fn(), putProviderDefaultAi: vi.fn() };
});
// 「사용 한도」 칸(#5026)은 이 시험의 주제가 아니다: 한도 읽기를 모르는 서버처럼 답해 칸이 서지 않게 한다. 실제 네트워크로
// 가면 읽기 실패 안내(role="alert")가 이 화면의 다른 경고보다 앞에 서서 단정을 가로챈다. `vi.fn()` 이 아니라 평범한 함수인 까닭:
// `resetAllMocks` 가 구현을 비우면 `undefined` 가 돌아와 칸이 오류로 읽는다.
vi.mock("@momo/core/features/settings/teamAiLimits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/teamAiLimits")>();
  return { ...actual, fetchTeamAiLimitsBag: () => Promise.resolve({}) };
});
vi.mock("@momo/core/features/ai/personalKeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/ai/personalKeys")>();
  return {
    ...actual,
    listPersonalKeys: vi.fn(),
    listMyPersonalKeys: vi.fn(),
    issuePersonalKey: vi.fn(),
    revokePersonalKey: vi.fn(),
    createPersonalKeyAgent: vi.fn(),
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const SEOYEON = "00000000-0000-7000-8000-000000000102";
const MINA = "00000000-0000-7000-8000-000000000103";
const SECRET = "sk-test-PERSONAL-9f3c1d7a2b4e6a8c0d";

function person(id: string, name: string, role: RosterMember["role"], handle = name): RosterMember {
  return {
    id, workspaceId: WS, kind: "human", status: "active", displayName: name, handle, role,
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
  };
}

const LINK = {
  schema: "momo.provider_link.v0", configured: false, source: "environment", mode: "local-mock", baseUrl: "http://mock",
  endpointLabel: "mock", bearerConfigured: false, availability: "mock", keyConfigured: false, diagnostics: [] as string[],
  presets: [
    { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", format: "openai" },
    { id: "anthropic", label: "Anthropic", baseUrl: "https://api.anthropic.com", format: "anthropic" },
  ],
};

const key = (over: Partial<PersonalKey> = {}): PersonalKey => ({
  id: "00000000-0000-7000-8000-0000000004a1",
  ownerMemberId: SEOYEON,
  format: "anthropic",
  endpointLabel: "api.anthropic.com",
  label: null,
  status: "active",
  issuedAtMs: 1_790_000_000_000,
  revokedAtMs: null,
  ...over,
});

function sessionFor(id: string): SessionContextValue {
  return {
    session: {
      accessToken: "a", refreshToken: "r",
      member: { id, workspaceId: WS, kind: "human", displayName: id === ME ? "한지후" : "서연", handle: id === ME ? "jihu" : "seoyeon" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
  };
}

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: AppLocale;
let enLocale: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient;

function mount(
  node: "operator" | "mine",
  as = ME,
  options: { locale?: AppLocale; memberName?: string; memberHandle?: string } = {}
) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const body =
    node === "operator"
      ? createElement(AiTeamKeysPane, { offline: false, workspaceId: WS, memberId: as })
      : createElement(MyPersonalKeysSection, { offline: false });
  const baseSession = sessionFor(as);
  const value: SessionContextValue = options.memberName
    ? {
        ...baseSession,
        session: {
          ...baseSession.session,
          member: {
            ...baseSession.session.member,
            displayName: options.memberName,
            handle: options.memberHandle ?? baseSession.session.member.handle,
          },
        },
      }
    : baseSession;
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale: options.locale ?? koLocale,
        children: createElement(
          MemoryRouter,
          null,
          createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value }, body))
        ),
      })
    );
  });
}
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

// 받는 사람 칸은 앱이 그린 listbox 다(#4127): 단추를 눌러 열고 항목을 눌러 고른다.
const holderOptions = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
function openHolder() {
  if (document.querySelector('[role="listbox"]')) return;
  act(() => void byId("ai-personal-issue-holder")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}
function pickHolder(value: string) {
  openHolder();
  const option = holderOptions().find((o) => o.dataset.value === value)!;
  act(() => void option.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}
async function until(id: string): Promise<HTMLElement> {
  await waitFor(() => {
    if (!byId(id)) throw new Error(id);
  });
  return byId(id) as HTMLElement;
}
const click = (id: string) => act(() => void fireEvent.click(byId(id) as HTMLElement));
async function waitUntilArmed(id: string) {
  await waitFor(() => expect(byId(id)?.dataset.armed).toBe("true"), { timeout: CONFIRM_ARM_MS * 3 });
}

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  enLocale = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.mocked(fetchRoster).mockReset().mockResolvedValue([
    person(ME, "한지후", "owner", "jihu"), person(SEOYEON, "서연", "member", "seoyeon"), person(MINA, "미나", "member", "mina"),
  ]);
  vi.mocked(listChannels).mockReset().mockResolvedValue([]);
  vi.mocked(listHostedConnections).mockReset().mockResolvedValue({ connections: [] });
  vi.mocked(fetchWorkspace).mockReset().mockResolvedValue({
    id: WS, slug: "team", name: "우리 팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "",
    subscriptionAgentsEnabled: true,
  });
  vi.mocked(fetchProviderLink).mockReset().mockResolvedValue(LINK);
  vi.mocked(fetchProviderChain).mockReset().mockRejectedValue(new ApiError(404, "nf"));
  vi.mocked(fetchProviderDefaultAi).mockReset().mockResolvedValue({ teamAgent: null, summary: null });
  vi.mocked(listPersonalKeys).mockReset().mockResolvedValue([]);
  vi.mocked(listMyPersonalKeys).mockReset().mockResolvedValue([]);
  vi.mocked(issuePersonalKey).mockReset();
  vi.mocked(revokePersonalKey).mockReset();
  vi.mocked(createPersonalKeyAgent).mockReset();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

describe("운영자: 발급", () => {
  async function openIssue() {
    mount("operator");
    await until("ai-personal-keys-empty");
    click("ai-personal-issue");
    await until("ai-personal-issue-form");
  }
  const fill = () => {
    pickHolder(SEOYEON);
    click("ai-personal-issue-preset-anthropic");
    (byId("ai-personal-issue-key") as HTMLInputElement).value = SECRET;
  };

  it("받는 사람 목록에서 활성 사람 멤버이고 회사 칩은 서버 프리셋이다", async () => {
    await openIssue();
    expect(byId("ai-personal-issue-holder")!.getAttribute("role")).toBe("combobox");
    openHolder();
    const options = holderOptions().map((o) => o.textContent);
    expect(options).toEqual(["사람 고르기", "한지후", "서연", "미나"]);
    expect(byId("ai-personal-issue-preset-openai")).not.toBeNull();
    expect(byId("ai-personal-issue-preset-anthropic")).not.toBeNull();
  });

  it("키 칸은 password이고 저장 제안·자동완성을 막는다", async () => {
    await openIssue();
    const input = byId("ai-personal-issue-key") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("new-password");
    expect(input.getAttribute("data-1p-ignore")).not.toBeNull();
  });

  it("발급을 누르는 순간 칸이 비고, 키는 요청에 한 번 실리고, DOM·캐시·변수 어디에도 남지 않는다", async () => {
    let settle: (value: PersonalKey) => void = () => undefined;
    vi.mocked(issuePersonalKey).mockImplementation(() => new Promise((resolve) => (settle = resolve)));
    await openIssue();
    fill();
    const input = byId("ai-personal-issue-key") as HTMLInputElement;
    expect(input.value).toBe(SECRET);
    click("ai-personal-issue-submit");
    await waitFor(() => expect(issuePersonalKey).toHaveBeenCalledTimes(1));

    // 요청 진행 중: 칸은 이미 비었고 화면에도 값이 없다.
    expect(input.value).toBe("");
    expect(document.body.innerHTML).not.toContain(SECRET);
    const [, sent] = vi.mocked(issuePersonalKey).mock.calls[0];
    expect(sent.apiKey).toBe(SECRET);
    expect(sent).toMatchObject({ ownerMemberId: SEOYEON, format: "anthropic", baseUrl: "https://api.anthropic.com" });

    // 뮤테이션 캐시의 변수·상태에도 없다.
    const mutations = client.getMutationCache().getAll();
    expect(mutations.length).toBeGreaterThan(0);
    for (const mutation of mutations) {
      expect(JSON.stringify(mutation.state.variables ?? null)).not.toContain(SECRET);
      expect(JSON.stringify(mutation.state)).not.toContain(SECRET);
    }

    await act(async () => settle(key({ id: "00000000-0000-7000-8000-0000000004a2" })));
    await waitFor(() => expect(byId("ai-personal-issue-dialog")).toBeNull());
    expect(document.body.innerHTML).not.toContain(SECRET);
    for (const query of client.getQueryCache().getAll()) {
      expect(JSON.stringify(query.state.data ?? null)).not.toContain(SECRET);
    }
    for (const mutation of client.getMutationCache().getAll()) {
      expect(JSON.stringify(mutation.state)).not.toContain(SECRET);
    }
  });

  it("실패하면 칸은 비어 있고 키를 되보여 주지 않으며 사람 말로 안내한다", async () => {
    vi.mocked(issuePersonalKey).mockRejectedValue(new ApiError(409, "dup", "personal_key_owner_has_active_key"));
    await openIssue();
    fill();
    click("ai-personal-issue-submit");
    const error = await until("ai-personal-issue-error");
    expect(error.textContent).toContain("먼저 그 키를 회수");
    expect(error.textContent).toContain("다시 붙여 넣어");
    expect((byId("ai-personal-issue-key") as HTMLInputElement).value).toBe("");
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(JSON.stringify(client.getMutationCache().getAll().map((m) => m.state))).not.toContain(SECRET);
  });

  it("받는 사람·키를 안 넣으면 요청하지 않는다", async () => {
    await openIssue();
    click("ai-personal-issue-submit");
    expect(issuePersonalKey).not.toHaveBeenCalled();
    expect(document.querySelector("[role='alert']")?.textContent).toContain("받는 사람");
    pickHolder(SEOYEON);
    click("ai-personal-issue-submit");
    expect(issuePersonalKey).not.toHaveBeenCalled();
    expect(document.querySelector("[role='alert']")?.textContent).toContain("API 키를 붙여 넣어 주세요");
  });

  it("사용 중인 키가 있는 사람은 받는 사람 목록에서 빠진다", async () => {
    vi.mocked(listPersonalKeys).mockResolvedValue([key()]);
    mount("operator");
    await until("ai-personal-keys-list");
    click("ai-personal-issue");
    await until("ai-personal-issue-form");
    expect(byId("ai-personal-issue-holder")!.getAttribute("role")).toBe("combobox");
    openHolder();
    const options = holderOptions().map((o) => o.textContent);
    expect(options).toEqual(["사람 고르기", "한지후", "미나"]);
  });

  it("창을 닫으면 칸 값과 함께 사라진다", async () => {
    await openIssue();
    fill();
    click("ai-personal-issue-cancel");
    await waitFor(() => expect(byId("ai-personal-issue-dialog")).toBeNull());
    expect(document.body.innerHTML).not.toContain(SECRET);
  });
});

describe("영어로 켠 운영자 구획 (#6831)", () => {
  it("「개인 API 키」 구역 · 발급 창 · 입력 안내에 한글이 0자다(목록이 빈 상태라 이름이 없다)", async () => {
    vi.mocked(listPersonalKeys).mockResolvedValue([]);
    mount("operator", ME, { locale: enLocale });
    const section = await until("ai-personal-keys");
    await waitFor(() => expect(section.textContent).toContain("No personal API keys yet"));
    expect(section.textContent).toContain("Personal API keys");
    expect(section.textContent).not.toMatch(/[가-힣]/);
    click("ai-personal-issue");
    const dialog = await until("ai-personal-issue-dialog");
    expect(dialog.textContent).toContain("Issue personal API key");
    expect(dialog.textContent).not.toMatch(/[가-힣]/);
    click("ai-personal-issue-submit");
    await waitFor(() => expect(dialog.textContent).toContain("Choose a recipient."));
    expect(dialog.textContent).not.toMatch(/[가-힣]/);
  });
});

describe("운영자: 목록과 회수", () => {
  it("받는 사람 · 회사 · 발급일 · 상태를 보이고 회수된 줄에는 회수 단추가 없다", async () => {
    vi.mocked(listPersonalKeys).mockResolvedValue([
      key(),
      key({ id: "00000000-0000-7000-8000-0000000004a9", ownerMemberId: MINA, format: "openai", status: "revoked", revokedAtMs: 1_790_100_000_000 }),
    ]);
    mount("operator");
    const list = await until("ai-personal-keys-list");
    const rows = list.querySelectorAll("[data-testid='ai-personal-key-row']");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("서연");
    expect(rows[0].textContent).toContain("Anthropic");
    expect(rows[0].textContent).toContain("사용 중");
    expect(rows[1].textContent).toContain("미나");
    expect(rows[1].textContent).toContain("회수됨");
    expect(rows[1].querySelector("[data-testid='ai-personal-key-revoke']")).toBeNull();
    expect(list.textContent).not.toMatch(/sk-|apiKey|bearer/i);
  });

  it("회수는 확인 창을 거치고, 에이전트가 멈추고 팀 키로 넘어가지 않는다고 말한다", async () => {
    vi.mocked(listPersonalKeys).mockResolvedValue([key()]);
    vi.mocked(revokePersonalKey).mockResolvedValue(key({ status: "revoked", revokedAtMs: 1 }));
    mount("operator");
    await until("ai-personal-keys-list");
    click("ai-personal-key-revoke");
    const dialog = await until("ai-personal-revoke-dialog");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.textContent).toContain("서연 님의 Anthropic 키를 회수할까요?");
    expect(dialog.textContent).toContain("팀 키로 대신 대답하지 않아요");
    expect(revokePersonalKey).not.toHaveBeenCalled();
    // 500ms 전에는 확정이 눌리지 않는다(ConfirmDialog 계약, #7487).
    click("ai-personal-revoke-confirm");
    expect(revokePersonalKey).not.toHaveBeenCalled();
    await waitUntilArmed("ai-personal-revoke-confirm");
    click("ai-personal-revoke-confirm");
    await waitFor(() => expect(revokePersonalKey).toHaveBeenCalledWith(WS, "00000000-0000-7000-8000-0000000004a1"));
    await waitFor(() => expect(byId("ai-personal-revoke-dialog")).toBeNull());
  });

  it("목록을 못 읽으면 다시 시도를 준다", async () => {
    vi.mocked(listPersonalKeys).mockRejectedValueOnce(new ApiError(500, "boom"));
    mount("operator");
    const banner = await until("ai-personal-keys-error");
    expect(banner.textContent).toContain("불러오지 못했어요");
    expect(byId("ai-personal-issue")).not.toBeNull();
  });
});

describe("권한 어긋남(403)과 응답 없음", () => {
  it("운영자 구획의 목록이 403이면 일반 오류가 아니라 소유자·관리자 안내를 보이고 발급 단추를 숨긴다", async () => {
    vi.mocked(listPersonalKeys).mockRejectedValue(new ApiError(403, "forbidden"));
    mount("operator");
    const note = await until("ai-personal-keys-forbidden");
    expect(note.textContent).toContain("소유자와 관리자만");
    expect(byId("ai-personal-keys-error")).toBeNull();
    expect(byId("ai-personal-issue")).toBeNull();
  });

  it("멤버 /mine 이 403이면 정확한 안내를 보인다", async () => {
    vi.mocked(listMyPersonalKeys).mockRejectedValue(new ApiError(403, "forbidden"));
    mount("mine", SEOYEON);
    const note = await until("ai-my-personal-keys-forbidden");
    expect(note.textContent).toContain("활성 멤버");
    expect(byId("ai-my-personal-keys-error")).toBeNull();
  });

  it("발급 중 응답을 못 받으면(네트워크) 목록을 다시 읽는다. 서버가 거절한 경우에는 읽지 않는다", async () => {
    vi.mocked(issuePersonalKey).mockRejectedValue(new TypeError("network"));
    mount("operator");
    await until("ai-personal-keys-empty");
    click("ai-personal-issue");
    await until("ai-personal-issue-form");
    pickHolder(SEOYEON);
    (byId("ai-personal-issue-key") as HTMLInputElement).value = SECRET;
    const before = vi.mocked(listPersonalKeys).mock.calls.length;
    click("ai-personal-issue-submit");
    await until("ai-personal-issue-error");
    await waitFor(() => expect(vi.mocked(listPersonalKeys).mock.calls.length).toBeGreaterThan(before));
  });
});

describe("멤버: 받은 개인 키", () => {
  it("내 키만 /mine으로 읽고 운영자 목록은 부르지 않는다", async () => {
    vi.mocked(listMyPersonalKeys).mockResolvedValue([key()]);
    mount("mine", SEOYEON);
    const list = await until("ai-my-personal-keys-list");
    expect(list.textContent).toContain("Anthropic");
    expect(listPersonalKeys).not.toHaveBeenCalled();
    expect(byId("ai-personal-issue")).toBeNull();
  });

  it("빈 상태는 운영자에게 요청하라고 말한다", async () => {
    mount("mine", SEOYEON);
    const empty = await until("ai-my-personal-keys-empty");
    expect(empty.textContent).toContain("운영자에게 요청");
  });

  it("이 키로 에이전트 만들기: 이름 기본값 <이름>-<회사>, 합법 핸들, 모델은 사람이 넣는다", async () => {
    vi.mocked(listMyPersonalKeys).mockResolvedValue([key()]);
    vi.mocked(createPersonalKeyAgent).mockResolvedValue({ id: "a1", handle: "seoyeon-claude", displayName: "서연-Anthropic" });
    mount("mine", SEOYEON);
    await until("ai-my-personal-keys-list");
    click("ai-my-personal-key-create-agent");
    await until("ai-my-personal-agent-form");
    expect((byId("ai-my-personal-agent-name") as HTMLInputElement).value).toBe("서연-Anthropic");
    expect((byId("ai-my-personal-agent-handle") as HTMLInputElement).value).toBe("seoyeon-claude");
    click("ai-my-personal-agent-submit");
    expect(createPersonalKeyAgent).not.toHaveBeenCalled();
    const model = byId("ai-my-personal-agent-model") as HTMLInputElement;
    act(() => void fireEvent.change(model, { target: { value: "claude-sonnet-5" } }));
    click("ai-my-personal-agent-submit");
    await waitFor(() =>
      expect(createPersonalKeyAgent).toHaveBeenCalledWith(WS, "00000000-0000-7000-8000-0000000004a1", {
        displayName: "서연-Anthropic", handle: "seoyeon-claude", model: "claude-sonnet-5",
      })
    );
    const done = await until("ai-my-personal-keys-created");
    expect(done.textContent).toContain("@seoyeon-claude");
  });

  it("이미 내 개인 키 에이전트가 있으면 만들기 대신 그 이름을 보인다", async () => {
    vi.mocked(listMyPersonalKeys).mockResolvedValue([key()]);
    vi.mocked(fetchRoster).mockResolvedValue([
      person(SEOYEON, "서연", "member", "seoyeon"),
      { ...person("00000000-0000-7000-8000-000000000301", "서연-Anthropic", "member", "seoyeon-claude"), kind: "agent", role: undefined, ownerHumanId: SEOYEON, brain: "personal_key" },
    ]);
    mount("mine", SEOYEON);
    await until("ai-my-personal-keys-list");
    const line = await until("ai-my-personal-key-agent");
    expect(line.textContent).toContain("@seoyeon-claude");
    expect(byId("ai-my-personal-key-create-agent")).toBeNull();
  });

  it("에이전트 만들기 거절(이미 있음)은 사람 말로 보인다", async () => {
    vi.mocked(listMyPersonalKeys).mockResolvedValue([key()]);
    vi.mocked(createPersonalKeyAgent).mockRejectedValue(new ApiError(409, "x", "personal_agent_exists"));
    mount("mine", SEOYEON);
    await until("ai-my-personal-keys-list");
    click("ai-my-personal-key-create-agent");
    await until("ai-my-personal-agent-form");
    act(() => void fireEvent.change(byId("ai-my-personal-agent-model") as HTMLInputElement, { target: { value: "m" } }));
    click("ai-my-personal-agent-submit");
    const error = await until("ai-my-personal-agent-error");
    expect(error.textContent).toContain("이미 개인 키 에이전트가 있어요");
  });

  it("내 키는 내가 회수한다", async () => {
    vi.mocked(listMyPersonalKeys).mockResolvedValue([key()]);
    vi.mocked(revokePersonalKey).mockResolvedValue(key({ status: "revoked", revokedAtMs: 1 }));
    mount("mine", SEOYEON);
    await until("ai-my-personal-keys-list");
    click("ai-my-personal-key-revoke");
    await until("ai-personal-revoke-dialog");
    await waitUntilArmed("ai-personal-revoke-confirm");
    click("ai-personal-revoke-confirm");
    await waitFor(() => expect(revokePersonalKey).toHaveBeenCalledTimes(1));
  });

  it("영어 화면의 「받은 개인 키」 구역과 대화 상자에 한글이 0자다 (#6519)", async () => {
    const assertNoHangul = () => {
      expect(document.body.textContent).not.toMatch(/[가-힣]/);
      for (const node of document.querySelectorAll("[aria-label], [placeholder], [title]")) {
        for (const attr of ["aria-label", "placeholder", "title"]) {
          const val = node.getAttribute(attr);
          if (val) expect(val, `${attr}=${val}`).not.toMatch(/[가-힣]/);
        }
      }
    };

    vi.mocked(listMyPersonalKeys).mockResolvedValue([
      key({ label: "Research" }),
      key({
        id: "00000000-0000-7000-8000-0000000004a9",
        format: "openai",
        status: "revoked",
        revokedAtMs: 1_790_100_000_000,
      }),
    ]);
    mount("mine", SEOYEON, { locale: enLocale, memberName: "Alex", memberHandle: "alex" });
    const list = await until("ai-my-personal-keys-list");
    expect(byId("ai-my-personal-keys")?.textContent).toContain("Personal keys received");
    // 시안 10 H8: 공용 카드 면 · 「나만」 칩(에이전트 뜻) · 키 만들기는 보조 단추(화면의 주 단추는 로그인 하나).
    expect(byId("ai-my-personal-keys")?.hasAttribute("data-ui-card")).toBe(true);
    expect(byId("ai-my-personal-keys-scope")?.getAttribute("data-status-chip")).toBe("agent");
    expect(byId("ai-my-personal-key-create-agent")?.className).not.toContain("bg-primary");
    expect(list.getAttribute("aria-label")).toBe("Personal keys received");
    expect(list.textContent).toContain("Active");
    expect(list.textContent).toContain("Revoked");
    expect(list.textContent).toContain("Create agent with this key");
    assertNoHangul();

    // 에이전트 만들기 대화 상자 · 유효성 오류
    click("ai-my-personal-key-create-agent");
    await until("ai-my-personal-agent-form");
    click("ai-my-personal-agent-submit");
    assertNoHangul();
    click("ai-my-personal-agent-cancel");
    await waitFor(() => expect(byId("ai-my-personal-agent-dialog")).toBeNull());

    // 회수 확인 창
    click("ai-my-personal-key-revoke");
    const dialog = await until("ai-personal-revoke-dialog");
    expect(dialog.textContent).toContain("Revoke Alex's Anthropic key?");
    assertNoHangul();
  });
});

describe("D6 공용 창 부품 · 대상·상태·안내 구분 · 위험 입구 빨강 채움 0 (#7491)", () => {
  it("내 키 에이전트 만들기 창: agent 타일 · 대상/상태 사실 타일 · 고정 선 0 · 위험 입구 빨강 채움 0", async () => {
    vi.mocked(listMyPersonalKeys).mockResolvedValue([key({ label: "아주긴메모값겹침방지확인용라벨문자열" })]);
    mount("mine", SEOYEON, { memberName: "아주긴사용자이름겹침방지확인용문자열", memberHandle: "seoyeon" });
    await until("ai-my-personal-keys-list");

    const revokeEntry = byId("ai-my-personal-key-revoke")!;
    expect(revokeEntry.className).not.toContain("bg-danger-fill");

    click("ai-my-personal-key-create-agent");
    const dialog = await until("ai-my-personal-agent-dialog");
    const header = dialog.querySelector("[data-dialog-header]")!;
    const body = dialog.querySelector("[data-dialog-body]")!;
    const footer = dialog.querySelector("[data-dialog-footer]")!;
    const tile = dialog.querySelector('[data-dialog-header-tile="agent"]');
    const facts = byId("ai-my-personal-agent-facts")!;

    expect(tile).not.toBeNull();
    expect(tile?.className).toContain("bg-agent-soft");
    expect(tile?.className).toContain("text-agent");
    expect(dialog.querySelector("[data-dialog-close]")).toBeNull();
    expect(header.className).not.toMatch(/\bborder-b\b/);
    expect(footer.className).not.toMatch(/\bborder-t\b/);
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(facts.tagName).toBe("DL");
    expect(facts.hasAttribute("data-dialog-facts")).toBe(true);
    expect(facts.textContent).toContain("아주긴사용자이름겹침방지확인용문자열");
    expect(facts.textContent).toContain("Anthropic");
    expect(facts.textContent).toContain("사용 중");
    expect(facts.textContent).toContain("아주긴메모값겹침방지확인용라벨문자열");
    expect(facts.textContent).not.toMatch(/sk-|apiKey|bearer/i);
    expect(byId("ai-my-personal-agent-cancel")!.className).toContain("bg-control");
    expect(dialog.querySelector(".bg-danger-fill")).toBeNull();
  });

  it("내 키 에이전트 만들기 창이 열린 동안 목록이 회수되거나 행이 사라져도 입력을 유지한 채 최신 상태를 반영한다", async () => {
    const selectedId = "00000000-0000-7000-8000-0000000004a1";
    const otherId = "00000000-0000-7000-8000-0000000004ff";
    vi.mocked(listMyPersonalKeys).mockResolvedValue([key({ id: selectedId, status: "active", label: "초기 메모" })]);
    mount("mine", SEOYEON);
    await until("ai-my-personal-keys-list");

    click("ai-my-personal-key-create-agent");
    await until("ai-my-personal-agent-form");

    const statusChip = byId("ai-my-personal-agent-key-status")!;
    expect(statusChip.textContent).toBe("사용 중");
    expect(statusChip.getAttribute("data-tone")).toBe("ok");

    const nameInput = byId("ai-my-personal-agent-name") as HTMLInputElement;
    const handleInput = byId("ai-my-personal-agent-handle") as HTMLInputElement;
    const modelInput = byId("ai-my-personal-agent-model") as HTMLInputElement;
    act(() => {
      fireEvent.change(nameInput, { target: { value: "서연의 전용 도우미" } });
      fireEvent.change(handleInput, { target: { value: "seoyeon-helper" } });
      fireEvent.change(modelInput, { target: { value: "claude-sonnet-5" } });
    });

    // 창이 열린 동안 운영자가 해당 키를 회수하고 내 목록이 갱신되면 최신 상태('회수됨')를 따르고 입력은 유지된다.
    vi.mocked(listMyPersonalKeys).mockResolvedValue([
      key({ id: selectedId, status: "revoked", revokedAtMs: 1_790_100_000_000, label: "회수된 메모" }),
    ]);
    await act(async () => {
      await client.invalidateQueries({ queryKey: personalKeysQueryPrefix(WS) });
    });

    await waitFor(() => {
      expect(byId("ai-my-personal-agent-key-status")?.textContent).toBe("회수됨");
      expect(byId("ai-my-personal-agent-key-status")?.getAttribute("data-tone")).toBe("mute");
    });
    expect(byId("ai-my-personal-agent-facts")?.textContent).not.toContain("사용 중");
    expect(byId("ai-my-personal-agent-facts")?.textContent).toContain("회수된 메모");
    expect((byId("ai-my-personal-agent-name") as HTMLInputElement).value).toBe("서연의 전용 도우미");
    expect((byId("ai-my-personal-agent-handle") as HTMLInputElement).value).toBe("seoyeon-helper");
    expect((byId("ai-my-personal-agent-model") as HTMLInputElement).value).toBe("claude-sonnet-5");

    // 선택한 ID의 행이 최신 목록에서 사라져도(다른 활성 키가 있더라도) 활성('사용 중')이라고 단정하지 않고 입력은 유지한다.
    vi.mocked(listMyPersonalKeys).mockResolvedValue([key({ id: otherId, status: "active", label: "다른 활성 키" })]);
    await act(async () => {
      await client.invalidateQueries({ queryKey: personalKeysQueryPrefix(WS) });
    });

    await waitFor(() => {
      expect(byId("ai-my-personal-agent-key-status")).toBeNull();
    });
    const factsText = byId("ai-my-personal-agent-facts")?.textContent ?? "";
    expect(factsText).not.toContain("사용 중");
    expect(factsText).not.toContain("회수됨");
    expect((byId("ai-my-personal-agent-name") as HTMLInputElement).value).toBe("서연의 전용 도우미");
    expect((byId("ai-my-personal-agent-handle") as HTMLInputElement).value).toBe("seoyeon-helper");
    expect((byId("ai-my-personal-agent-model") as HTMLInputElement).value).toBe("claude-sonnet-5");
  });

  it("운영자 발급 창: 대상·상태·안내 구분, 고정 선 0, 회색 안내 상자 0, 위험 입구 빨강 채움 0, 키 원문 미노출", async () => {
    vi.mocked(listPersonalKeys).mockResolvedValue([key()]);
    mount("operator");
    await until("ai-personal-keys-list");

    const revokeEntry = byId("ai-personal-key-revoke")!;
    expect(revokeEntry.className).not.toContain("bg-danger-fill");

    click("ai-personal-issue");
    const dialog = await until("ai-personal-issue-dialog");
    const header = dialog.querySelector("[data-dialog-header]")!;
    const body = dialog.querySelector("[data-dialog-body]")!;
    const footer = dialog.querySelector("[data-dialog-footer]")!;
    const guidance = byId("ai-personal-issue-guidance")!;

    expect(dialog.querySelector('[data-dialog-header-tile="muted"]')).not.toBeNull();
    expect(dialog.querySelector("[data-dialog-close]")).toBeNull();
    expect(header.className).not.toMatch(/\bborder-b\b/);
    expect(footer.className).not.toMatch(/\bborder-t\b/);
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(guidance.querySelector("[data-dialog-note]")).not.toBeNull();
    expect(guidance.className).not.toContain("bg-surface-muted");
    expect(byId("ai-personal-issue-cancel")!.className).toContain("bg-control");
    expect(dialog.querySelector(".bg-danger-fill")).toBeNull();

    // 키 입력 뒤에도 원문은 guidance/facts/제목 어디에도 노출되지 않는다.
    (byId("ai-personal-issue-key") as HTMLInputElement).value = SECRET;
    expect(header.textContent).not.toContain(SECRET);
    expect(guidance.textContent).not.toContain(SECRET);
  });
});
