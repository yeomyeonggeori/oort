// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, waitFor } from "@testing-library/react";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import type { AgentRunProgress, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { activityRail } from "@momo/core/features/agents/activityRail";
import { signalFromProgress } from "@momo/core/features/agents/runPhase";
import { UNCOLLECTED_AFTER_MS } from "@momo/core/features/agents/runWaiting";
import { TURN_STALE_SENTENCE } from "@momo/core/features/agents/turnCopy";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { adeDrawerSnapshot, resetAdeDrawer } from "@/features/ade/adeDrawerStore";
import {
  ActivityRailView,
  ComposerActivityRail,
} from "./ActivityRail";
import {
  clearAgentWorking,
  markAgentWorking,
  resetAgentWorking,
} from "./agentWorkingSignal";
import { notifyRunLedgerFrame } from "./agentRunProgressStore";
import { MessageRunStatus } from "./MessageRunStatus";
import { channelHasAgent, isRailReserved } from "./railReservation";
import { closeWorkPanel, workPanelSnapshot } from "./workLogStore";
import { useVisibleThoughtRun } from "./visibleThoughtRuns";

const ring = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/hostedAgents/api", async (original) => ({
  ...await original<typeof import("@momo/core/features/hostedAgents/api")>(),
  ringHostedDoorbell: ring,
}));
const api = vi.hoisted(() => ({ fetchApprovals: vi.fn(), fetchAgentRunEvents: vi.fn(), cancelAgentRun: vi.fn() }));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, ...api };
});

// =============================================================================
// 입력창 레일 (#4619 A). 칸은 줄이 없어도 선다(높이 예약의 글자 쪽), 줄은 코어 모델의 글자를 그대로 그린다,
// 합치면 한 줄이고, 끊긴 레일에서는 움직임을 두지 않으며, 작은 창에서 펼쳐 읽고 두 번 눌러 그만한다.
// 칸의 **높이**는 jsdom이 잴 수 없으므로 `ActivityRail.browser.test.tsx`가 실제 엔진에서 잰다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const CH = "00000000-0000-7000-8000-000000000201";
const A = "00000000-0000-7000-8000-000000000301";
const B = "00000000-0000-7000-8000-000000000302";
const RUN_A = "0199aa11-2222-7000-8000-0000000000a1";
const RUN_B = "0199aa11-2222-7000-8000-0000000000a2";
const T = 1_800_000_000_000;
const MIN = 60_000;

function agent(id: string, name: string, handle: string, channelIds: string[] = [CH]): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: name,
    handle,
    channelCount: channelIds.length,
    channelIds,
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  } as RosterMember;
}

const directory = makeDirectory([agent(A, "달무리봇", "dalmuri-bot"), agent(B, "모래시계봇", "sand-bot")]);
const nameFor = (id: string) => ({ name: directory.byId.get(id.toLowerCase())?.displayName ?? "" });

function progress(extra: Partial<AgentRunProgress> = {}): AgentRunProgress {
  return {
    id: RUN_A,
    channelId: CH,
    agentMemberId: A,
    triggerMessageId: "0199aa11-2222-7000-8000-0000000000c1",
    status: "queued",
    phase: "queued",
    leaseState: "none",
    stepCount: 0,
    ahead: [],
    createdAtMs: T,
    updatedAtMs: T,
    ...extra,
  };
}

function turn(extra: Partial<AgentRunProgress> = {}) {
  const signal = signalFromProgress(progress(extra));
  if (signal === null) throw new Error("열린 턴이 아니다");
  return signal;
}

const RUNNING = {
  phase: "running",
  status: "running",
  leaseState: "live",
  claimedAtMs: T,
  startedAtMs: T,
  latestStage: "설계 문서 읽는 중",
  lastEventAtMs: T,
} as const satisfies Partial<AgentRunProgress>;

const NOW = T + 12 * MIN;
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let koLocale!: AppLocale;

beforeAll(async () => {
  koLocale = await koreanLocale();
});

