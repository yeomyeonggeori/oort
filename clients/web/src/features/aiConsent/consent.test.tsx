// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "@momo/core/testkit";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { AiConsents } from "@momo/core/features/aiConsent/api";
import type { MembershipRole, Message, RosterMember } from "@momo/core/lib/api";
import "@/lib/coreHost";
import { applyLogin, getCurrentSlot } from "@/lib/session";
import { SessionProvider } from "@/app/session";
import { koreanLocale } from "@/testing/koLocale";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { Composer } from "@/features/chat/Composer";
import { openDraftsForSignIn, readDraft, readStoredSends } from "@/features/chat/draftStore";
import { adoptSentAttachments, peekSent, resetAttachmentDraftsForTest, surfaceKey } from "@/features/attachments/draftStore";
import { acquireSendLine } from "@/features/timeline/sendLine";
import { ThreadComposer } from "@/features/timeline/ThreadComposer";
import { useTimeline } from "@/features/timeline/useTimeline";
import { ConsentSection } from "@/features/settings/ConsentSection";
import { ConsentProvider } from "./ConsentProvider";
import { ConsentNote } from "./ConsentNote";
import { ConsentTask } from "./TeamConsent";

const ko = await koreanLocale();
const ws = "00000000-0000-7000-8000-000000000001";
const ch = "00000000-0000-7000-8000-000000000002";
const me = "00000000-0000-7000-8000-000000000003";
const key = "company:openai";
const viewer = {id: me, workspaceId: ws, displayName: "유진", handle: "me", kind: "human" as const};
const agent = {...viewer, id: "bot", displayName: "코메토", handle: "com", status: "active", kind: "agent",
  createdAtMs: 1, updatedAtMs: 1, channelIds: [ch], channelCount: 1, capabilities: [], aiConsentTargets: [{key}]} satisfies RosterMember & {aiConsentTargets: {key: string}[]};
const session = {member: viewer, accessToken: "test", refreshToken: "test", realtimeWebSocketUrl: "wss://example.test/ws"};
const message = {id: "sent", channelId: ch, seq: 1, type: "text", authorMemberId: me, createdAtMs: 1, hlcTs: 1, hlcCount: 1} as Message;
let data: AiConsents;
let root: Root;
let host: HTMLElement;
let client: QueryClient;
let role: MembershipRole;
let refuse: boolean | "empty" = false;
let failSave = false;
let failPost = false;
let denyRead = false;
/** 글 보내기에 서버가 잠깐 돌려주는 상태. 200이면 받는다. */
let postStatus = 200;
let postGate: Promise<void> | undefined;
let readGate: Promise<void> | undefined;
let readStatus: number;
const requests: string[] = [];
const puts: {surface: string; choices: {allowed: boolean}[]}[] = [];
const posts: {clientMsgId: string; body: string; attachmentIds?: string[]}[] = [];
const fetchRoster = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("@momo/core/lib/api")>(), fetchRoster,
  fetchMessages: async () => ({messages: []}), fetchReactionSnapshot: async () => ({reactions: []}),
  fetchChannelPins: async () => ({pins: []}), fetchMessageUnfurls: async () => ({unfurls: []}),
}));
vi.mock("@momo/core/features/scheduled/api", async importOriginal => ({
  ...await importOriginal<typeof import("@momo/core/features/scheduled/api")>(), listAllScheduledMessages: async () => [],
}));

function Chat({recipient = agent, channel = false, room = ch}: {room?: string; recipient?: RosterMember; channel?: boolean}) {
  const timeline = useTimeline(null, ws, room, me);
  return <>
    <Composer workspaceId={ws} channelId={room} channels={[]} directory={makeDirectory([recipient])}
      channelLabel={recipient.displayName} recipient="person" dmAgent={channel ? null : recipient} quote={null}
      onCancelQuote={() => undefined} onSend={timeline.send} />
    <output>{timeline.pending.map(row => row.status).join(" ")}</output>
    <ConsentNote message={message} isAgent={false} />
  </>;
}

