// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, Message, RosterMember } from "@momo/core/lib/api";
import type { AgentProgressEvent, RealtimeHandle } from "@momo/core/lib/realtimeEvents";
import { WAITING_REREAD_MS } from "@momo/core/features/agents/ourRuns";
import { runsByTriggerMessage } from "@momo/core/features/agents/runStatusLine";
import { makeDirectory, type Directory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { QuickAskConversation } from "@/features/quickAsk/QuickAskConversation";
import { MessageRow } from "@/features/timeline/MessageRow";
import { TimelineLiveRegionProvider } from "@/features/timeline/timelineLiveRegion";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import "@/lib/coreHost";
import { ComposerActivityRail } from "./ActivityRail";
import { AgentWorkingRail } from "./AgentWorkingRail";
import { useChannelRuns } from "./agentRunProgressStore";
import { ZOMBIE_CLEAR_MS } from "./agentWorkingSignal";

// 우리 워커의 에이전트에게 시키고 기다리는 동안(ADR-0245 CQ7, #8097) 입력창 위의 줄 · 「시키기」가 같은 순간에 같은 말을 하는가. 1:1의 부른 글
// 아래에는 아무것도 서지 않는다(#8126). 서버의 답(fetch)과 실시간만 가짜이고 읽기 · 스토어 · 레일 · 세 자리는 제품의 것이다.

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const HELPER = "00000000-0000-7000-8000-000000000301";
const DM = "00000000-0000-7000-8000-000000000202";
const RUN = "0199aa11-2222-7000-8000-0000000000d1";
const CALL = "0199aa11-2222-7000-8000-0000000000e1";
const T0 = 1_800_000_000_000;

const member = (id: string, kind: "human" | "agent", displayName: string) =>
  ({ id, workspaceId: WS, kind, status: "active", displayName, handle: displayName, channelCount: 1, channelIds: [DM], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }) as RosterMember;
const ROSTER = [member(ME, "human", "한지후"), member(HELPER, "agent", "코메토")];
const DMS = [{ id: DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, HELPER] }] as Channel[];
const call = { id: CALL, channelId: DM, seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: ME, type: "text", body: "회의록을 정리해 줘", state: "sent", createdAtMs: T0 } as Message;

/** 서버가 주는 줄 그대로. `turnsAhead`는 부탁한 사람에게만 있다. */
const waiting = (turnsAhead?: number) => ({
  id: RUN, channelId: DM, agentMemberId: HELPER, triggerMessageId: CALL, triggerSummary: "회의록을 정리해 줘", status: "queued", phase: "queued",
  leaseState: "none", stepCount: 0, hasWorkItem: false, ...(turnsAhead === undefined ? {} : { turnsAhead }), createdAtMs: T0, updatedAtMs: T0,
});
const status = (run_status: string, phase = "thinking") =>
  ({ type: "agent.status", v: 1, ts: Date.now(), payload: { run_id: RUN, agent_member_id: HELPER, channel_id: DM, run_status, phase } }) as AgentProgressEvent;

let runs: unknown[] = [];
let reads = 0;
let onEvent: (event: AgentProgressEvent) => void = () => undefined;
let ko: AppLocale;

const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });
async function server(input: RequestInfo | URL): Promise<Response> {
  const { pathname, searchParams } = new URL(String(input), "https://oort.test");
  if (pathname.endsWith("/agent-runs/progress")) {
    reads += 1;
    return json({ runs: searchParams.get("include") === "waiting" ? runs : [] });
  }
  if (pathname.endsWith("/messages")) return json({ messages: [call] });
  if (pathname.endsWith("/approvals")) return json({ approvals: [] });
  // 우리 워커의 에이전트에는 생존 판정이 없다.
  return json({ error: { message: "not found" } }, 404);
}

const realtime = new Proxy({}, {
  get: (_target, name) => (...args: unknown[]) => {
    if (name === "subscribeAgent") onEvent = (args[3] as { onEvent: typeof onEvent }).onEvent;
    return () => undefined;
  },
}) as RealtimeHandle;

function UnderTheMessage({ directory }: { directory: Directory }) {
  const runStatus = runsByTriggerMessage(useChannelRuns(DM)).get(CALL) ?? [];
  return <MessageRow message={call} startsGroup directory={directory} viewerMemberId={ME} channelKind="dm" showRollup={false} runStatus={runStatus} showThought railSpeaks />;
}

async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mount(roster = ROSTER) {
  const directory = makeDirectory(roster);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchInterval: false } } });
  client.setQueryData(["channels", WS], DMS);
  client.setQueryData(["roster", WS], roster);
  const session = {
    session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" } },
    workspaceId: WS, realtime, connStatus: "connected",
  } as unknown as SessionContextValue;
  const ask = { agent: roster[1]!, channelId: DM, floorSeq: 0, hadUnread: false, asks: [call.body!], sendIds: [] };
  render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SessionProvider value={session}>
            <OpenMemberProfileContext.Provider value={() => undefined}>
              <AgentWorkingRail />
              <TimelineLiveRegionProvider><UnderTheMessage directory={directory} /></TimelineLiveRegionProvider>
              <ComposerActivityRail channelId={DM} directory={directory} reserved live />
              <QuickAskConversation ask={ask} directory={directory} onNewest={() => undefined} />
            </OpenMemberProfileContext.Provider>
          </SessionProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </LocaleProvider>
  );
  await pass(0);
}