function reduceMotion(on: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: on && query.includes("prefers-reduced-motion"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

function mountView(
  turns: ReturnType<typeof turn>[],
  options: { live?: boolean; nowMs?: number } = {}
) {
  const rail = activityRail(turns, nameFor, options.nowMs ?? NOW, { formatMessage: koreanFormatMessage });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(
        LocaleProvider,
        {
          locale: koLocale,
          children: (
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
              <SessionProvider value={{ session: { member: { id: ME } }, workspaceId: WS } as SessionContextValue}>
                <ActivityRailView rail={rail} live={options.live ?? true} directory={directory} channelId={CH} />
              </SessionProvider>
            </QueryClientProvider>
          ),
        }
      )
    )
  );
  return host;
}

const q = (el: ParentNode, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (el: ParentNode, id: string) => [...el.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  resetAgentWorking();
  resetAdeDrawer();
  closeWorkPanel();
  api.fetchAgentRunEvents.mockResolvedValue({ runId: RUN_A, events: [] });
  api.cancelAgentRun.mockReset().mockResolvedValue({ status: "cancelled", runId: RUN_A, linkedWorkSessionIds: [] });
  api.fetchApprovals.mockReset();
  api.fetchApprovals.mockResolvedValue([]);
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  resetAgentWorking();
  resetAdeDrawer();
  closeWorkPanel();
});

