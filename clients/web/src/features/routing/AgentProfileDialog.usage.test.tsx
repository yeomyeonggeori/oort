// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { EffortTable } from "@momo/core/features/routing/routingModel";
import { fetchAgentUsage, type AgentUsageResponse } from "@momo/core/features/settings/agentUsage";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentProfileDialog } from "./AgentProfileDialog";

// =============================================================================
// #4912 2차 · #7491 (D6): 프로필 대화의 「이번 달 사용량」 사실 타일(DialogFacts)과
// 모델 설정 선택(모델 · 추론 강도 · 상속 · 취소 0회 · 저장 1회)을 잰다.
// =============================================================================

vi.mock("@momo/core/features/settings/agentUsage", async importOriginal => ({
  ...await importOriginal<typeof import("@momo/core/features/settings/agentUsage")>(),
  fetchAgentUsage: vi.fn(), saveSubscriptionFee: vi.fn(),
}));
vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "w", connStatus: "connected" }) }));
const rosterState = vi.hoisted(() => ({
  displayName: "기록 도우미",
  agentModel: "hermes-agent",
}));
vi.mock("@/features/workspace/useWorkspace", async importOriginal => ({
  ...await importOriginal<typeof import("@/features/workspace/useWorkspace")>(),
  useDirectory: () => ({ directory: makeDirectory([
    {
      id: "a",
      displayName: rosterState.displayName,
      handle: "scribe",
      kind: "agent",
      callableBy: "everyone",
      agentModel: rosterState.agentModel,
    } as never,
  ]) }),
}));
const handle = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("./useAgentProfile", async importOriginal => ({
  ...await importOriginal<typeof import("./useAgentProfile")>(),
  useAgentProfile: () => handle.current,
}));
const routingCap = vi.hoisted(() => ({
  current: {
    support: "absent" as "ready" | "absent" | "checking" | "unknown",
    table: null as EffortTable | null,
    reason: "서버가 표를 보내지 않았습니다." as string | null,
    recheck: () => {},
  },
}));
vi.mock("./capability", async importOriginal => ({
  ...await importOriginal<typeof import("./capability")>(),
  useRoutingCapability: () => routingCap.current,
  useAllowedAgentModels: () => null,
  useAgentEditingCapability: () => ({ support: "ready", reason: null, recheck: () => {} }),
}));

const metrics = {
  runs: 1, reportedRuns: 1, promptTokens: 1000, completionTokens: 20, cachedTokens: 0,
  costMicroUsd: 1000000, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 0, source: "measured" as const,
};
const usage = (withRow = true): AgentUsageResponse => ({
  range: { from: "2026-10-01T00:00:00Z", to: "2026-10-30T00:00:00Z", bucket: "day" },
  agents: withRow ? [{ ...metrics, agentMemberId: "a" }] : [],
  totals: { mine: metrics, shared: metrics }, hiddenPersonalAgents: 0,
});
const base = {
  profile: null, missing: false, isPending: false, error: null, refetch: () => {},
  saving: false, failure: null, clearFailure: () => {}, replace: vi.fn(), save: vi.fn(),
};

let ko: AppLocale;
let client: QueryClient;

beforeAll(async () => {
  ko = await koreanLocale();
  HTMLElement.prototype.scrollIntoView ??= vi.fn();
});

function open(onOpenChange: (next: boolean) => void = () => {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  return render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <AgentProfileDialog agentMemberId="a" onOpenChange={onOpenChange} />
      </QueryClientProvider>
    </LocaleProvider>
  );
}
afterEach(() => {
  cleanup();
  client?.clear();
  vi.resetAllMocks();
  rosterState.displayName = "기록 도우미";
  rosterState.agentModel = "hermes-agent";
  routingCap.current = {
    support: "absent",
    table: null,
    reason: "서버가 표를 보내지 않았습니다.",
    recheck: () => {},
  };
});

/** 사용량 사실 타일과 이웃 본문 요소가 공용 DialogBody(px-6) 안에서 같은 가장자리 축에 선다. */
async function expectFactInsideBodyWith(neighbourTestId: string) {
  const facts = await screen.findByTestId("agent-month-usage-facts");
  const line = await screen.findByTestId("agent-month-usage");
  expect(facts.tagName).toBe("DL");
  expect(facts.hasAttribute("data-dialog-facts")).toBe(true);
  expect(facts.contains(line)).toBe(true);
  expect(line.hasAttribute("data-numeric")).toBe(true);
  const dialog = screen.getByTestId("agent-profile-dialog");
  const header = dialog.querySelector("[data-dialog-header]")!;
  const body = dialog.querySelector("[data-dialog-body]")!;
  const scrollport = dialog.querySelector("[data-dialog-scrollport]")!;
  const bodyContent = dialog.querySelector("[data-dialog-body-content]")!;
  const footer = dialog.querySelector("[data-dialog-footer]")!;
  expect(header.className).toContain("px-6");
  expect(scrollport.className).toContain("px-6");
  expect(bodyContent.contains(facts)).toBe(true);
  expect(bodyContent.contains(screen.getByTestId(neighbourTestId))).toBe(true);
  // 머리 아래 · 발 위 고정 선 0곳, 스크롤 감지점 2개
  expect(header.className).not.toMatch(/\bborder-b\b/);
  expect(footer.className).not.toMatch(/\bborder-t\b/);
  expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
}

