// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentRunProgress, type RosterMember } from "@momo/core/lib/api";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { activeAgentRunsQueryKey } from "./useChannelMemberNow";
import { ChannelMemberPanel } from "./ChannelMemberPanel";
import { ChannelMemberDialog } from "./LazyChannelDialogs";

// 창은 처음 열 때 받는다(#8029). 이 시험은 받은 뒤의 창을 본다.
beforeAll(() => ChannelMemberDialog.preload());

// #5800 AC2 · AC3: 채널 멤버 패널이 공용 목록 줄(ListGroup surface="sheet" · StaticListRow ·
// ListRowSkeleton)을 쓰고, 영어로 둔 화면에서 국면·생존·접속 낱말까지 한글이 남지 않는다.

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";
const AWAY_USER = "00000000-0000-7000-8000-000000000102";
const OFFLINE_USER = "00000000-0000-7000-8000-000000000103";
const WORKING_AGENT = "00000000-0000-7000-8000-000000000104";
const IDLE_AGENT = "00000000-0000-7000-8000-000000000105";
const SUSPENDED_USER = "00000000-0000-7000-8000-000000000106";

const api = vi.hoisted(() => ({
  fetchAllActiveAgentRuns: vi.fn(),
  fetchAgentLiveness: vi.fn(),
  fetchRoster: vi.fn(),
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchAllActiveAgentRuns: (...args: unknown[]) => api.fetchAllActiveAgentRuns(...args),
  fetchAgentLiveness: (...args: unknown[]) => api.fetchAgentLiveness(...args),
  fetchRoster: (...args: unknown[]) => api.fetchRoster(...args),
}));

function makeMember(
  id: string,
  kind: "human" | "agent",
  displayName: string,
  handle: string,
  extra: Partial<RosterMember> = {}
): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind,
    status: "active",
    displayName,
    handle,
    role: kind === "human" ? "member" : undefined,
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...extra,
  };
}

const MEMBERS: RosterMember[] = [
  makeMember(ME, "human", "Alex Park", "alex", { role: "owner", online: true }),
  makeMember(AWAY_USER, "human", "Mina Cho", "mina", { online: true, presenceStatus: "away" }),
  makeMember(OFFLINE_USER, "human", "Sam Lee", "sam", { online: false }),
  makeMember(WORKING_AGENT, "agent", "Atlas", "atlas"),
  makeMember(IDLE_AGENT, "agent", "Hermes", "hermes"),
  makeMember(SUSPENDED_USER, "human", "Pat Kim", "pat", { status: "suspended" }),
];

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let en: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  api.fetchRoster.mockResolvedValue(MEMBERS);
  client.setQueryData(rosterQueryKey(WS), MEMBERS);
  const runs: AgentRunProgress[] = [
    {
      id: "run-1",
      channelId: CH,
      agentMemberId: WORKING_AGENT,
      status: "running",
      phase: "running",
      leaseState: "live",
      stepCount: 1,
      ahead: [],
      latestStage: "Reading design notes",
      createdAtMs: Date.now() - 4 * 60_000,
      startedAtMs: Date.now() - 4 * 60_000,
      updatedAtMs: Date.now(),
    },
  ];
  api.fetchAllActiveAgentRuns.mockResolvedValue({ runs, truncated: false, pages: 1 });
  api.fetchAgentLiveness.mockResolvedValue({
    agentMemberId: IDLE_AGENT,
    state: "alive_idle",
    lastSignalAtMs: Date.now() - 2 * 60_000,
  });
  client.setQueryData(activeAgentRunsQueryKey(WS), { runs });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** 따로 불러오는 값(에이전트 생존 낱말 · 명부 권한 뒤 서는 ⋯ 단추)이 화면에 설 때까지 기다린다.
 * 느린 기계에서는 마이크로태스크 몇 번으로 모자라서, 조건이 설 때까지 짧게 돌며 본다(상한 3초).
 * 조건이 끝내 서지 않으면 그대로 돌아가 단정이 진다. */
async function settleUntil(done: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function mountAndOpen(status: "ready" | "loading" = "ready", members = MEMBERS) {
  const session: SessionContextValue = {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "Alex Park", handle: "alex" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(LocaleProvider, {
          locale: en,
          children: createElement(
            SessionProvider,
            { value: session },
            createElement(ChannelMemberPanel, {
              channelId: CH,
              channelName: "design-lab",
              members,
              status,
              offline: false,
              onRetry: () => undefined,
              onAddMember: () => undefined,
            })
          ),
        })
      )
    );
  });
  await settle();
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-testid="channel-member-count"]')!.click();
  });
  await settle();
}

