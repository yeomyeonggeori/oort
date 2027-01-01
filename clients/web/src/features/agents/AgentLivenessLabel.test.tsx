// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  type AgentLiveness,
  type AgentLivenessState,
  type RosterMember,
} from "@momo/core/lib/api";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentLivenessBar, AgentLivenessLabel } from "./AgentLivenessLabel";
import { resetWakeCooldowns } from "./wakeCooldownStore";

const fetchLiveness = vi.fn<(ws: string, agent: string) => Promise<AgentLiveness>>();
const ring = vi.fn<(ws: string, connection: string) => Promise<{ requestedAtMs: number; nextAllowedAtMs: number }>>();
const roster: { members: RosterMember[] } = { members: [] };
let connections: HostedAgentConnection[] = [];

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, fetchAgentLiveness: (ws: string, a: string) => fetchLiveness(ws, a) };
});
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>();
  return {
    ...actual,
    ringHostedDoorbell: (ws: string, c: string) => ring(ws, c),
    listHostedConnections: async () => ({ connections: connections.map((c) => ({ ...c })) }),
  };
});
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useDirectory: () => ({ directory: makeDirectory(roster.members) }),
  };
});

// =============================================================================
// 생존 라벨과 「다시 깨우기」 (ADR-0200 D4, #3749).
//
// 지키는 것: ① hosted가 아닌 에이전트(404)에는 아무것도 서지 않는다 ② 서버가 준
// 상태가 그대로 낱말이 된다 ③ 다시 깨우기는 owner/admin에게만, 눌러도 되는 상태에서만
// 서고 쿨다운이 보인다 ④ 429는 오류가 아니라 서버가 준 쿨다운이다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000301";
const CONN = "00000000-0000-7000-8000-000000000401";
const NOW = 1_800_000_000_000;

function person(role: "owner" | "admin" | "member"): RosterMember {
  return {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "한지후",
    handle: "jihu",
    role,
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  } as unknown as RosterMember;
}

function connection(extra: Partial<HostedAgentConnection> = {}): HostedAgentConnection {
  return {
    id: CONN,
    agentMemberId: AGENT,
    status: "active",
    authMode: "static_bearer",
    audience: "https://x.test",
    approvedChannelIds: [],
    approvedScopes: [],
    createdAtMs: 1,
    updatedAtMs: 1,
    ...extra,
  };
}

let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
let en: AppLocale;

function mount(ui: ReactElement, locale: AppLocale = ko): HTMLElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const session = {
    session: { member: { id: ME } },
    workspaceId: WS,
  } as unknown as SessionContextValue;
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(SessionProvider, { value: session }, ui)
        ),
      })
    );
  });
  return host;
}

// 라벨이 먼저 서고(1틱), 그 뒤에야 버튼이 연결 목록을 읽는다(2틱).
const settle = async () => {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
};

function answer(state: AgentLivenessState, minutesAgo?: number) {
  fetchLiveness.mockResolvedValue({
    agentMemberId: AGENT,
    state,
    ...(minutesAgo === undefined ? {} : { lastSignalAtMs: Date.now() - minutesAgo * 60_000 }),
  });
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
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
  fetchLiveness.mockReset();
  ring.mockReset();
  roster.members = [person("admin")];
  connections = [connection()];
  resetWakeCooldowns();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
});

