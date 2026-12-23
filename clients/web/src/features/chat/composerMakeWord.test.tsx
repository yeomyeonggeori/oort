// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError, type AgentRunSummary, type Channel, type Message, type RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { FIXTURE_EXPRESSIONS, FIXTURE_MEMBER_ID, FIXTURE_WORKSPACE_ID, fixtureGeneratedDraft } from "@momo/core/features/expressions/fixtures";
import { FIXTURE_MEDIA } from "@momo/core/features/expressions/fixtureMedia";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { ExpressionStore } from "@/features/expressions/ExpressionStore";
import { ExpressionsContext } from "@/features/expressions/context";
import { TeamExpressionsPanel } from "@/features/expressions/LazyTeamExpressionsPanel";
import { resetMakeAsksForTest } from "@/features/expressions/makeAsks";
import { forgetWordsRefusedForTest } from "@/features/expressions/makeFlow";
import { makeFixtureAgent } from "@/features/expressions/makeFixtures";
import { resetSuggestMemoryForTest } from "@/features/expressions/suggestMemory";
import { resetSettledApprovalsForTest } from "@/features/timeline/settledApprovals";
import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { clearDraft } from "./draftStore";
import { Composer } from "./Composer";

// 찾는 이모티콘이 없을 때 (#8136): 친 말 → 창 → 그 말로 부탁 → 입력창 위에서 등록 → 그 말에 바로 뜨기. 진짜 입력창 · 창 · 저장소를 올리고 네트워크만 가짜다.
const api = vi.hoisted(() => ({ fetchRoster: vi.fn(), openDirectMessage: vi.fn(), sendMessage: vi.fn(), createAttachmentUpload: vi.fn(), fetchAgentRuns: vi.fn(), fetchAgentRunSummaries: vi.fn(), fetchMessages: vi.fn(), authedResponse: vi.fn(), listChannels: vi.fn(), fetchWorkHosts: vi.fn() }));
vi.mock("@momo/core/lib/api", async (actual) => ({ ...await actual<object>(), ...api }));
vi.mock("@momo/core/features/scheduled/api", () => ({ listAllScheduledMessages: vi.fn().mockResolvedValue([]), createScheduledMessage: vi.fn(), updateScheduledMessage: vi.fn(), sendScheduledMessageNow: vi.fn(), deleteScheduledMessage: vi.fn() }));

const CH = "00000000-0000-7000-8000-000000000201";
const DM = "00000000-0000-7000-8000-0000000000d1";
const HERMES = makeFixtureAgent("00000000-0000-7000-8000-0000000000e1", "hermes", "hermes", { executionPlace: "same_server" });
const CHANNEL = { id: CH, workspaceId: FIXTURE_WORKSPACE_ID, kind: "public", name: "일반", muted: false } as Channel;
const STILL = { small: FIXTURE_MEDIA.png.image, large: FIXTURE_MEDIA.png.image, thumb: FIXTURE_MEDIA.png.image };
const MOVING = { small: FIXTURE_MEDIA.gif.image, large: FIXTURE_MEDIA.gif.image, thumb: FIXTURE_MEDIA.png.image };
const made = (id: number, displayName: string, tags: string[], media: object = STILL) => ({ ...FIXTURE_EXPRESSIONS[1], id: `00000000-0000-4000-8000-0000000000${id}`, name: `made_${id}`, displayName, tags, media }) as (typeof FIXTURE_EXPRESSIONS)[number];
const HUNGRY = made(71, "배고파", ["배고파"]);
let library = [made(61, "축하", ["축하"])];
let ko: AppLocale;

beforeAll(async () => { ko = await koreanLocale(); await TeamExpressionsPanel.preload(); });
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchRoster.mockResolvedValue([HERMES, makeFixtureAgent("cometto", "코메토", "cometto", { defaultIdentity: true })] satisfies RosterMember[]);
  api.openDirectMessage.mockResolvedValue({ channel: { ...CHANNEL, id: DM, kind: "dm" }, created: false });
  api.sendMessage.mockResolvedValue({ id: "ask-1", seq: 7 } as Message);
  // 실제 서버의 모양이다(2026-12-22 Hermes 실측): 부탁은 멘션 실행이라 채널의 실행 목록은 늘 비어 있고, 에이전트의 실행 요약에만 나온다.
  api.fetchAgentRuns.mockResolvedValue([]);
  api.fetchAgentRunSummaries.mockResolvedValue({ runs: [] });
  api.fetchMessages.mockResolvedValue({ messages: [] });
  api.listChannels.mockResolvedValue([CHANNEL]);
  api.fetchWorkHosts.mockResolvedValue([]);
  library = [made(61, "축하", ["축하"])];
  resetMakeAsksForTest(); forgetWordsRefusedForTest(); resetSuggestMemoryForTest(); resetSettledApprovalsForTest();
  clearDraft(FIXTURE_WORKSPACE_ID, CH);
  localStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  vi.stubGlobal("IntersectionObserver", class { constructor(private seen: (entries: { isIntersecting: boolean }[]) => void) {} observe() { this.seen([{ isIntersecting: true }]); } unobserve() {} disconnect() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: () => {}, configurable: true, writable: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(Element.prototype, "scrollIntoView"); });

