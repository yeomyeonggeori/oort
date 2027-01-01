// @vitest-environment jsdom

import { createRef, type ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Command } from "cmdk";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRunProgress, Approval, Message } from "@momo/core/lib/api";
import { agentCardModel, type AgentApprovalCard } from "@momo/core/features/timeline/agentCardModel";
import { quoteBlockFrom } from "@momo/core/features/timeline/quote";
import type { MailboxEntry } from "@momo/core/features/inbox/mailbox";
import { AgentHubRoute } from "@/features/agentHub/AgentHubRoute";
import { ComposerActivityRail } from "@/features/agents/ActivityRail";
import { QueueAheadView, RunListView } from "@/features/agents/AgentRunLedgerView";
import { resetRunProgress, startRunProgress } from "@/features/agents/agentRunProgressStore";
import { resetAgentWorking } from "@/features/agents/agentWorkingSignal";
import { RequestCardAsks } from "@/features/agents/requestCardStore";
import { MessageTriggerChip } from "@/features/agents/TriggerChip";
import { useChannelAsks } from "@/features/agents/useChannelAsks";
import { MessageHitsGroup } from "@/app/QuickSwitcherMessages";
import { PreviewRow } from "@/features/channels/ChannelPreviewScreen";
import { ChannelMemberPanel } from "@/features/channels/ChannelMemberPanel";
import { DecisionStage } from "@/features/decisionStage/DecisionStage";
import { InboxRoute } from "@/features/inbox/InboxRoute";
import { useWorkDecisions } from "@/features/inbox/useNeedsMe";
import { RunProposalCards } from "@/features/memory/ProposalCard";
import { RemindersPanel } from "@/features/reminders/RemindersPanel";
import { SearchRoute } from "@/features/search/SearchRoute";
import { useConversationFind } from "@/features/search/useConversationFind";
import { useMessageSearch } from "@/features/search/useMessageSearch";
import { useThreadFind } from "@/features/search/useThreadFind";
import type { FindController } from "@/features/search/findController";
import { AgentCard } from "@/features/timeline/AgentCard";
import { PinListMenu } from "@/features/timeline/PinListMenu";
import { QuoteChip } from "@/features/timeline/QuoteBlock";
import { SentPlacesCards } from "@/features/timeline/SentPlacesCards";
import { WorkJobsRoute } from "@/features/workTab/jobs/WorkJobsRoute";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import { ASKER, blocking, BOT, CH, directory, hiding, installDom, leaks, LOUD, loud, MARK, ME, messageId, PEER, quietClient, roster, say, within, WS } from "./hiddenTestKit";
import { HiddenRow } from "./hiddenParts";
import type { HiddenReports } from "./hiddenContext";
import { useMaskEntry } from "./maskInbox";
import { ChannelMemberDialog } from "@/features/channels/LazyChannelDialogs";

// 창은 처음 열 때 받는다(#8029). 이 시험은 받은 뒤의 창을 본다.
beforeAll(() => ChannelMemberDialog.preload());

// 대화 밖에서 이름과 말이 실려 오는 자리마다 하나씩 (ADR-0241 D5의 「이름과 말이 따로 실려 오는 자리」 · 「에이전트를 부른 말」). 화면은 제품의
// 것이고 서버만 가짜다. 시험마다 먼저 표식이 **보이는 것**을 확인하고, 같은 화면에서 그 글을 신고한 다음 0인지 센다.

vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

const HIDDEN = "가린 글";
const channels = [{ id: CH, workspaceId: WS, kind: "public" as const, name: "제품", muted: false }];
const iso = (seq: number) => new Date(say(seq, ME, "").createdAtMs).toISOString();
/** 신고된 글. */
const BAD = 2;
const RUN = messageId(700);
const APPROVAL = messageId(701);

let answers: Record<string, unknown>;
let calls: string[];
let ko: AppLocale;
let stop: (() => void) | null = null;
beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
  await HiddenRow.preload();
});
beforeEach(() => {
  calls = [];
  answers = { "/roster": { members: roster }, "/channels": { channels }, "/approvals": { approvals: [] }, "/read-state": { read_states: [{ channel_id: CH, last_read_seq: 0, latest_seq: 100, unread_count: 2, mention_count: 2 }] } };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), "http://oort.test");
    calls.push(pathname);
    const path = Object.keys(answers).find((end) => pathname.endsWith(end));
    return new Response(JSON.stringify(path === undefined ? { error: { code: "not_found", message: "x" } } : answers[path]), {
      status: path === undefined ? 404 : 200, headers: { "Content-Type": "application/json" },
    });
  }));
});
afterEach(() => {
  cleanup();
  stop?.();
  stop = null;
  resetRunProgress();
  resetAgentWorking();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const settle = (ms = 0) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });

