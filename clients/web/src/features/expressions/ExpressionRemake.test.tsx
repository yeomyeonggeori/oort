// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentRun, Channel, Message } from "@momo/core/lib/api";
import { FIXTURE_MEMBER_ID, FIXTURE_WORKSPACE_ID, fixtureGeneratedDraft } from "@momo/core/features/expressions/fixtures";
import { agentCardModel } from "@momo/core/features/timeline/agentCardModel";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentCard } from "@/features/timeline/AgentCard";
import { resetSettledApprovalsForTest } from "@/features/timeline/settledApprovals";
import { clearDraft, readDraft } from "@/features/chat/draftStore";
import { ExpressionStore } from "./ExpressionStore";
import { ExpressionsContext } from "./context";
import { createExpressionFixtureTransport } from "./transport";

// 카드에서 다시 만들기 (#8136). 카드의 props는 실제 서버(2026-12-22 Hermes 실측)가 적은 것과 같은 모양이다.
const api = vi.hoisted(() => ({ fetchAgentRunDetail: vi.fn(), fetchMessages: vi.fn(), openDirectMessage: vi.fn(), sendMessage: vi.fn(), authedResponse: vi.fn() }));
vi.mock("@momo/core/lib/api", async (actual) => ({ ...await actual<object>(), ...api }));
vi.mock("./ExpressionImage", () => ({ ExpressionImage: ({ onReady }: { onReady?: () => void }) => <button type="button" data-testid="picture" onClick={onReady} /> }));