function Where() { return <span data-testid="where">{useLocation().pathname}</span>; }
async function mount() {
  const store = new ExpressionStore(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID, {
    json: async () => ({ workspaceId: FIXTURE_WORKSPACE_ID, version: String(library.length + 8), baseVersion: null, reset: true, addPolicy: "members", items: library }),
    image: async () => `data:image/png;base64,${FIXTURE_MEDIA.png.bodyBase64}`,
  });
  await store.refresh();
  const session = { session: { accessToken: "a", refreshToken: "r", member: { id: FIXTURE_MEMBER_ID, workspaceId: FIXTURE_WORKSPACE_ID, kind: "human", displayName: "박서연", handle: "seoyeon" } }, workspaceId: FIXTURE_WORKSPACE_ID, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined } as unknown as SessionContextValue;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<LocaleProvider locale={ko}><ExpressionsContext.Provider value={store}><QueryClientProvider client={client}><MemoryRouter initialEntries={[`/c/${CH}`]}><OpenAgentProfileContext.Provider value={() => undefined}><SessionProvider value={session}>
    <Composer workspaceId={FIXTURE_WORKSPACE_ID} channelId={CH} directory={makeDirectory([])} channels={[CHANNEL]} channelLabel="일반" recipient="place" dmAgent={null} quote={null} onCancelQuote={() => undefined} onSend={vi.fn()} />
    <Where />
  </SessionProvider></OpenAgentProfileContext.Provider></MemoryRouter></QueryClientProvider></ExpressionsContext.Provider></LocaleProvider>);
  await act(async () => {});
  return { view, client };
}
type View = Awaited<ReturnType<typeof mount>>["view"];
const input = () => document.querySelector("textarea") as HTMLTextAreaElement;
const search = () => document.querySelector('[data-testid="composer-emoji-picker"] input[type="search"]') as HTMLInputElement;
async function openWith(view: View, text: string) {
  input().focus();
  fireEvent.change(input(), { target: { value: text } });
  input().setSelectionRange(text.length, text.length);
  fireEvent.click(view.getByTestId("composer-emoji-trigger"));
  await waitFor(() => expect(search()).toBeTruthy());
}
async function ask(view: View) {
  await openWith(view, "배고파");
  fireEvent.click(view.getByTestId("expression-make-word"));
  fireEvent.click(await view.findByTestId("expression-word-submit"));
}
const run = (status: AgentRunSummary["status"], over: Partial<AgentRunSummary> = {}): AgentRunSummary => ({ id: "run-1", channelId: DM, triggerMessageId: "ask-1", triggerSummary: "움직이는 팀 이모티콘을 만들어 주세요.", status, createdAtMs: 1, updatedAtMs: 1, ...over });
const wrote = (type: Message["type"], props: object, body = "") => ({ id: "m", authorMemberId: HERMES.id, type, body, props: { run_id: "run-1", ...props } }) as unknown as Message;
const draft = { ...fixtureGeneratedDraft(1, { sourceAttachmentId: null }), displayName: "배고파", tags: ["배고파", "꼬르륵"], media: STILL, expiresAtMs: Date.now() + 3_600_000 };
const card = (props: object = {}) => wrote("approval_request", { approval_id: "approval-1", status: "pending", action: { id: "expression.create", expression: { v: 1, candidates: [draft] } }, ...props });

it("창은 방금 친 말로 열리고, 없으면 「만들기」 하나만 서고, 누르기 전에는 아무것도 보내지 않아요", async () => {
  const { view } = await mount();
  await openWith(view, "아 배고파");
  expect(search().value).toBe("배고파");
  expect(document.activeElement).toBe(search());
  expect(view.getByTestId("expression-make-word").textContent).toBe("‘배고파’ 만들기");
  expect(view.queryByText("맞는 팀 그림이 없어요")).toBeNull();
  fireEvent.keyDown(search(), { key: "Enter" });
  await view.findByTestId("expression-word-form");
  expect((view.getByTestId("expression-word-name") as HTMLInputElement).value).toBe("배고파");
  expect(view.getByTestId("expression-word-submit").textContent).toBe("hermes에게 부탁하기");
  expect(view.queryByTestId("expression-word-agent")).toBeNull();
  expect(api.openDirectMessage).not.toHaveBeenCalled();
  expect(api.sendMessage).not.toHaveBeenCalled();
});