describe("생존 라벨", () => {
  it("hosted가 아닌 에이전트(404)에는 아무것도 서지 않는다", async () => {
    fetchLiveness.mockRejectedValue(new ApiError(404, "not found"));
    const el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }));
    await settle();
    expect(el.querySelector('[data-testid="agent-liveness"]')).toBeNull();
    expect(el.textContent).toBe("");
  });

  it.each(["responsive", "alive_idle", "work_waiting", "woken_not_collected", "unresponsive", "quiet", "error"] as const)(
    "열린 부름이 없을 때 %s 신호만으로는 말하지 않는다", async state => {
      answer(state, 10);
      const el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }));
      await settle();
      expect(fetchLiveness).toHaveBeenCalledWith(WS, AGENT);
      expect(el.textContent).toBe("");
    }
  );

  it.each(["ready", "quiet", "ended"] as const)("신호 주소 %s", async state => {
    fetchLiveness.mockResolvedValue({agentMemberId: AGENT, state: "quiet", wake: {state, by: "look"}});
    const el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }));
    await settle();
    expect(el.textContent).toBe(state === "ended" ? "연결 안 됨" : "");
    expect(el.className).not.toContain("warn");
  });

  it.each(["owner", "admin", "member"] as const)("연결 종료는 보는 사람의 역할과 무관하다 (%s)", async role => {
    roster.members = [person(role)];
    answer("inactive");
    const el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }), en);
    await settle();
    const chip = el.querySelector('[data-testid="agent-liveness"]');
    expect(chip?.textContent).toBe("Not connected");
    expect(chip?.getAttribute("data-tone")).toBe("danger");
  });
});

