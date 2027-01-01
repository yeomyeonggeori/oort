// @vitest-environment jsdom

import type { ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { watchForMessage, watchForMessageId } from "@/features/inbox/anchor";
import { ThreadPanel } from "@/features/timeline/ThreadPanel";
import { Timeline } from "@/features/timeline/Timeline";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import type { HiddenReports } from "./hiddenContext";
import { ASKER, blocking, BOT, CH, directory, hiding, installDom, leaks, loud, LOUD, MARK, ME, messageId, PEER, quietClient, say, within } from "./hiddenTestKit";
import { HiddenRow } from "./hiddenParts";
import { OpenRoom } from "./OpenRoom";
import { recordTyping, resetTyping } from "@/features/chat/typingStore";
import { AttachmentList, UnfurlCards } from "@/features/timeline/lazyRowCards";

// 대화에서 가린 글 (ADR-0241 D5). 진짜 `Timeline` · `MessageRow` · `HiddenRow`이고, 가상 목록과 서버만 가짜다.

vi.mock("react-virtuoso", async () => ({ Virtuoso: (await import("./hiddenTestKit")).FlatVirtuoso }));

let ko: AppLocale;
beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
  await Promise.all([HiddenRow.preload(), AttachmentList.preload(), UnfurlCards.preload()]);
});
beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 }))));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const actions = { myMemberId: ME, onToggleReaction: vi.fn(), onTogglePin: vi.fn(), onEditMessage: vi.fn(), onDeleteMessage: vi.fn() };
type Props = Partial<ComponentProps<typeof Timeline>>;
function open(messages: Message[], value: HiddenReports, props: Props = {}) {
  const client = quietClient();
  const tree = (rows: Message[], next: HiddenReports, over: Props) =>
    within(<Timeline messages={rows} directory={directory} channelKind="public" status="ready" reachedStart actions={actions} onOpenThread={() => undefined} {...over} />, { locale: ko, value: next, client });
  const view = render(tree(messages, value, props));
  return { again: (rows: Message[], next: HiddenReports, over: Props = props) => view.rerender(tree(rows, next, over)) };
}
const settle = (ms = 0) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="timeline-message"]')];
const hidden = () => screen.queryAllByTestId("hidden-message");
const ids = (...seqs: number[]) => seqs.map(messageId);

/** 가리지 않은 글이 보이는 것 전부. */
const SHOWN = [MARK.body, MARK.name, MARK.handle, MARK.file, MARK.link];
const talk = [say(1, PEER, "마이그레이션 순서 한 번만 봐 주세요."), loud(2), loud(3), loud(4), say(5, PEER, "그대로 가도 되겠네요.")];

describe.each(["bubble", "row"] as const)("대화의 가린 글 — %s 꼴", (messageLayout) => {
  it("본문 · 이름 · 파일 이름 · 링크가 화면 나무에 없다. 신고하지 않았으면 모두 보인다", async () => {
    const view = open(talk, hiding([]), { messageLayout });
    await settle();
    expect(leaks()).toEqual(SHOWN);
    // 보이던 글을 이 자리에서 신고했을 때도 같다.
    view.again(talk, hiding(ids(2, 3, 4)));
    await settle();
    expect(leaks()).toEqual([]);
    expect(rows().map((row) => row.dataset.seq)).toEqual(["1", "4", "5"]);
    expect(rows().map((row) => row.classList.contains("bubble-row"))).toEqual(Array(3).fill(messageLayout === "bubble"));
  });

  it("얼굴 자리에는 깃발만 서고, 화면 읽기에는 「신고한 글 3개 보기」 하나다. 무늬와 수는 읽지 않는다", async () => {
    open(talk, hiding(ids(2, 3, 4)), { messageLayout });
    await settle();
    const row = rows()[1]!;
    expect(row.dataset.hiddenMark).toBe("reported");
    expect(row.querySelector(".hidden-face svg.lucide-flag")).not.toBeNull();
    expect(row.querySelector("img, video, a, [data-testid=row-avatar-profile]")).toBeNull();
    expect(screen.getByRole("button", { name: "신고한 글 3개 보기" })).toBe(hidden()[0]);
    expect(row.querySelector('[data-testid="hidden-mist"]')!.getAttribute("aria-hidden")).toBe("true");
    expect(row.querySelector('[data-testid="hidden-count"]')!.textContent).toBe("3");
    // 이 줄에서 화면 읽기가 읽을 글자는 단추 이름뿐이다.
    const spoken = [...row.querySelectorAll("*")].filter((el) => el.children.length === 0 && el.textContent !== "" && el.closest("[aria-hidden=true]") === null);
    expect(spoken).toEqual([]);
  });
});

