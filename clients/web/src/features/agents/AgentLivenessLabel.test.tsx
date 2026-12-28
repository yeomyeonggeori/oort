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

  it("서버가 준 상태가 그대로 낱말이 된다", async () => {
    const cases: [AgentLivenessState, number | undefined, string][] = [
      ["responsive", 3, "응답함 3분 전"],
      ["alive_idle", 1, "살아 있음 · 대기 중"],
      ["work_waiting", undefined, "일이 기다리는 중"],
      ["woken_not_collected", undefined, "깨웠지만 아직 안 가져감"],
      ["unresponsive", 12, "응답 없음 12분"],
    ];
    for (const [state, minutes, text] of cases) {
      answer(state, minutes);
      const el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }));
      await settle();
      const node = el.querySelector('[data-testid="agent-liveness"]');
      expect(node?.getAttribute("data-state")).toBe(state);
      expect(node?.textContent).toContain(text);
      act(() => root?.unmount());
      host?.remove();
    }
  });

  it("부를 때만 오는 비서: 서버의 셋을 말하고, 뜻은 툴팁이 펼친다. 멤버의 화면에 본 때가 없다 (ADR-0162 증보 22 WK9)", async () => {
    for (const [state, text, dot, meaning] of [
      ["ready", "깨어 있으면 바로", "ok", "조금 전까지 신호를 보고 있었어요. 부르면 알아채요"],
      ["quiet", "조용함", "muted", "지금은 신호를 보지 않아요. 부름은 하루 동안 남아요"],
      ["ended", "연결 끊김", "muted", "다시 데려와야 부를 수 있어요"],
    ] as const) {
      fetchLiveness.mockResolvedValue({
        agentMemberId: AGENT,
        // 와이어 경계(`agentLivenessFromWire`)가 앉히는 자리다. 서버의 「응답 없음」이 어떻게 여기로 오는지는 코어 시험이 잰다.
        state: ({ ready: "alive_idle", quiet: "quiet", ended: "inactive" } as const)[state],
        lastSignalAtMs: NOW - 2 * 3_600_000,
        wake: { state, by: "look" },
      });
      const el = mount(createElement(AgentLivenessBar, { agentId: AGENT }));
      await settle();
      const node = el.querySelector('[data-testid="agent-liveness"]')!;
      expect(node.querySelector(".truncate")?.textContent).toBe(text);
      expect([node.getAttribute("data-dot-tone"), node.getAttribute("data-tone"), node.getAttribute("title")]).toEqual([
        dot,
        "neutral",
        meaning,
      ]);
      expect(node.outerHTML).not.toMatch(/응답 없음|마지막|시간/);
      // 스스로 신호를 보는 비서에게는 울릴 도어벨이 없다: 누르면 늘 거절되는 단추를 세우지 않는다.
      expect(el.querySelector('[data-testid="wake-agent-button"]')).toBeNull();
      act(() => root?.unmount());
      host?.remove();
    }
  });

  it("사이드바 DM 행용 compact 변형은 없다 (#3964): 행은 글자 대신 아바타 점이 말한다", async () => {
    answer("woken_not_collected");
    const el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }));
    await settle();
    const node = el.querySelector('[data-testid="agent-liveness"]');
    // 칩은 낱말 전체를 그린다(짧은 낱말 「안 가져감」이 아니라).
    expect(node?.querySelector(".truncate")?.textContent).toBe("깨웠지만 아직 안 가져감");
    expect(node?.hasAttribute("data-variant")).toBe(false);
  });

  it("칩의 점은 아바타 점과 같은 함수(agentDotTone)와 한 클래스 맵을 읽는다: 한 상태가 한 색 (#3964, 소유자 결정 2026-10-17)", async () => {
    // [상태, 칩 글자 색의 생존 톤(data-tone), 점 톤(data-dot-tone), 점 클래스]. 살아 있음·대기도 초록이다(Buzz식).
    const cases: [AgentLivenessState, string, string, string][] = [
      ["responsive", "ok", "ok", "bg-ok"],
      ["alive_idle", "neutral", "ok", "bg-ok"],
      ["quiet", "neutral", "muted", "bg-ink-muted"],
      ["inactive", "neutral", "muted", "bg-ink-muted"],
      ["work_waiting", "warn", "warn", "bg-warn"],
    ];
    for (const [state, tone, dotTone, dotClass] of cases) {
      answer(state, 1);
      const el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }));
      await settle();
      const node = el.querySelector('[data-testid="agent-liveness"]');
      expect(node?.getAttribute("data-tone"), state).toBe(tone);
      expect(node?.getAttribute("data-dot-tone"), state).toBe(dotTone);
      expect(node?.querySelector("span[aria-hidden]")?.className, state).toContain(dotClass);
      act(() => root?.unmount());
      host?.remove();
    }
  });

  it("넓은 자리는 뜻을 보조기술에 한 번만 준다 (title로 또 주지 않는다)", async () => {
    answer("alive_idle", 1);
    const el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }));
    await settle();
    const node = el.querySelector('[data-testid="agent-liveness"]');
    expect(node?.getAttribute("title")).toBeNull();
    expect(node?.querySelector(".sr-only")?.textContent).toContain("일은 가져가지 않고 있어요");
  });

  it("경고색은 다시 깨울 수 있는 사람(owner/admin)에게만 경고다", async () => {
    answer("work_waiting");
    let el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }));
    await settle();
    expect(el.querySelector('[data-testid="agent-liveness"]')?.getAttribute("data-tone")).toBe("warn");
    act(() => root?.unmount());
    host?.remove();

    roster.members = [person("member")];
    el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }));
    await settle();
    // 같은 사실, 같은 낱말. 할 수 있는 일이 없는 사람에게는 색이 경고하지 않는다.
    const node = el.querySelector('[data-testid="agent-liveness"]');
    expect(node?.getAttribute("data-state")).toBe("work_waiting");
    expect(node?.getAttribute("data-tone")).toBe("neutral");
    expect(node?.textContent).toContain("일이 기다리는 중");
  });
  it("영어 화면에서는 상태별 낱말과 보조기술 뜻이 모두 영어로 나온다", async () => {
    const cases: [AgentLivenessState, number | undefined, string, string][] = [
      ["responsive", 3, "Responded 3 min ago", "recently checked for or picked up work"],
      ["alive_idle", 1, "Alive · Idle", "not picking up work"],
      ["work_waiting", undefined, "Work waiting", "waiting for a while"],
      ["woken_not_collected", undefined, "Woken, not picked up yet", "hasn't picked up the work"],
      ["unresponsive", 12, "No response for 12 min", "No signals for a long time"],
    ];
    for (const [state, minutes, text, meaningPart] of cases) {
      answer(state, minutes);
      const el = mount(createElement(AgentLivenessLabel, { agentId: AGENT }), en);
      await settle();
      const node = el.querySelector('[data-testid="agent-liveness"]');
      expect(node?.getAttribute("data-state"), state).toBe(state);
      expect(node?.querySelector(".truncate")?.textContent, state).toBe(text);
      expect(node?.querySelector(".sr-only")?.textContent, state).toContain(meaningPart);
      expect(node?.textContent ?? "", state).not.toMatch(/[가-힣]/);
      act(() => root?.unmount());
      host?.remove();
    }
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

  it("owner/admin이 아니면 보이지 않는다: 라벨만 남는다", async () => {
    roster.members = [person("member")];
    answer("woken_not_collected");
    const el = mount(createElement(AgentLivenessBar, { agentId: AGENT }));
    await settle();
    expect(el.querySelector('[data-testid="agent-liveness"]')).not.toBeNull();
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
      expect([el.querySelector('[data-testid="agent-liveness"]')?.getAttribute("data-state"), button(el) !== null]).toEqual([state, offered]);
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
