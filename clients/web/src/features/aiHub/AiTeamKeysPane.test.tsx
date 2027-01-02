// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor as rtlWaitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, fetchRoster, listChannels, type RosterMember } from "@momo/core/lib/api";
import { listHostedConnections } from "@momo/core/features/hostedAgents/api";
import {
  deleteProviderLink,
  fetchProviderChain,
  fetchProviderLink,
  fetchWorkspace,
  putProviderLink,
  testProviderLink,
} from "@momo/core/features/settings/api";
import { fetchProviderDefaultAi, putProviderDefaultAi } from "@momo/core/features/settings/defaultAi";
import { listPersonalKeys } from "@momo/core/features/ai/personalKeys";
import { defaultAiUnsetSentence } from "@momo/core/features/ai/aiHubModel";
import type { MemoryNotice } from "@momo/core/features/memory/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { publishMyAccounts } from "@/features/settings/aiDefaultsStore";
import { chooseListbox } from "@/design/ui/listboxTestKit";
import { formatMoment } from "@/features/settings/oauthGrant";
import { AiTeamKeysPane } from "./AiTeamKeysPane";
import enAiHubCatalog from "@momo/core/i18n/catalogs/en-US/aiHub.json";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";

// =============================================================================
// 「팀 AI 키」 구획 (AIH-6, #3400). 운영자 화면, 비운영자 읽기 전용, 비어 있는 서버, 추가 폼,
// 끊기 영향 문장, 기본 AI 표의 「고르지 않으면」, 개인 API 키 예약 자리.
// =============================================================================

vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return { ...actual, IS_TAURI: true, SUBSCRIPTION_AGENTS_BUILD_FLAG: true };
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
  return {
    ...actual,
    fetchProviderLink: vi.fn(),
    fetchProviderChain: vi.fn(),
    fetchWorkspace: vi.fn(),
    deleteProviderLink: vi.fn(),
    putProviderLink: vi.fn(),
    testProviderLink: vi.fn(),
  };
});
// 키 목록의 길을 모르는 옛 서버(#8099): 이 파일은 그때의 화면을 본다. 새 화면은 `teamKeys/teamKeys.test.tsx`가 본다.
vi.mock("@momo/core/features/settings/providerKeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/providerKeys")>();
  const { ApiError: Refused } = await import("@momo/core/lib/api");
  return { ...actual, fetchProviderKeys: () => Promise.reject(new Refused(404, "not found")) };
});
vi.mock("@momo/core/features/settings/defaultAi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/defaultAi")>();
  return { ...actual, fetchProviderDefaultAi: vi.fn(), putProviderDefaultAi: vi.fn() };
});
// 「사용 한도」 칸(#5026): 기본은 한도 읽기를 모르는 서버처럼 답해 칸이 서지 않게 한다(실제 네트워크로 가면 읽기 실패
// 안내(role="alert")가 이 화면의 다른 경고보다 앞에 서서 단정을 가로챈다). 칸을 보는 시험만 답을 바꾼다. `vi.fn()` 이 아니라
// 평범한 함수인 까닭: `resetAllMocks` 가 구현을 비우면 `undefined` 가 돌아와 칸이 오류로 읽는다.
const limitsReply = vi.hoisted(() => ({ value: {} as unknown }));
vi.mock("@momo/core/features/settings/teamAiLimits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/teamAiLimits")>();
  return {
    ...actual,
    fetchTeamAiLimitsBag: () =>
      limitsReply.value instanceof Error ? Promise.reject(limitsReply.value) : Promise.resolve(limitsReply.value),
  };
});

// 「요약 쉬는 중」(시안 10 H4): 기억 고지(모든 사람 멤버가 읽음)를 기억 탭 · 탭의 점과 같은 판정으로 읽는다.
const memoryApi = vi.hoisted(() => ({ notice: null as unknown }));
vi.mock("@momo/core/features/memory/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/memory/api")>()),
  getMemoryNotice: () => Promise.resolve(memoryApi.notice),
}));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/capabilities/serverSurfaces")>();
  return {
    ...actual,
    isSurfaceProvided: (id: Parameters<typeof actual.isSurfaceProvided>[0]) =>
      id === "teamMemory" ? true : actual.isSurfaceProvided(id),
  };
});

function memoryNotice(configured: boolean): MemoryNotice {
  return {
    enabled: true,
    paused: false,
    sending: configured,
    resetEpoch: 0,
    summary: configured
      ? { configured: true, provider: { name: "OpenAI", host: "api.openai.com" }, modelId: "gpt-5.4-mini" }
      : { configured: false },
    embeddings: { model: "multilingual-e5-small", location: "local", sentToProvider: false },
    sends: ["channel_message_text"],
    neverSends: ["human_direct_messages"],
  };
}