describe("이어진 글", () => {
  it("하나면 수를 안 붙이고, 가리지 않은 글이 사이에 있으면 따로 선다", async () => {
    // 마지막 글은 바로 앞의 가린 글과 같은 사람이 같은 분에 쓴 것이다.
    open([loud(1), say(2, PEER, "네"), loud(3), say(4, LOUD, "가리지 않은 글이에요", { createdAtMs: loud(3).createdAtMs + 1_000 })], hiding(ids(1, 3)));
    await settle();
    expect(screen.getAllByRole("button", { name: "신고한 글 보기" })).toHaveLength(2);
    expect(screen.queryByTestId("hidden-count")).toBeNull();
    // 바로 다음의 가리지 않은 글은 제 이름을 세운다.
    expect(rows().at(-1)!.textContent).toContain(MARK.name);
  });

  it("여기까지 읽음 줄에서 끊는다", async () => {
    open([loud(1), loud(2)], hiding(ids(1, 2)), { lastReadSeq: 1, unreadCount: 1 });
    await settle();
    expect(screen.getAllByRole("button", { name: "신고한 글 보기" })).toHaveLength(2);
  });

  it("겹쳐 들어간 글로 건너뛰면 대신 서 있는 줄로 간다", async () => {
    open(talk, hiding(ids(2, 3, 4)));
    await settle();
    const box = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 10, bottom: 50, left: 0, right: 300, width: 300, height: 40 } as DOMRect);
    const landed: (string | undefined)[] = [];
    const options = { onLand: (row: HTMLElement) => landed.push(row.dataset.seq), schedule: () => 0, cancel: () => undefined };
    watchForMessage(3, options);
    watchForMessageId(messageId(2), options);
    box.mockRestore();
    expect(landed).toEqual(["4", "4"]);
  });
});

describe("보기와 다시 가리기", () => {
  it("누르면 그 자리에서 묶음이 펴지고, 이름 옆에 표시가 남고, 끝의 「다시 가리기」로 가려진다", async () => {
    open(talk, hiding(ids(2, 3, 4)));
    await settle();
    fireEvent.click(hidden()[0]!);
    await settle();
    expect(rows().map((row) => row.dataset.seq)).toEqual(["1", "2", "3", "4", "5"]);
    expect(leaks()).toEqual(SHOWN);
    // 이름이 선 줄마다 그 옆에 작은 깃발이 남는다. 신고하지 않은 사람의 이름 옆에는 없다.
    const named = [...document.querySelectorAll<HTMLElement>('[data-testid="bubble-name"]')].map((name) => [name.textContent!.includes(MARK.name), name.querySelector('[role="img"][aria-label="신고한 글"]') !== null]);
    expect(named.length).toBeGreaterThan(2);
    for (const [reported, marked] of named) expect(marked).toBe(reported);
    const close = screen.getAllByRole("button", { name: "다시 가리기" });
    expect(close).toHaveLength(1);
    expect(close[0]!.closest<HTMLElement>("[data-seq]")!.dataset.seq).toBe("4");
    fireEvent.click(close[0]!);
    await settle();
    expect(leaks()).toEqual([]);
  });

  it("펼친 것은 기기에 적지 않고, 다른 방에 갔다 오면 가려져 있다", async () => {
    const view = open(talk, hiding(ids(2, 3, 4)));
    await settle();
    fireEvent.click(hidden()[0]!);
    await settle();
    expect(leaks()).not.toEqual([]);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(messageId(4));
    const other = "00000000-0000-7000-8000-000000000202";
    view.again([say(1, PEER, "다른 방", { channelId: other })], hiding(ids(2, 3, 4)));
    view.again(talk, hiding(ids(2, 3, 4)));
    await settle();
    expect(hidden()).toHaveLength(1);
    expect(leaks()).toEqual([]);
  });

  it("펼친 뒤 초점은 첫 글로, 다시 가리면 가린 글로 간다", async () => {
    open(talk, hiding(ids(2, 3, 4)));
    await settle();
    hidden()[0]!.focus();
    fireEvent.click(hidden()[0]!);
    await act(async () => { await new Promise((done) => requestAnimationFrame(done)); });
    expect(document.activeElement?.closest<HTMLElement>("[data-seq]")?.dataset.seq).toBe("2");
  });
});

