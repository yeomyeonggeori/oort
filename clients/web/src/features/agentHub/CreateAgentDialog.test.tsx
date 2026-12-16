// @vitest-environment jsdom
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  createAgent,
  fetchAgentProfile,
  fetchAgentRunDetail,
  fetchAgentRunSummaries,
  fetchRoster,
  type RosterMember,
} from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { EMPTY_AGENT_DRAFT, type AgentDraft } from "./createModel";
import { CreateAgentDialog } from "./CreateAgentDialog";
import { AgentHubRoute } from "./AgentHubRoute";

// =============================================================================
// #7491 (D6): CreateAgentDialog · AgentHubRoute 작업 상세 창 공용 부품 이관 및
// 실패 후 재시도 입력 보존 · 에이전트 타일 · 긴 이름 줄바꿈 · 고정 선 0곳을 잰다.
// =============================================================================

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    createAgent: vi.fn(),
    fetchRoster: vi.fn(),
    fetchAgentProfile: vi.fn(),
    fetchAgentRunSummaries: vi.fn(),
    fetchAgentRunDetail: vi.fn(),
  };
});
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/capabilities/serverSurfaces")>()),
  isSurfaceProvided: (id: string) => id === "agentRunHistory",
}));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const A1 = "00000000-0000-7000-8000-000000000301";
const RUN_ID = "00000000-0000-7000-8000-000000000701";
const LONG_AGENT_NAME = "아주긴이름의에이전트허브작업상세테스트용이름가나다라마바사";

const session: SessionContextValue = {
  session: {
    accessToken: "a",
    refreshToken: "r",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

let ko: AppLocale;

beforeAll(async () => {
  ko = await koreanLocale();
  HTMLElement.prototype.scrollIntoView ??= vi.fn();
});

beforeEach(() => {
  vi.mocked(createAgent).mockReset();
  vi.mocked(fetchRoster).mockReset();
  vi.mocked(fetchAgentProfile).mockReset().mockResolvedValue({} as never);
  vi.mocked(fetchAgentRunSummaries).mockReset().mockResolvedValue({ runs: [] });
  vi.mocked(fetchAgentRunDetail).mockReset();
});

afterEach(() => {
  cleanup();
});

function CreateHarness({
  onCreated = () => undefined,
  onOpenChange = () => undefined,
}: {
  onCreated?: (created: unknown) => void;
  onOpenChange?: (next: boolean) => void;
}) {
  const [open, setOpen] = useState(true);
  const [draft, setDraft] = useState<AgentDraft>(EMPTY_AGENT_DRAFT);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <SessionProvider value={session}>
          <CreateAgentDialog
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              onOpenChange(next);
            }}
            draft={draft}
            setDraft={setDraft}
            onCreated={onCreated}
          />
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
}

describe("CreateAgentDialog (#7491 D6)", () => {
  it("공용 창 부품(agent 타일 · X 0 · 고정 선 0 · 동적 감지점 2 · 안내 줄)을 쓴다", () => {
    render(<CreateHarness />);
    const dialog = screen.getByTestId("create-agent-dialog");
    const header = dialog.querySelector("[data-dialog-header]")!;
    const body = dialog.querySelector("[data-dialog-body]")!;
    const footer = dialog.querySelector("[data-dialog-footer]")!;
    const tile = dialog.querySelector('[data-dialog-header-tile="agent"]');
    const note = screen.getByTestId("create-agent-credential-note");

    expect(tile).not.toBeNull();
    expect(tile?.className).toContain("bg-agent-soft");
    expect(tile?.className).toContain("text-agent");
    expect(dialog.querySelector("[data-dialog-close]")).toBeNull();
    expect(header.className).not.toMatch(/\bborder-b\b/);
    expect(footer.className).not.toMatch(/\bborder-t\b/);
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(note.hasAttribute("data-dialog-note")).toBe(true);
    expect(note.className).not.toContain("bg-surface-muted");
    expect(screen.getByTestId("create-agent-cancel").className).toContain("bg-surface-muted");
  });

  it("실패 뒤 재시도해도 기존 다섯 입력값이 하나도 사라지지 않는다", async () => {
    vi.mocked(createAgent)
      .mockRejectedValueOnce(new ApiError(500, "temporary failure", "internal"))
      .mockResolvedValueOnce({
        id: A1,
        handle: "research-bot",
        displayName: "리서치 봇",
      });
    const onCreated = vi.fn();
    render(<CreateHarness onCreated={onCreated} />);

    fireEvent.change(screen.getByTestId("create-agent-display-name"), {
      target: { value: "리서치 봇" },
    });
    fireEvent.change(screen.getByTestId("create-agent-handle"), {
      target: { value: "research-bot" },
    });
    fireEvent.change(screen.getByTestId("create-agent-model"), {
      target: { value: "claude-sonnet-5" },
    });
    fireEvent.change(screen.getByTestId("create-agent-base-url"), {
      target: { value: "https://gateway.example.com/v1" },
    });
    fireEvent.change(screen.getByTestId("create-agent-instructions"), {
      target: { value: "근거를 먼저 적어요." },
    });

    fireEvent.click(screen.getByTestId("create-agent-submit"));
    await screen.findByTestId("create-agent-error");

    expect((screen.getByTestId("create-agent-display-name") as HTMLInputElement).value).toBe("리서치 봇");
    expect((screen.getByTestId("create-agent-handle") as HTMLInputElement).value).toBe("research-bot");
    expect((screen.getByTestId("create-agent-model") as HTMLInputElement).value).toBe("claude-sonnet-5");
    expect((screen.getByTestId("create-agent-base-url") as HTMLInputElement).value).toBe(
      "https://gateway.example.com/v1"
    );
    expect((screen.getByTestId("create-agent-instructions") as HTMLTextAreaElement).value).toBe(
      "근거를 먼저 적어요."
    );

    fireEvent.click(screen.getByTestId("create-agent-submit"));
    await waitFor(() => expect(createAgent).toHaveBeenCalledTimes(2));
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(createAgent).toHaveBeenLastCalledWith(WS, {
      displayName: "리서치 봇",
      handle: "research-bot",
      model: "claude-sonnet-5",
      baseUrl: "https://gateway.example.com/v1",
      profile: { instructions: "근거를 먼저 적어요." },
    });
  });
});

