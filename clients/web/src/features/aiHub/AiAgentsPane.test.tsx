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
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AiAgentsPane } from "./AiAgentsPane";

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
let koLocale: AppLocale;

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
        : createElement(
            MemoryRouter,
            { initialEntries: [path] },
            createElement(LocaleProvider, {
              locale: koLocale,
              children: createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, createElement(AiAgentsPane))),
            })
          )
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
/** 공급자 없이 그리면 번들된 영어다: 영어 화면 단정에서만 켠다. */
let englishMode = false;
beforeAll(async () => {
  act_.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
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
    expect(document.querySelectorAll("tbody tr[data-agent-id]")).toHaveLength(6);
    expect([cell("brain", "김인턴"), cell("callable", "김인턴"), cell("cost", "김인턴")]).toEqual(["팀 API 키", "팀원 누구나", "팀"]);
    expect([cell("brain", "지후-codex"), cell("callable", "지후-codex"), cell("status", "지후-codex")]).toEqual(["내 구독", "나만", "내 맥 켜짐"]);
    expect([cell("brain", "hermes"), cell("cost", "hermes")]).toEqual(["외부 서비스(직접 운영)", "외부 서비스 운영자"]);
  });

  it("개인 키는 「개인 API 키 · 나만」이지 구독이 아니다", async () => {
    mount();
    await until("ai-agents-table");
    expect(cell("brain", "지후-키")).toBe("개인 API 키");
    expect(cell("callable", "지후-키")).toBe("나만");
    expect(cell("cost", "지후-키")).toBe("개인 API 키");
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
    expect(cell("status", "서연-codex")).toContain("팀 API 키로 대신 답하지 않아요");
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
    // 만들기 창은 화면 머리의 주 단추(`?create=1`)로 연다(시안 10 H6: 탭 안에는 주 단추가 없다).
    mount("/ai/agents?create=1");
    await until("ai-agents-table");
    await until("create-agent-chooser");
    expect(["team", "external"].map((k) => q(`create-kind-${k}`)?.getAttribute("data-state"))).toEqual([
      "available", "available",
    ]);
    expect(q("create-kind-mySubscription")).toBeNull();
    expect(q("create-kind-team")?.textContent).toContain("팀 API 키로 답하고");
    // 시안 10 H6: 고르는 카드 둘 — 아이콘 칸 · 이름 · 한 줄 설명 · › 가 한 단추 안에 있고, 누가 만드는지는 카드 밖의 권한 표시 한 줄이다.
    for (const kind of ["team", "external"]) {
      const option = q(`create-kind-${kind}`) as HTMLElement;
      expect(option.tagName).toBe("BUTTON");
      expect(option.querySelector("[data-kind-icon]")).not.toBeNull();
      expect(option.querySelectorAll("svg").length).toBeGreaterThanOrEqual(2);
    }
    expect(q("create-kind-external")?.textContent).toContain("직접 운영하는 에이전트를 초대해요");
    // 만들 수 있는 사람에게는 자물쇠가 없다(#8092).
    expect(q("create-agent-permission")).toBeNull();
    expect(q("create-agent-chooser")?.querySelectorAll("button[data-testid^='create-kind-']")).toHaveLength(2);
  });

  it("만들 수 없는 사람이 주소로 연 창은 누가 만드는지 말한다 (#8092)", async () => {
    vi.mocked(fetchRoster).mockResolvedValue(ROSTER("member"));
    mount("/ai/agents?create=1");
    await until("create-agent-chooser");
    await until("create-agent-permission");
    expect(q("create-agent-permission")?.textContent).toBe("소유자·관리자만 바꿔요");
  });

  it("팀 에이전트를 고르면 기존 만들기 창이 열린다", async () => {
    mount("/ai/agents?create=1");
    await until("ai-agents-table");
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

describe("만들기 창의 권한 분기 (시안 10 H6)", () => {
  it("음성: 멤버가 ?create=1 로 열면 두 카드 모두 눌리지 않고, 까닭 글이 그 카드 안에 있으며, 눌러도 다음 창이 열리지 않는다", async () => {
    vi.mocked(fetchRoster).mockResolvedValue(ROSTER("member"));
    mount("/ai/agents?create=1");
    await until("ai-agents-table");
    await until("create-agent-chooser");
    for (const kind of ["team", "external"]) {
      const option = q(`create-kind-${kind}`) as HTMLElement;
      expect(option.getAttribute("role") ?? option.tagName.toLowerCase()).toBe("button");
      expect(option.getAttribute("aria-disabled")).toBe("true");
      expect(option.getAttribute("data-state")).toBe("locked");
      const reason = q(`create-kind-${kind}-reason`) as HTMLElement;
      expect(reason.textContent).toBe("소유자·관리자만 만들 수 있어요.");
      expect(option.contains(reason)).toBe(true);
      expect(option.getAttribute("aria-describedby")).toBe(reason.id);
    }
    act(() => fireEvent.click(q("create-kind-team") as HTMLElement));
    act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
    expect(document.querySelector("form#create-agent-form")).toBeNull();
    expect(q("create-agent-chooser")).not.toBeNull();
  });

  it("양성: 소유자는 두 카드 모두 눌리고 까닭 글이 없다", async () => {
    mount("/ai/agents?create=1");
    await until("ai-agents-table");
    await until("create-agent-chooser");
    for (const kind of ["team", "external"]) {
      expect(q(`create-kind-${kind}`)?.hasAttribute("aria-disabled")).toBe(false);
      expect(q(`create-kind-${kind}-reason`)).toBeNull();
    }
  });
});

describe("명부 모양 (시안 10 H6)", () => {
  const PRIMARY = "bg-primary";

  it("한 카드 안의 줄 표: 줄마다 링크 하나(줄 전체)가 그 에이전트를 열고, 밑줄 글 링크와 「에이전트 열기」는 없다", async () => {
    mount();
    const table = await until("ai-agents-table");
    expect(table.closest("[data-ui-card]")).not.toBeNull();
    expect(document.querySelectorAll("thead th[scope='col']")).toHaveLength(5);
    const ids: Record<string, string> = { 김인턴: "a1", "지후-codex": "a2", "서연-codex": "a3", "지후-키": "a4", "지후-claude": "a5", hermes: "a6" };
    const rows = [...document.querySelectorAll<HTMLElement>("tbody tr[data-agent-id]")];
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      const links = row.querySelectorAll("a");
      expect(links).toHaveLength(1);
      const handle = (row.getAttribute("data-testid") ?? "").replace("ai-agent-row-", "");
      // 「에이전트 열기」가 닿던 사이드바 「에이전트」 화면의 그 에이전트다.
      expect(links[0].getAttribute("href")).toBe(`/agents?agent=${ids[handle]}`);
      // 줄 전체가 눌리는 자리: 줄이 기준 상자이고 링크의 덮개가 줄을 덮는다.
      expect(row.className).toMatch(/(^|\s)relative(\s|$)/);
      expect(links[0].className).toContain("after:absolute");
      expect(links[0].className).toContain("after:inset-0");
      expect(row.querySelector("[data-row-chevron]")).not.toBeNull();
    }
    const pane = q("ai-hub-pane-agents") as HTMLElement;
    expect(q("ai-hub-open-agent-list")).toBeNull();
    expect(pane.textContent).not.toContain("에이전트 열기");
    expect([...pane.querySelectorAll("a")].filter((a) => /(^|\s)(hover:)?underline(\s|$)/.test(a.className))).toEqual([]);
    // 묶음이 여럿이면 표 안에 묶음 이름이 서고, 하나만 고르면 고른 단추가 말한다(#8108).
    const heads = [...document.querySelectorAll("tbody th[scope='rowgroup']")];
    expect(heads.length).toBeGreaterThan(1);
    for (const head of heads) expect(head.textContent).toBe(head.closest("tbody")?.getAttribute("aria-label"));
    act(() => q("ai-agents-section-tab-team_agents")?.click());
    await waitFor(() => expect(document.querySelectorAll("tbody th[scope='rowgroup']")).toHaveLength(0));
  });

  it("뜻이 있는 상태만 공용 상태 칩이고 보통 값은 그릇 없는 글자다(#8108), 얼굴은 대화 화면의 얼굴 부품이다", async () => {
    mount();
    await until("ai-agents-table");
    const chips = [...document.querySelectorAll<HTMLElement>("[data-testid^='ai-agent-callable-'] [data-tone], [data-testid^='ai-agent-status-'] [data-tone]")];
    expect(chips.length).toBeGreaterThanOrEqual(12);
    for (const chip of chips) {
      const plain = chip.getAttribute("data-tone") === "mute";
      expect(chip.hasAttribute("data-status-chip")).toBe(!plain);
      if (plain) {
        expect(chip.className).not.toMatch(/(^|\s)bg-/);
        continue;
      }
      expect(chip.className).not.toMatch(/rounded-(full|sm)/);
      expect(chip.className).toContain("rounded-md");
    }
    // 한 사람만 부를 수 있는 에이전트에는 자물쇠, 누구나 부르는 에이전트에는 없다.
    expect(q("ai-agent-callable-지후-codex")?.querySelector("svg")).not.toBeNull();
    expect(q("ai-agent-callable-김인턴")?.querySelector("svg")).toBeNull();
    for (const row of document.querySelectorAll("tbody tr[data-agent-id]")) {
      const face = row.querySelector("[data-testid='member-avatar']");
      expect(face?.getAttribute("data-avatar-kind")).toBe("agent");
    }
  });

  it("에이전트 0명: 빈 상태 하나 · 탭 안의 주 단추 하나(소유자), 멤버는 주 단추 0", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([person(ME, "한지후", "owner")]);
    mount();
    await until("ai-agents-empty");
    const pane = q("ai-hub-pane-agents") as HTMLElement;
    expect(pane.querySelectorAll("[data-testid='ai-agents-empty']")).toHaveLength(1);
    expect(pane.querySelectorAll("[data-testid='ai-agents-empty-card']")).toHaveLength(1);
    const primaries = [...pane.querySelectorAll("button, a")].filter((el) => el.className.includes(PRIMARY));
    expect(primaries.map((el) => el.textContent)).toEqual(["에이전트 만들기"]);
    act(() => fireEvent.click(q("ai-agents-empty-create") as HTMLElement));
    await until("create-agent-chooser");
  });

  it("에이전트 0명 · 멤버: 빈 상태는 서지만 주 단추는 없다", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([person(ME, "한지후", "member")]);
    mount();
    await until("ai-agents-empty");
    const pane = q("ai-hub-pane-agents") as HTMLElement;
    expect([...pane.querySelectorAll("button, a")].filter((el) => el.className.includes(PRIMARY))).toEqual([]);
  });

  // 고치기 전에는 일시정지 상태 글자에 whitespace-nowrap과 shrink-0이 없어 좁은 폭에서 가운데가 꺾여 빨개진다.
  it("멈춘 에이전트의 상태 낱말은 줄바꿈 없이 한 줄을 지키고 줄어들지 않는다", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([
      person(ME, "사용자A", "owner"),
      bot("a-paused", "외부비서", { brain: "external", callableBy: "everyone", paused: true }),
    ]);
    mount();
    await until("ai-agents-table");
    const status = q("ai-agent-status-외부비서")?.querySelector<HTMLElement>("[data-tone='mute']");
    expect(status?.textContent).toBe("일시정지");
    const tokens = (status?.className ?? "").split(/\s+/);
    expect(tokens).toContain("whitespace-nowrap");
    expect(tokens).toContain("shrink-0");
  });
});