describe("이름이 따로 실려 오는 자리", () => {
  it("답장에 인용된 글: 이름 없이 「답장」과 무늬만 선다. 누르면 그 자리에서 펴지고 다시 가려진다", async () => {
    const quoting = say(9, ME, "그 말은 여기서 하지 않으면 좋겠어요.", { replyToId: messageId(2), replyTo: { id: messageId(2), seq: 2, authorMemberId: LOUD, type: "text", body: MARK.body, state: "sent" } });
    const view = open([quoting], hiding([]));
    await settle();
    expect(leaks()).toEqual([MARK.body, MARK.name]);
    view.again([quoting], hiding(ids(2)));
    await settle();
    expect(leaks()).toEqual([]);
    const quote = screen.getByRole("button", { name: "신고한 글 보기" });
    expect(quote.dataset.kind).toBe("hidden");
    expect(quote.textContent).toMatch(/^답장/);
    fireEvent.click(quote);
    await settle();
    expect(leaks()).toEqual([MARK.body, MARK.name]);
    fireEvent.click(screen.getByTestId("hidden-quote-close"));
    await settle();
    expect(leaks()).toEqual([]);
  });

  it("스레드의 얼굴: 가린 답글을 쓴 사람은 요약에 서지 않는다. 답글을 아직 안 받았어도 그렇다", async () => {
    const root = say(10, PEER, "제가 이야기해 볼게요.", { thread: { reply_count: 2, last_reply_seq: 12, last_reply_at: say(12, PEER, "").createdAtMs, participant_ids: [LOUD, PEER], participant_count: 2 } });
    const replies = [loud(11, { rootId: messageId(10) }), say(12, PEER, "네", { rootId: messageId(10) })];
    const faces = () => screen.queryAllByTestId("thread-face").map((face) => face.textContent);
    const view = open([root, ...replies], hiding([]));
    await settle();
    expect(faces()).toEqual(["숨", "도"]);
    view.again([root, ...replies], hiding(ids(11)));
    await settle();
    expect(faces()).toEqual(["도"]);
    expect(screen.getByTestId("thread-count").textContent).toBe("답글 2개");
    // 옛 글로 건너뛴 창: 첫 글만 있고 답글은 아직 없다.
    view.again([root], hiding(ids(11)));
    await settle();
    expect(faces()).toEqual([]);
    // 그 스레드의 것일 수 없는 글을 신고한 사람에게는 얼굴이 그대로다.
    view.again([root], hiding(ids(3)));
    await settle();
    expect(faces()).toEqual(["숨", "도"]);
  });

  it("에이전트의 글에 붙는 「○○ 님 요청」의 이름도 글과 함께 가려진다", async () => {
    const stub = { id: messageId(800), role: "origin" as const, kind: "message" as const, ordinal: 0 };
    const sent = say(20, BOT, MARK.body, { refs: [stub], resolvedRefs: [{ id: stub.id, role: "origin", kind: "message", state: "ready", onBehalfOfMemberId: ASKER, channelId: CH, messageId: messageId(2), seq: 2 }] } as never);
    const channels = [{ id: CH, workspaceId: "w", kind: "public" as const, name: "제품", muted: false }];
    const view = open([sent], hiding([]), { channels });
    await settle();
    expect(leaks()).toEqual([MARK.body, MARK.asker]);
    view.again([sent], hiding(ids(20)));
    await settle();
    expect(leaks()).toEqual([]);
    // 부탁한 글만 신고했으면 에이전트의 글은 남고, 부탁한 사람의 이름만 빠진다.
    view.again([sent], hiding(ids(2)));
    await settle();
    expect(leaks()).toEqual([MARK.body]);
  });

  it("에이전트의 답에 붙는 「쓴 앱」 꼬리: 시킨 글을 신고했으면 누구의 명의로 썼는지는 말하지 않는다. 낭독도 같다", async () => {
    const RUN = messageId(700);
    const plugin = { pluginId: "linear", name: "Linear", version: "1", description: "", official: true, recommended: false, recommendedFor: [], installed: true, enabled: true, egressDomains: [] };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/plugins")) return new Response(JSON.stringify({ plugins: [plugin] }));
      if (url.includes(`/agent-runs/${RUN}`)) return new Response(JSON.stringify({ id: RUN, workspaceId: "w", agentMemberId: BOT, channelId: CH, status: "succeeded", stepCount: 1, maxSteps: 4, createdAtMs: 1, updatedAtMs: 1, appsUsed: [{ pluginId: "linear", tool: "search_issues", calls: 2 }] }));
      return new Response("{}", { status: 404 });
    }));
    const answer = say(3, BOT, "일정을 찾아 정리했어요.", {
      replyToId: messageId(2), replyTo: { id: messageId(2), seq: 2, authorMemberId: LOUD, type: "text", body: "일정 찾아 줘", state: "sent" },
      props: { source: "hermes_gateway", status: "succeeded", run_id: RUN },
    });
    const view = open([loud(2), answer], hiding([]));
    const tail = () => screen.getByTestId("apps-used-line").closest<HTMLElement>("[data-seq]")!.outerHTML;
    await waitFor(() => expect(tail()).toContain(`${MARK.name} 명의로 썼어요`));
    view.again([loud(2), answer], hiding(ids(2)));
    await settle();
    expect(leaks()).toEqual([]);
    expect(tail()).toContain("Linear");
  });
});