vi.mock("@momo/core/features/ai/personalKeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/ai/personalKeys")>();
  return {
    ...actual,
    listPersonalKeys: vi.fn(async () => []),
    listMyPersonalKeys: vi.fn(async () => []),
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const BOSS = "00000000-0000-7000-8000-000000000102";
const AGENT = "00000000-0000-7000-8000-000000000301";

function human(id: string, name: string, role: RosterMember["role"]): RosterMember {
  return {
    id, workspaceId: WS, kind: "human", status: "active", displayName: name, handle: name, role,
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
  };
}
const AGENT_MEMBER: RosterMember = {
  ...human(AGENT, "김인턴", "member"),
  kind: "agent",
};

const KEY_LINK = {
  schema: "momo.provider_link.v0",
  configured: true,
  source: "database",
  mode: "external-hermes",
  baseUrl: "https://api.anthropic.com/v1",
  endpointLabel: "https://api.anthropic.com/v1",
  bearerConfigured: true,
  bearerLast4: "7c1e",
  availability: "live",
  keyConfigured: true,
  updatedAtMs: 1_790_000_000_000,
  diagnostics: [] as string[],
  credentialKind: "bearer",
};
const EMPTY_LINK = {
  schema: "momo.provider_link.v0",
  configured: false,
  source: "environment",
  mode: "local-mock",
  baseUrl: "http://mock",
  endpointLabel: "mock",
  bearerConfigured: false,
  availability: "mock",
  keyConfigured: false,
  diagnostics: [] as string[],
};

function session(): SessionContextValue {
  return {
    session: {
      accessToken: "a", refreshToken: "r",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;

// 코어 AI 문구가 사전 키가 된 뒤(#6831) 그 한국어 문장을 단정하는 시험은 한국어 언어 객체로 감싸 그린다.
let koLocale: AppLocale;
let koreanMode = false;

function mount(cohosted: React.ReactNode = null): HTMLElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    const tree = createElement(
      MemoryRouter,
      null,
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          SessionProvider,
          { value: session() },
          createElement(AiTeamKeysPane, { offline: false, workspaceId: WS, memberId: ME, cohosted })
        )
      )
    );
    root?.render(koreanMode ? createElement(LocaleProvider, { locale: koLocale, children: tree }) : tree);
  });
  return host;
}
const q = (id: string) => host?.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? null;
const dq = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function until(id: string): Promise<HTMLElement> {
  await rtlWaitFor(() => {
    if (!q(id)) throw new Error(id);
  });
  return q(id) as HTMLElement;
}

/** 운영자에게만 있어야 하는 컨트롤. 하나라도 비운영자 화면에 있으면 안 된다. */
const OPERATOR_ONLY = [
  "ai-team-add",
  "ai-link-row-more",
  "ai-link-edit",
  "ai-link-check",
  "ai-link-unlink",
  "ai-team-chain-toggle",
  "ai-default-teamAgent-select",
  "ai-default-summary-select",
  "ai-team-keys-form",
];

beforeAll(async () => {
  koLocale = await koreanLocale();
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  // Radix 메뉴(⋯)가 쓰는 브라우저 API(jsdom에 없음). 메뉴는 pointerdown으로 열린다.
  window.HTMLElement.prototype.hasPointerCapture ??= () => false;
  window.HTMLElement.prototype.releasePointerCapture ??= () => undefined;
  (globalThis as { PointerEvent?: typeof MouseEvent }).PointerEvent ??= class extends MouseEvent {};
});

/** 키 줄의 ⋯ 메뉴를 연다(「키 바꾸기 · 연결 끊기」가 그 안에 있다). */
async function openKeyMenu(): Promise<void> {
  const trigger = await until("ai-link-row-more");
  trigger.focus();
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    trigger.click();
  });
  await rtlWaitFor(() => {
    if (!dq("ai-link-edit") && !dq("ai-link-unlink")) throw new Error("menu");
  });
}

beforeEach(() => {
  koreanMode = false;
  limitsReply.value = {};
  memoryApi.notice = memoryNotice(true);
  vi.mocked(fetchRoster).mockReset();
  vi.mocked(fetchRoster).mockResolvedValue([human(ME, "한지후", "member"), human(BOSS, "박운영", "owner"), AGENT_MEMBER]);
  vi.mocked(listChannels).mockReset();
  vi.mocked(listChannels).mockResolvedValue([]);
  vi.mocked(listHostedConnections).mockReset();
  vi.mocked(listHostedConnections).mockResolvedValue({ connections: [] });
  vi.mocked(fetchWorkspace).mockReset();
  vi.mocked(fetchWorkspace).mockResolvedValue({
    id: WS, slug: "team", name: "우리 팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null,
    welcomePrompt: "", subscriptionAgentsEnabled: true,
  });
  vi.mocked(fetchProviderLink).mockReset();
  vi.mocked(fetchProviderLink).mockResolvedValue(KEY_LINK);
  vi.mocked(fetchProviderChain).mockReset();
  vi.mocked(fetchProviderChain).mockRejectedValue(new ApiError(404, "not found"));
  vi.mocked(fetchProviderDefaultAi).mockReset();
  vi.mocked(fetchProviderDefaultAi).mockResolvedValue({ teamAgent: null, summary: null });
  vi.mocked(putProviderDefaultAi).mockReset();
  vi.mocked(deleteProviderLink).mockReset();
  vi.mocked(putProviderLink).mockReset();
  vi.mocked(testProviderLink).mockReset();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});