describe("레일 칸과 한 줄", () => {
  it("줄이 없어도 칸은 선다(높이 예약): 비어 있고 idle이다", () => {
    const el = mountView([]);
    const shell = q(el, "composer-working");
    expect(shell).not.toBeNull();
    expect(shell?.getAttribute("data-state")).toBe("idle");
    expect(shell?.childElementCount).toBe(0);
    expect(shell?.textContent).toBe("");
  });

  it("작업 중: 얼굴·이름·최근 단계가 한 줄에 서고, 점은 움직인다", () => {
    reduceMotion(false);
    const el = mountView([turn(RUNNING)]);
    expect(q(el, "composer-working")?.getAttribute("data-state")).toBe("active");
    expect(q(el, "composer-working-text")?.textContent).toBe("달무리봇 · 설계 문서 읽는 중");
    expect(q(el, "composer-working-text")?.firstElementChild?.className).toContain("text-agent");
    // 살아 있는 줄에는 접히는 조각이 없다: 글이 칸에 맞춰 줄어드는 기존 그대로다(접는 것은 낡은 글인 끊긴 줄만).
    expect(q(el, "composer-working-tail")).toBeNull();
    expect(all(el, "responding-avatar")).toHaveLength(1);
    const dots = q(el, "responding-dots");
    expect(dots?.getAttribute("data-motion")).toBe("full");
    expect([...(dots?.children ?? [])].every((d) => d.classList.contains("responding-dot"))).toBe(true);
    // 보조기술 이름은 줄의 글이 아니라 상태 문장이고, 줄 글(숫자 없음)이 title로 남는다.
    const open = q(el, "composer-working-open");
    expect(open?.getAttribute("aria-label")).toBe(
      "달무리봇 · 설계 문서 읽는 중 일하는 에이전트 보기"
    );
    expect(open?.getAttribute("title")).toBe("달무리봇 · 설계 문서 읽는 중");
  });

  it("동작 줄이기에서는 점이 멈춘 채 서고 애니메이션 클래스가 없다", () => {
    reduceMotion(true);
    const el = mountView([turn(RUNNING)]);
    const dots = q(el, "responding-dots");
    expect(dots?.getAttribute("data-motion")).toBe("still");
    expect(dots?.querySelector(".responding-dot")).toBeNull();
    expect(dots?.children).toHaveLength(3);
  });

  it("CSS도 같은 약속을 한다: responding-dot은 reduced-motion에서 animation: none, 투명도만 바꾼다", () => {
    const css = readFileSync(resolve(process.cwd(), "src/design/tokens.css"), "utf8");
    const block = css.slice(css.indexOf("@utility responding-dot"));
    const end = block.indexOf("@keyframes momo-responding");
    const utility = block.slice(0, end);
    expect(utility).toMatch(/animation:\s*momo-responding[^;]*infinite/);
    expect(utility).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*animation:\s*none;/);
    const frames = block.slice(end, block.indexOf("}\n\n", end) + 3);
    expect(frames).not.toMatch(/transform|margin|width|height|top|left/);
  });

  it("부르는 중·승인 대기에는 점이 없다(일하는 중이 아니다)", () => {
    reduceMotion(false);
    const received = mountView([turn()], { nowMs: T + 10_000 });
    expect(q(received, "composer-working-text")?.textContent).toBe("달무리봇 · 부르는 중");
    expect(q(received, "responding-dots")).toBeNull();
    expect(q(received, "composer-working-open")?.className).toContain("text-ink-muted");
    act(() => root?.unmount());
    root = null;
    host?.remove();

    const waiting = mountView([turn({ phase: "awaiting_approval", status: "awaiting_approval", startedAtMs: T })]);
    expect(q(waiting, "composer-working-text")?.textContent).toBe("달무리봇 · 승인 필요");
    expect(q(waiting, "responding-dots")).toBeNull();
  });

  it("둘 이상이면 한 줄로 합친다: 「이름 +1」, 얼굴은 둘, 단계는 줄에 없다", () => {
    const el = mountView([
      turn(RUNNING),
      turn({ ...RUNNING, id: RUN_B, agentMemberId: B, startedAtMs: T + MIN, latestStage: "표 정리하는 중" }),
    ]);
    expect(q(el, "composer-working-text")?.textContent).toBe("달무리봇 +1");
    expect(all(el, "responding-avatar")).toHaveLength(2);
    expect(el.textContent).not.toContain("설계 문서");
    expect(all(el, "composer-working-open")).toHaveLength(1);
  });

  it("끊긴 레일에서는 움직임·얼굴을 두지 않고 마지막 확인 문장이 같은 줄에 선다", () => {
    reduceMotion(false);
    const el = mountView([turn(RUNNING)], { live: false });
    expect(q(el, "responding-dots")).toBeNull();
    expect(q(el, "responding-avatar")).toBeNull();
    expect(q(el, "composer-working-stale")?.textContent).toBe(TURN_STALE_SENTENCE);
    // 이름은 에이전트색에서 내려온다: 기억하던 주장을 확인된 것처럼 그리지 않는다.
    expect(q(el, "composer-working-text")?.firstElementChild?.className ?? "").not.toContain("text-agent");
    // 낱말·단계는 한 덩어리로 접히는 조각이다(design-review r2 B1-r2): 좁은 칸에서 「달무리봇 · 작…」처럼 낱말 중간에서 끊기지 않게
    // 이름 뒤를 통째로 접는다(`@max-lg:hidden`). 이름이 첫 자식, 이 조각이 바로 다음 자식이고 글은 한 글자도 줄지 않는다.
    const tail = q(el, "composer-working-tail");
    expect(tail?.className).toContain("@max-lg:hidden");
    expect(tail?.textContent).toBe(" · 설계 문서 읽는 중");
    expect(q(el, "composer-working-text")?.firstElementChild?.nextElementSibling).toBe(tail);
    expect(q(el, "composer-working-text")?.textContent).toBe("달무리봇 · 설계 문서 읽는 중");
    expect(q(el, "composer-working-open")?.getAttribute("aria-label")).toContain(TURN_STALE_SENTENCE);
    // 줄은 여전히 하나다(두 번째 줄을 세우지 않는다).
    expect(all(el, "composer-working-open")).toHaveLength(1);
  });
});