it("다른 탭의 그림이나 뜻이 같은 그림이 있으면 만들기를 권하지 않아요. 이모티콘이 될 말이 아니면 검색칸은 비어 있어요", async () => {
  library = [made(72, "꼬르륵 곰", ["배고프다"], MOVING)];
  const { view } = await mount();
  await openWith(view, "배고파");
  expect(view.queryByTestId("expression-make-word")).toBeNull();
  expect(view.getByRole("button", { name: "꼬르륵 곰 메시지에 넣기" })).toBeTruthy();
  fireEvent.keyDown(search(), { key: "Escape" });
  await waitFor(() => expect(search()).toBeNull());
  await openWith(view, "회의록 올렸어요");
  expect(search().value).toBe("");
});

it("나가는 것은 이름 · 움직임 · 꼬리표뿐이고, 쓰던 자리에 남아요. 온 그림을 확인하고 등록하면 그 말에 바로 떠요", async () => {
  const { view, client } = await mount();
  await openWith(view, "비밀 이야기인데 배고파");
  fireEvent.click(view.getByTestId("expression-make-word"));
  fireEvent.click(await view.findByRole("button", { name: "배고파요 빼기" }));
  fireEvent.click(view.getByTestId("expression-word-submit"));
  await view.findByTestId("composer-make-ask");
  const [, channelId, , body, options] = api.sendMessage.mock.calls[0];
  expect([channelId, options]).toEqual([DM, { expressionMake: true }]);
  expect(body).toBe("움직이는 팀 이모티콘을 만들어 주세요.\n- 움직임: 통통(bounce)\n- 크기: 360\n- 이름(그대로 써 주세요): 배고파\n- 꼬리표(그대로 써 주세요): 배고파, 배고프다, 배고프네, 꼬르륵");
  expect(api.createAttachmentUpload).not.toHaveBeenCalled();
  await waitFor(() => expect(search()).toBeNull());
  expect(view.getByTestId("where").textContent).toBe(`/c/${CH}`);
  expect(input().value).toBe("비밀 이야기인데 배고파");
  expect(view.getByTestId("composer-make-ask").textContent).toContain("‘배고파’ 부탁을 보냈어요");

  api.fetchAgentRunSummaries.mockResolvedValue({ runs: [run("awaiting_approval")] });
  api.fetchMessages.mockResolvedValue({ messages: [card()] });
  await act(async () => { await client.invalidateQueries({ queryKey: ["expression-make-ask"] }); });
  await waitFor(() => expect(view.getByTestId("composer-make-ask").dataset.state).toBe("ready"));
  const register = () => view.getByRole("button", { name: "등록하기" }) as HTMLButtonElement;
  expect(register().disabled).toBe(true);
  fireEvent.click(view.getByRole("checkbox", { name: "등록해도 되는 그림이에요" }));
  const picture = await waitFor(() => { const found = view.getByTestId("composer-make-ask").querySelector("img"); expect(found).toBeTruthy(); return found!; });
  fireEvent.load(picture);
  await waitFor(() => expect(register().disabled).toBe(false));
  api.authedResponse.mockImplementation(async () => { library = [...library, HUNGRY]; return { status: 200, json: () => ({ status: "approved" }) }; });
  fireEvent.click(register());
  await waitFor(() => expect(view.queryByTestId("composer-make-ask")).toBeNull());
  expect(JSON.parse(api.authedResponse.mock.calls[0][1].body)).toMatchObject({ approve: true, expressionChoice: { draftId: draft.draftId } });
  await waitFor(() => expect(view.getByTestId("composer-expression-suggest-item").getAttribute("aria-label")).toContain("배고파"), { timeout: 3000 });
  expect(input().value).toBe("비밀 이야기인데 배고파");
});

it.each([
  ["글로만 답했으면 그림이 온 척하지 않아요", [run("succeeded")], [wrote("text", {}, "저는 그림을 만들 수 없어요")], "hermes의 답이 대화에 있어요"],
  ["실패 카드는 그 까닭을 말해요", [run("succeeded")], [card({ status: "cancelled", code: "generation_failed" })], "그림을 만들지 못했어요"],
  ["다른 부탁의 카드는 이 부탁의 것이 아니에요", [run("running"), run("awaiting_approval", { id: "run-0", triggerMessageId: "ask-0" })], [card({ run_id: "run-0" })], "‘배고파’ 만드는 중"],
])("%s", async (_name, runs, messages, line) => {
  api.fetchAgentRunSummaries.mockResolvedValue({ runs });
  api.fetchMessages.mockResolvedValue({ messages });
  const { view } = await mount();
  await ask(view);
  await waitFor(() => expect(view.getByTestId("composer-make-ask").textContent).toContain(line));
  expect(view.queryByRole("button", { name: "등록하기" })).toBeNull();
});