async function render(page = <Chat />, withConsent = true) {
  fetchRoster.mockResolvedValue([{...viewer, status: "active", role}, agent]);
  await act(async () => root.render(<QueryClientProvider client={client}>
    <LocaleProvider locale={ko}><MemoryRouter><OpenAgentProfileContext.Provider value={() => undefined}>
      <SessionProvider value={{workspaceId: ws, session, realtime: null, connStatus: "connected",
        logout: () => undefined, replaceSessionMember: () => undefined}}>
        {withConsent ? <ConsentProvider viewer={viewer}>{page}</ConsentProvider> : page}
      </SessionProvider>
    </OpenAgentProfileContext.Provider></MemoryRouter></LocaleProvider>
  </QueryClientProvider>));
  await settle();
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
const input = () => host.querySelector<HTMLTextAreaElement>("textarea")!;
const cards = () => host.querySelectorAll('[data-testid="consent-card"]');
const button = (label: string) => [...host.querySelectorAll("button")].find(item => item.textContent === label)!;
const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", {bubbles: true}));
  });
}
async function enter() {
  await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true, cancelable: true})); });
  await settle();
}
async function press(target: HTMLElement) {
  await act(async () => target.click());
  await settle();
}
beforeEach(() => {
  Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
  localStorage.clear();
  sessionStorage.clear();
  resetAttachmentDraftsForTest();
  applyLogin(session);
  openDraftsForSignIn(me, getCurrentSlot());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  data = {mode: "on", onAt: null, disconnected: [], unavailable: [],
    recipients: [{key, label: "OpenAI", allowed: null, agents: [], noticeVersion: 1, decidedAt: null, companyUnknown: false}]};
  role = "member";
  refuse = false;
  failSave = false;
  failPost = denyRead = false;
  posts.length = puts.length = requests.length = 0;
  readGate = postGate = undefined;
  readStatus = postStatus = 200;
  fetchRoster.mockClear();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    requests.push((init.method ?? "GET") + " " + String(url));
    if (String(url).endsWith("/ai-consents")) {
      if (readGate) await readGate;
      if (readStatus !== 200) return Response.json({}, {status: readStatus});
      if (denyRead) return Response.json({}, {status: 403});
      if (init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        puts.push(body);
        if (failSave) return Response.json({}, {status: 500});
        data = {...data, recipients: [{...data.recipients[0], allowed: body.choices[0].allowed}]};
      }
      return Response.json(data);
    }
    if (String(url).endsWith("/messages") && init.method === "POST") {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      if (postGate) await postGate;
      if (failPost) return Response.json({}, {status: 400});
      if (postStatus === 422) return Response.json({error: {code: "message_word_blocked", words: ["월급  도둑"]}}, {status: 422});
      if (postStatus !== 200) return Response.json({}, {status: postStatus});
      if (refuse) {
        const targets = refuse === "empty" ? [] : [{key}];
        refuse = false;
        data = {...data, recipients: [{...data.recipients[0], allowed: null, noticeVersion: 2}]};
        return Response.json({error: {code: "ai_consent_required", targets}}, {status: 409});
      }
      return Response.json({...message, body: body.body});
    }
    return Response.json({});
  }));
});
afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  client.clear();
  host.remove();
  vi.unstubAllGlobals();
});

it("off면 허락 기능이 없는 입력칸과 요청 수와 순서가 같아요", async () => {
  async function send() {
    await type("안녕");
    const start = requests.length;
    fetchRoster.mockClear();
    await enter();
    expect(fetchRoster).not.toHaveBeenCalled();
    return requests.slice(start);
  }
  await render(<Chat />, false);
  const baseline = await send();
  expect(baseline).toHaveLength(1);
  expect(baseline[0]).toMatch(/^POST .*messages$/);
  data.mode = "off";
  role = "admin";
  await render(<><Chat /><ConsentSection offline={false} /><ConsentTask offline={false} />
    <ConsentNote message={{...message, props: {aiConsentOmittedCount: 3}}} isAgent /></>);
  expect(await send()).toEqual(baseline);
  expect(cards()).toHaveLength(0);
  expect(toggle()).toBeNull();
  expect(host.textContent).not.toContain("AI와 내 글");
  expect(host.textContent).not.toContain("빼고 봤어요");
  expect(puts).toHaveLength(0);
  expect(posts).toHaveLength(2);
});

