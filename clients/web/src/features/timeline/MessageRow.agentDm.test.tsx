// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRunProgress, Message, RosterMember } from "@momo/core/lib/api";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { requestWord } from "@momo/core/features/agents/runPhase";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { useVisibleRequestCards } from "@/features/agents/requestCardStore";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage as say, koreanLocale } from "@/testing/koLocale";
import { MessageRow } from "./MessageRow";

// 에이전트와의 1:1(`railSpeaks`)에서 같은 일을 두 자리가 말하지 않는다 (#8126). 승인을 기다리는 동안에는 승인 카드가, 실패하면 예외 줄 하나가 말한다.

const WS = "00000000-0000-7000-8000-000000000001";
const DM = "00000000-0000-7000-8000-000000000202";
const ME = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000301";
const ASK = "0199aa11-2222-7000-8000-0000000000f1";
const NAME = "달무리봇";
const T0 = 1_800_000_000_000;

const directory = makeDirectory([
  { id: ME, kind: "human", displayName: "정하윤" },
  { id: AGENT, kind: "agent", displayName: NAME },
].map((each) => ({ workspaceId: WS, status: "active", handle: each.id.slice(-3), channelCount: 1, channelIds: [DM], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...each })) as unknown as RosterMember[]);

const run = (phase: AgentRunProgress["phase"], over: Partial<AgentRunProgress> = {}): AgentRunProgress => ({
  id: "0199aa11-2222-7000-8000-0000000000d1", channelId: DM, agentMemberId: AGENT, triggerMessageId: "0199aa11-2222-7000-8000-0000000000e1",
  phase, status: phase === "claimed" ? "queued" : phase, leaseState: "none", ahead: [], stepCount: 1,
  createdAtMs: T0 - 130_000, startedAtMs: T0 - 125_000, updatedAtMs: T0, lastEventAtMs: T0, ...over,
});
const mine: Message = { id: "0199aa11-2222-7000-8000-0000000000e1", channelId: DM, seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: ME, type: "text", body: "시험판을 올려 줘", state: "sent", createdAtMs: T0 - 130_000 };
const card: Message = { ...mine, id: "0199aa11-2222-7000-8000-0000000000e2", seq: 2, authorMemberId: AGENT, type: "approval_request", body: "올릴까요?", props: { approval_id: ASK, action_type: "tool_call", intent: "올릴까요?", tool_call: { name: "deploy.staging" } } };

let ko: AppLocale;
let en: AppLocale;
let watched: { node: Element; report: (ratio: number) => void }[] = [];
beforeAll(async () => {
  ko = await koreanLocale();
  en = await createAppLocale(
    { readPreference: () => "en-US", writePreference: () => undefined, readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }) },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
  HTMLElement.prototype.scrollIntoView = () => undefined;
});
beforeEach(() => {
  watched = [];
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ approvals: [], events: [] }), { status: 200 }));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly cb: (entries: { intersectionRatio: number; isIntersecting: boolean }[]) => void) {}
    observe(node: Element) { watched.push({ node, report: (ratio) => this.cb([{ intersectionRatio: ratio, isIntersecting: ratio > 0 }]) }); }
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Seen() {
  return <output data-testid="seen">{[...useVisibleRequestCards()].join(" ")}</output>;
}

function mount(message: Message, over: Partial<Parameters<typeof MessageRow>[0]>, locale = ko) {
  const session = { session: { member: { id: ME, workspaceId: WS, kind: "human" } }, workspaceId: WS, realtime: null, connStatus: "connected" } as unknown as SessionContextValue;
  return render(
    <LocaleProvider locale={locale}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <SessionProvider value={session}>
            <OpenMemberProfileContext.Provider value={() => undefined}>
              <MessageRow message={message} directory={directory} startsGroup showThought railSpeaks {...over} />
            </OpenMemberProfileContext.Provider>
            <Seen />
          </SessionProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </LocaleProvider>
  );
}
const line = () => screen.queryByTestId("request-thought-line");

describe("에이전트와의 1:1의 글 한 줄 (#8126)", () => {
  it("승인을 기다리는 동안 부른 글 아래에는 아무 줄도 서지 않는다. 스레드 판에는 그대로 선다", () => {
    const waiting = run("awaiting_approval");
    mount(mine, { runStatus: [waiting] });
    expect(line()).toBeNull();
    cleanup();
    mount(mine, { runStatus: [waiting], railSpeaks: false });
    expect(line()?.textContent).toContain(`${NAME} · ${requestWord("approval", say)}`);
  });

  it("「승인 필요」는 그 사람의 언어로 선다", () => {
    mount(mine, { runStatus: [run("awaiting_approval")], railSpeaks: false }, en);
    const [, after] = line()?.textContent?.split(NAME) ?? [];
    expect(after?.length).toBeGreaterThan(3);
    expect(after).not.toMatch(/[가-힣]/);
  });

  it("승인 카드는 다 보이는 동안만 옆 자리와 알약에 알린다. 스레드 판의 카드는 알리지 않는다", () => {
    mount(card, {});
    const seen = () => screen.getByTestId("seen").textContent;
    const row = watched.find(({ node }) => node.matches('[data-testid="timeline-message"]'));
    act(() => row?.report(0.6));
    expect(seen()).toBe("");
    act(() => row?.report(1));
    expect(seen()).toBe(ASK);
    act(() => row?.report(0));
    expect(seen()).toBe("");
    cleanup();
    watched = [];
    // 카드 글의 id는 온 그대로다(대문자일 수 있다). 읽는 쪽은 소문자로 견준다.
    mount({ ...card, props: { ...card.props, approval_id: ASK.toUpperCase() } }, {});
    act(() => watched.find(({ node }) => node.matches('[data-testid="timeline-message"]'))?.report(1));
    expect(seen()).toBe(ASK);
    cleanup();
    watched = [];
    mount(card, { railSpeaks: false });
    act(() => watched.forEach(({ report }) => report(1)));
    expect(seen()).toBe("");
  });

  it("옆 자리가 서면 글 아래의 완료 줄과 그 예약을 거둔다. 예외는 남는다", () => {
    mount(mine, { runStatus: [run("succeeded")], answered: true, agentSide: true });
    expect(line()).toBeNull();
    expect(screen.queryByTestId("request-thought-reserved")).toBeNull();
    cleanup();
    mount(mine, { runStatus: [run("failed")], agentSide: true });
    expect(screen.getByTestId("message-run-status-slot").textContent).toContain(NAME);
  });

  it("실패한 일은 한 줄이다: 이름은 한 번, 걸린 시간은 그 줄 끝에", () => {
    const failed = run("failed", { finishedAtMs: T0 - 1_000 });
    mount(mine, { runStatus: [failed] });
    expect(line()).toBeNull();
    const slot = screen.getByTestId("message-run-status-slot");
    expect(slot.textContent?.split(NAME)).toHaveLength(2);
    expect(slot.textContent).toContain(say("timeline.workSummary.duration", { minutes: 2 }));
    cleanup();
    mount(mine, { runStatus: [run("succeeded", { finishedAtMs: T0 - 1_000 })] });
    expect(screen.queryByTestId("run-exception")).toBeNull();
    expect(line()?.textContent).toContain(NAME);
  });
});