/** 보이던 표식(`shown`)이 그 글을 신고하면 하나도 남지 않는가. */
async function masked(node: ReactElement, shown: string[], { route, act: go, reported = messageId(BAD), blocked = [] }: { route?: string; act?: () => void | Promise<void>; reported?: string; blocked?: string[] | null } = {}) {
  const client = quietClient();
  const view = render(within(node, { locale: ko, value: hiding([]), client, route }));
  await settle();
  await go?.();
  await waitFor(() => expect(leaks().sort()).toEqual([...shown].sort()));
  // 신고하지 않고 쓴 사람과 부탁한 사람을 차단했을 때. `blocked`는 차단해도 남는 표식이다(승인과 업무는 그대로다, D6).
  if (blocked !== null) {
    view.rerender(within(node, { locale: ko, value: blocking([LOUD, ASKER]), client, route }));
    await settle(20);
    expect(leaks().sort()).toEqual([...blocked].sort());
  }
  view.rerender(within(node, { locale: ko, value: hiding([reported]), client, route }));
  await settle();
  expect(leaks()).toEqual([]);
  return view;
}
const by = (id: string) => screen.getByTestId(id);

const run = (over: Partial<AgentRunProgress> = {}): AgentRunProgress => ({
  id: RUN, channelId: CH, agentMemberId: BOT, status: "running", phase: "running", leaseState: "live", stepCount: 1, ahead: [],
  triggerMessageId: messageId(BAD), requestedByMemberId: LOUD, triggerSummary: MARK.body, startedAtMs: Date.now() - 60_000, createdAtMs: Date.now() - 90_000, updatedAtMs: Date.now(), ...over,
});
/** 물음이 걸린 실행. 물음은 카드 글(`BAD`)의 말이다. */
const asking = run({
  triggerMessageId: messageId(1), triggerSummary: "배포해 줘", status: "awaiting_approval", phase: "awaiting_approval",
  bundle: { approvalId: APPROVAL, status: "pending", decisionMode: "inline", canDecide: true, actionType: "tool_call", intent: `${MARK.body}?` } as never,
});
const approval: Approval = {
  id: APPROVAL, workspaceId: WS, runId: RUN, channelId: CH, requestedBy: BOT, actionType: "tool_call", status: "pending", requestMessageId: messageId(BAD), createdAtMs: Date.now() - 60_000,
};
const progress = (runs: AgentRunProgress[]) => {
  stop = startRunProgress({ workspaceId: WS, channelIds: [CH], realtime: null, fetchProgress: async () => runs });
};