const DM = "00000000-0000-7000-8000-0000000000d1", HERMES = "00000000-0000-7000-8000-0000000000e1", RUN = "00000000-0000-7000-8000-0000000000b1";
const BODY = "움직이는 팀 이모티콘을 만들어 주세요.\n- 움직임: 통통(bounce)\n- 크기: 360\n- 이름(그대로 써 주세요): 배고파";
const ASK = { id: "ask-1", authorMemberId: FIXTURE_MEMBER_ID, body: BODY, state: "sent", props: { expressionMake: true } } as unknown as Message;
const draft = { ...fixtureGeneratedDraft(1, { sourceAttachmentId: null }), displayName: "배고파", expiresAtMs: Date.now() + 3_600_000 };
const PENDING = { status: "pending", decision_mode: "open", expires_at_ms: Date.now() + 3_600_000, action: { id: "expression.create", rows: [], rationale: null, required_role: "expression_adder", expression: { v: 1, candidates: [draft] } } };
const FAILED = { status: "cancelled", approval_status: "cancelled", code: "assembly_output_too_large", decision_reason: "assembly_output_too_large", bytes: 1_049_978, decided_by: null, summary: "움직이는 그림이 너무 커요", action: { id: "expression.create", rows: [], rationale: null } };
let ko: AppLocale;
beforeAll(async () => { ko = await koreanLocale(); });
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchAgentRunDetail.mockResolvedValue({ id: RUN, agentMemberId: HERMES, triggerMessageId: "ask-1", input: { source: { message_seq: 3 } } } as unknown as AgentRun);
  api.fetchMessages.mockResolvedValue({ messages: [ASK] });
  api.openDirectMessage.mockResolvedValue({ channel: { id: DM } as Channel, created: false });
  api.sendMessage.mockResolvedValue({ id: "ask-2", seq: 9 } as Message);
  api.authedResponse.mockResolvedValue({ status: 200, json: () => ({ status: "rejected" }) });
  localStorage.clear(); resetSettledApprovalsForTest(); clearDraft(FIXTURE_WORKSPACE_ID, DM);
  vi.stubGlobal("matchMedia", vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function mount(props: Record<string, unknown>) {
  const message = { id: "card-1", channelId: DM, seq: 4, hlcTs: 0, hlcCount: 0, authorMemberId: HERMES, type: "approval_request", body: "팀 표현을 추가해도 될까요?", state: "sent", createdAtMs: 0, props: { approval_id: "approval-1", run_id: RUN, channel_id: DM, action_type: "workspace_action", title: "팀 표현 추가", ...props } } as unknown as Message;
  const store = new ExpressionStore(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID, createExpressionFixtureTransport(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID));
  const view = render(<LocaleProvider locale={ko}><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ExpressionsContext.Provider value={store}><AgentCard card={agentCardModel(message)!} expressionProps={message.props} directory={makeDirectory([])} viewerMemberId={FIXTURE_MEMBER_ID} /></ExpressionsContext.Provider></QueryClientProvider></LocaleProvider>);
  // 「다시 만들기」는 따로 받는 묶음이다: 묶음이 온 다음에 부탁한 글을 되찾는다.
  await act(async () => void await import("./ExpressionRemake"));
  await act(async () => {});
  return view;
}
const button = (view: Awaited<ReturnType<typeof mount>>, name: string) => view.queryByRole("button", { name }) as HTMLButtonElement | null;

describe("온 그림의 카드", () => {
  it("앞에는 그림 · 이름 · 등록 · 다시 만들기뿐이고, 설명과 종류와 거부는 접혀 있어요", async () => {
    const view = await mount(PENDING);
    const more = view.getByTestId("expression-draft-more") as HTMLDetailsElement;
    expect(more.open).toBe(false);
    const front = view.getByTestId("expression-approval").cloneNode(true) as HTMLElement;
    front.querySelector("details")!.remove();
    expect(front.textContent).toBe("배고파등록해도 되는 그림이에요등록하기다시 만들기");
    for (const id of ["expression-draft-prompt", "expression-draft-kind", "expression-approval-head"]) expect(more.contains(view.getByTestId(id))).toBe(true);
    // 등록하려는데 그림이 아직이면 그때만 까닭이 서고, 그림을 보면 사라져요.
    fireEvent.click(view.getByRole("checkbox"));
    expect(view.container.textContent).toContain("그림을 불러오는 중이에요");
    expect(button(view, "등록하기")!.disabled).toBe(true);
    fireEvent.click(view.getByTestId("picture"));
    expect(view.container.textContent).not.toContain("그림을 불러오는 중이에요");
    expect(button(view, "등록하기")!.disabled).toBe(false);
  });
  it("한마디를 덧붙여 새 부탁을 보낸 뒤에 앞 카드를 닫아요. 보내지 못하면 온 그림은 그대로예요", async () => {
    const view = await mount(PENDING);
    fireEvent.click(button(view, "다시 만들기")!);
    fireEvent.change(view.getByRole("textbox", { name: "바라는 점 (선택)" }), { target: { value: "숟가락도 있게" } });
    api.sendMessage.mockRejectedValueOnce(new TypeError("offline"));
    fireEvent.click(button(view, "다시 부탁하기")!);
    await waitFor(() => expect(view.getByRole("alert")).toBeTruthy());
    expect(api.authedResponse).not.toHaveBeenCalled();
    expect(button(view, "등록하기")).toBeTruthy();
    fireEvent.click(button(view, "다시 부탁하기")!);
    await waitFor(() => expect(view.container.textContent).toBe("팀 표현 추가다시 부탁했어요"));
    const [cut, sent] = api.sendMessage.mock.calls;
    expect([sent[1], sent[3], sent[4]]).toEqual([DM, `${BODY}\n- 요청: 숟가락도 있게`, { expressionMake: true }]);
    expect(sent[2]).toBe(cut[2]);
    expect(api.authedResponse).toHaveBeenCalledTimes(1);
    expect(JSON.parse(api.authedResponse.mock.calls[0][1].body)).toMatchObject({ approval_id: "approval-1", approve: false });
  });
  it("부탁한 사람이 아니면 다시 만들기가 없어요", async () => {
    api.fetchMessages.mockResolvedValue({ messages: [{ ...ASK, authorMemberId: "someone" }] });
    const view = await mount(PENDING);
    expect(button(view, "다시 만들기")).toBeNull();
    expect(button(view, "등록하기")).toBeTruthy();
  });
});

describe("만들지 못한 카드", () => {
  it("까닭 아래에 다시 만들기가 서고, 새 부탁만 보내요", async () => {
    const view = await mount(FAILED);
    expect(view.getByRole("status").textContent).toBe("움직이는 그림이 너무 커요");
    fireEvent.click(button(view, "다시 만들기")!);
    fireEvent.click(button(view, "다시 부탁하기")!);
    await waitFor(() => expect(view.container.textContent).toContain("다시 부탁했어요"));
    expect(api.sendMessage.mock.calls[0][3]).toBe(BODY);
    expect(api.authedResponse).not.toHaveBeenCalled();
  });
  it.each([
    ["서버가 닫은", { status: "expired", code: "approval_expired", summary: "승인을 기다리다 만료됐어요" }],
    ["아직 안 닫힌", { expires_at_ms: Date.now() - 1_000 }],
  ])("%s 기한 지난 카드는 그렇다고 말하고 다시 만들 수 있어요", async (_name, over) => {
    const view = await mount({ ...PENDING, ...over });
    expect(view.getByRole("status").textContent).toBe("기한이 지났어요");
    expect(button(view, "등록하기")).toBeNull();
    fireEvent.click(button(view, "다시 만들기")!);
    fireEvent.click(button(view, "다시 부탁하기")!);
    await waitFor(() => expect(view.container.textContent).toContain("다시 부탁했어요"));
    expect(api.authedResponse).not.toHaveBeenCalled();
  });
  it("이미 정한 카드에는 다시 만들기가 없어요. 서버가 적는 코드는 실패가 아니에요", async () => {
    for (const status of ["approved", "rejected"]) {
      const view = await mount({ ...PENDING, status, code: `approval_${status}`, summary: "처리됨" });
      expect(button(view, "다시 만들기")).toBeNull();
      expect(view.getByRole("status").textContent).toBe(status === "approved" ? "승인됐어요" : "거부됐어요");
      cleanup();
    }
  });
  it("사진이 든 부탁이면 글을 입력창에 넣고 사진을 붙여 달라고 해요", async () => {
    api.fetchMessages.mockResolvedValue({ messages: [{ ...ASK, props: {} }] });
    const view = await mount(FAILED);
    fireEvent.click(button(view, "다시 만들기")!);
    expect(readDraft(FIXTURE_WORKSPACE_ID, DM)).toBe(BODY);
    expect(view.container.textContent).toContain("사진을 붙여 보내 주세요");
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
});