/** 부른 글 아래 · 입력창 위 · 「시키기」가 지금 하는 말. 얼굴은 빼고, 점이 도는 자리에는 「…」를 붙인다. */
function said() {
  const at = (id: string) => {
    const place = screen.queryByTestId(id)?.cloneNode(true) as HTMLElement | undefined;
    if (place === undefined) return null;
    const dots = place.querySelector('[data-testid="responding-dots"]') === null ? "" : "…";
    for (const hidden of place.querySelectorAll("[aria-hidden]")) hidden.remove();
    return `${place.textContent}${dots}` || null;
  };
  return { line: document.querySelector("[data-testid='message-row'], [data-message-id]")?.querySelector("[data-testid^='request-'], [data-testid='trigger-chip']")?.textContent ?? null, rail: at("composer-working"), ask: at("quick-ask-waiting") };
}
const every = (word: string) => ({ line: null, rail: "코메토 · 앞의 일을 하는 중", ask: word });

beforeAll(async () => {
  ko = await koreanLocale();
});
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  runs = [];
  reads = 0;
  vi.stubGlobal("fetch", server);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("내가 부탁한 일이 기다리는 동안", () => {
  it("두 자리가 같은 수를 말하고 글 아래는 비어 있으며, 5초마다 함께 바뀌고, 시작하면 읽기를 기다리지 않고 지운다", async () => {
    runs = [waiting(2)];
    await mount();
    expect(said()).toEqual(every("앞에 2건"));
    // 입력창 위 줄이 이미 말하므로 같은 글의 칩은 되풀이하지 않는다.
    expect(screen.queryByTestId("trigger-chip")).toBeNull();
    runs = [waiting(1)];
    await pass(WAITING_REREAD_MS);
    expect(said()).toEqual(every("앞에 1건"));
    // 앞의 일이 다시 시도되면 늘 수도 있다.
    runs = [waiting(3)];
    await pass(WAITING_REREAD_MS);
    expect(said()).toEqual(every("앞에 3건"));

    const before = reads;
    act(() => onEvent(status("running")));
    expect(said()).toEqual({ line: null, rail: "코메토 · 일하는 중…", ask: "답하는 중…" });
    await pass(WAITING_REREAD_MS * 4);
    expect(reads).toBe(before);
  });

  it("여럿이 앞에 있어 오래 기다려도 표시가 남고, 그 뒤에 시작해도 「작업 중」으로 이어진다", async () => {
    await mount();
    runs = [waiting(1)];
    act(() => onEvent(status("queued", "queued")));
    await pass(0);
    await pass(95_000);
    expect(said()).toEqual(every("앞에 1건"));
    await pass(ZOMBIE_CLEAR_MS);
    expect(said()).toEqual(every("앞에 1건"));
    act(() => onEvent(status("running")));
    expect(said()).toEqual({ line: null, rail: "코메토 · 일하는 중…", ask: "답하는 중…" });
  });

  it("바로 다음이면(0) 숫자를 말하지 않는다", async () => {
    runs = [waiting(0)];
    await mount();
    expect(said()).toEqual({ line: null, rail: "코메토 · 부르는 중", ask: "답하는 중…" });
  });
});

it("코메토는 앞에 남은 일이 있는 동안 쉬고, 시작하면 같은 자리에서 일한다 (#8097)", async () => {
  runs = [waiting(2)];
  await mount([ROSTER[0]!, { ...ROSTER[1]!, defaultIdentity: true }]);
  await act(async () => void (await vi.dynamicImportSettled()));
  const places = () => [...document.querySelectorAll<HTMLElement>("[data-cometto-at-work]")];
  const doing = () => places().map(({ dataset }) => [dataset.comettoAtWork, dataset.doing]);
  expect(doing()).toEqual([["talk", "waiting"], ["ask", "waiting"]]);
  const before = places();
  act(() => onEvent(status("running")));
  expect(doing()).toEqual([["talk", "working"], ["ask", "working"]]);
  expect(places()).toEqual(before);
});

it("동료가 부탁한 일에는 숫자가 없고, 받았다는 표시는 6분이 지나도 남는다", async () => {
  runs = [waiting()];
  await mount();
  for (const later of [0, 95_000, 6 * 60_000]) {
    await pass(later);
    expect(screen.getByTestId("composer-working-text").textContent).toBe("코메토 · 부르는 중");
    expect(screen.queryByTestId("request-waiting-line")).toBeNull();
    expect(screen.queryByTestId("run-exception")).toBeNull();
  }
});