describe("팝오버: 일하는 에이전트와 행동", () => {
  function open(el: HTMLElement) {
    act(() => q(el, "composer-working-open")?.click());
    return q(document.body, "composer-working-popover");
  }

  it("열면 비서마다 나뉘고 서랍으로 가는 길은 없다", () => {
    const el = mountView([
      turn({ ...RUNNING, id: RUN_B, agentMemberId: B, startedAtMs: T + 2 * MIN, latestStage: "표 정리하는 중" }),
      turn(RUNNING),
    ]);
    expect(q(document.body, "composer-working-popover")).toBeNull();
    const popover = open(el);
    expect(popover).not.toBeNull();
    const rows = all(popover!, "composer-working-agent");
    expect(rows.map((row) => row.getAttribute("data-member-id"))).toEqual([A, B]);
    expect(rows[0]?.textContent).toContain("달무리봇");
    expect(rows[0]?.textContent).toContain("설계 문서 읽는 중");
    expect(rows[1]?.textContent).toContain("표 정리하는 중");
    expect(q(popover!, "composer-working-activity")).toBeNull();
    expect(popover?.textContent).not.toContain("활동 보기");
  });

  it("팝오버는 뷰포트 폭에 묶인다(popover-fit): 폰 폭에서 오른쪽이 화면 밖으로 나가지 않는다 (design-review r1 B2)", () => {
    const el = mountView([turn(RUNNING)]);
    const popover = open(el);
    // 공용 PopoverContent의 고정 폭(`w-pane-picker` 384)에 남은 폭 상한이 더해진다. 폭의 계산은 브라우저 시험이 잰다.
    expect(popover?.className).toContain("w-pane-picker");
    expect(popover?.className).toContain("popover-fit");
    // 그 유틸이 tokens.css에서 Radix의 남은 폭 변수를 읽는다(정본 파일을 읽는다, 기대값을 베끼지 않는다).
    const css = readFileSync(resolve(process.cwd(), "src/design/tokens.css"), "utf8");
    expect(css).toMatch(/@utility popover-fit \{\s*max-inline-size: var\(--radix-popover-content-available-width\);/);
  });

  it("줄을 펼쳐도 다른 판으로 가지 않고 Esc와 닫기로 초점이 돌아온다", async () => {
    const el = mountView([turn(RUNNING)]);
    const trigger = q(el, "composer-working-open")!;
    trigger.focus();
    const popover = open(el)!;
    const row = popover.querySelector("li button")!;
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(popover.textContent).toContain("부탁한 글");
    expect(workPanelSnapshot()).toBeNull();
    expect(adeDrawerSnapshot()).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    const again = open(el)!;
    fireEvent.click(q(again, "activity-close")!);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(q(document.body, "composer-working-popover")).toBeNull();
  });

  it("열린 창에 새 보고가 쌓이고 먼저 연 줄은 펼친 채 남는다", async () => {
    const first = { ordinal: 1, kind: "activity", createdAtMs: T,
      activity: { id: "a", kind: "read", startedAtMs: T, n: 12, label: "대화 읽는 중", status: "in_progress" } };
    api.fetchAgentRunEvents.mockResolvedValue({ runId: RUN_A, events: [first] });
    const popover = open(mountView([turn(RUNNING)]))!;
    await waitFor(() => expect(popover.textContent).toContain("대화 읽는 중"));
    fireEvent.click(popover.querySelectorAll("li button")[1]!);
    api.fetchAgentRunEvents.mockResolvedValue({ runId: RUN_A, events: [
      { ...first, createdAtMs: T + 2000, activity: { ...first.activity, status: "completed" } },
      { ...first, activity: { ...first.activity, id: "b", startedAtMs: T + 2000, label: "메일 찾는 중" } },
    ] });
    act(() => notifyRunLedgerFrame(RUN_A));
    await waitFor(() => expect(popover.textContent).toContain("메일 찾는 중"));
    expect(popover.querySelectorAll("li")).toHaveLength(3);
    expect(popover.textContent).toContain("대화를 읽었어요");
    expect(popover.textContent).toContain("2초");
    expect(popover.textContent).toContain("12건");
    expect(all(popover, "responding-dots")).toHaveLength(1);
  });

  it("그만하기는 두 번째 눌러야 한 번 보낸다", async () => {
    const popover = open(mountView([turn(RUNNING)]))!;
    fireEvent.click(q(popover, "agent-work-panel-stop-arm")!);
    expect(api.cancelAgentRun).not.toHaveBeenCalled();
    fireEvent.click(q(popover, "agent-work-panel-stop-commit")!);
    await waitFor(() => expect(q(popover, "agent-work-panel-stop-outcome")).not.toBeNull());
    expect(api.cancelAgentRun).toHaveBeenCalledTimes(1);
    expect(api.cancelAgentRun).toHaveBeenCalledWith(WS, RUN_A);
  });

  it("run을 특정하지 못한 턴의 행은 눌리지 않는다(눌러도 갈 곳이 없는 단추를 세우지 않는다)", () => {
    const { runId: _dropped, ...withoutRun } = turn(RUNNING);
    const el = mountView([withoutRun]);
    const popover = open(el);
    const row = q(popover!, "composer-working-agent");
    expect(row).not.toBeNull();
    expect(q(row!, "agent-work-panel-stop-arm")).toBeNull();
  });
});

describe("컴포저가 꽂는 레일: 신호 스토어를 읽는다", () => {
  const session = {
    session: { member: { id: ME } },
    workspaceId: WS,
    connStatus: "connected",
  } as unknown as SessionContextValue;

  function VisibleThought() { useVisibleThoughtRun(RUN_A); return null; }

  function mountRail(options: { reserved: boolean; visibleThought?: boolean }) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() =>
      root?.render(
        createElement(
          LocaleProvider,
          {
            locale: koLocale,
            children: createElement(
            QueryClientProvider,
            { client },
            createElement(
              SessionProvider,
              { value: session },
              createElement(Fragment, null, options.visibleThought ? createElement(VisibleThought) : null, createElement(ComposerActivityRail, {
                channelId: CH,
                directory,
                reserved: options.reserved,
                live: true,
              }))
            )
          ),
          }
        )
      )
    );
    return host;
  }

  it("에이전트가 없는 채널(예약 없음)에는 턴이 없으면 아무것도 서지 않는다", () => {
    const el = mountRail({ reserved: false });
    expect(el.childElementCount).toBe(0);
  });

  it("예약된 채널에는 턴이 없어도 칸이 선다", () => {
    const el = mountRail({ reserved: true });
    expect(q(el, "composer-working")?.getAttribute("data-state")).toBe("idle");
  });
  it("화면에 생각 줄이 선 run은 레일에서 빼고, 그 줄이 닫히면 레일로 돌려준다", () => {
    const el = mountRail({ reserved: true, visibleThought: true });
    act(() => markAgentWorking(turn(RUNNING)));
    expect(q(el, "composer-working-text")).toBeNull();
    act(() => root?.unmount());
    el.remove(); root = null;
    const returned = mountRail({ reserved: true });
    expect(q(returned, "composer-working-text")?.textContent).toContain("달무리봇");
  });

  it("턴이 열리면 줄이 서고, 끝나면 줄만 사라지고 칸은 남는다", () => {
    const el = mountRail({ reserved: true });
    act(() => markAgentWorking(turn({ ...RUNNING, startedAtMs: Date.now() - 12 * MIN })));
    expect(q(el, "composer-working-text")?.textContent).toBe("달무리봇 · 설계 문서 읽는 중");
    expect(q(el, "composer-working")?.getAttribute("data-state")).toBe("active");
    act(() => clearAgentWorking(CH, A));
    expect(q(el, "composer-working-text")).toBeNull();
    expect(q(el, "composer-working")?.getAttribute("data-state")).toBe("idle");
  });

  it("에이전트가 없는 채널에서도 턴이 열리면 줄은 선다(드문 경우)", () => {
    const el = mountRail({ reserved: false });
    act(() => markAgentWorking(turn({ ...RUNNING, startedAtMs: Date.now() - MIN })));
    expect(q(el, "composer-working-text")?.textContent).toContain("달무리봇 · 설계 문서 읽는 중");
  });

  it("5분이 지나도 같은 자리에서 다시 부른다", () => {
    const el = mountRail({ reserved: true });
    act(() =>
      markAgentWorking(
        turn({
          createdAtMs: Date.now() - UNCOLLECTED_AFTER_MS,
          updatedAtMs: Date.now() - UNCOLLECTED_AFTER_MS,
          queuePosition: 1,
        })
      )
    );
    expect(q(el, "composer-working-text")?.textContent).toContain("아직 못 봤어요");
  });

  it.each([true, false])("부르는 동안에는 줄이 서지 않고, 받으면 선다 (칸을 미리 잡음 %s) (#8092)", (reserved) => {
    const el = mountRail({ reserved });
    const called = { createdAtMs: Date.now() - 20_000, updatedAtMs: Date.now() - 20_000 };
    act(() => markAgentWorking(turn(called)));
    expect(q(el, "composer-working-text")).toBeNull();
    // 미리 잡은 칸은 그대로 비어 있고, 잡지 않은 대화에는 빈 칸도 서지 않는다.
    expect(q(el, "composer-working")?.getAttribute("data-state")).toBe(reserved ? "idle" : undefined);
    act(() => markAgentWorking(turn({ ...called, phase: "claimed", leaseState: "live", claimedAtMs: Date.now() })));
    expect(q(el, "composer-working-text")?.textContent).toBe("달무리봇 · 일하는 중");
  });
});

