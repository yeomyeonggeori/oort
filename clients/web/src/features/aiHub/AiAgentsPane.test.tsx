// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchRoster, type RosterMember } from "@momo/core/lib/api";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { AiAgentsPane } from "./AiAgentsPane";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// AIH-7 (#3428): 에이전트 표와 만들기 2종(팀·외부. 구독은 「내 도구」, ADR-0198).
// - 칸의 문장은 서버 값 → core 라벨. 개인 키는 「개인 키 · 나만」, Claude 구독 대행이 꺼진 에이전트는 회색 「문의 중」.

const envSlot = vi.hoisted(() => ({ tauri: false }));
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    get IS_TAURI() {
      return envSlot.tauri;
    },
    get SUBSCRIPTION_AGENTS_BUILD_FLAG() {
      return true;
    },
  };
});
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, fetchRoster: vi.fn() };
});
vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return { ...actual, fetchWorkspace: vi.fn() };
});
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>();
  return { ...actual, listHostedConnections: vi.fn() };
});
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";

const person = (id: string, name: string, role: RosterMember["role"]): RosterMember => ({
  id, workspaceId: WS, kind: "human", status: "active", displayName: name, handle: name, role,
  channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});
const bot = (id: string, name: string, extra: Partial<RosterMember>): RosterMember => ({
  ...person(id, name, undefined), kind: "agent", paused: false, ...extra,
});
const owned = (id: string, name: string) => ({ ownerHumanId: id, owner: { id, displayName: name } });

const ROSTER = (role: RosterMember["role"]): RosterMember[] => [
  person(ME, "한지후", role),
  person(OTHER, "서연", "member"),
  bot("a1", "김인턴", { brain: "team_key", callableBy: "everyone" }),
  bot("a2", "지후-codex", { brain: "subscription", callableBy: "owner_only", hostOnline: true, ...owned(ME, "지후") }),
  bot("a3", "서연-codex", { brain: "subscription", callableBy: "owner_only", hostOnline: false, ...owned(OTHER, "서연") }),
  bot("a4", "지후-키", { brain: "personal_key", callableBy: "owner_only", ...owned(ME, "지후") }),
  bot("a5", "지후-claude", {
    brain: "subscription", callableBy: "owner_only", hostOnline: true, brainUnavailableReason: "claude_subscription_agent_paused", ...owned(ME, "지후"),
  }),
  bot("a6", "hermes", { brain: "external", callableBy: "everyone" }),
];

const session: SessionContextValue = {
  session: {
    accessToken: "access", refreshToken: "refresh",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};

const act_ = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(path = "/ai/agents") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      englishMode
        ? createElement(
            MemoryRouter,
            { initialEntries: [path] },
            createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, createElement(AiAgentsPane)))
          )
        : createElement(LocaleProvider, {
            locale: koLocale,
            children: createElement(
              MemoryRouter,
              { initialEntries: [path] },
              createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, createElement(AiAgentsPane)))
            ),
          })
    );
  });
}
const q = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
async function until(testId: string) {
  return waitFor(() => {
    const el = q(testId);
    if (!el) throw new Error(`missing ${testId}`);
    return el;
  });
}
// 좁은 폭에서만 보이는 칸 이름(aria-hidden)은 칸의 값이 아니다.
const cell = (kind: string, handle: string) => {
  const td = q(`ai-agent-${kind}-${handle}`)?.cloneNode(true) as HTMLElement | undefined;
  // 기존 비용 부담 주체 라벨만 잰다. 새 월 사용량은 AgentUsage.test.tsx가 응답과 함께 잰다.
  td?.querySelectorAll("[data-testid=agent-month-usage]").forEach((el) => el.remove());
  td?.querySelectorAll("[data-cell-label]").forEach((el) => el.remove());
  return td?.textContent?.replace(/\s+/g, " ").trim();
};

// 표의 칸은 코어 사전 키를 화면 언어로 푼다(#6831): 한국어 단정은 한국어 언어 객체로 감싸 그린다.
let koLocale: AppLocale;
/** 공급자 없이 그리면 번들된 영어다: 영어 화면 단정에서만 켠다. */
let englishMode = false;
beforeAll(async () => {
  koLocale = await koreanLocale();
  act_.IS_REACT_ACT_ENVIRONMENT = true;
  window.HTMLElement.prototype.scrollIntoView ??= () => undefined;
});
beforeEach(() => {
  englishMode = false;
  envSlot.tauri = false;
  vi.mocked(fetchRoster).mockResolvedValue(ROSTER("owner"));
  vi.mocked(listHostedConnections).mockResolvedValue({ connections: [] } as never);
  vi.mocked(fetchWorkspace).mockResolvedValue({
    id: WS, slug: "team", name: "우리 팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "",
    subscriptionAgentsEnabled: true,
  });
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = "";
});