it("실패하면 까닭이 바로 서고, 「다시 해 보기」는 같은 글을 새 부탁으로 보내고 그 부탁을 기다려요", async () => {
  api.fetchAgentRunSummaries.mockResolvedValue({ runs: [run("succeeded")] });
  // 실제 실패 카드의 props 그대로다.
  api.fetchMessages.mockResolvedValue({ messages: [card({ status: "cancelled", approval_status: "cancelled", code: "assembly_output_too_large", decision_reason: "assembly_output_too_large", bytes: 1_049_978, decided_by: null, action: { id: "expression.create", rows: [], rationale: null } })] });
  const { view } = await mount();
  await ask(view);
  await waitFor(() => expect(view.getByTestId("composer-make-ask").dataset.state).toBe("failed"));
  expect(view.getByTestId("composer-make-ask").textContent).toContain("움직이는 그림이 너무 커요");
  const again = () => fireEvent.click(view.getByRole("button", { name: "다시 해 보기" }));
  api.sendMessage.mockRejectedValueOnce(new TypeError("offline"));
  again();
  await waitFor(() => expect(view.getByTestId("composer-make-ask").querySelector('[role="alert"]')).toBeTruthy());
  api.sendMessage.mockResolvedValue({ id: "ask-2", seq: 9 } as Message);
  again();
  await waitFor(() => expect(view.getByTestId("composer-make-ask").textContent).toContain("‘배고파’ 부탁을 보냈어요"));
  const [first, cut, second] = api.sendMessage.mock.calls;
  expect([second[1], second[3], second[4]]).toEqual([DM, first[3], { expressionMake: true }]);
  // 끊긴 보내기는 같은 부탁을 잇고, 다시 부탁하는 것은 앞 부탁과 다른 메시지다.
  expect(cut[2]).toBe(second[2]);
  expect(second[2]).not.toBe(first[2]);
  expect(api.fetchMessages.mock.calls.at(-1)![2]).toMatchObject({ after: 9 });
});

it("그 대화를 더는 볼 수 없으면 받아 둔 그림도 걷혀요. 지나가는 실패에는 그대로 있어요", async () => {
  api.fetchAgentRunSummaries.mockResolvedValue({ runs: [run("awaiting_approval")] });
  api.fetchMessages.mockResolvedValue({ messages: [card()] });
  const { view, client } = await mount();
  await ask(view);
  await waitFor(() => expect(view.getByTestId("composer-make-ask").dataset.state).toBe("ready"));
  const again = () => act(async () => { await client.invalidateQueries({ queryKey: ["expression-make-ask"] }); });
  api.fetchMessages.mockRejectedValue(new ApiError(500, "down"));
  await again();
  expect(view.getByTestId("composer-make-ask").dataset.state).toBe("ready");
  api.fetchMessages.mockRejectedValue(new ApiError(403, "not a member"));
  await again();
  await waitFor(() => expect(view.queryByTestId("composer-make-ask")).toBeNull());
});

it("말로 부탁하는 길을 모르는 서버면 그렇다고 말하고, 다음에는 보내기 전에 말해요", async () => {
  api.sendMessage.mockRejectedValue(new ApiError(422, "unknown field"));
  const { view } = await mount();
  await ask(view);
  expect((await view.findByTestId("expression-word-refused")).textContent).toContain("이 서버는 아직 말만으로 만들 수 없어요. 사진을 붙여 주세요.");
  expect(view.queryByTestId("composer-make-ask")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "목록으로" }));
  fireEvent.click(await view.findByTestId("expression-make-word"));
  await view.findByTestId("expression-word-refused");
  expect(api.sendMessage).toHaveBeenCalledTimes(1);
});

it("부탁할 에이전트가 없으면 무엇을 연결할지 말해요", async () => {
  api.fetchRoster.mockResolvedValue([makeFixtureAgent("cometto", "코메토", "cometto", { defaultIdentity: true })]);
  const { view } = await mount();
  await openWith(view, "배고파");
  fireEvent.click(view.getByTestId("expression-make-word"));
  expect((await view.findByTestId("expression-word-no-agent")).textContent).toContain("AI 설정에서 이 서버의 Hermes를 연결하면 부탁할 수 있어요.");
  fireEvent.click(view.getByRole("button", { name: "AI 설정으로 가기" }));
  expect(view.getByTestId("where").textContent).toBe("/settings");
});