it("off 상태를 읽어도 명부를 따로 읽지 않아요", async () => {
  data.mode = "off";
  await render(<ConsentTask offline={false} />);
  expect(fetchRoster).not.toHaveBeenCalled();
});

it.each(["off", "on"] as const)("첫 조회를 기다려 %s 응답으로 한 번만 이어 가요", async mode => {
  const gate = createDeferred<void>();
  readGate = gate.promise;
  data.mode = mode;
  await render();
  await type("기다려요");
  await enter();
  await enter();
  expect(input().value).toBe("기다려요");
  expect(host.querySelector('[data-testid="composer-send"]')?.getAttribute("aria-busy")).toBe("true");
  expect(host.querySelector('[data-testid="composer-send"] [data-button-busy-spinner]')).not.toBeNull();
  expect(cards()).toHaveLength(0);
  expect(posts).toHaveLength(0);
  await act(async () => gate.resolve());
  await settle();
  expect(requests.filter(r => r.endsWith("/ai-consents"))).toHaveLength(1);
  expect(posts).toHaveLength(mode === "off" ? 1 : 0);
  expect(cards()).toHaveLength(mode === "off" ? 0 : 1);
  expect(input().value).toBe(mode === "off" ? "" : "기다려요");
});

it("2초 뒤 보내고 뒤늦은 응답에는 또 보내지 않아요", async () => {
  const gate = createDeferred<void>();
  readGate = gate.promise;
  await render();
  await type("한 번만");
  vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
  await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true})); });
  await act(async () => vi.advanceTimersByTimeAsync(1999).then(() => undefined));
  expect(posts).toHaveLength(0);
  await act(async () => vi.advanceTimersByTimeAsync(1).then(() => undefined));
  expect(posts).toHaveLength(1);
  vi.useRealTimers();
  await act(async () => gate.resolve());
  await settle();
  expect(posts).toHaveLength(1);
  expect(cards()).toHaveLength(0);
});

it("조회 중 바꾼 글은 보내지 않아요", async () => {
  const gate = createDeferred<void>();
  readGate = gate.promise;
  data.mode = "off";
  await render();
  await type("처음");
  await enter();
  await type("수정");
  await act(async () => gate.resolve());
  await settle();
  expect(input().value).toBe("수정");
  expect(posts).toHaveLength(0);
});

it.each([true, false])("조회 500이면 바로 보내고 409일 때만 물어요 (%s)", async conflict => {
  readStatus = 500;
  refuse = conflict;
  await render();
  readStatus = 200;
  await type("처음");
  await enter();
  expect(posts).toHaveLength(1);
  expect(cards()).toHaveLength(conflict ? 1 : 0);
  expect(input().value).toBe(conflict ? "처음" : "");
  expect(host.textContent).not.toContain("받는 곳을 다시 확인");
  expect(requests.filter(r => r.endsWith("/ai-consents"))).toHaveLength(conflict ? 2 : 1);
});

it("첫 조회가 403이어도 글은 평소처럼 보내요", async () => {
  denyRead = true;
  await render();
  await type("전송");
  await enter();
  expect(posts).toHaveLength(1);
  expect(cards()).toHaveLength(0);
});

it("본인 조회가 404일 때만 기기 카드가 열려요", async () => {
  readStatus = 404;
  await render();
  await type("옛 서버");
  await enter();
  expect(cards()).toHaveLength(1);
  expect(posts).toHaveLength(0);
  await press(button("허락하고 보내기"));
  expect(puts).toHaveLength(0);
  expect(posts).toHaveLength(1);
});