describe("레일 칸을 미리 잡는 판정", () => {
  it("이 채널의 활동 중인 에이전트 멤버가 있을 때만 참이다", () => {
    expect(channelHasAgent(directory, CH)).toBe(true);
    expect(channelHasAgent(directory, CH.toUpperCase())).toBe(true);
    expect(channelHasAgent(directory, "00000000-0000-7000-8000-0000000002ff")).toBe(false);
    const human = { ...agent(A, "사람", "human"), kind: "human" } as RosterMember;
    expect(channelHasAgent(makeDirectory([human]), CH)).toBe(false);
    const suspended = { ...agent(A, "정지", "paused"), status: "suspended" } as RosterMember;
    expect(channelHasAgent(makeDirectory([suspended]), CH)).toBe(false);
    expect(channelHasAgent(makeDirectory([]), CH)).toBe(false);
  });

  it("예약은 에이전트가 있는 대화에서만이다(planner 결정 4): 에이전트 DM, 에이전트 멤버가 있는 채널. 사람만 있는 대화는 아니다", () => {
    const bot = agent(A, "달무리봇", "dalmuri-bot");
    const human = { ...agent(B, "박서연", "seoyeon"), kind: "human" } as RosterMember;
    const reserved = (dmAgent: RosterMember | null, members: RosterMember[], channelId = CH) =>
      isRailReserved({ dmAgent, directory: makeDirectory(members), channelId });
    // 에이전트가 있는 대화.
    expect(reserved(null, [bot, human])).toBe(true);
    expect(reserved(bot, [])).toBe(true);
    expect(reserved(bot, [human])).toBe(true);
    // 사람만 있는 대화(DM이든 채널이든): 칸이 없다.
    expect(reserved(null, [human])).toBe(false);
    expect(reserved(null, [])).toBe(false);
    // 다른 채널의 에이전트·활동 중이 아닌 에이전트는 이 대화의 에이전트가 아니다.
    expect(reserved(null, [bot], "00000000-0000-7000-8000-0000000002ff")).toBe(false);
    expect(reserved(null, [{ ...bot, status: "suspended" } as RosterMember, human])).toBe(false);
  });
});