describe("스레드", () => {
  const thread = (root: Message, value: HiddenReports, client = quietClient()) =>
    within(
      <ThreadPanel workspaceId="w" channelId={CH} root={root} directory={directory} channels={[]} actions={actions as never} realtime={null as never} onClose={() => undefined} />,
      { locale: ko, value, client }
    );
  beforeEach(() => {
    const replies = [loud(11, { rootId: messageId(10) }), loud(12, { rootId: messageId(10) }), say(13, PEER, "네", { rootId: messageId(10) })];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/replies") ? new Response(JSON.stringify({ messages: replies })) : new Response("{}", { status: 404 })));
  });

  it("답글도 겹쳐서 가려지고, 첫 글을 신고했으면 첫 글이 가려진다. 펼치고 다시 가릴 수 있다", async () => {
    const client = quietClient();
    const root = loud(10);
    const view = render(thread(root, hiding([]), client));
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(leaks()).toEqual(SHOWN);
    view.rerender(thread(root, hiding(ids(10, 11, 12)), client));
    await settle();
    expect(leaks()).toEqual([]);
    // 첫 글은 답글과 겹치지 않는다: 사이에 「답글 N개」 줄이 있다.
    expect(screen.getAllByRole("button", { name: /^신고한 글/ }).map((button) => button.getAttribute("aria-label"))).toEqual(["신고한 글 보기", "신고한 글 2개 보기"]);
    fireEvent.click(hidden()[1]!);
    await settle();
    expect(leaks()).toEqual(SHOWN);
    fireEvent.click(screen.getByRole("button", { name: "다시 가리기" }));
    await settle();
    expect(leaks()).toEqual([]);
  });

  it("목록을 모르는 동안에는 첫 글도 답글도 비치지 않는다", async () => {
    const client = quietClient();
    const view = render(thread(loud(10), hiding([], { book: null }), client));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await settle();
    expect(leaks()).toEqual([]);
    view.rerender(thread(loud(10), hiding([]), client));
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(leaks()).toEqual(SHOWN);
  });

  it("부탁한 글의 스레드에 선 팀 AI의 승인 카드: 부탁한 글을 신고했으면 「요청」 줄이 비고, 사유와 정하는 단추는 그대로다", async () => {
    const card = say(11, BOT, "채널을 만들까요?", {
      rootId: messageId(10), type: "approval_request",
      props: {
        approval_id: messageId(701), action_type: "workspace_action", status: "pending", title: "채널 만들기", is_reversible: true,
        action: { id: "channel.create", rows: [{ label: "채널 이름", value: "ideas" }], rationale: "아이디어 채널이 필요하대요", required_role: "member" },
        proposed_via: { kind: "team_ai", requester_id: LOUD, requester_name: MARK.name },
      },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/replies") ? new Response(JSON.stringify({ messages: [card] })) : new Response("{}", { status: 404 })));
    const client = quietClient();
    const root = say(10, LOUD, "채널 하나 만들어 줘");
    const view = render(thread(root, hiding([]), client));
    const details = await screen.findByTestId<HTMLDetailsElement>("request-bundle-details");
    act(() => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    expect(screen.getByTestId("approval-team-ai").textContent).toContain(`제안 · 요청: ${MARK.name}`);
    const reason = () => screen.getByTestId("approval-action-rationale").textContent;
    const said = reason();
    const buttons = () => screen.getAllByTestId("agent-card").flatMap((one) => [...one.querySelectorAll("[data-decision]")].map((button) => button.textContent));
    const before = buttons();
    expect(before.length).toBeGreaterThan(0);
    view.rerender(thread(root, hiding(ids(10)), client));
    await settle();
    expect(leaks()).toEqual([]);
    expect(screen.queryByTestId("approval-team-ai")).toBeNull();
    // 도우미가 쓴 사유라는 이름표까지 그대로다: 카드가 도우미의 것이 아닌 것처럼 바뀌지 않는다.
    expect([reason(), buttons()]).toEqual([said, before]);
  });
});

describe("목록을 아직 모를 때", () => {
  it("글을 그리지 않고 뼈대만 선다. 답이 오면 신고한 글은 가려진 채로 선다", async () => {
    const view = open(talk, hiding([], { book: null }));
    await settle();
    expect(rows()).toEqual([]);
    expect(leaks()).toEqual([]);
    view.again(talk, hiding(ids(2, 3, 4)));
    await settle();
    expect([rows().length, leaks()]).toEqual([3, []]);
    view.again(talk, hiding(ids(2)));
    await settle();
    expect(rows()).toHaveLength(5);
  });
});

describe("지운 글과 시스템 줄", () => {
  it("쓴 사람이 지운 글을 신고했으면 이름 없이 가려지고, 이웃한 지운 글에 섞이지 않는다", async () => {
    const gone = { state: "deleted" as const, body: undefined, props: {}, attachments: [] };
    open([loud(1, gone), loud(2, gone), say(3, PEER, "네")], hiding(ids(2)));
    await settle();
    expect(rows().map((row) => [row.dataset.seq, row.dataset.hiddenMark ?? null])).toEqual([["1", null], ["2", "reported"], ["3", null]]);
    expect(rows()[0]!.textContent).toContain("삭제된 메시지");
  });

  it("시스템 줄도 신고했으면 가려지고, 펼치면 「다시 가리기」가 옆에 선다", async () => {
    const line = say(1, LOUD, `${MARK.name} 님이 ${MARK.body}`, { type: "system" });
    const view = open([line], hiding([]));
    await settle();
    expect(leaks()).toEqual([MARK.body, MARK.name, MARK.handle]);
    view.again([line], hiding(ids(1)));
    await settle();
    expect(leaks()).toEqual([]);
    fireEvent.click(hidden()[0]!);
    await settle();
    expect(leaks()).toEqual([MARK.body, MARK.name, MARK.handle]);
    fireEvent.click(screen.getByRole("button", { name: "다시 가리기" }));
    await settle();
    expect(leaks()).toEqual([]);
  });
});

describe("차단한 사람", () => {
  const origin = (requester: string, target = 2) => {
    const stub = { id: messageId(800), role: "origin" as const, kind: "message" as const, ordinal: 0 };
    return { refs: [stub], resolvedRefs: [{ id: stub.id, role: "origin", kind: "message", state: "ready", onBehalfOfMemberId: requester, channelId: CH, messageId: messageId(target), seq: target }] } as never;
  };

  it("쓴 글 · 부탁한 글 · 인용 · 스레드의 얼굴에서 함께 가려지고, 누르면 보인다", async () => {
    const root = say(10, PEER, "제가 이야기해 볼게요.", { thread: { reply_count: 2, last_reply_seq: 12, last_reply_at: say(12, PEER, "").createdAtMs, participant_ids: [LOUD, PEER], participant_count: 2 } });
    const quoting = say(9, ME, "네", { replyToId: messageId(2), replyTo: { id: messageId(2), seq: 2, authorMemberId: LOUD, type: "text", body: MARK.body, state: "sent" } });
    const talk = [loud(2), loud(3), say(5, BOT, MARK.body, origin(ASKER)), quoting, root];
    const view = open(talk, hiding([]));
    await settle();
    expect(leaks()).toEqual(expect.arrayContaining([...SHOWN, MARK.asker]));
    view.again(talk, blocking([LOUD, ASKER]));
    await settle();
    expect(leaks()).toEqual([]);
    expect(rows()[0]!.dataset.hiddenMark).toBe("blocked");
    expect(rows()[0]!.querySelector(".hidden-face[data-mark=blocked] svg.lucide-ban")).not.toBeNull();
    expect(screen.queryAllByTestId("thread-face").map((face) => face.textContent)).toEqual(["도"]);
    expect(screen.getByTestId("thread-count").textContent).toBe("답글 2개");
    fireEvent.click(screen.getByRole("button", { name: "차단한 사람의 글 3개 보기" }));
    await settle();
    expect(leaks()).toContain(MARK.body);
    expect(document.querySelector('[role="img"][aria-label="차단한 사람의 글"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "다시 가리기" }));
    await settle();
    expect(leaks()).toEqual([]);
  });

  it("신고한 글과 나란히 있어도 같은 표시끼리만 겹친다", async () => {
    const reported = say(3, PEER, "신고한 말");
    open([loud(1), loud(2), reported, say(4, PEER, "네")], blocking([LOUD], { book: { reported: new Set([messageId(3)]), blocked: new Set([LOUD]) } }));
    await settle();
    expect(rows().map((row) => [row.dataset.seq, row.dataset.hiddenMark ?? null])).toEqual([["2", "blocked"], ["3", "reported"], ["4", null]]);
  });

  it("승인 카드는 그대로 서고, 부탁한 사람의 이름만 빠진다", async () => {
    const card = say(11, BOT, "채널을 만들까요?", {
      type: "approval_request",
      props: {
        approval_id: messageId(701), action_type: "workspace_action", status: "pending", title: "채널 만들기", is_reversible: true,
        action: { id: "channel.create", rows: [{ label: "채널 이름", value: "ideas" }], rationale: "아이디어 채널이 필요하대요", required_role: "member" },
        proposed_via: { kind: "team_ai", requester_id: LOUD, requester_name: MARK.name },
      },
    });
    const view = open([card], hiding([]));
    await settle();
    const buttons = () => [...document.querySelectorAll("[data-decision]")].map((button) => button.textContent);
    await waitFor(() => expect(buttons().length).toBeGreaterThan(0));
    const before = buttons();
    view.again([card], blocking([LOUD]));
    await settle();
    expect(leaks()).toEqual([]);
    expect([hidden().length, buttons()]).toEqual([0, before]);
  });

  it("막힌 1:1을 직접 열면 옛 글이 보인다. 그 안에서 신고한 글은 가려진 채다", async () => {
    const value = blocking([LOUD], { book: { reported: new Set([messageId(3)]), blocked: new Set([LOUD]) } });
    const talk = [loud(2), say(3, LOUD, "신고한 말")];
    render(within(<OpenRoom open><Timeline messages={talk} directory={directory} channelKind="dm" status="ready" reachedStart actions={actions} /></OpenRoom>, { locale: ko, value }));
    await settle();
    expect(leaks()).toContain(MARK.body);
    expect(document.body.textContent).not.toContain("신고한 말");
    expect(hidden().map((one) => one.getAttribute("aria-label"))).toEqual(["신고한 글 보기"]);
  });

  it("「입력 중」은 서지 않는다. 다른 사람의 것은 선다", async () => {
    resetTyping();
    const typing = (id: string) => recordTyping({ type: "ephemeral.typing", v: 1, ts: Date.now(), payload: { channel_id: CH, member_id: id, expires_at: Date.now() + 5_000 } } as never);
    const shown = () => screen.queryAllByTestId("typing-row").length;
    const view = open([say(1, PEER, "네")], hiding([]), { typingChannelId: CH });
    act(() => typing(LOUD));
    await settle();
    expect(shown()).toBeGreaterThan(0);
    view.again([say(1, PEER, "네")], blocking([LOUD]), { typingChannelId: CH });
    await settle(500);
    expect(shown()).toBe(0);
    act(() => typing(PEER));
    await settle();
    expect(shown()).toBeGreaterThan(0);
    resetTyping();
  });
});