describe("대화 곁의 자리", () => {
  it("입력창에 걸어 둔 인용", async () => {
    const block = quoteBlockFrom(koreanFormatMessage, { id: messageId(BAD), seq: BAD, authorMemberId: LOUD, type: "text", body: MARK.body, state: "sent" });
    await masked(<QuoteChip block={block} directory={directory} onCancel={() => undefined} />, [MARK.body, MARK.name]);
    expect(by("composer-quote").textContent).toContain("답장");
  });

  it("고정한 글의 목록", async () => {
    const pin = { ...loud(BAD), messageId: messageId(BAD), pinnedBy: ME, pinnedAtMs: 1 };
    await masked(
      <PinListMenu open onOpenChange={() => undefined} anchorRef={createRef()} pins={{ [messageId(BAD)]: pin } as never} status="ready" directory={directory} onJump={() => undefined} onRetry={() => undefined} />,
      [MARK.body, MARK.name, MARK.link]
    );
    expect(document.body.textContent).toContain(HIDDEN);
  });

  it("에이전트가 다른 자리에 올린 글을 가리키는 카드", async () => {
    const entry = { places: [{ state: "ready" as const, channelId: CH, messageId: messageId(BAD), seq: BAD, authorMemberId: LOUD, messageType: "text" as const, excerpt: MARK.body, createdAtMs: 1 }], more: 0 };
    await masked(<SentPlacesCards entry={entry} channels={channels} directory={directory} selfMemberId={ME} />, [MARK.body]);
    expect(by("sent-place-card").textContent).toContain(HIDDEN);
    expect(by("sent-place-open")).not.toBeNull();
  });

  const pinProposal = () =>
    agentCardModel(say(30, BOT, "고정할까요?", {
      type: "approval_request",
      props: {
        approval_id: APPROVAL, approval_status: "pending", status: "pending", title: "승인 요청: 메시지 고정", summary: `${MARK.name} 님의 글`, requested_by: BOT,
        action: {
          id: "message.pin", required_role: "admin", rationale: `${MARK.body}라는 안내예요`,
          rows: [{ label: "쓴 사람", value: MARK.name }, { label: "내용", value: MARK.body }],
          preview: { kind: "message", messageId: messageId(BAD), channelId: CH, totalChars: 200, truncated: true },
        },
      },
    }))! as AgentApprovalCard;

  it("글을 고정하자는 카드: 말과 이름만 비우고, 그 글로 가는 문과 결정 단추는 남는다", async () => {
    // 되돌릴 수 있다고 서버가 말한 일만 카드에서 바로 정한다(#8126). 고정은 그런 일이다.
    await masked(<AgentCard card={{ ...pinProposal(), isReversible: true }} directory={directory} viewerMemberId={ME} />, [MARK.body, MARK.name], {
      blocked: [MARK.body, MARK.name],
      act: () => document.querySelectorAll("details").forEach((details) => { details.open = true; fireEvent(details, new Event("toggle")); }),
    });
    expect(document.body.textContent).toContain(HIDDEN);
    expect(by("approval-message-preview-link").getAttribute("href")).toContain(messageId(BAD));
    expect(by("approval-approve")).not.toBeNull();
  });

  it("결정 무대: 신고한 글을 가리키는 카드는 비우고, 신고한 카드 글은 올리지 않는다", async () => {
    const other = { ...pinProposal(), approvalId: messageId(702), title: "채널 만들기", summary: "보통 카드", action: { id: "channel.create", rows: [], omittedRows: 0, rationale: null, requiredRole: "admin" } } as unknown as AgentApprovalCard;
    const stage = (cards: { id: string; card: AgentApprovalCard }[]) => (
      <DecisionStage open onClose={() => undefined} request={{ workspaceId: WS, cards, context: { viewerKind: "human", viewerMemberId: ME, canDecide: true }, opener: null } as never} />
    );
    const view = await masked(stage([{ id: messageId(30), card: pinProposal() }, { id: messageId(31), card: other }]), [MARK.body, MARK.name], { blocked: [MARK.body, MARK.name] });
    view.unmount();
    // 카드 글 자체를 신고하면 그 카드가 빠진다.
    await masked(stage([{ id: messageId(30), card: pinProposal() }, { id: messageId(31), card: other }]), [MARK.body, MARK.name], { reported: messageId(30), blocked: [MARK.body, MARK.name] });
    expect(document.body.textContent).toContain("채널 만들기");
  });

  it("기억 제안의 근거 글", async () => {
    answers["/messages"] = { messages: [say(BAD, LOUD, MARK.body), say(3, PEER, "그럼 두 배로 늘려요.")] };
    answers["/memory/proposals"] = { proposals: [{
      id: messageId(600), channelId: CH, runId: RUN, agentMemberId: BOT, requesterMemberId: PEER, kind: "decision", status: "pending", text: "큐 크기를 늘린다",
      evidenceMessageIds: [messageId(BAD), messageId(3)], callerIsRequester: false, createdAtMs: 1, expiresAtMs: 4_000_000_000_000,
      evidence: [{ messageId: messageId(BAD), seq: BAD, authorMemberId: LOUD }, { messageId: messageId(3), seq: 3, authorMemberId: PEER }],
    }] };
    await masked(<RunProposalCards workspaceId={WS} channelId={CH} runId={RUN} />, [MARK.body, MARK.name]);
    expect(screen.getAllByTestId("memory-proposal-evidence-row").map((row) => row.textContent)).toEqual([HIDDEN, expect.stringContaining("도윤재")]);
  });

  it("채널 둘러보기의 미리 보기: 줄이 「가린 글」뿐이고 누를 것이 없다", async () => {
    const message = { id: messageId(BAD), body: `${MARK.body} ${MARK.link}`, author: { kind: "human" as const, displayName: MARK.name }, createdAtMs: 1, edited: true, deleted: false, replyCount: 3, attachmentNames: [MARK.file] };
    // 차단한 사람의 글은 서버가 이름과 말을 비우고 `hidden`으로 알린다: 앱은 누가 썼는지 모른다.
    await masked(<ol><PreviewRow message={message} /></ol>, [MARK.body, MARK.name, MARK.file, MARK.link], { blocked: null });
    const covered = () => {
      const row = by("channel-preview-message");
      return [row.textContent, row.getAttribute("aria-label"), row.querySelectorAll("button, a").length];
    };
    expect(covered()).toEqual([HIDDEN, HIDDEN, 0]);
    cleanup();
    render(within(<ol><PreviewRow message={{ ...message, body: undefined, author: { kind: "human" }, attachmentNames: [], hidden: true }} /></ol>, { locale: ko, value: hiding([]) }));
    expect(covered()).toEqual([HIDDEN, HIDDEN, 0]);
  });
});