describe("다시 깨우기", () => {
  const button = (el: HTMLElement) =>
    el.querySelector('[data-testid="wake-agent-button"]') as HTMLButtonElement | null;
  const status = (el: HTMLElement) =>
    (el.querySelector('[data-testid="wake-agent-status"]')?.textContent ?? "").trim();
  const cooldown = (el: HTMLElement) =>
    (el.querySelector('[data-testid="wake-agent-cooldown"]')?.textContent ?? "").trim();

  it("관리자에게 보이고, 누르면 접수되고 쿨다운이 선다", async () => {
    answer("woken_not_collected");
    ring.mockResolvedValue({ requestedAtMs: NOW, nextAllowedAtMs: NOW + 60_000 });
    const el = mount(createElement(AgentLivenessBar, { agentId: AGENT }));
    await settle();
    expect(button(el)).not.toBeNull();
    expect(button(el)?.disabled).toBe(false);

    await act(async () => {
      button(el)?.click();
    });
    await settle();
    expect(ring).toHaveBeenCalledWith(WS, CONN);
    expect(button(el)?.disabled).toBe(true);
    expect(cooldown(el)).toBe("깨웠어요 · 60초 뒤에 다시 깨울 수 있어요");
    // 낭독되는 안내는 한 번뿐인 접수 문장이고, 1초마다 바뀌는 숫자는 그 영역 밖이다.
    expect(status(el)).toContain("깨우는 신호를 보냈어요");
    expect(status(el)).not.toMatch(/\d+초|\d+분/);
    expect(el.querySelector('[data-testid="wake-agent-cooldown"]')?.closest("[aria-live]")).toBeNull();
    // 낭독 영역은 눈에 보이지 않고(sr-only), 눈은 버튼 옆 한 줄을 읽는다.
    expect(el.querySelector('[data-testid="wake-agent-status"]')?.className).toContain("sr-only");
  });

  it("owner/admin이 아니면 깨우기 단추가 보이지 않는다", async () => {
    roster.members = [person("member")];
    answer("woken_not_collected");
    const el = mount(createElement(AgentLivenessBar, { agentId: AGENT }));
    await settle();
    expect(el.querySelector('[data-testid="agent-liveness"]')).toBeNull();
    expect(button(el)).toBeNull();
  });

  it("이미 응답하는 에이전트와 켜져 있지 않은 연결에는 권하지 않는다", async () => {
    answer("responsive", 2);
    let el = mount(createElement(AgentLivenessBar, { agentId: AGENT }));
    await settle();
    expect(button(el)).toBeNull();
    act(() => root?.unmount());
    host?.remove();

    // 부르면 신호가 닿는 비서 옆에도 없다. 마지막 신호가 닿지 않았으면 다시 권한다(ADR-0162 증보 22 WK9).
    for (const [wakeState, state, offered] of [["ready", "alive_idle", false], ["quiet", "quiet", true]] as const) {
      fetchLiveness.mockResolvedValue({ agentMemberId: AGENT, state, wake: { state: wakeState, by: "signal" } });
      el = mount(createElement(AgentLivenessBar, { agentId: AGENT }));
      await settle();
      expect([el.querySelector('[data-testid="agent-liveness"]')?.getAttribute("data-state"), button(el) !== null]).toEqual([undefined, offered]);
      act(() => root?.unmount());
      host?.remove();
    }

    connections = [connection({ status: "expired" })];
    answer("unresponsive", 90);
    el = mount(createElement(AgentLivenessBar, { agentId: AGENT }));
    await settle();
    expect(button(el)).toBeNull();
  });

  it("429는 오류가 아니라 서버가 준 쿨다운이다", async () => {
    answer("work_waiting");
    const { DoorbellRingLimitedError } = await import("@momo/core/features/hostedAgents/api");
    ring.mockRejectedValue(new DoorbellRingLimitedError(2700));
    const el = mount(createElement(AgentLivenessBar, { agentId: AGENT }));
    await settle();
    await act(async () => {
      button(el)?.click();
    });
    await settle();
    expect(cooldown(el)).toBe("시간당 깨우기 한도에 닿았어요 · 45분 뒤에 다시 깨울 수 있어요");
    // 왜 45분인가: 60초 쿨다운이 아니라 시간당 한도다.
    expect(status(el)).toBe("시간당 깨우기 한도에 닿았어요.");
    expect(button(el)?.disabled).toBe(true);
  });

  it("그 밖의 거절은 이유를 말하고 버튼은 다시 눌 수 있다", async () => {
    answer("unresponsive", 90);
    ring.mockRejectedValue(new ApiError(409, "conflict"));
    const el = mount(createElement(AgentLivenessBar, { agentId: AGENT }));
    await settle();
    await act(async () => {
      button(el)?.click();
    });
    await settle();
    expect(status(el)).toContain("도어벨");
    expect(button(el)?.disabled).toBe(false);
  });

  it("영어 화면 (#6473): 다시 깨우기 단추·쿨다운·접수·429 한도·거절 문장에 한글이 남지 않는다", async () => {
    answer("woken_not_collected");
    ring.mockResolvedValue({ requestedAtMs: NOW, nextAllowedAtMs: NOW + 60_000 });
    let el = mount(createElement(AgentLivenessBar, { agentId: AGENT }), en);
    await settle();
    expect(button(el)?.textContent).toBe("Wake again");
    expect(el.textContent ?? "").not.toMatch(/[가-힣]/);

    await act(async () => {
      button(el)?.click();
    });
    await settle();
    expect(cooldown(el)).toBe("Wake signal sent · You can wake it again in 60 seconds");
    expect(status(el)).toBe("Wake signal sent. The label will show shortly if the agent picks up the work.");
    expect(el.textContent ?? "").not.toMatch(/[가-힣]/);

    act(() => root?.unmount());
    host?.remove();
    resetWakeCooldowns();

    const { DoorbellRingLimitedError } = await import("@momo/core/features/hostedAgents/api");
    ring.mockRejectedValue(new DoorbellRingLimitedError(2700));
    el = mount(createElement(AgentLivenessBar, { agentId: AGENT }), en);
    await settle();
    await act(async () => {
      button(el)?.click();
    });
    await settle();
    expect(cooldown(el)).toBe("Hourly wake limit reached · You can wake it again in 45 minutes");
    expect(status(el)).toBe("Hourly wake limit reached.");
    expect(el.textContent ?? "").not.toMatch(/[가-힣]/);

    act(() => root?.unmount());
    host?.remove();
    resetWakeCooldowns();

    ring.mockRejectedValue(new ApiError(409, "conflict"));
    el = mount(createElement(AgentLivenessBar, { agentId: AGENT }), en);
    await settle();
    await act(async () => {
      button(el)?.click();
    });
    await settle();
    expect(status(el)).toBe("Can't wake it. The connection is off or no doorbell is registered.");
    expect(el.textContent ?? "").not.toMatch(/[가-힣]/);
  });
});