describe("데려온 비서의 주인 (#8092)", () => {
  it("쉬는 비서는 핸들 뒤에 주인의 이름을 적고 낭독도 말한다. 코메토에는 없다", async () => {
    const brought = { displayName: "Muse", executionPlace: "external_connection" as const };
    const roster = [
      ...MEMBERS.filter((member) => member.kind === "human"),
      { ...makeMember(IDLE_AGENT, "agent", "Muse", "alex-muse", { ownerHumanId: ME }), ...brought },
      { ...makeMember("muse-2", "agent", "Muse", "mina-muse", { ownerHumanId: AWAY_USER }), ...brought },
      makeMember("cometto", "agent", "Cometto", "cometto", { ownerHumanId: ME, defaultIdentity: true }),
    ];
    await mountAndOpen("ready", roster);
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-testid="channel-member-item"][data-member-id="${id}"]`)!;
    const handle = (id: string) => row(id).querySelector('[data-testid="channel-member-handle"]')?.textContent;
    expect([handle(IDLE_AGENT), handle("muse-2"), handle("cometto")]).toEqual(["@alex-muse · Alex Park", "@mina-muse · Mina Cho", "@cometto"]);
    expect(row("muse-2").textContent).toContain("Agent, Mina Cho");
    expect(row("cometto").textContent).not.toContain("Alex Park");
  });
});

describe("ChannelMemberPanel (#5800): 공용 목록 줄(StaticListRow) · 영어 화면", () => {
  it("묶음마다 시트 그릇 ListGroup 과 정적 변형 StaticListRow 를 쓰고, 영어 화면에 한글이 남지 않는다", async () => {
    await mountAndOpen("ready");

    const panel = document.querySelector<HTMLElement>('[data-testid="channel-member-panel"]')!;
    expect(panel).not.toBeNull();
    const sections = [...panel.querySelectorAll<HTMLElement>('[data-testid="channel-member-section"]')];
    expect(sections.length).toBeGreaterThanOrEqual(4);
    for (const sec of sections) {
      expect(sec.querySelector('[data-list-surface="sheet"]')).not.toBeNull();
      // #6486 AC1: 묶음 머리글 수가 다른 세 자리처럼 보통 굵기·숫자 글꼴의 별도 칸으로 선다.
      const heading = sec.querySelector("h2")!;
      const labelSpan = heading.firstElementChild as HTMLElement;
      const countSpan = heading.querySelector<HTMLElement>("[data-numeric]");
      expect(countSpan).not.toBeNull();
      expect(countSpan!.className).toContain("font-normal");
      expect(labelSpan.textContent).not.toMatch(/\d/);
      const itemCount = sec.querySelectorAll('[data-testid="channel-member-item"]').length;
      expect(countSpan!.textContent).toBe(String(itemCount));
    }

    const items = [...panel.querySelectorAll<HTMLElement>('[data-testid="channel-member-item"]')];
    expect(items).toHaveLength(MEMBERS.length);
    for (const item of items) {
      expect(item.getAttribute("data-list-row-variant")).toBe("static");
      expect(item.firstElementChild?.tagName).toBe("DIV");
    }

    // #6486 AC2: 사람 줄의 첫 층은 이름·짧은 표식(You), 둘째 층은 @핸들(상태가 없어도 비지 않는다).
    const meRow = panel.querySelector<HTMLElement>(`[data-testid="channel-member-item"][data-member-id="${ME}"]`)!;
    expect(meRow.querySelector('[data-testid="channel-member-self"]')?.textContent).toBe("You");
    expect(meRow.querySelector('[data-testid="channel-member-now"]')?.getAttribute("data-now")).toBe("none");
    expect(meRow.querySelector('[data-testid="channel-member-now"]')?.textContent).toBe("@alex");
    const offlineRow = panel.querySelector<HTMLElement>(
      `[data-testid="channel-member-item"][data-member-id="${OFFLINE_USER}"]`
    )!;
    const offlineStack = offlineRow.firstElementChild!.children[1]!;
    expect(offlineStack.children[0]?.textContent).toBe("Sam Lee");
    expect(offlineStack.children[1]?.textContent).toBe("@sam");
    const awayRow = panel.querySelector<HTMLElement>(
      `[data-testid="channel-member-item"][data-member-id="${AWAY_USER}"]`
    )!;
    expect(awayRow.querySelector('[data-testid="channel-member-now"]')?.textContent).toBe("@mina·Away");

    // #6527 AC1: 에이전트 줄도 사람 줄과 같은 문법(첫 층 이름, 둘째 층 @핸들 · …)이고 좁은 폭에서 핸들이 숨지 않는다.
    const workingAgentRow = panel.querySelector<HTMLElement>(
      `[data-testid="channel-member-item"][data-member-id="${WORKING_AGENT}"]`
    )!;
    const workingAgentStack = workingAgentRow.firstElementChild!.children[1]!;
    expect(workingAgentStack.children[0]?.textContent).toBe("Atlas");
    expect(workingAgentRow.querySelector('[data-testid="channel-member-handle"]')?.textContent).toBe("@atlas");
    expect(workingAgentRow.querySelector('[data-testid="channel-member-now"]')?.textContent).toMatch(/^@atlas·Working/);

    const idleAgentRow = panel.querySelector<HTMLElement>(
      `[data-testid="channel-member-item"][data-member-id="${IDLE_AGENT}"]`
    )!;
    const idleAgentStack = idleAgentRow.firstElementChild!.children[1]!;
    expect(idleAgentStack.children[0]?.textContent).toBe("Hermes");
    expect(idleAgentRow.querySelector('[data-testid="channel-member-handle"]')?.textContent).toBe("@hermes");

    for (const item of items) {
      const handleEl = item.querySelector<HTMLElement>('[data-testid="channel-member-handle"]');
      expect(handleEl).not.toBeNull();
      expect(handleEl!.className).not.toContain("hidden");
    }

    // 영어 화면에 국면·생존·접속 낱말을 포함해 한글이 0건
    expect(panel.textContent ?? "").not.toMatch(/[가-힣]/);
    expect(panel.textContent).toContain("Working");
    await settleUntil(() => (panel.textContent ?? "").includes("Alive · Idle"));
    expect(idleAgentRow.querySelector('[data-testid="channel-member-now"]')?.textContent).toBe("@hermes·Alive · Idle");
    expect(panel.textContent).toContain("Alive · Idle");
    expect(panel.textContent).toContain("Away");
    for (const sr of panel.querySelectorAll(".sr-only")) {
      expect(sr.textContent ?? "").not.toMatch(/[가-힣]/);
    }
  });

  it("로딩 중에는 시트 그릇 안에 공용 스켈레톤 줄(ListRowSkeleton) 4줄이 서고 바쁨 상태를 알린다 (#6473)", async () => {
    await mountAndOpen("loading", []);

    const skel = document.querySelector<HTMLElement>('[data-testid="channel-member-skeleton"]')!;
    expect(skel).not.toBeNull();
    expect(skel.getAttribute("aria-busy")).toBe("true");
    expect(skel.getAttribute("aria-hidden")).toBeNull();
    expect(skel.querySelector('[aria-hidden="true"] [data-list-surface="sheet"]')).not.toBeNull();
    expect(skel.querySelectorAll('[data-testid="skeleton-row"]').length).toBe(4);
  });

  it("사람 줄의 보조기술 읽는 차례가 「요약(.sr-only) → ⋯ 단추」다 (#6473)", async () => {
    await mountAndOpen("ready");

    const panel = document.querySelector<HTMLElement>('[data-testid="channel-member-panel"]')!;
    expect(panel).not.toBeNull();
    const humanRow = panel.querySelector<HTMLElement>(
      `[data-testid="channel-member-item"][data-member-id="${AWAY_USER}"]`
    )!;
    expect(humanRow).not.toBeNull();
    await settleUntil(() => humanRow.querySelector('[data-testid="channel-member-row-menu"]') !== null);
    const sr = humanRow.querySelector<HTMLElement>(".sr-only");
    const menuBtn = humanRow.querySelector<HTMLElement>('[data-testid="channel-member-row-menu"]');
    expect(sr).not.toBeNull();
    expect(menuBtn).not.toBeNull();
    // DOM(보조기술) 순서에서 요약 문장이 ⋯ 단추보다 앞에 온다.
    expect(sr!.compareDocumentPosition(menuBtn!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(sr!.textContent).toContain("Mina Cho");
    expect(sr!.textContent ?? "").not.toMatch(/[가-힣]/);
  });
});