describe("AgentHubRoute 작업 상세 창 (#7491 D6)", () => {
  it("보기 창 규격(agent 타일 · 긴 이름 칩 줄바꿈 · 닫기 X 1 · DialogFacts · 고정 선 0)을 지킨다", async () => {
    const roster: RosterMember[] = [
      {
        id: ME,
        workspaceId: WS,
        kind: "human",
        status: "active",
        displayName: "한지후",
        handle: "jihu",
        role: "owner",
        channelCount: 0,
        channelIds: [],
        capabilities: [],
        createdAtMs: 0,
        updatedAtMs: 0,
        paused: false,
      },
      {
        id: A1,
        workspaceId: WS,
        kind: "agent",
        status: "active",
        displayName: LONG_AGENT_NAME,
        handle: "long-agent",
        channelCount: 1,
        channelIds: [],
        capabilities: [],
        createdAtMs: 0,
        updatedAtMs: 0,
        paused: false,
      },
    ];
    vi.mocked(fetchRoster).mockResolvedValue(roster);
    vi.mocked(fetchAgentRunSummaries).mockResolvedValue({
      runs: [
        {
          id: RUN_ID,
          channelId: "00000000-0000-7000-8000-000000000201",
          triggerSummary: "주간 보고 정리",
          status: "succeeded",
          createdAtMs: 1_800_000_000_000,
          updatedAtMs: 1_800_000_000_000,
        },
      ],
    });
    vi.mocked(fetchAgentRunDetail).mockResolvedValue({
      id: RUN_ID,
      channelId: "00000000-0000-7000-8000-000000000201",
      agentMemberId: A1,
      status: "succeeded",
      stepCount: 3,
      maxSteps: 10,
      createdAtMs: 1_800_000_000_000,
      startedAtMs: 1_800_000_001_000,
      finishedAtMs: 1_800_000_010_000,
      updatedAtMs: 1_800_000_010_000,
      input: { title: "주간 보고 정리", brief: "요약과 링크를 정리했어요." },
      output: null,
    } as never);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <LocaleProvider locale={ko}>
        <MemoryRouter initialEntries={[`/agents?agent=${A1}`]}>
          <QueryClientProvider client={client}>
            <SessionProvider value={session}>
              <AgentHubRoute />
            </SessionProvider>
          </QueryClientProvider>
        </MemoryRouter>
      </LocaleProvider>
    );

    const historyTab = await screen.findByTestId("agent-hub-tab-history");
    fireEvent.click(historyTab);
    const row = await screen.findByTestId("agent-history-row");
    fireEvent.click(row);

    const dialog = await screen.findByTestId("agent-run-detail-dialog");
    const facts = await screen.findByTestId("agent-run-detail-facts");
    const header = dialog.querySelector("[data-dialog-header]")!;
    const body = dialog.querySelector("[data-dialog-body]")!;
    const footer = dialog.querySelector("[data-dialog-footer]")!;
    const tile = dialog.querySelector('[data-dialog-header-tile="agent"]');
    const closeBtn = dialog.querySelector("[data-dialog-close]");
    const agentChip = screen.getByTestId("agent-run-detail-agent");

    expect(tile).not.toBeNull();
    expect(tile?.className).toContain("bg-agent-soft");
    expect(tile?.className).toContain("text-agent");
    expect(closeBtn).not.toBeNull();
    expect(agentChip.textContent).toBe(LONG_AGENT_NAME);
    expect(agentChip.className).toContain("[overflow-wrap:anywhere]");
    expect(facts.tagName).toBe("DL");
    expect(facts.hasAttribute("data-dialog-facts")).toBe(true);
    expect(header.className).not.toMatch(/\bborder-b\b/);
    expect(footer.className).not.toMatch(/\bborder-t\b/);
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(footer.textContent).toContain("채널 열기");
    expect(footer.textContent).not.toContain("상세 닫기");
  });
});