describe("찾은 글", () => {
  const hit = (message: Message) => ({ channelId: CH, messageId: message.id, seq: message.seq, authorMemberId: message.authorMemberId, createdAtMs: message.createdAtMs, snippet: message.body, matchOffset: 0 });
  beforeEach(() => {
    answers["/search/messages"] = { hits: [hit(say(BAD, LOUD, `배포 ${MARK.body}`)), hit(say(1, PEER, "배포 순서"))], totalCount: 2 };
  });

  it("검색 화면: 어디의 언제 글인지만 남는다", async () => {
    await masked(<SearchRoute />, [MARK.body, MARK.name], { route: "/search?q=배포" });
    expect(by("search-results").textContent).toContain(HIDDEN);
    expect(by("search-results").textContent).toContain("도윤재");
  });

  it("⌘K의 메시지 묶음", async () => {
    function Palette() {
      const search = useMessageSearch("배포");
      return <Command shouldFilter={false}><Command.List><MessageHitsGroup search={search} places={channels} directory={directory} selfMemberId={ME} onOpen={() => undefined} /></Command.List></Command>;
    }
    await masked(<Palette />, [MARK.body, MARK.name]);
    expect(by("switcher-messages").textContent).toContain(HIDDEN);
  });

  it("대화와 스레드에서 찾기는 가린 글에 서지 않고, 센 수에도 넣지 않는다", async () => {
    const list = [say(1, PEER, "배포 순서"), say(BAD, LOUD, `배포 ${MARK.body}`)];
    let room!: FindController, thread!: FindController;
    function Finds() {
      room = useConversationFind({ channelId: CH, isDirect: false, messages: list, bringIntoView: () => true, onClosed: () => undefined } as never);
      thread = useThreadFind({ root: list[0]!, replies: [list[1]!], loading: false, partial: false, failed: false, onOpen: () => undefined, onRetry: () => undefined, onJump: () => undefined, onClosed: () => undefined });
      return null;
    }
    const client = quietClient();
    const view = render(within(<Finds />, { locale: ko, value: hiding([]), client }));
    act(() => { room.open(); thread.open(); });
    act(() => { room.setQuery("배포"); thread.setQuery("배포"); });
    await waitFor(() => expect([room.position?.total, thread.position?.total]).toEqual([2, 2]));
    view.rerender(within(<Finds />, { locale: ko, value: hiding([messageId(BAD)]), client }));
    await settle();
    expect([room.position?.total, thread.position?.total]).toEqual([1, 1]);
    expect([room.highlight?.activeMessageId, thread.highlight?.activeMessageId]).toEqual([messageId(1), messageId(1)]);
  });
});