describe("영어로 켠 명부 (#6831)", () => {
  it("머리 · 칸 · 상태 · 만들기에 코어 AI 글의 한글이 0이다(이름은 라틴 글자)", async () => {
    englishMode = true;
    vi.mocked(fetchRoster).mockResolvedValue([
      person(ME, "Jihu", "owner"),
      person(OTHER, "Seoyeon", "member"),
      bot("a1", "intern", { brain: "team_key", callableBy: "everyone" }),
      bot("a2", "jihu-codex", { brain: "subscription", callableBy: "owner_only", hostOnline: true, ...owned(ME, "Jihu") }),
      bot("a3", "seoyeon-codex", { brain: "subscription", callableBy: "owner_only", hostOnline: false, ...owned(OTHER, "Seoyeon") }),
      bot("a4", "jihu-key", { brain: "personal_key", callableBy: "owner_only", ...owned(ME, "Jihu") }),
      bot("a5", "jihu-claude", {
        brain: "subscription", callableBy: "owner_only", hostOnline: true, brainUnavailableReason: "claude_subscription_agent_paused", ...owned(ME, "Jihu"),
      }),
      bot("a6", "hermes", { brain: "external", callableBy: "everyone" }),
    ]);
    mount();
    await until("ai-agents-table");
    const pane = q("ai-hub-pane-agents");
    const heads = [...document.querySelectorAll("thead th")].map((th) => th.textContent ?? "");
    expect(heads).toEqual(["Agent", "AI used", "Who can call", "Cost", "Status"]);
    const cells = [...document.querySelectorAll<HTMLElement>('[data-testid^="ai-agent-brain-"], [data-testid^="ai-agent-callable-"], [data-testid^="ai-agent-status-"]')].map(
      (el) => el.textContent ?? ""
    );
    expect(cells.length).toBeGreaterThanOrEqual(18);
    expect(pane?.querySelector("h2")?.textContent).toBe("Agents");
    for (const text of [...heads, ...cells, pane?.querySelector("h2")?.textContent ?? "", pane?.querySelector("p")?.textContent ?? ""]) {
      expect(text, text).not.toMatch(/[가-힣]/);
    }
  });
});