it.each(["off", "asking", "on", "pending", "missing", "failed"] as const)("사람끼리의 채널 글은 허락을 거치지 않아요 (%s)", async mode => {
  if (mode === "pending") readGate = createDeferred<void>().promise;
  else if (mode === "missing") readStatus = 404;
  else if (mode === "failed") readStatus = 500;
  else data.mode = mode;
  await render(<Chat channel />);
  const handle = acquireSendLine({workspaceId: ws, memberId: me, slot: getCurrentSlot()});
  const track = vi.spyOn(handle.line.consent, "track");
  try {
    await type("일반 채널 글");
    const start = requests.length;
    fetchRoster.mockClear();
    await enter();
    expect(requests.slice(start)).toEqual([expect.stringMatching(/^POST .*messages$/)]);
    expect(fetchRoster).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    expect(cards()).toHaveLength(0);
  } finally {
    track.mockRestore();
    handle.release();
  }
});

it("채널에서 이름만 부르면 409 뒤에 카드가 열려요", async () => {
  refuse = true;
  await render(<Chat channel />);
  await type("  코메토 정리해 줘  ");
  await enter();
  expect(posts).toHaveLength(1);
  expect(cards()).toHaveLength(1);
  expect(input().value).toBe("  코메토 정리해 줘  ");
  await press(button("허락하고 보내기"));
  expect(posts[1]).toEqual(posts[0]);
});

it("첫 부탁은 한 장, Enter와 취소는 초안과 첨부를 남겨요", async () => {
  const tray = surfaceKey(ws, ch, undefined, getCurrentSlot());
  adoptSentAttachments(tray, [{id: "file", name: "문서", mime: "text/plain", sizeBytes: 10}]);
  await render();
  await type("같이 봐 줘");
  await enter();
  expect(cards()).toHaveLength(1);
  expect(cards()[0].textContent).toContain("OpenAI");
  expect(cards()[0].textContent).toContain("팀의 답에도 내 글을 써요.");
  expect(cards()[0].textContent).not.toContain("자동 요약");
  await press(button("자세히"));
  expect(cards()[0].textContent).toContain("자동 요약");
  await enter();
  const event = new KeyboardEvent("keydown", {key: "Enter", bubbles: true, cancelable: true});
  button("허락하고 보내기").dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  await press(button("취소"));
  expect(cards()).toHaveLength(0);
  expect(input().value).toBe("같이 봐 줘");
  expect(peekSent(tray).attachmentIds).toEqual(["file"]);
  expect(puts).toHaveLength(0);
  expect(posts).toHaveLength(0);
});

it("허락 뒤 전송 한 번, 본인에게만 설정으로 가는 기록을 보여요", async () => {
  await render();
  await type("내일 일정");
  await enter();
  expect(posts).toHaveLength(0);
  const allow = button("허락하고 보내기");
  await act(async () => { allow.click(); allow.click(); });
  await settle();
  expect(puts.map(p => p.surface)).toEqual(["composer"]);
  expect(posts.map(p => p.body)).toEqual(["내일 일정"]);
  expect(input().value).toBe("");
  expect(host.querySelector('a[href="/settings?section=aiConsent"]')?.textContent).toContain("OpenAI");
});

it("409면 실패 없이 글과 첨부를 돌리고 같은 열쇠로 다시 보내요", async () => {
  data.recipients[0].allowed = true;
  refuse = true;
  const tray = surfaceKey(ws, ch, undefined, getCurrentSlot());
  adoptSentAttachments(tray, [{id: "file", name: "일정", mime: "text/plain", sizeBytes: 10}]);
  await render();
  await type("  다시 봐 줘 ");
  const handle = acquireSendLine({workspaceId: ws, memberId: me, slot: getCurrentSlot()});
  const failed: string[] = [];
  const unsubscribe = handle.line.subscribe(() => {
    for (const row of handle.line.rowsFor(ch)) if (row.status === "failed") failed.push(row.clientMsgId);
  });
  try { await enter(); } finally { unsubscribe(); handle.release(); }
  expect(failed).toEqual([]);
  expect(posts).toHaveLength(1);
  expect(input().value).toBe("  다시 봐 줘 ");
  expect(peekSent(tray).attachmentIds).toEqual(["file"]);
  expect(host.querySelector("output")?.textContent).toBe("");
  expect(cards()).toHaveLength(1);
  await press(button("허락하고 보내기"));
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
});