describe("확인된 비서가 서는 자리", () => {
  function setup(product: RosterMember["product"] = "muse") {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const members = [{ ...agent(A, "뮤즈", "muse"), product }, { ...agent(ME, "다온", "daon"), kind: "human", role: "owner" }] as RosterMember[];
    const roster = makeDirectory(members);
    client.setQueryData(["roster", WS], members);
    client.setQueryData(["hosted-agents", "connections", WS], { connections: [{ id: "c", agentMemberId: A, status: "active" }] });
    const session = { session: { member: { id: ME } }, workspaceId: WS, connStatus: "connected" } as unknown as SessionContextValue;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const show = (run: AgentRunProgress) => {
      const signal = signalFromProgress(run);
      const rail = activityRail(signal ? [signal] : [], () => ({ name: "뮤즈" }), NOW, {
        formatMessage: koreanFormatMessage,
      });
      act(() => root?.render(
        <LocaleProvider locale={koLocale}>
          <QueryClientProvider client={client}>
            <SessionProvider value={session}>
              <ActivityRailView rail={rail} live directory={roster} channelId={CH} runs={[run]} />
              <MessageRunStatus runs={[run]} directory={roster} messageId="m" channelId={CH} requesterId={ME} createdAtMs={T} />
            </SessionProvider>
          </QueryClientProvider>
        </LocaleProvider>
      ));
    };
    const mood = () => host?.querySelector("[data-assistant-mood]")?.getAttribute("data-assistant-mood");
    return { show, mood, client };
  }

  it("가져가기 전 일하는 모습은 0번, 답한 뒤 한 번만 서고 사라진다", () => {
    vi.useFakeTimers();
    try {
      const { show, mood } = setup();
      for (const elapsed of [0, 1000, 179999]) {
        show(progress({ createdAtMs: NOW - elapsed, latestStage: "정리하는 중" }));
        expect(mood()).toBe("calling");
        expect(q(host!, "responding-dots")).toBeNull();
      }
      show(progress({ phase: "claimed", claimedAtMs: NOW, leaseState: "live" }));
      expect(mood()).toBe("working");
      show(progress({ ...RUNNING, latestStage: "정리하는 중" }));
      expect(mood()).toBe("making");
      const answered = progress({ status: "succeeded", phase: "succeeded" });
      show(answered);
      expect(mood()).toBe("done");
      act(() => vi.advanceTimersByTime(4000));
      show(answered);
      expect(mood()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["dots", "grokbot", "pickle", "hermes"] as const)("%s도 얼굴 하나와 점 셋으로 일한다", product => {
    const { show, mood } = setup(product);
    show(progress(RUNNING));
    expect(mood()).toBe("working");
    expect(all(host!, "member-avatar")).toHaveLength(1);
    expect(q(host!, "responding-dots")?.children).toHaveLength(3);
    show(progress({ status: "failed", phase: "failed" }));
    expect(mood()).toBeUndefined();
  });

  it("3분이 지나면 같은 줄에 안내한다. 신호 주소만 있으면 다시 부르기가 없고 취소는 창 안에 있다", async () => {
    const { show, client } = setup();
    const key = ["agent-liveness", WS, A];
    const status = (by: string) => ({ agentMemberId: A, state: "quiet", wake: { by, state: "quiet" } });
    client.setQueryData(key, { agentMemberId: A, state: "quiet" });
    show(progress({ createdAtMs: NOW - 3 * MIN }));
    expect(q(host!, "wake-agent-button")).toBeNull();
    act(() => { client.setQueryData(key, status("look")); });
    show(progress({ createdAtMs: NOW - 3 * MIN }));
    expect(host?.textContent).toBe("뮤즈가 아직 못 봤어요");
    show(progress({ createdAtMs: NOW - 6 * MIN }));
    expect(host?.textContent).toBe("뮤즈가 아직 못 봤어요");
    fireEvent.click(q(host!, "composer-working-open")!);
    expect(q(document.body, "agent-work-panel-stop-arm")?.textContent).toBe("취소");
    act(() => { client.setQueryData(key, status("signal")); });
    await waitFor(() => expect(q(host!, "wake-agent-button")?.textContent).toBe("다시 부르기"));
    expect(host?.textContent).not.toMatch(/도어벨|깨우기|설정 열기/);
    ring.mockResolvedValue({ requestedAtMs: T, nextAllowedAtMs: T + MIN });
    fireEvent.click(q(host!, "wake-agent-button")!);
    await waitFor(() => expect(q(host!, "wake-agent-button")?.textContent).toBe("다시 불렀어요"));
    expect(ring).toHaveBeenCalledWith(WS, "c");
    expect(q(host!, "composer-working-text")?.textContent).toBe("뮤즈가 아직 못 봤어요");
  });
});