describe("받은함과 다시 알림", () => {
  const place = { id: CH, name: "제품", kind: "public" };
  const item = (n: number, message: Message, over: object = {}) => ({
    id: messageId(800 + n), kind: "mention", reasons: ["mention"], channel: place, actorMemberId: message.authorMemberId, createdAt: iso(message.seq),
    message: { id: message.id, seq: message.seq, authorMemberId: message.authorMemberId, preview: message.body, deleted: false }, ...over,
  });

  it("줄과 오른쪽 맥락, 고른 뒤에 신고한 글까지 이름과 말이 없다. 줄의 자리와 안 읽음은 남는다", async () => {
    answers["/inbox"] = { items: [item(1, say(BAD, LOUD, MARK.body)), item(2, say(1, PEER, "보통 글"))], unreadCount: 2, nextCursor: null };
    answers["/messages"] = { messages: [loud(BAD), say(1, PEER, "보통 글")] };
    answers["/read"] = { id: messageId(801), readAt: iso(3), unreadCount: 1 };
    const lines = () => screen.getAllByTestId("mailbox-row");
    await masked(<Routes><Route path="/inbox" element={<InboxRoute />} /></Routes>, [MARK.body, MARK.name, MARK.link], {
      route: "/inbox",
      act: async () => {
        await waitFor(() => expect(lines()).toHaveLength(2));
        // 최근 것이 위다: 표식이 든 줄을 고른다.
        fireEvent.click(lines().find((line) => line.textContent!.includes(MARK.body))!);
      },
    });
    expect(lines()).toHaveLength(2);
    expect(lines().filter((line) => line.textContent!.includes(HIDDEN))).toHaveLength(1);
    // 맥락에서는 그 자리에서 펼치고 다시 가린다.
    const context = by("inbox-context");
    fireEvent.click(context.querySelector<HTMLElement>('[data-testid="hidden-message"]')!);
    await settle();
    expect(leaks(context)).toEqual([MARK.body, MARK.name, MARK.link]);
    fireEvent.click(context.querySelector<HTMLElement>('[data-testid="hidden-close"]')!);
    await settle();
    expect(leaks()).toEqual([]);
  });

  it("승인 요청: 그대로 서고 정할 수 있다. 부탁한 사람을 차단했으면 그 이름만 빠진다", async () => {
    answers["/approvals"] = { approvals: [{ ...approval, title: "배포할까요?", onBehalfOf: LOUD, canDecide: true, decisionMode: "inline" }] };
    const client = quietClient();
    const tree = (value: HiddenReports) => within(<Routes><Route path="/inbox" element={<InboxRoute />} /></Routes>, { locale: ko, value, client, route: "/inbox" });
    const view = render(tree(hiding([])));
    await waitFor(() => expect(by("ask-stack").textContent).toContain(`${MARK.name} 님 요청`));
    const buttons = () => document.querySelectorAll("[data-decision]").length;
    const before = buttons();
    view.rerender(tree(blocking([LOUD])));
    await settle();
    expect(leaks()).toEqual([]);
    expect([screen.getAllByTestId("ask-card").length, buttons()]).toEqual([1, before]);
  });

  it("「○○ 님 요청」 글의 줄: 부탁한 사람을 차단했으면 가린다. 답이 오기 전에도 비치지 않는다", async () => {
    const said = say(BAD, BOT, MARK.body);
    answers["/inbox"] = { items: [item(1, said, { refs: [{ id: messageId(900), role: "origin", kind: "message", ordinal: 0 }] }), item(2, say(1, PEER, "보통 글"))], unreadCount: 2, nextCursor: null };
    const tree = (value: HiddenReports) => within(<Routes><Route path="/inbox" element={<InboxRoute />} /></Routes>, { locale: ko, value, client, route: "/inbox" });
    const client = quietClient();
    const view = render(tree(hiding([])));
    await waitFor(() => expect(leaks()).toEqual([MARK.body]));
    const asked: string[] = [];
    view.rerender(tree(blocking([ASKER], { askRequester: (id) => void asked.push(id) })));
    await settle();
    expect([leaks(), new Set(asked)]).toEqual([[], new Set([messageId(BAD)])]);
    view.rerender(tree(blocking([ASKER], { requesters: new Map([[messageId(BAD), ASKER]]) })));
    await settle();
    expect(leaks()).toEqual([]);
    expect(screen.getAllByTestId("mailbox-row").filter((line) => line.textContent!.includes(HIDDEN))).toHaveLength(1);
    view.rerender(tree(blocking([ASKER], { requesters: new Map([[messageId(BAD), PEER]]) })));
    await settle();
    expect(leaks()).toEqual([MARK.body]);
  });

  it("읽어서 목록에서 빠졌지만 고른 채로 남아 있는 줄도, 그 뒤에 신고하면 가려진다", async () => {
    answers["/inbox"] = { items: [item(1, say(BAD, LOUD, MARK.body)), item(2, say(1, PEER, "보통 글"))], unreadCount: 2, nextCursor: null };
    answers["/messages"] = { messages: [] };
    answers["/read"] = { id: messageId(801), readAt: iso(3), unreadCount: 1 };
    await masked(<Routes><Route path="/inbox" element={<InboxRoute />} /></Routes>, [MARK.body, MARK.name], {
      route: "/inbox?filter=unread",
      act: async () => {
        await waitFor(() => expect(screen.getAllByTestId("mailbox-row")).toHaveLength(2));
        answers["/inbox"] = { items: [item(2, say(1, PEER, "보통 글"))], unreadCount: 1, nextCursor: null };
        const reads = calls.length;
        fireEvent.click(screen.getAllByTestId("mailbox-row").find((line) => line.textContent!.includes(MARK.body))!);
        await waitFor(() => expect(calls.slice(reads).filter((path) => path.endsWith("/inbox"))).not.toEqual([]));
        await settle(20);
      },
    });
    expect(screen.getAllByTestId("mailbox-row")).toHaveLength(2);
  });

  it("내 스레드의 줄: 이름과 말이 답글의 것이면 그 답글을 신고했을 때 가린다", async () => {
    // 서버가 받은함을 모르는 옛 길. 줄은 내 글(1)에 걸리고, 말은 마지막 답글(`BAD`)의 것이다.
    const entry = { key: "thread", kind: "thread", messageId: messageId(1), saidInMessageId: messageId(BAD), actor: MARK.name, actorMemberId: LOUD, actorIsAgent: false, preview: MARK.body, seq: BAD } as MailboxEntry;
    function Line() {
      const { actor, preview, actorMemberId } = useMaskEntry()(entry);
      return <p data-testid="line" data-face={actorMemberId}>{actor} {preview}</p>;
    }
    await masked(<Line />, [MARK.body, MARK.name]);
    expect([by("line").textContent?.trim(), by("line").dataset.face]).toEqual([HIDDEN, undefined]);
  });

  it("다시 부른 멘션의 묶음도 때만 남는다", async () => {
    const now = Date.now();
    answers["/inbox"] = {
      items: [item(1, say(BAD, LOUD, MARK.body))], unreadCount: 1, nextCursor: null,
      mentionRenotify: { inboxItemId: messageId(801), messageId: messageId(BAD), channelId: CH, requesterMemberId: LOUD, requestedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString() },
    };
    await masked(<Routes><Route path="/inbox" element={<InboxRoute />} /></Routes>, [MARK.body, MARK.name], { route: "/inbox" });
  });

  it("다시 알림의 줄: 내가 적은 메모와 때는 남는다", async () => {
    answers["/reminders"] = { reminders: [{ id: messageId(500), workspaceId: WS, memberId: ME, channelId: CH, messageId: messageId(BAD), dueAtMs: Date.now() + 60_000, createdAtMs: 1, messagePreview: MARK.body, messageSeq: BAD, note: "내일 다시 보기" }] };
    answers["/messages"] = { messages: [say(BAD, LOUD, MARK.body)] };
    await masked(<RemindersPanel />, [MARK.body]);
    expect(document.body.textContent).toContain(HIDDEN);
    expect(document.body.textContent).toContain("내일 다시 보기");
  });
});