describe("표", () => {
  it("네 열 머리와 여섯 줄: 쓰는 AI · 부를 수 있는 사람 · 비용 · 상태가 core 라벨 그대로 나온다", async () => {
    mount();
    await until("ai-agents-table");
    const heads = [...document.querySelectorAll("thead th")].map((th) => th.textContent);
    expect(heads).toEqual(["에이전트", "쓰는 AI", "부를 수 있는 사람", "비용", "상태"]);
    expect(document.querySelectorAll("tbody tr")).toHaveLength(6);
    expect([cell("brain", "김인턴"), cell("callable", "김인턴"), cell("cost", "김인턴")]).toEqual(["팀 AI 키", "누구나", "팀"]);
    expect([cell("brain", "지후-codex"), cell("callable", "지후-codex"), cell("status", "지후-codex")]).toEqual(["내 구독", "나만", "내 맥 켜짐"]);
    expect([cell("brain", "hermes"), cell("cost", "hermes")]).toEqual(["외부 (직접 운영)", "외부 운영자"]);
  });

  it("개인 키는 「개인 키 · 나만」이지 구독이 아니다", async () => {
    mount();
    await until("ai-agents-table");
    expect(cell("brain", "지후-키")).toBe("개인 키");
    expect(cell("callable", "지후-키")).toBe("나만");
    expect(cell("cost", "지후-키")).toBe("개인 키");
    expect(cell("brain", "지후-키")).not.toContain("구독");
  });

  it("Claude 구독 대행이 꺼진 에이전트는 「문의 중」 + 설명이고 맥 켜짐을 말하지 않는다", async () => {
    mount();
    await until("ai-agents-table");
    const status = cell("status", "지후-claude") ?? "";
    expect(status).toContain("문의 중");
    expect(status).toContain("Anthropic 약관 확인 전까지");
    expect(status).not.toContain("맥 켜짐");
    expect(q("ai-agent-status-지후-claude")?.querySelector("[data-tone='mute']")?.textContent).toBe("문의 중");
  });

  it("남의 구독은 잠금으로 표시하고 스크린리더에도 「내가 부를 수 없어요」를 읽어 준다", async () => {
    mount();
    await until("ai-agents-table");
    expect(q("ai-agent-row-서연-codex")?.getAttribute("data-locked")).toBe("true");
    expect(cell("callable", "서연-codex")).toBe("서연 님만 · 내가 부를 수 없어요");
    expect(q("ai-agent-callable-서연-codex")?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(cell("status", "서연-codex")).toContain("맥 꺼짐");
    expect(cell("status", "서연-codex")).toContain("팀 키로 대신하지 않아요");
    expect(q("ai-agent-row-지후-codex")?.getAttribute("data-locked")).toBeNull();
  });

  it("행 머리가 th scope=row 이고 표에 이름이 있다 (보조기기)", async () => {
    mount();
    await until("ai-agents-table");
    expect(document.querySelectorAll("tbody th[scope='row']")).toHaveLength(6);
    expect(document.querySelector("caption")?.textContent).toContain("쓰는 AI");
    // 밀 것이 없으면 키보드 정차점이 아니다.
    expect(document.querySelector("[role='region']")?.hasAttribute("tabindex")).toBe(false);
  });
});

describe("표 다듬기 (디자인 검수)", () => {
  it("호박색은 내가 부를 수 없을 때만: 내 「나만」은 회색, 남의 「서연 님만」은 호박색", async () => {
    mount();
    await until("ai-agents-table");
    const tone = (handle: string) => q(`ai-agent-callable-${handle}`)?.querySelector("[data-tone]")?.getAttribute("data-tone");
    expect(tone("지후-codex")).toBe("mute");
    expect(tone("지후-키")).toBe("mute");
    expect(tone("서연-codex")).toBe("warn");
    expect(tone("김인턴")).toBe("mute");
    // 맥 꺼짐은 호박색 그대로.
    expect(q("ai-agent-status-서연-codex")?.querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("warn");
  });

  it("이름이 /agents?agent=<id> 링크라 눌러 그 에이전트를 연다", async () => {
    mount();
    await until("ai-agents-table");
    expect(q("ai-agent-link-지후-codex")?.getAttribute("href")).toBe("/agents?agent=a2");
  });

  it("가로로 넘칠 때만 스크롤 영역이 키보드 정차점이다", async () => {
    const sw = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(900);
    const cw = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
    try {
      mount();
      await until("ai-agents-table");
      expect(document.querySelector("[role='region']")?.getAttribute("tabindex")).toBe("0");
    } finally {
      sw.mockRestore();
      cw.mockRestore();
    }
  });
});

describe("네 가지 상태", () => {
  it("불러오는 중", () => {
    vi.mocked(fetchRoster).mockReturnValue(new Promise(() => undefined));
    mount();
    expect(q("ai-agents-loading")?.getAttribute("role")).toBe("status");
    expect(q("ai-agents-table")).toBeNull();
    expect(q("ai-agents-empty")).toBeNull();
  });

  it("못 읽음: 없다고 말하지 않고 다시 불러오기를 낸다", async () => {
    vi.mocked(fetchRoster).mockRejectedValue(new Error("boom"));
    mount();
    const banner = await until("ai-agents-error");
    expect(banner.textContent).toContain("에이전트를 불러오지 못했어요");
    expect(banner.textContent).toContain("다시 불러오기");
    expect(q("ai-agents-empty")).toBeNull();
  });

  it("비어 있음: 만들 수 있는 사람에게는 만들기를, 없는 사람에게는 누가 만드는지를", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([person(ME, "한지후", "owner")]);
    mount();
    expect((await until("ai-agents-empty")).textContent).toContain("만들면 채널에서 @로 부를 수 있어요");
  });

  it("비어 있음, 일반 멤버", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([person(ME, "한지후", "member")]);
    mount();
    const empty = await until("ai-agents-empty");
    expect(empty.textContent).toContain("소유자나 관리자가 만들 수 있어요");
    expect(q("ai-agents-create")).toBeNull();
  });
});

describe("에이전트 만들기 2종", () => {
  it("일반 멤버에게는 만들기 단추가 없다", async () => {
    vi.mocked(fetchRoster).mockResolvedValue(ROSTER("member"));
    mount();
    await until("ai-agents-table");
    expect(q("ai-agents-create")).toBeNull();
  });

  it("팀·외부 둘만 보이고 구독 종류는 없다", async () => {
    mount();
    await until("ai-agents-table");
    act(() => fireEvent.click(q("ai-agents-create") as HTMLElement));
    await until("create-agent-chooser");
    expect(["team", "external"].map((k) => q(`create-kind-${k}`)?.getAttribute("data-state"))).toEqual([
      "available", "available",
    ]);
    expect(q("create-kind-mySubscription")).toBeNull();
    expect(q("create-kind-team")?.textContent).toContain("팀 AI 키로 답해요");
    expect(q("create-kind-team-audience")?.textContent).toBe("소유자·관리자");
    expect(q("create-kind-external-audience")?.textContent).toBe("소유자·관리자");
  });

  it("팀 에이전트를 고르면 기존 만들기 창이 열린다", async () => {
    mount();
    await until("ai-agents-table");
    act(() => fireEvent.click(q("ai-agents-create") as HTMLElement));
    await until("create-agent-chooser");
    act(() => fireEvent.click(q("create-kind-team") as HTMLElement));
    await waitFor(() => expect(document.querySelector("form#create-agent-form")).not.toBeNull());
    expect(q("create-agent-chooser")).toBeNull();
  });

  it("개요의 「에이전트 만들기」가 ?create=1 로 오면 고르는 창이 바로 열린다", async () => {
    mount("/ai/agents?create=1");
    await until("create-agent-chooser");
  });
});