it.each([true, false])("저장 실패면 스위치를 %s로 되돌려요", async checked => {
  data.recipients[0].allowed = checked;
  failSave = true;
  await render(<ConsentSection offline={false} />);
  await press(toggle());
  expect(puts[0].choices[0].allowed).toBe(!checked);
  expect(toggle().getAttribute("aria-checked")).toBe(String(checked));
  expect(host.textContent).toContain("못 바꿨어요");
});

it.each(["admin", "member"] as const)("시작 날짜와 답한 수를 관리자에게만 보여요 (%s)", async who => {
  role = who;
  data.mode = "asking";
  data.onAt = "2027-02-01T00:00:00Z";
  data.answeredCount = 3;
  await render(<ConsentSection offline={false} />);
  expect(!!host.querySelector('input[type="datetime-local"]')).toBe(who === "admin");
  expect(host.textContent?.includes("답한 사람 3명")).toBe(who === "admin");
});

it("처리할 일은 한 번만 답해요", async () => {
  await render(<ConsentTask offline={false} />);
  await press(button("안 하기"));
  expect(puts[0]).toMatchObject({surface: "inbox", choices: [{allowed: false}]});
  expect(button("안 하기")).toBeUndefined();
});

it("서버가 수를 준 답만 한 줄이 있어요", async () => {
  await render(<><ConsentNote message={message} isAgent />
    <ConsentNote message={{...message, props: {aiConsentOmittedCount: 1}}} isAgent /></>);
  expect(host.textContent).toBe("글 1개는 빼고 봤어요");
});

it("허락 뒤 전송만 실패하면 원래 글과 키를 두고 허락은 다시 묻지 않아요", async () => {
  await render();
  failPost = true;
  await type("다시 보내기");
  await enter();
  await press(button("허락하고 보내기"));
  expect(input().value).toBe("다시 보내기");
  expect(cards()).toHaveLength(0);
  expect(host.textContent).toContain("전송 실패");
  failPost = false;
  await enter();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(puts).toHaveLength(1);
});

it("읽기 거절 뒤에는 카드를 숨기고 초안을 지켜요", async () => {
  await render();
  await type("내용");
  await enter();
  expect(cards()).toHaveLength(1);
  denyRead = true;
  await act(async () => { await client.invalidateQueries({queryKey: ["ai-consents", ws, me]}); });
  expect(cards()).toHaveLength(0);
  await enter();
  expect(input().value).toBe("내용");
  expect(posts).toHaveLength(0);
  expect(puts).toHaveLength(0);
});

it("스레드에서 허락을 다시 물어도 같은 답글 자리와 열쇠를 써요", async () => {
  data.recipients[0].allowed = true;
  refuse = true;
  await render(<ThreadComposer workspaceId={ws} channelId={ch} rootId="root" directory={makeDirectory([agent])}
    channels={[]} rowsShown onSent={() => undefined} />);
  await type("@com 대화 정리");
  await enter();
  expect(cards()).toHaveLength(1);
  expect(input().value).toBe("@com 대화 정리");
  await press(button("허락하고 보내기"));
  expect(posts).toHaveLength(2);
  expect(posts[1]).toMatchObject({rootId: "root", clientMsgId: posts[0].clientMsgId});
});

it("인박스 답글의 대상을 서버가 처음 알려 주면 실패 표시 없이 다시 물어요", async () => {
  refuse = true;
  await render(<ThreadComposer workspaceId={ws} channelId={ch} rootId="inbox" directory={makeDirectory([agent])}
    channels={[]} onSent={() => undefined} />);
  await type("  일반 답글 ");
  await enter();
  expect(input().value).toBe("  일반 답글 ");
  expect(cards()).toHaveLength(1);
  expect(host.textContent).not.toContain("전송 실패");
  await press(button("허락하고 보내기"));
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
});

it("인박스 답글은 첫 조회가 off로 끝나도 전송 실패 때 글과 열쇠를 보존해요", async () => {
  const gate = createDeferred<void>();
  readGate = gate.promise;
  data.mode = "off";
  failPost = true;
  await render(<ThreadComposer workspaceId={ws} channelId={ch} rootId="inbox" directory={makeDirectory([agent])}
    channels={[]} onSent={() => undefined} />);
  await type("@com 원본 답글");
  await enter();
  expect(posts).toHaveLength(0);
  await act(async () => gate.resolve());
  await settle();
  expect(posts).toHaveLength(1);
  expect(input().value).toBe("@com 원본 답글");
  failPost = false;
  await enter();
  expect(posts[1]).toEqual(posts[0]);
  expect(input().value).toBe("");
});