describe("프로필 대화의 비용 사실 타일 (#4912 · #7491)", () => {
  it("불러오는 중: 스켈레톤과 함께 DialogBody 안 사실 타일로 선다", async () => {
    vi.mocked(fetchAgentUsage).mockResolvedValue(usage());
    handle.current = { ...base, isPending: true };
    open();
    await expectFactInsideBodyWith("agent-profile-skeleton");
  });
  it("프로필을 못 읽었을 때: 오류 상자와 함께 DialogBody 안 사실 타일로 선다", async () => {
    vi.mocked(fetchAgentUsage).mockResolvedValue(usage());
    handle.current = { ...base, error: new Error("unavailable") };
    open();
    await expectFactInsideBodyWith("agent-profile-error");
  });
  it("본문(프로필 없음 고지가 서는 폼): 고지 띠와 함께 DialogBody 안 사실 타일로 선다", async () => {
    vi.mocked(fetchAgentUsage).mockResolvedValue(usage());
    handle.current = { ...base, missing: true };
    open();
    await expectFactInsideBodyWith("agent-profile-empty");
    expect(screen.getByTestId("agent-profile-empty").className).not.toMatch(/\bborder-b\b/);
  });
  it("사실 타일은 몸 맨 위에 서고 에이전트 타일(agent-soft · agent)과 닫기 X 0개를 지킨다", async () => {
    vi.mocked(fetchAgentUsage).mockResolvedValue(usage());
    handle.current = { ...base, missing: true };
    open();
    const facts = await screen.findByTestId("agent-month-usage-facts");
    const dialog = screen.getByTestId("agent-profile-dialog");
    const tile = dialog.querySelector('[data-dialog-header-tile="agent"]');
    expect(tile).not.toBeNull();
    expect(tile?.className).toContain("bg-agent-soft");
    expect(tile?.className).toContain("text-agent");
    expect(dialog.querySelector("[data-dialog-close]")).toBeNull();
    const bodyContent = dialog.querySelector("[data-dialog-body-content]")!;
    expect(bodyContent.children[0]).toBe(facts);
    expect(screen.getByTestId("agent-month-usage").textContent).toContain("이번 달");
  });
  it("사용량 행이 없는 에이전트: 사실 타일이 사라지고 빈 띠가 남지 않는다", async () => {
    vi.mocked(fetchAgentUsage).mockResolvedValue(usage(false));
    handle.current = { ...base, missing: true };
    open();
    await screen.findByTestId("agent-profile-empty");
    await waitFor(() => expect(screen.queryByTestId("agent-month-usage-facts")).toBeNull());
    expect(screen.queryByTestId("agent-month-usage")).toBeNull();
  });
});

describe("라우팅 선택 · 상속 · 취소 0회 · 저장 1회 (#7491 D6)", () => {
  const readyTable: EffortTable = {
    schema: "momo.effort_table.v1",
    levels: ["low", "medium", "high"],
    fallback: { efforts: ["low", "medium", "high"], defaultEffort: "medium" },
    entries: [
      { provider: "momo", model: "hermes-agent", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      { provider: "anthropic", model: "claude-sonnet-5", efforts: ["low", "high"], defaultEffort: "low" },
    ],
  };

  function pickListboxOption(triggerId: string, optionValue: string) {
    const trigger = document.getElementById(triggerId)!;
    fireEvent.click(trigger);
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (node) => node.dataset.value === optionValue
    );
    expect(option, `option ${optionValue} in ${triggerId}`).toBeTruthy();
    fireEvent.click(option!);
  }

  it("모델 · 추론 강도 두 선택과 상속 값을 유지하고, 취소하면 저장 0회다", async () => {
    vi.mocked(fetchAgentUsage).mockResolvedValue(usage());
    routingCap.current = { support: "ready", table: readyTable, reason: null, recheck: () => {} };
    const save = vi.fn().mockResolvedValue({ ok: true, effortUnsupported: false, forbidden: false });
    const onOpenChange = vi.fn();
    handle.current = { ...base, missing: true, save };
    open(onOpenChange);

    const modelTrigger = await screen.findByTestId("agent-profile-model");
    const effortTrigger = screen.getByTestId("agent-profile-effort");
    expect(modelTrigger.textContent).toContain("기본값");
    expect(modelTrigger.textContent).toContain("hermes-agent");
    expect(effortTrigger.textContent).toContain("기본값");

    pickListboxOption("agent-profile-model", "claude-sonnet-5");
    pickListboxOption("agent-profile-effort", "high");
    expect(modelTrigger.textContent).toContain("claude-sonnet-5");

    fireEvent.click(screen.getByTestId("agent-profile-cancel"));
    expect(save).toHaveBeenCalledTimes(0);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("모델과 추론 강도를 골라 한 번 저장하면 요청 1회만 보낸다", async () => {
    vi.mocked(fetchAgentUsage).mockResolvedValue(usage());
    routingCap.current = { support: "ready", table: readyTable, reason: null, recheck: () => {} };
    const save = vi.fn().mockResolvedValue({ ok: true, effortUnsupported: false, forbidden: false });
    const onOpenChange = vi.fn();
    handle.current = { ...base, missing: true, save };
    open(onOpenChange);

    await screen.findByTestId("agent-profile-model");
    pickListboxOption("agent-profile-model", "claude-sonnet-5");
    pickListboxOption("agent-profile-effort", "high");

    fireEvent.click(screen.getByTestId("agent-profile-save"));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith({ model: "claude-sonnet-5", effort: "high" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("긴 에이전트 이름도 제목이 안전하게 줄바꿈되고 겹치지 않는다", async () => {
    vi.mocked(fetchAgentUsage).mockResolvedValue(usage());
    rosterState.displayName = "아주긴이름의에이전트설정테스트용긴이름알파베타감마델타";
    handle.current = { ...base, missing: true };
    open();
    const heading = await screen.findByText(`${rosterState.displayName} 모델 설정`);
    expect(heading.className).toContain("min-w-0");
    expect(heading.className).toContain("[overflow-wrap:anywhere]");
  });
});