describe("영어로 켠 「모델과 키」 (#6831)", () => {
  it("카드 머리 · 키 표 · 기본 AI 표의 코어 AI 글에 한글이 0이다", async () => {
    mount();
    await until("ai-team-keys-table");
    await until("ai-default-teamAgent");
    const pane = q("ai-hub-pane-teamKeys");
    const texts: string[] = [
      document.getElementById("ai-team-keys-card-title")?.textContent ?? "",
      pane?.querySelector("p")?.textContent ?? "",
      // 표 머리 줄과 키 줄의 첫 칸(회사 · 표지 · 모델). 저장 날짜 · 연결 표지는 다른 칸의 글이라 범위 밖이다.
      ...[...(q("ai-team-keys-table")?.firstElementChild?.querySelectorAll<HTMLElement>("span") ?? [])].map((el) => el.textContent ?? ""),
      ...[...(q("ai-team-keys-table")?.querySelectorAll<HTMLElement>("li[data-testid] > div > div:first-child") ?? [])].map(
        (el) => el.textContent ?? ""
      ),
      ...[...document.querySelectorAll<HTMLElement>('[data-testid$="-uses"] > span:first-child')].map((el) => el.textContent ?? ""),
      ...[...document.querySelectorAll<HTMLElement>('[data-slot="feature"]')].map((el) => el.textContent ?? ""),
      ...[...document.querySelectorAll<HTMLElement>('section[data-testid^="ai-defaults-group-"] h3')].map((el) => el.textContent ?? ""),
      ...[...document.querySelectorAll<HTMLElement>('[data-testid^="ai-default-"][data-testid$="-unset"]')].map(
        (el) => el.textContent ?? ""
      ),
    ];
    expect(texts.filter((text) => text.trim() !== "").length).toBeGreaterThan(10);
    expect(texts).toContain("Team API key");
    for (const text of texts) expect(text, text).not.toMatch(/[가-힣]/);
  });

  function mockDatedKeyAndProbe(savedMs: number, checkedMs: number) {
    vi.mocked(fetchProviderLink).mockResolvedValue({ ...KEY_LINK, updatedAtMs: savedMs });
    vi.mocked(fetchProviderChain).mockResolvedValue({
      schema: "momo.provider_link_chain.v0",
      entries: [
        { position: 0, baseUrl: "https://api.anthropic.com/v1", enabled: true, bearerConfigured: true, bearerLast4: "7c1e", updatedAtMs: savedMs },
        { position: 1, baseUrl: "https://api.openai.com/v1", enabled: true, bearerConfigured: true, bearerLast4: "1111", updatedAtMs: savedMs },
        { position: 2, baseUrl: "https://api.openai.com/v1", enabled: false, bearerConfigured: false, updatedAtMs: savedMs },
      ],
    } as never);
    vi.mocked(testProviderLink).mockResolvedValue({
      schema: "momo.provider_link.test.v0", ok: true, source: "database", mode: "external-hermes",
      endpointLabel: "https://api.anthropic.com/v1", checkedAtMs: checkedMs, entries: [],
    } as never);
  }

  it("키 줄 · 예비 키 · 연결 확인 · 메뉴 · 폼 제목에서 이 파일이 그린 글에 한글이 0이다 (#7674)", async () => {
    const savedMs = new Date(2026, 8, 27, 10, 30).getTime();
    const checkedMs = new Date(2026, 8, 27, 11, 45).getTime();
    mockDatedKeyAndProbe(savedMs, checkedMs);
    mount();
    const row = await until("ai-link-row");
    const hops = await rtlWaitFor(() => {
      const els = [...document.querySelectorAll<HTMLElement>('[data-testid="ai-team-hop-row"]')];
      expect(els).toHaveLength(2);
      return els;
    });
    const checkBtn = q("ai-link-check") as HTMLButtonElement;
    expect(checkBtn.textContent).toBe("Check connection");
    const savedCell = row.querySelector("div > div:nth-child(2)")?.textContent ?? "";
    expect(savedCell).toContain("Saved 9/27");
    expect(hops[0].textContent).toContain("Saved 9/27");
    expect(hops[0].querySelector("div > div:nth-child(4)")?.textContent).toBe("On");
    expect(hops[1].querySelector("div > div:nth-child(4)")?.textContent).toBe("Off");

    act(() => checkBtn.click());
    await rtlWaitFor(() => expect(checkBtn.textContent).toBe("Check again"));
    const checkedText = q("ai-team-keys-checked")?.textContent ?? "";
    expect(checkedText).toBe(`Checked ${formatMoment(checkedMs, "en-US")}`);
    expect(checkedText).not.toBe(`Checked ${formatMoment(checkedMs, "ko-KR")}`);

    await openKeyMenu();
    const editText = dq("ai-link-edit")?.textContent ?? "";
    const unlinkText = dq("ai-link-unlink")?.textContent ?? "";
    expect([editText, unlinkText]).toEqual(["Change key", "Disconnect"]);
    act(() => dq("ai-link-edit")?.click());
    await until("ai-team-keys-form");
    const formTitle = document.getElementById("ai-team-keys-form-title")?.textContent ?? "";
    expect(formTitle).toBe("Change key");
    for (const text of [savedCell, checkedText, checkBtn.textContent ?? "", editText, unlinkText, formTitle]) {
      expect(text, text).not.toMatch(/[가-힣]/);
    }
  });

  it("키 줄과 키 넣기 창의 칩에 회사 표식이 서고, 받아 둔 표식이 없는 회사는 같은 칸에 열쇠가 선다 (#8030)", async () => {
    mockDatedKeyAndProbe(1, 1);
    vi.mocked(fetchProviderLink).mockResolvedValue({
      ...KEY_LINK,
      baseUrl: "https://api.anthropic.com/v1",
      presets: [
        { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", format: "openai" },
        { id: "xai", label: "xAI (Grok)", baseUrl: "https://api.x.ai/v1", format: "openai" },
      ],
    } as never);
    mount();
    const marks = (el: Element | null | undefined) => [
      ...new Set([...(el?.querySelectorAll("img[data-tool-logo]") ?? [])].map((img) => img.getAttribute("data-tool-logo"))),
    ];
    const company = (await until("ai-link-row")).querySelector('[data-testid="ai-link-row-company"]');
    const fallback = (await until("ai-team-hop-row")).querySelector('[data-testid="ai-team-hop-row-company"]');
    expect(marks(company)).toEqual(["claude"]);
    expect(marks(fallback)).toEqual([]);
    expect(fallback?.querySelector("svg")).not.toBeNull();
    // 두 줄의 표식 칸은 같은 크기라 회사 이름이 같은 자리에서 시작한다.
    expect(fallback?.firstElementChild?.className).toBe(company?.firstElementChild?.className);

    await openKeyMenu();
    act(() => dq("ai-link-edit")?.click());
    const form = await until("ai-team-keys-form");
    const chip = (id: string) => form.querySelector(`[data-testid="ai-link-preset-${id}"]`)?.closest("label");
    expect(marks(chip("xai"))).toEqual(["grok"]);
    expect(marks(chip("openai"))).toEqual([]);
    expect(chip("openai")?.querySelector("svg")).not.toBeNull();
    expect(chip("xai")?.textContent).toBe("xAI (Grok)");
  });

  it("한국어 화면의 날짜·시각 글(「9월 27일 저장」·「… 확인」)이 예전과 글자째 같다 (#7674)", async () => {
    koreanMode = true;
    const savedMs = new Date(2026, 8, 27, 10, 30).getTime();
    const checkedMs = new Date(2026, 8, 27, 11, 45).getTime();
    mockDatedKeyAndProbe(savedMs, checkedMs);
    mount();
    expect((await until("ai-link-row")).textContent).toContain("9월 27일 저장");
    expect((await until("ai-team-hop-row")).textContent).toContain("9월 27일 저장");
    act(() => (q("ai-link-check") as HTMLButtonElement).click());
    await rtlWaitFor(() => expect(q("ai-team-keys-checked")?.textContent).toBe(`${formatMoment(checkedMs)} 확인`));
  });
});

describe("운영자 화면", () => {
  it("키 표: 회사, 마스킹된 키, 쓰는 곳(기능과 에이전트), 확인 전 상태", async () => {
    koreanMode = true;
    mount();
    const row = await until("ai-link-row");
    expect(row.textContent).toContain("Anthropic");
    expect(row.textContent).toContain("Claude 모델");
    expect(row.textContent).toContain("7c1e");
    await rtlWaitFor(() => expect(q("ai-link-row-uses")?.textContent).toContain("@김인턴"));
    expect(q("ai-link-row-uses")?.textContent).toContain("말로 앱 설정 바꾸기 · 팀 에이전트의 답 · 첫 인사");
    // 확인 전에는 「연결 확인」 단추만 선다. 「아직 확인하지 않았어요」를 겹치지 않는다(#8108).
    expect(q("ai-team-keys-checked")).toBeNull();
    expect(row.querySelector(".bg-muted-soft")).toBeNull();
    for (const id of ["ai-link-check", "ai-link-row-more", "ai-team-chain-toggle"]) {
      expect(q(id), id).not.toBeNull();
    }
    // 「키 바꾸기 · 연결 끊기」는 ⋯ 메뉴 안에 있다(시안 10 H4): 줄 위에는 없고, 메뉴를 열면 있다.
    expect(q("ai-link-edit")).toBeNull();
    expect(q("ai-link-unlink")).toBeNull();
    await openKeyMenu();
    for (const id of ["ai-link-edit", "ai-link-unlink"]) expect(dq(id), id).not.toBeNull();
    // 운영자에게는 팀 줄이 잠긴 줄이 아니다(연결 확인 전이라 고르지 못할 뿐): 자물쇠가 없다.
    await until("ai-default-teamAgent");
    expect(q("ai-default-teamAgent-locked")).toBeNull();
    // 끊기 창 제목은 표와 같은 이름(회사)으로 부른다.
    act(() => dq("ai-link-unlink")?.click());
    await rtlWaitFor(() => expect(dq("ai-link-unlink-dialog")?.textContent).toContain("Anthropic 연결을 끊을까요?"));
    expect(q("ai-team-add")).toBeNull();
  });

  it("가린 상태로 되살린 옛 OAuth 링크(#7281): 키 칸은 「내부용 · 새로 만들 수 없음」이고 끝자리가 없다", async () => {
    // #7248 뒤 서버 모양: 종류만 `oauth-openai`, 계정 메타 없음(끝자리가 남아 있어도 보이지 않아야 한다).
    const refilled = {
      ...KEY_LINK,
      baseUrl: "https://chatgpt.com/backend-api/codex",
      endpointLabel: "ChatGPT",
      credentialKind: "oauth-openai",
    };
    vi.mocked(fetchProviderLink).mockResolvedValue(refilled);
    koreanMode = true;
    mount();
    const row = await until("ai-link-row");
    expect(row.textContent).toContain("내부용 · 새로 만들 수 없음");
    expect(row.textContent).toContain("읽기 전용");
    expect(row.textContent).not.toContain("7c1e");
    expect(row.textContent).not.toContain("저장된 키 없음");
    expect(q("ai-link-check")).toBeNull();
  });

  it("끊기: 누르면 이 키로 대답하는 에이전트 이름이 든 확인 창이 뜬다", async () => {
    mount();
    await until("ai-link-row");
    await rtlWaitFor(() => expect(q("ai-link-row-uses")?.textContent).toContain("@김인턴"));
    await openKeyMenu();
    act(() => dq("ai-link-unlink")?.click());
    await rtlWaitFor(() => expect(dq("ai-link-unlink-impact")?.textContent).toContain("@김인턴"));
  });

  it("비어 있는 서버: 한 줄과 「API 키 추가」, 누르면 폼이 열린다(가짜 회사 행은 없다)", async () => {
    koreanMode = true;
    vi.mocked(fetchProviderLink).mockResolvedValue(EMPTY_LINK);
    mount();
    const empty = await until("ai-link-empty");
    expect(empty.textContent).toContain("아직 팀 API 키가 없어요");
    expect(empty.textContent).toContain("예시 답변");
    expect(q("ai-link-row")).toBeNull();
    expect(host?.textContent).not.toContain("추가 안 됨");
    act(() => q("ai-team-add")?.click());
    await until("ai-team-keys-form");
    expect(q("ai-team-add")).toBeNull();
  });
});

describe("비운영자 화면(읽기 전용)", () => {
  beforeEach(() => {
    vi.mocked(fetchProviderLink).mockRejectedValue(new ApiError(403, "forbidden"));
  });

  it("편집 컨트롤이 하나도 없다: 추가·확인·바꾸기·끊기·예비 순서·팀 줄 선택", async () => {
    mount();
    await until("operator-notice");
    await until("ai-default-teamAgent");
    for (const id of OPERATOR_ONLY) expect(q(id) ?? dq(id), id).toBeNull();
    // 서버는 이 사람에게 키를 보여 주지 않는다: 있다 없다를 말하지 않는다.
    expect(host?.textContent).not.toMatch(/연결됨|추가 안 됨|아직 팀 API 키가 없어요/);
    expect(fetchProviderDefaultAi).not.toHaveBeenCalled();
    expect(fetchProviderChain).not.toHaveBeenCalled();
  });

  it("안내와 운영자에게 요청하는 길, 팀 줄은 읽기 전용이라고 말한다", async () => {
    koreanMode = true;
    mount();
    await until("operator-notice");
    expect(q("ai-team-keys-readonly")?.textContent).toBe("서버 운영자만 팀 API 키 설정을 보고 바꿀 수 있어요. 필요하면 박운영 님에게 요청해 주세요.");
    await rtlWaitFor(() => expect(q("ai-team-keys-request")?.textContent).toBe("박운영 님에게 메시지"));
    await until("ai-defaults-team-foot");
    expect(q("ai-defaults-team-foot")?.getAttribute("data-operator")).toBe("no");
    // 표 이름이 「무엇에 어느 AI를 쓰나」로 바뀌었다: 옛 이름(「기본 AI」)으로 부르지 않는다. 이 시험은 로캘을 올리지 않아 영어 사전으로 읽는다.
    expect(q("ai-defaults-team-foot")?.textContent).toBe("팀 설정은 볼 수만 있어요. 서버 운영자만 바꿀 수 있어요.");
    expect(enAiHubCatalog["aiHub.modelsKeys.readOnlyFoot"]).toBe("You can view team settings. Only the server operator can change them.");
    expect(q("ai-defaults-team-foot")?.textContent).not.toContain("기본 AI");
  });

  it("잠긴 줄은 잠겼다고 말한다: 팀 줄에 자물쇠, 잠긴 내 줄은 「내가 바꿔요」라고 하지 않는다", async () => {
    koreanMode = true;
    mount();
    await until("ai-default-teamAgent");
    await rtlWaitFor(() => expect(q("ai-default-teamAgent-locked")).not.toBeNull());
    // 팀 키를 읽을 수 없는 사람에게 앱 명령은 고를 수 없는 칸이다.
    expect(q("ai-default-appCommand")?.textContent).not.toContain("내가 바꿔요");
    expect(q("ai-default-appCommand")?.textContent).toContain("지금은 팀 API 키만 써요");
  });

  it("개인 줄은 내 것이라 그대로 고를 수 있다(팀 줄과 구별)", async () => {
    mount();
    await until("ai-default-localTerminal");
    expect(q("ai-default-localTerminal")?.getAttribute("data-audience")).toBe("me");
    expect(q("ai-default-teamAgent")?.getAttribute("data-audience")).toBe("team");
  });
});

describe("기본 AI 표: 평문 기능 이름, 누구를 위한지, 고르지 않으면", () => {
  it("줄마다 모델 문장 그대로의 「고르지 않으면」이 선다", async () => {
    koreanMode = true;
    mount();
    await until("ai-default-teamAgent-unset");
    const expectOne = (row: Parameters<typeof defaultAiUnsetSentence>[0], status: Parameters<typeof defaultAiUnsetSentence>[1]) =>
      expect(q(`ai-default-${row}-unset`)?.textContent).toBe(`고르지 않으면 ${koreanFormatMessage(defaultAiUnsetSentence(row, status))}`);
    await rtlWaitFor(() => expectOne("teamAgent", "present"));
    expectOne("summary", "present");
    expectOne("localTerminal", "present");
    expect(q("ai-default-summary-unset")?.textContent).toContain("채널 요약도 팀 에이전트와 같은 AI로 만들어요");
    // 누구를 위한 줄인지는 줄이 속한 묶음 머리가 말한다(시안 10 H4).
    const groupOf = (row: string) =>
      q(`ai-default-${row}`)?.closest<HTMLElement>('section[data-testid^="ai-defaults-group-"]') ?? null;
    expect(groupOf("teamAgent")?.querySelector("h3")?.textContent).toBe("팀 모두");
    expect(groupOf("localTerminal")?.querySelector("h3")?.textContent).toBe("나만");
  });

  it("팀 키가 모의 응답뿐인 서버에서는 문장도 모의 응답이라고 말한다", async () => {
    koreanMode = true;
    vi.mocked(fetchProviderLink).mockResolvedValue(EMPTY_LINK);
    mount();
    await until("ai-link-empty");
    await rtlWaitFor(() => expect(q("ai-default-teamAgent-unset")?.textContent).toContain("예시 답변"));
    expect(q("ai-default-summary-unset")?.textContent).toContain("요약은 만들지 않아요");
  });
});

// 「사용 한도」 칸(#5026)은 이 구획 안에 서고, 소유자·관리자(서버가 한도 읽기에 403 을 주지 않는 사람)에게만 보인다. 칸 자체의
// 동작은 `TeamAiLimitsSection.test.tsx` 가 잰다. 여기서는 구획에 **연결돼 있는가**만 잰다.
describe("사용 한도 칸의 연결", () => {
  const LIMITS_BAG = {
    team_ai_limits_status: {
      limits: { dailyTokens: null, dailySearches: null, monthlyUsd: null },
      effective: { dailyTokens: null, dailySearches: null },
      operatorCeiling: { dailyTokens: null, dailySearches: null, helperOff: false, searchOff: false },
      usage: {
        todayTokens: 0,
        todaySearches: 0,
        monthCostMicroUsd: 0,
        monthRuns: 0,
        monthUnpricedRuns: 0,
        monthEstimatedRuns: 0,
      },
      monthlyUsdAvailable: false,
      monthlyUsdUnavailableReason: "no_usage_yet",
      dayResetsAtMs: 1_790_000_000_000,
      monthResetsAtMs: 1_792_000_000_000,
    },
  };

  it("운영자에게는 기본 AI 표 다음에 선다", async () => {
    limitsReply.value = LIMITS_BAG;
    mount();
    const limits = await until("team-ai-limits");
    const defaults = await until("ai-defaults");
    expect(defaults.compareDocumentPosition(limits) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("비운영자에게는(읽기 403) 칸도 읽기 실패 안내도 없다", async () => {
    vi.mocked(fetchProviderLink).mockRejectedValue(new ApiError(403, "forbidden"));
    limitsReply.value = new ApiError(403, "forbidden");
    mount();
    await until("operator-notice");
    await until("ai-default-teamAgent");
    expect(q("team-ai-limits")).toBeNull();
    expect(q("team-ai-limits-load-error")).toBeNull();
  });
});

describe("개인 API 키 구획", () => {
  it("운영자에게는 발급 단추와 빈 목록 한 줄이 있고 준비 중이라 말하지 않는다", async () => {
    koreanMode = true;
    mount();
    const area = await until("ai-personal-keys");
    await rtlWaitFor(() => expect(q("ai-personal-keys-empty")).not.toBeNull());
    expect(area.textContent).toContain("개인 API 키");
    expect(area.textContent).not.toContain("준비 중");
    expect(q("ai-personal-issue")).not.toBeNull();
    expect(area.textContent).not.toMatch(/#\d{3,}/);
  });

  it("비운영자 화면에는 구획이 없고 목록도 부르지 않는다", async () => {
    vi.mocked(fetchProviderLink).mockRejectedValue(new ApiError(403, "forbidden"));
    vi.mocked(listPersonalKeys).mockClear();
    mount();
    await until("operator-notice");
    expect(q("ai-personal-keys")).toBeNull();
    expect(q("ai-personal-issue")).toBeNull();
    expect(listPersonalKeys).not.toHaveBeenCalled();
  });
});

// =============================================================================
// 「모델과 키」 카드 차례와 면 (시안 10 H4, #6741).
// =============================================================================

/** 라우트가 넘기는 셋째 자리의 대역(같은 서버의 Hermes 카드). 면은 공용 카드다. */
const HERMES_SLOT = createElement("div", { "data-ui-card": "", "data-testid": "ai-cohosted" }, "Hermes");

describe("모델과 키: 카드 차례 · 면 · 키 줄 단추", () => {
  it("첫 카드는 표이고, 차례는 표 → 팀 AI 키 → Hermes → 나머지다(문서 차례)", async () => {
    koreanMode = true;
    limitsReply.value = {
      team_ai_limits_status: {
        limits: { dailyTokens: null, dailySearches: null, monthlyUsd: null },
        effective: { dailyTokens: null, dailySearches: null },
        operatorCeiling: { dailyTokens: null, dailySearches: null, helperOff: false, searchOff: false },
        usage: { todayTokens: 0, todaySearches: 0, monthCostMicroUsd: 0, monthRuns: 0, monthUnpricedRuns: 0, monthEstimatedRuns: 0 },
        monthlyUsdAvailable: false,
        monthlyUsdUnavailableReason: "no_usage_yet",
        dayResetsAtMs: 1_790_000_000_000,
        monthResetsAtMs: 1_792_000_000_000,
      },
    };
    mount(HERMES_SLOT);
    await until("ai-link-row");
    await until("team-ai-limits");
    await until("ai-personal-keys");
    const pane = q("ai-team-keys")!;
    const cards = Array.from(pane.querySelectorAll<HTMLElement>("[data-ui-card]")).filter(
      (card) => card.parentElement?.closest("[data-ui-card]") === null || card.parentElement === pane
    );
    const order = cards.map((card) => card.dataset.testid ?? card.querySelector<HTMLElement>("[data-testid]")?.dataset.testid);
    expect(order[0]).toBe("ai-defaults");
    expect(order.slice(0, 3)).toEqual(["ai-defaults", "ai-hub-pane-teamKeys", "ai-cohosted"]);
    expect(order).toEqual(expect.arrayContaining(["team-ai-limits", "ai-personal-keys"]));
    expect(order.indexOf("team-ai-limits")).toBeGreaterThan(2);
    expect(order.indexOf("ai-personal-keys")).toBeGreaterThan(2);
    // 카드 제목 「팀 AI 키」는 그대로(용어집 낱말), 표의 제목은 그 카드 밖이다.
    expect(q("ai-hub-pane-teamKeys")?.querySelector("h2")?.textContent).toBe("팀 API 키");
    expect(q("ai-hub-pane-teamKeys")?.contains(q("ai-defaults"))).toBe(false);
  });

  it("가는 선으로만 가른 구획 0(탭의 구획은 모두 카드) · 점선 상자 0 · 밑줄 글 링크 0", async () => {
    mount(HERMES_SLOT);
    await until("ai-link-row");
    await until("ai-personal-keys");
    const pane = q("ai-team-keys")!;
    // 탭 바로 아래 자식은 모두 공용 카드 면이다(오프라인 띠는 이 장면에 없다).
    const children = Array.from(pane.children) as HTMLElement[];
    expect(children.length).toBeGreaterThanOrEqual(4);
    for (const child of children) expect(child.hasAttribute("data-ui-card"), child.outerHTML.slice(0, 80)).toBe(true);
    expect(pane.querySelector('[class*="border-dashed"]')).toBeNull();
    const underlined = Array.from(pane.querySelectorAll<HTMLElement>("a")).filter((a) =>
      a.className.split(/\s+/).includes("underline")
    );
    expect(underlined).toEqual([]);
    // 콘솔로 가는 링크는 조용한 단추 + 바깥 표시다.
    const consoleLink = q("ai-link-limits")!;
    expect(consoleLink.tagName).toBe("A");
    expect(consoleLink.querySelector("svg")).not.toBeNull();
  });

  it("키 줄 밖에 서는 단추는 「연결 확인」 하나 · 「API 키 추가」는 카드 머리 오른쪽", async () => {
    mount();
    const row = await until("ai-link-row");
    const exposed = Array.from(row.querySelectorAll<HTMLElement>("button")).filter(
      (button) => button.dataset.testid !== "ai-link-row-more"
    );
    expect(exposed.map((button) => button.dataset.testid)).toEqual(["ai-link-check"]);
    expect(row.querySelectorAll('[data-testid="ai-link-row-more"]')).toHaveLength(1);
    act(() => root?.unmount());
    host?.remove();
    root = null;
    vi.mocked(fetchProviderLink).mockResolvedValue(EMPTY_LINK);
    mount();
    const add = await until("ai-team-add");
    expect(add.closest("[data-card-head-trailing]")).not.toBeNull();
    expect(add.closest('[data-testid="ai-hub-pane-teamKeys"]')).not.toBeNull();
  });

  it("운영자가 아닌 멤버(403): 키 값 0 · 「팀 모두」 줄 고르개 0 · 「나만」 줄 고르개는 그대로 · Hermes 자리는 라우트가 비운다", async () => {
    vi.mocked(fetchProviderLink).mockRejectedValue(new ApiError(403, "forbidden"));
    act(() =>
      publishMyAccounts([
        { harness: "claude", label: null, auth: "logged_in" },
        { harness: "claude", label: "개인", auth: "logged_in" },
      ])
    );
    try {
      mount();
      await until("operator-notice");
      await until("ai-default-localTerminal-select");
      expect(host?.textContent).not.toContain("7c1e");
      expect(q("ai-link-row")).toBeNull();
      expect(q("ai-team-keys-table")).toBeNull();
      const team = q("ai-defaults-group-team")!;
      expect(team.querySelectorAll('[role="combobox"]')).toHaveLength(0);
      expect(team.querySelectorAll("[data-readonly-value]")).toHaveLength(3);
      const me = q("ai-defaults-group-me")!;
      expect(me.querySelector('[data-testid="ai-default-localTerminal-select"]')?.getAttribute("role")).toBe("combobox");
      expect(me.querySelector('[data-testid="ai-default-remoteWork-select"]')?.getAttribute("role")).toBe("combobox");
      expect(q("ai-cohosted")).toBeNull();
    } finally {
      act(() => publishMyAccounts(null));
    }
  });
});

describe("모델과 키: 비어 있는 요약 줄 (시안 10 H4)", () => {
  it("요약 AI가 빈 기억 고지: 요약 줄에 경고 칩 1 + 까닭 띠 1, 채워진 고지: 둘 다 0", async () => {
    memoryApi.notice = memoryNotice(false);
    mount();
    await until("ai-default-summary-resting-chip");
    expect(q("ai-defaults")?.querySelectorAll("[data-status-chip]")).toHaveLength(1);
    expect(q("ai-defaults")?.querySelectorAll('[data-testid$="-resting-band"]')).toHaveLength(1);
    expect(q("ai-default-summary")?.contains(q("ai-default-summary-resting-band"))).toBe(true);
    act(() => root?.unmount());
    host?.remove();
    root = null;

    memoryApi.notice = memoryNotice(true);
    mount();
    await until("ai-default-summary");
    await rtlWaitFor(() => expect(q("ai-default-summary-unset")).not.toBeNull());
    // 고지가 닿은 뒤에도 칩 · 띠가 서지 않는다.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(q("ai-defaults")?.querySelectorAll("[data-status-chip]")).toHaveLength(0);
    expect(q("ai-defaults")?.querySelectorAll('[data-testid$="-resting-band"]')).toHaveLength(0);
  });

  it("빈 요약 줄을 골라 저장하면 칩 · 띠가 곧바로 사라진다(저장 뒤 기억 고지를 다시 읽는다)", async () => {
    memoryApi.notice = memoryNotice(false);
    vi.mocked(testProviderLink).mockResolvedValue({
      schema: "momo.provider_link.test.v0",
      ok: true,
      source: "database",
      mode: "external-hermes",
      endpointLabel: "https://api.anthropic.com/v1",
      checkedAtMs: Date.now(),
      entries: [
        {
          position: 0,
          source: "provider_link",
          mode: "external-hermes",
          endpointLabel: "https://api.anthropic.com/v1",
          enabled: true,
          ok: true,
          disposition: "ok",
          probe: { outcome: "ok", method: "models", latencyMs: 90, probedAtMs: 1, cached: false, modelIds: ["model-a"] },
        },
      ],
    } as never);
    // 서버는 요약 줄을 저장하면 기억 고지의 `summary.configured`도 채운다.
    vi.mocked(putProviderDefaultAi).mockImplementation(async () => {
      memoryApi.notice = memoryNotice(true);
      return {
        teamAgent: null,
        summary: { linkPosition: 0, endpointLabel: "https://api.anthropic.com/v1", linkResolved: true, modelId: "model-a" },
      };
    });
    mount();
    await until("ai-default-summary-resting-chip");
    expect(q("ai-default-summary-resting-band")).not.toBeNull();
    act(() => (q("ai-link-check") as HTMLButtonElement).click());
    const select = await until("ai-default-summary-select");
    chooseListbox(select, "link:0:model-a");
    await rtlWaitFor(() => expect(putProviderDefaultAi).toHaveBeenCalledWith("summary", { linkPosition: 0, modelId: "model-a" }));
    // 창 초점 · 다시 열기 없이도 사라진다.
    await rtlWaitFor(() => expect(q("ai-default-summary-resting-chip")).toBeNull());
    expect(q("ai-defaults")?.querySelectorAll("[data-status-chip]")).toHaveLength(0);
    expect(q("ai-defaults")?.querySelectorAll('[data-testid$="-resting-band"]')).toHaveLength(0);
  });

  it("운영자가 아닌 멤버에게도 같은 사실이 선다(기억 고지는 모든 사람 멤버가 읽는다)", async () => {
    vi.mocked(fetchProviderLink).mockRejectedValue(new ApiError(403, "forbidden"));
    memoryApi.notice = memoryNotice(false);
    mount();
    await until("operator-notice");
    await until("ai-default-summary-resting-chip");
    expect(q("ai-default-summary-resting-band")).not.toBeNull();
  });
});

describe("키 한도 주기와 만료일 (#8108)", () => {
  function probeWithCredit(credit: Record<string, unknown>, checkedAtMs: number) {
    return {
      schema: "momo.provider_link.test.v0",
      ok: true,
      source: "database",
      mode: "external-hermes",
      endpointLabel: "https://api.anthropic.com/v1",
      checkedAtMs,
      entries: [
        {
          position: 0,
          source: "provider_link",
          mode: "external-hermes",
          endpointLabel: "https://api.anthropic.com/v1",
          enabled: true,
          ok: true,
          disposition: "ok",
          probe: { outcome: "ok", method: "key", latencyMs: 50, probedAtMs: checkedAtMs, cached: false, credit },
        },
      ],
    } as never;
  }

  it("한도 주기와 7일 안 만료일이 있으면 한도 줄 곁에 짧게 보이고 주의 꼴로 표시한다", async () => {
    koreanMode = true;
    const now = new Date(2026, 0, 7, 12, 0, 0).getTime();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      vi.mocked(testProviderLink).mockResolvedValue(
        probeWithCredit({ limit: 20, limitRemaining: 12, usage: 8, limitReset: "monthly", expiresAtMs: now + 3 * 86_400_000 }, now)
      );
      mount();
      await until("ai-link-row");
      act(() => (q("ai-link-check") as HTMLButtonElement).click());
      const reset = await until("ai-link-limits-reset");
      const expiry = await until("ai-link-limits-expiry");
      expect(reset.textContent).toBe("$12.00 남음 · 한도 $20.00 · 매달 다시 차요");
      expect(expiry.textContent).toBe("3일 뒤 끝나요");
      expect(expiry.querySelector('[data-tone="warn"]')).not.toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("한도 없는 키(limit: null)에는 주기를 안 보이고, 지난 만료일은 끝난 키예요로 보인다", async () => {
    koreanMode = true;
    const now = new Date(2026, 0, 7, 12, 0, 0).getTime();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      vi.mocked(testProviderLink).mockResolvedValue(
        probeWithCredit({ limit: null, limitRemaining: null, usage: 8, limitReset: "weekly", expiresAtMs: now - 86_400_000 }, now)
      );
      mount();
      await until("ai-link-row");
      act(() => (q("ai-link-check") as HTMLButtonElement).click());
      const expiry = await until("ai-link-limits-expiry");
      expect(q("ai-link-limits-reset")).toBeNull();
      expect(expiry.textContent).toBe("끝난 키예요");
      expect(expiry.querySelector('[data-tone="bad"]')).not.toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("공급사가 한도도 만료일도 주지 않으면 아무것도 추가로 세우지 않는다", async () => {
    koreanMode = true;
    const now = new Date(2026, 0, 7, 12, 0, 0).getTime();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      vi.mocked(testProviderLink).mockResolvedValue(
        probeWithCredit({ limit: null, limitRemaining: null, usage: 8 }, now)
      );
      mount();
      await until("ai-link-row");
      act(() => (q("ai-link-check") as HTMLButtonElement).click());
      await until("ai-team-keys-checked");
      expect(q("ai-link-limits")).not.toBeNull();
      expect(q("ai-link-limits-row")).toBeNull();
      expect(q("ai-link-limits-reset")).toBeNull();
      expect(q("ai-link-limits-expiry")).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });
});