describe("에이전트를 부른 말", () => {
  it("실행 목록과 대기열 앞의 일: 말 자리에 「가린 글」만 서고 상태는 그대로다", async () => {
    progress([run()]);
    const waiting = run({ id: messageId(703), triggerSummary: "릴리스 노트", triggerMessageId: messageId(1), phase: "queued", status: "queued", leaseState: "none", queuePosition: 2, aheadTotal: 1, ahead: [{ runId: RUN, channelId: CH }] });
    await masked(
      <>
        <RunListView entries={[{ runId: RUN, section: "active", progress: run() }]} selectedRunId="" nowMs={Date.now()} onSelect={() => undefined} />
        <QueueAheadView progress={waiting} channels={channels} directory={directory} selfMemberId={ME} />
      </>,
      [MARK.body]
    );
    expect(by("agent-work-panel-run").textContent).toMatch(/^가린 글.+/);
    expect(by("agent-work-panel-ahead-row").textContent).toBe("가린 글#제품");
  });

  it("실행 기록과 실행 자세히: 제목 자리에 「가린 글」만 서고 설명은 없다", async () => {
    const summary = { id: RUN, channelId: CH, triggerMessageId: messageId(BAD), requestedByMemberId: LOUD, triggerSummary: MARK.body, status: "succeeded", createdAtMs: 1, updatedAtMs: 1 };
    Object.assign(answers, {
      [`/agents/${BOT}/runs`]: { runs: [summary] },
      [`/agent-runs/${RUN}`]: { ...summary, workspaceId: WS, agentMemberId: BOT, stepCount: 1, maxSteps: 5, input: { title: MARK.body, brief: `${MARK.link} 설명` } },
      "/profile": {},
    });
    await masked(<AgentHubRoute />, [MARK.body, MARK.link], {
      route: `/agents?agent=${BOT}`,
      act: async () => {
        fireEvent.click(await screen.findByTestId("agent-hub-tab-history"));
        fireEvent.click(await screen.findByTestId("agent-history-row"));
      },
    });
    expect(by("agent-history-row").textContent).toContain(HIDDEN);
    expect(screen.getByRole("dialog").textContent).toContain(HIDDEN);
    expect(screen.getByRole("dialog").textContent).not.toContain("설명");
  });

  it("채널 멤버 창의 「지금」", async () => {
    answers["/agent-runs"] = { runs: [run()] };
    const members = roster.filter(({ id }) => id !== LOUD && id !== ASKER);
    await masked(<ChannelMemberPanel channelId={CH} channelName="제품" members={members} status="ready" offline={false} onRetry={() => undefined} onAddMember={() => undefined} />, [MARK.body], {
      act: () => { fireEvent.click(by("channel-member-count")); },
    });
    expect(document.body.textContent).toContain(HIDDEN);
  });

  it("작업 보드: 부른 글의 말과 쓴 사람을 비우고, 내가 맡긴 일이면 나는 남는다", async () => {
    const job = (n: number, requestedBy: object, over: object = {}) => ({
      source: "run", runId: messageId(710 + n), label: MARK.body, status: "running", state: "running", trigger: "mention", phase: "running", origin: "agent_run", harness: "hosted",
      owner: { memberId: BOT, displayName: "회의봇" }, requestedBy, homeChannel: { id: CH, name: "제품" }, startedAtMs: Date.now() - 60_000, lastActivityAt: Date.now() / 1000, stages: [], diff: {}, triggerMessageId: messageId(BAD), ...over,
    });
    answers["/work-sessions/shared"] = { sessions: [job(1, { memberId: LOUD, displayName: MARK.name }), job(2, { memberId: ME, displayName: "서하늘" }), job(3, { memberId: PEER, displayName: "도윤재" }, { label: "보통 일", triggerMessageId: messageId(1) })], nextCursor: null };
    await masked(<WorkJobsRoute />, [MARK.body, MARK.name], { route: "/work", blocked: [MARK.body] });
    expect(document.body.textContent!.split(HIDDEN).length - 1).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).toContain("보통 일");
  });

  it("물음 한 줄(입력창 위 · 부른 글의 칩 · 작업 보드의 응답 필요): 카드 글이 가린 글이면 「가린 글」이고 그 자리에서 정하지 않는다", async () => {
    answers["/approvals"] = { approvals: [approval] };
    let intent: string | null = null;
    function Asks() {
      const asks = useChannelAsks(CH);
      intent = useWorkDecisions().intentFor(CH, RUN, APPROVAL);
      return (
        <RequestCardAsks.Provider value={asks}>
          <MessageTriggerChip runs={[asking]} directory={directory} onOpenBundle={() => undefined} />
          <ComposerActivityRail channelId={CH} directory={directory} reserved live />
          <output data-testid="inline">{String(asks[0]?.inline)}</output>
        </RequestCardAsks.Provider>
      );
    }
    progress([asking]);
    await masked(<Asks />, [MARK.body], { blocked: [MARK.body], act: () => waitFor(() => expect([intent, by("inline").textContent]).toEqual([`${MARK.body}?`, "true"])) });
    expect(intent).toBe(HIDDEN);
    expect(by("inline").textContent).toBe("false");
  });
});