it("기존 인박스 일반 답글이 실패해도 글이 남아요", async () => {
  failPost = true;
  await render(<ThreadComposer workspaceId={ws} channelId={ch} rootId="root" directory={makeDirectory([agent])}
    channels={[]} onSent={() => undefined} />);
  await type("일반 답글");
  await enter();
  expect(posts).toHaveLength(1);
  expect(input().value).toBe("일반 답글");
  expect(cards()).toHaveLength(0);
});

it("명단에 이름이 있어도 실제 대상 키가 없으면 회사별 허락을 만들지 않아요", async () => {
  data.recipients[0].agents = [{memberId: agent.id, name: agent.displayName}];
  const unknown = {...agent, aiConsentTargets: undefined};
  await render(<Chat recipient={unknown} />);
  await type("요약");
  await enter();
  expect(host.textContent?.match(/받는 곳을 다시 확인해 주세요/g)).toHaveLength(1);
  expect(button("허락하고 보내기")).toBeUndefined();
  expect(posts).toHaveLength(0);
  expect(puts).toHaveLength(0);
});

const stored = () => readStoredSends(ws, me).map(({row}) => row.clientMsgId);

it.each(["늦어도", "실패해도"])("연결이 돌아온 뒤 허락 읽기가 %s 2초 안에 한 번 더 가요", async read => {
  data.recipients[0].allowed = true;
  postStatus = 503;
  await render();
  await type("다시 가는 글");
  await enter();
  expect(posts).toHaveLength(1);
  const [queued] = stored();
  postStatus = 200;
  if (read === "늦어도") readGate = createDeferred<void>().promise;
  else readStatus = 500;
  vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
  await act(async () => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(2_100);
  });
  vi.useRealTimers();
  await settle();
  expect(posts.map(post => post.clientMsgId)).toEqual([queued, queued]);
  expect(stored()).toEqual([]);
  expect(cards()).toHaveLength(0);
});

it.each(["채널", "스레드"])("첫 조회를 기다리는 사이 %s 화면을 떠나도 누른 글은 한 번 가요", async where => {
  readGate = createDeferred<void>().promise;
  const shell = acquireSendLine({workspaceId: ws, memberId: me, slot: getCurrentSlot()});
  try {
    await render(where === "채널" ? <Chat /> : <ThreadComposer workspaceId={ws} channelId={ch} rootId="root"
      directory={makeDirectory([agent])} channels={[]} rowsShown onSent={() => undefined} />);
    await type("@com 떠나며 보낸 글");
    await enter();
    expect(posts).toHaveLength(0);
    await act(async () => root.render(null));
    await settle();
    expect(posts.map(post => post.body)).toEqual(["@com 떠나며 보낸 글"]);
    expect(stored()).toEqual([]);
    expect(readDraft(ws, ch)).toBe("");
  } finally { shell.release(); }
});

it("첫 조회를 기다리다 줄까지 멈추면 기기에 남은 글을 다음 줄이 같은 열쇠로 이어 보내요", async () => {
  readGate = createDeferred<void>().promise;
  postStatus = 503;
  await render();
  await type("이어 갈 글");
  await enter();
  await act(async () => root.render(null));
  await settle();
  const [queued] = stored();
  expect(queued).toEqual(expect.any(String));
  postStatus = 200;
  const next = acquireSendLine({workspaceId: ws, memberId: me, slot: getCurrentSlot()});
  await settle();
  next.release();
  expect(new Set(posts.map(post => post.clientMsgId))).toEqual(new Set([queued]));
});

it("409로 돌아온 글을 입력창이 가져가기 전에 화면이 내려가도 못 보낸 글로 남아요", async () => {
  data.recipients[0].allowed = true;
  refuse = true;
  const gate = createDeferred<void>();
  postGate = gate.promise;
  await render();
  await type("돌아올 글");
  await enter();
  await type("새 글");
  await act(async () => gate.resolve());
  await settle();
  expect(posts).toHaveLength(1);
  expect(input().value).toBe("새 글");
  const handle = acquireSendLine({workspaceId: ws, memberId: me, slot: getCurrentSlot()});
  handle.line.restoreChannel(ch);
  expect(handle.line.rowsFor(ch)).toEqual([]);
  handle.release();
  await act(async () => root.render(null));
  expect(stored()).toEqual([posts[0].clientMsgId]);
  const next = acquireSendLine({workspaceId: ws, memberId: me, slot: getCurrentSlot()});
  expect(next.line.rowsFor(ch)).toEqual([expect.objectContaining({body: "돌아올 글", status: "failed"})]);
  next.release();
  expect(posts).toHaveLength(1);
});

it.each([true, false])("명부가 빈 목록이면 바로 보내요 (조회 중 %s)", async pending => {
  if (pending) readGate = createDeferred<void>().promise;
  await render(<Chat recipient={{...agent, aiConsentTargets: []}} />);
  await type("안녕");
  await enter();
  expect(posts).toHaveLength(1);
  expect(cards()).toHaveLength(0);
});

it.each([200, 500])("409에 대상이 없으면 관리자의 연결 안내와 초안만 남겨요 (조회 %i)", async status => {
  readStatus = status;
  refuse = "empty";
  await render(<Chat channel />);
  await type("  안녕  ");
  await enter();
  await settle();
  expect(input().value).toBe("  안녕  ");
  expect(host.textContent).toContain("에이전트 연결은 관리자가 해요.");
  expect(button("허락하고 보내기")).toBeUndefined();
  expect(posts).toHaveLength(1);
});

it.each(["채널", "1:1", "스레드", "인박스"])("금칙어에 걸린 %s 글은 입력칸에서 고쳐요", async where => {
  data.mode = "off";
  postStatus = 422;
  const page = where === "채널" || where === "1:1" ? <Chat channel={where === "채널"} /> :
    <ThreadComposer workspaceId={ws} channelId={ch} rootId="root" directory={makeDirectory([agent])}
      channels={[]} rowsShown={where === "스레드"} onSent={() => undefined} />;
  await render(page);
  const body = "  월급  도둑, 월급  도둑  ";
  await type(body);
  await enter();
  expect(input().value).toBe(body);
  expect(host.textContent).toContain("금칙어가 있어요: 월급  도둑");
  expect([...host.querySelectorAll("[data-composer-mark] .underline")].map(part => part.textContent)).toEqual(["월급  도둑", "월급  도둑"]);
  expect(stored()).toEqual([]);
  expect(host.querySelector("output")?.textContent ?? "").toBe("");
  expect(posts).toHaveLength(1);
  await type("바꾼 글");
  expect(host.textContent).not.toContain("금칙어가 있어요");
  expect(host.querySelector("[data-composer-mark] .underline")).toBeNull();
  await render(<div />);
  await render(page);
  expect(input().value).toBe("바꾼 글");
});

it("금칙어 답이 늦게 와도 새 글을 덮지 않고 방으로 돌아오면 원문이 남아요", async () => {
  const shell = acquireSendLine({workspaceId: ws, memberId: me, slot: getCurrentSlot()});
  try {
    const gate = createDeferred<void>();
    postGate = gate.promise;
    postStatus = 422;
    await render(<Chat channel />);
    await type("월급  도둑");
    await enter();
    await type("다음 글");
    await render(<Chat channel room="away" />);
    await act(async () => gate.resolve());
    await settle();
    expect(input().value).toBe("");
    await render(<Chat channel />);
    expect(input().value).toBe("다음 글");
    expect(shell.line.rowsFor(ch)).toEqual([]);
    expect(stored()).toEqual([]);
    await type("");
    await settle();
    expect(input().value).toBe("월급  도둑");
    await render(<div />);
    await render(<Chat channel />);
    expect(input().value).toBe("월급  도둑");
  } finally { shell.release(); }
});
