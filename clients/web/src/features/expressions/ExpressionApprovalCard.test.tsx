import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { FIXTURE_AI_APPROVAL, FIXTURE_APPROVAL, FIXTURE_MEMBER_ID, FIXTURE_SOURCE_ATTACHMENT_ID, FIXTURE_WORKSPACE_ID, fixtureGeneratedDraft, fixtureManualDraft } from "@momo/core/features/expressions/fixtures";
import type { ExpressionApproval, ExpressionDraft } from "@momo/core/features/expressions/types";
import type { AgentApprovalCard } from "@momo/core/features/timeline/agentCardModel";
import { authedResponse, fetchAttachmentContent } from "@momo/core/lib/api";
import { resetAttachmentPreviewsForTest } from "@/features/attachments/content";
import { resetSettledApprovalsForTest } from "@/features/timeline/settledApprovals";
import { ExpressionStore } from "./ExpressionStore";
import { createExpressionFixtureTransport } from "./transport";
import { ExpressionsContext } from "./context";
import { ExpressionApprovalCard } from "./ExpressionApprovalCard";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { MembershipRole, RosterMember } from "@momo/core/lib/api";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";

vi.mock("@momo/core/lib/api", async (actual) => ({ ...await actual<object>(), fetchAttachmentContent: vi.fn(), authedResponse: vi.fn(), fetchRoster: vi.fn().mockResolvedValue([]) }));
// The candidate pictures are not what these tests are about; their own loading is covered next door.
vi.mock("./ExpressionImage", () => ({ ExpressionImage: () => <span data-testid="stub-image" /> }));

// ADR-0218 section 7 G3.8, typed out by hand (the core test pins the golden file to the same table).
const G38 = [
  ["generation_failed", "그림을 만들지 못했어요"],
  ["assembly_source_invalid", "이 그림에는 움직임을 입힐 수 없어요"],
  ["assembly_source_too_large", "그림이 너무 커서 움직임을 입힐 수 없어요"],
  ["assembly_output_too_large", "움직이는 그림이 너무 커요"],
  ["assembly_timeout", "움직임을 입히다가 시간이 다 됐어요"],
  ["assembly_busy", "지금 다른 그림을 처리하고 있어요. 잠시 뒤에 다시 해 주세요"],
] as const;
// Banned words are written in pieces so this file does not contain them either.
const BANNED = [["그", "리기"], ["그", "려"], ["그", "리는"]].map((parts) => parts.join(""));

const CHANNEL_ID = "00000000-0000-4000-8000-000000000004";
const PNG = () => new Blob([Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])], { type: "image/png" });
const fetchAttachment = vi.mocked(fetchAttachmentContent);

function makeStore() {
  return new ExpressionStore(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID, createExpressionFixtureTransport(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID));
}
function approvalCard(over: Partial<AgentApprovalCard> = {}): AgentApprovalCard {
  return { kind: "approval", approvalId: "approval", title: "팀 그림 등록 요청", status: "pending", isResumeOffer: false, execution: null, action: { id: "expression.create", rows: [], omittedRows: 0, rationale: null, requiredRole: null }, detail: { rows: [], withheld: 0 }, channelId: CHANNEL_ID, ...over };
}
// The core fixtures keep a fixed clock; a drawn card reads the real one, so give each candidate an hour from now.
const live = (payload: ExpressionApproval): ExpressionApproval => ({ ...payload, candidates: payload.candidates.map((draft) => ({ ...draft, expiresAtMs: Date.now() + 3_600_000 })) });
const tree = (store: ExpressionStore, payload: ExpressionApproval, card: AgentApprovalCard) => <LocaleProvider locale={ko}><ExpressionsContext.Provider value={store}><ExpressionApprovalCard card={card} payload={live(payload)} result={null} /></ExpressionsContext.Provider></LocaleProvider>;
function mount(payload: ExpressionApproval, card: AgentApprovalCard = approvalCard(), store: ExpressionStore = makeStore()) {
  const view = render(tree(store, payload, card));
  /** Draw the same card again with new props, as the timeline does on every update. */
  return Object.assign(view, { store, drawAgain: (next: AgentApprovalCard = card) => view.rerender(tree(store, payload, next)) });
}
const source = (view: ReturnType<typeof mount>) => view.queryByTestId("expression-approval-source");
const approval = (...candidates: ExpressionDraft[]): ExpressionApproval => ({ v: 1, candidates });

let ko: Awaited<ReturnType<typeof koreanLocale>>;
beforeAll(async () => { ko = await koreanLocale(); });
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear(); resetSettledApprovalsForTest(); resetAttachmentPreviewsForTest(); vi.clearAllMocks();
  fetchAttachment.mockResolvedValue(PNG());
  vi.stubGlobal("matchMedia", vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
});
afterAll(() => { delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the approval card head for an AI-made request", () => {
  it("says how many pictures there are and shows the original photo with a thumbnail", async () => {
    const view = mount(FIXTURE_AI_APPROVAL);
    expect(view.getByTestId("expression-approval-count").textContent).toBe("그림 3장");
    // Design rule: a number carries data-numeric so it sets in tabular figures.
    expect(view.getByTestId("expression-approval-count").hasAttribute("data-numeric")).toBe(true);
    expect(source(view)?.getAttribute("data-state")).toBe("loading");
    expect(view.getByTestId("expression-approval-source-loading")).toBeTruthy();
    await waitFor(() => expect(source(view)?.getAttribute("data-state")).toBe("ready"));
    const thumb = view.getByTestId("expression-approval-source-thumb") as HTMLImageElement;
    expect(thumb.src.startsWith("data:image/png;base64,")).toBe(true);
    expect(thumb.getAttribute("alt")).toBe("");
    expect(source(view)?.textContent).toBe("원본 사진");
    expect(view.queryByTestId("expression-approval-source-loading")).toBeNull();
    // The thumbnail goes through the conversation's own attachment route, once, for the one photo.
    expect(fetchAttachment).toHaveBeenCalledTimes(1);
    expect(fetchAttachment.mock.calls[0]).toEqual([FIXTURE_WORKSPACE_ID, CHANNEL_ID, FIXTURE_SOURCE_ATTACHMENT_ID]);
  });
  it("keeps the same thumbnail when the card is drawn again, without asking for the photo twice", async () => {
    const view = mount(FIXTURE_AI_APPROVAL);
    await waitFor(() => expect(source(view)?.getAttribute("data-state")).toBe("ready"));
    const thumb = view.getByTestId("expression-approval-source-thumb");
    const row = source(view);
    view.drawAgain(approvalCard({ title: "팀 그림 등록 요청 2" }));
    view.drawAgain(approvalCard({ title: "팀 그림 등록 요청 3" }));
    expect(view.getByTestId("expression-approval-source-thumb")).toBe(thumb);
    expect(source(view)).toBe(row);
    expect(fetchAttachment).toHaveBeenCalledTimes(1);
  });
  it("does not claim the photo is gone while offline, asks for nothing, and loads it when the connection returns", async () => {
    const store = makeStore();
    store.setOffline(true);
    const view = mount(FIXTURE_AI_APPROVAL, approvalCard(), store);
    expect(source(view)?.getAttribute("data-state")).toBe("offline");
    expect(source(view)?.textContent).toBe("원본 사진");
    expect(view.queryByTestId("expression-approval-source-thumb")).toBeNull();
    expect(view.queryByTestId("expression-approval-source-loading")).toBeNull();
    expect(fetchAttachment).not.toHaveBeenCalled();
    act(() => { store.setOffline(false); });
    await waitFor(() => expect(source(view)?.getAttribute("data-state")).toBe("ready"));
    expect(view.getByTestId("expression-approval-source-thumb")).toBeTruthy();
    expect(fetchAttachment).toHaveBeenCalledTimes(1);
  });
  it("keeps 원본 사진 없음 for a request made from words alone even offline, since the card itself says so", () => {
    const store = makeStore();
    store.setOffline(true);
    const view = mount(approval(fixtureGeneratedDraft(1, { sourceAttachmentId: null })), approvalCard(), store);
    expect(source(view)?.getAttribute("data-state")).toBe("none");
    expect(source(view)?.textContent).toBe("원본 사진 없음");
  });
  it("asks for the one original once even when four candidates name it", async () => {
    const view = mount(approval(...[1, 2, 3, 4].map((index) => fixtureGeneratedDraft(index))));
    expect(view.getByTestId("expression-approval-count").textContent).toBe("그림 4장");
    await waitFor(() => expect(source(view)?.getAttribute("data-state")).toBe("ready"));
    expect(view.getAllByTestId("expression-approval-source")).toHaveLength(1);
    expect(fetchAttachment).toHaveBeenCalledTimes(1);
  });
  it("says 원본 사진 없음 when the photo is gone, with no thumbnail left behind", async () => {
    fetchAttachment.mockRejectedValue(new Error("gone"));
    const view = mount(FIXTURE_AI_APPROVAL);
    await waitFor(() => expect(source(view)?.getAttribute("data-state")).toBe("missing"));
    expect(source(view)?.textContent).toBe("원본 사진 없음");
    expect(view.queryByTestId("expression-approval-source-thumb")).toBeNull();
    expect(view.queryByTestId("expression-approval-source-loading")).toBeNull();
  });
  it("says 원본 사진 없음 for a request made from words alone, and never asks for a photo", () => {
    const view = mount(approval(fixtureGeneratedDraft(1, { sourceAttachmentId: null }), fixtureGeneratedDraft(2, { sourceAttachmentId: null })));
    expect(source(view)?.getAttribute("data-state")).toBe("none");
    expect(source(view)?.textContent).toBe("원본 사진 없음");
    expect(view.getByTestId("expression-approval-count").textContent).toBe("그림 2장");
    expect(fetchAttachment).not.toHaveBeenCalled();
  });
  it("says 원본 사진 없음 and asks for nothing when the card has no conversation to open it in", () => {
    const view = mount(FIXTURE_AI_APPROVAL, approvalCard({ channelId: undefined as unknown as string }));
    expect(source(view)?.getAttribute("data-state")).toBe("missing");
    expect(source(view)?.textContent).toBe("원본 사진 없음");
    expect(fetchAttachment).not.toHaveBeenCalled();
  });
  it("shows the card as it was when the server does not send the pointer: a count, no source line, no request", () => {
    const old = [1, 2].map((index) => { const draft = fixtureGeneratedDraft(index); const { sourceAttachmentId: _gone, ...origin } = draft.origin; return { ...draft, origin } as ExpressionDraft; });
    const view = mount(approval(...old));
    expect(source(view)).toBeNull();
    expect(view.getByTestId("expression-approval-count").textContent).toBe("그림 2장");
    expect(view.getAllByTestId("expression-draft")).toHaveLength(2);
    expect(fetchAttachment).not.toHaveBeenCalled();
  });
  it("changes nothing on a request that was not made by an AI", () => {
    const view = mount(FIXTURE_APPROVAL);
    expect(view.queryByTestId("expression-approval-head")).toBeNull();
    expect(view.getAllByTestId("expression-draft")).toHaveLength(2);
    expect(view.getByText("후보 중 한 장만 골라 팀 보관함에 등록해요.")).toBeTruthy();
  });
  it("keeps the head off a settled card, where there is nothing left to choose", () => {
    const view = mount(FIXTURE_AI_APPROVAL, approvalCard({ status: "approved", summary: "팀 보관함에 저장했어요" }));
    expect(view.queryByTestId("expression-approval-head")).toBeNull();
    expect(fetchAttachment).not.toHaveBeenCalled();
  });
  it("keeps the head off a card whose candidates belong to another workspace", () => {
    const view = mount(approval({ ...fixtureGeneratedDraft(1), workspaceId: "00000000-0000-4000-8000-0000000000ff" }));
    expect(view.queryByTestId("expression-approval-head")).toBeNull();
    expect(fetchAttachment).not.toHaveBeenCalled();
  });
  it("shows no money, token or limit anywhere in the head", async () => {
    const view = mount(FIXTURE_AI_APPROVAL);
    await waitFor(() => expect(source(view)?.getAttribute("data-state")).toBe("ready"));
    const head = view.getByTestId("expression-approval-head").textContent ?? "";
    expect(head).toBe("그림 3장원본 사진");
    expect(head.match(/\d+/gu)).toEqual(["3"]);
    expect(head).not.toMatch(/[$₩]|\d\s*원|토큰|달러|한도|가격|비용/u);
  });
});

describe("a slot the server could not make", () => {
  it.each(G38)("%s sits in its slot as the table's sentence next to a hand upload", (code, line) => {
    const view = mount(approval(fixtureGeneratedDraft(1), { ...fixtureGeneratedDraft(2), state: "manual_upload_required", code, media: null } as ExpressionDraft));
    const [ready, failed] = view.getAllByTestId("expression-draft");
    expect(failed.getAttribute("data-state")).toBe("manual_upload_required");
    expect(within(failed).getByRole("status").textContent).toBe(line);
    expect(within(failed).getByRole("button", { name: "직접 올리기" })).toBeTruthy();
    expect(within(failed).queryByRole("button", { name: "팀 보관함에 등록" })).toBeNull();
    expect(within(failed).queryByTestId("stub-image")).toBeNull();
    // The picture that did get made stays choosable, with no sentence of its own: the button is the question (#8136).
    expect(ready.getAttribute("data-state")).toBe("ready");
    expect(within(ready).queryByRole("status")).toBeNull();
    expect(within(ready).getByRole("button", { name: "등록하기" })).toBeTruthy();
    expect(view.getByTestId("expression-approval-count").textContent).toBe("그림 1장");
  });
  it("keeps the card standing with a plain sentence for a reason this build has never seen", () => {
    const unknown = { ...fixtureManualDraft(), code: "future_failure" } as unknown as ExpressionDraft;
    const view = mount(approval(fixtureGeneratedDraft(1), unknown));
    const failed = view.getAllByTestId("expression-draft")[1];
    expect(within(failed).getByRole("status").textContent).toBe("그림을 준비하지 못했어요. 직접 올려 주세요.");
    expect(within(failed).getByRole("button", { name: "직접 올리기" })).toBeTruthy();
  });
  it("counts nothing and offers only hand uploads when every slot failed", () => {
    const failed = [1, 2].map((index) => ({ ...fixtureGeneratedDraft(index), state: "manual_upload_required", code: "generation_failed", media: null }) as ExpressionDraft);
    const view = mount(approval(...failed));
    expect(view.queryByTestId("expression-approval-count")).toBeNull();
    expect(view.getAllByRole("button", { name: "직접 올리기" })).toHaveLength(2);
    expect(view.getAllByRole("status").map((node) => node.textContent)).toEqual(["그림을 만들지 못했어요", "그림을 만들지 못했어요"]);
  });
});

describe("an agent's link candidate (ADR-0218 §18, #5934)", () => {
  // The server sends the host alone; this path is here to show the card reads no further than the host even if one came.
  const link = { ...fixtureManualDraft(), draftId: "00000000-0000-4000-8000-000000000199", name: "cat_wave", displayName: "손 흔드는 고양이", code: "source_awaiting_approval", origin: { kind: "url", sourceUrl: "https://media.example.com/cats/wave.gif", prompt: null } } as ExpressionDraft;
  const answer = (status: number, receipt: object) => ({ status, ok: status < 300, text: JSON.stringify(receipt), json: <T,>() => receipt as T, jsonOrNull: () => receipt });
  // The new lines come from the message catalogs, so these cards are mounted in Korean.
  let korean: Awaited<ReturnType<typeof koreanLocaleForTest>>;
  beforeEach(async () => { korean = await koreanLocaleForTest(); });
  const mountKo = (payload: ExpressionApproval) => {
    const store = makeStore();
    return render(<LocaleContext.Provider value={korean}><ExpressionsContext.Provider value={store}><ExpressionApprovalCard card={approvalCard()} payload={live(payload)} result={null} /></ExpressionsContext.Provider></LocaleContext.Provider>);
  };
  const linkRow = (view: ReturnType<typeof mountKo>) => view.getAllByTestId("expression-draft").find((row) => row.hasAttribute("data-link-state"))!;
  const approveLink = (view: ReturnType<typeof mountKo>) => within(linkRow(view)).getByTestId("expression-draft-link-approve") as HTMLButtonElement;
  const body = (call: number) => JSON.parse(vi.mocked(authedResponse).mock.calls[call][1]!.body as string) as Record<string, unknown>;

  it("shows the host and an approve button beside the other candidates, sends one hash-less choice, locks the card meanwhile and ends registered", async () => {
    let answerNow!: () => void;
    vi.mocked(authedResponse).mockImplementation(() => new Promise((resolve) => { answerNow = () => resolve(answer(200, { status: "approved", result: { status: "executed", expression: { id: link.draftId, name: "cat_wave", token: ":cat_wave:" } } }) as never); }));
    const view = mountKo(approval(fixtureGeneratedDraft(1), link));
    expect(view.getAllByTestId("expression-draft")).toHaveLength(2);
    const row = linkRow(view);
    expect(within(row).getByRole("status").textContent).toBe("media.example.com에서 가져와요");
    // Host only: no path in the text, and no link out of the row while it waits.
    expect(view.container.textContent).not.toContain("/cats");
    expect(row.querySelector("a")).toBeNull();
    const button = approveLink(view);
    expect(button.textContent).toBe("가져와서 팀 보관함에 등록");
    expect(button.getAttribute("aria-describedby")?.split(" ").map((id) => document.getElementById(id)?.textContent)).toEqual(["media.example.com에서 가져와요", "승인하면 그림을 한 번 가져와 확인한 뒤 팀 보관함에 등록해요."]);
    expect(button.disabled).toBe(true);
    fireEvent.click(within(row).getByRole("checkbox"));
    fireEvent.click(button); fireEvent.click(button);
    await waitFor(() => expect(row.getAttribute("data-link-state")).toBe("fetching"));
    expect(authedResponse).toHaveBeenCalledTimes(1);
    expect(body(0)).toMatchObject({ approve: true, expressionChoice: { draftId: link.draftId, revision: link.revision } });
    expect(body(0).expressionChoice).not.toHaveProperty("sha256");
    expect(button.textContent).toBe("가져오는 중");
    // The other candidate and the rejection wait too.
    expect((view.getByRole("button", { name: "거부하기" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(view.getAllByTestId("expression-draft")[0]).getByRole("button", { name: "등록하기" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { answerNow(); });
    await waitFor(() => expect(view.getByRole("status").textContent).toBe("팀 보관함에 저장했어요"));
    expect(authedResponse).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a fetch that failed", 409, { status: "source_unsupported" }, "이 형식은 받지 못했어요. PNG나 GIF로 직접 올려 주세요."],
    ["a server with no fetch place free", 503, { status: "expression_link_busy" }, "media.example.com에서 가져와요"],
  ])("keeps the card pending after %s and says so on that row only", async (_name, status, receipt, line) => {
    vi.mocked(authedResponse).mockResolvedValue(answer(status, receipt) as never);
    const view = mountKo(approval(fixtureGeneratedDraft(1), link));
    const [picture, row] = view.getAllByTestId("expression-draft");
    fireEvent.click(within(row).getByRole("checkbox"));
    fireEvent.click(approveLink(view));
    await waitFor(() => expect(authedResponse).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(row).getByRole("status").textContent).toBe(line));
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByTestId("expression-approval").textContent).toContain("후보 중 한 장만 골라 팀 보관함에 등록해요.");
    expect((view.getByRole("button", { name: "거부하기" }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(picture).queryByRole("status")).toBeNull();
    expect(within(picture).getByRole("button", { name: "등록하기" })).toBeTruthy();
    if (status === 409) {
      // Appendix C's line for the reason, the upload as the way on, and focus already there.
      expect(row.getAttribute("data-link-state")).toBeNull();
      expect(within(row).queryByTestId("expression-draft-link-approve")).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(within(row).getByRole("button", { name: "직접 올리기" })));
    } else {
      expect(within(row).getByTestId("expression-draft-link-note").textContent).toBe("지금 가져오는 그림이 많아요. 잠시 뒤 다시 눌러 주세요.");
      // Nothing was taken, so pressing again asks again, under a fresh decision id.
      fireEvent.click(approveLink(view));
      await waitFor(() => expect(authedResponse).toHaveBeenCalledTimes(2));
      expect(body(1).client_decision_id).not.toBe(body(0).client_decision_id);
    }
  });
});

describe("#5966 실패 한 줄 · 출처는 사이트만 · 결정할 수 없는 사람 (시안 11 X5-나)", () => {
  const link = { ...fixtureManualDraft(), draftId: "00000000-0000-4000-8000-000000000199", name: "cat_wave", displayName: "손 흔드는 고양이", code: "source_awaiting_approval", origin: { kind: "url", sourceUrl: "https://media.example.com/cats/wave.gif", prompt: null } } as ExpressionDraft;
  const answer = (status: number, receipt: object) => ({ status, ok: status < 300, text: JSON.stringify(receipt), json: <T,>() => receipt as T, jsonOrNull: () => receipt });
  let korean: Awaited<ReturnType<typeof koreanLocaleForTest>>;
  beforeEach(async () => { korean = await koreanLocaleForTest(); });
  const viewerAs = (role: MembershipRole) => makeDirectory([{ id: FIXTURE_MEMBER_ID, workspaceId: FIXTURE_WORKSPACE_ID, kind: "human", status: "active", displayName: "보는 사람", handle: "viewer", role, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 } as RosterMember]);
  const mountKo = (payload: ExpressionApproval, role?: MembershipRole) => {
    const store = makeStore();
    return render(<LocaleContext.Provider value={korean}><ExpressionsContext.Provider value={store}><ExpressionApprovalCard card={approvalCard()} payload={live(payload)} result={null} {...(role ? { directory: viewerAs(role) } : {})} /></ExpressionsContext.Provider></LocaleContext.Provider>);
  };
  const linkRow = (view: ReturnType<typeof mountKo>) => view.getAllByTestId("expression-draft").find((row) => row.hasAttribute("data-link-state"))!;
  const pressLink = (view: ReturnType<typeof mountKo>) => {
    const row = linkRow(view);
    fireEvent.click(within(row).getByRole("checkbox"));
    fireEvent.click(within(row).getByTestId("expression-draft-link-approve"));
    return row;
  };

  it("가져오기가 실패한 뒤의 「출처」 링크는 사이트 첫 화면만 가리키고, 경로는 글자에도 속성에도 없어요", async () => {
    vi.mocked(authedResponse).mockResolvedValue(answer(409, { status: "source_unavailable" }) as never);
    const view = mountKo(approval(link));
    const row = pressLink(view);
    await waitFor(() => expect(within(row).getByRole("link")).toBeTruthy());
    expect(within(row).getByRole("link").getAttribute("href")).toBe("https://media.example.com/");
    expect(row.outerHTML).not.toContain("/cats");
  });

  it.each([
    ["권한 없음(403)", () => vi.mocked(authedResponse).mockResolvedValue(answer(403, { error: "forbidden" }) as never), "이 요청을 결정할 권한이 없어요."],
    ["망 실패", () => vi.mocked(authedResponse).mockRejectedValue(new TypeError("network")), "등록하지 못했어요. 잠시 뒤에 다시 시도해 주세요."],
    ["서버 오류(500)", () => vi.mocked(authedResponse).mockResolvedValue(answer(500, { error: "internal" }) as never), "등록하지 못했어요. 잠시 뒤에 다시 시도해 주세요."],
  ])("링크 승인이 아는 코드 밖으로 실패하면(%s) 경고는 하나이고 까닭을 말하며 미리보기를 말하지 않아요", async (_name, arrange, line) => {
    arrange();
    const view = mountKo(approval(link));
    pressLink(view);
    await waitFor(() => expect(view.getAllByRole("alert")).toHaveLength(1));
    expect(view.getByRole("alert").textContent).toBe(line);
    expect(view.getByRole("alert").textContent).not.toContain("미리보기");
  });

  it("거부가 망으로 실패하면 경고 하나가 거부의 말로 서요", async () => {
    vi.mocked(authedResponse).mockRejectedValue(new TypeError("network"));
    const view = mountKo(approval(fixtureGeneratedDraft(1)));
    const row = view.getAllByTestId("expression-draft")[0];
    // 미리보기를 본 것으로 친다(그림 자리는 시험에서 비워 둠): 「이 그림을 본 뒤」의 잠금은 이 시험의 대상이 아니다.
    const approve = within(row).queryByRole("button", { name: "등록하기" }) as HTMLButtonElement | null;
    expect(approve).not.toBeNull();
    fireEvent.click(view.getByRole("button", { name: "거부하기" }));
    await waitFor(() => expect(view.getAllByRole("alert")).toHaveLength(1));
    expect(view.getByRole("alert").textContent).toBe("거부하지 못했어요. 잠시 뒤에 다시 시도해 주세요.");
  });

  it("게스트에게는 등록 · 가져오기 · 거부 단추 대신 한 줄이 서고, 요청은 나가지 않아요", () => {
    const view = mountKo(approval(fixtureGeneratedDraft(1), link), "guest");
    expect(view.queryByRole("button", { name: "거부하기" })).toBeNull();
    expect(view.queryByRole("button", { name: "등록하기" })).toBeNull();
    expect(view.queryByTestId("expression-draft-link-approve")).toBeNull();
    expect(view.queryAllByRole("checkbox")).toHaveLength(0);
    expect(view.getByTestId("expression-approval-not-decider").textContent).toBe("게스트는 이 요청을 결정할 수 없어요.");
    // 후보는 그대로 보여요(무엇을 묻는 카드인지는 알아야 해요). 기다리는 줄의 어느 속성에도 경로가 없어요.
    expect(within(linkRow(view)).getByRole("status").textContent).toBe("media.example.com에서 가져와요");
    expect(linkRow(view).outerHTML).not.toContain("/cats");
    expect(authedResponse).not.toHaveBeenCalled();
  });

  it("관리자만 추가하는 팀에서는 멤버에게 한 줄, 관리자에게 단추 — 목록을 받은 뒤 바뀐 정책도 따라가요", () => {
    const store = makeStore();
    const original = store.getSnapshot();
    let snapshot = original;
    const listeners = new Set<() => void>();
    vi.spyOn(store, "getSnapshot").mockImplementation(() => snapshot);
    vi.spyOn(store, "subscribe").mockImplementation((listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); });
    const mountAs = (role: MembershipRole) => render(<LocaleContext.Provider value={korean}><ExpressionsContext.Provider value={store}><ExpressionApprovalCard card={approvalCard()} payload={live(approval(fixtureGeneratedDraft(1), link))} result={null} directory={viewerAs(role)} /></ExpressionsContext.Provider></LocaleContext.Provider>);
    const member = mountAs("member");
    // 목록을 받기 전(기본 정책 members): 단추가 선다.
    expect(member.getByRole("button", { name: "거부하기" })).toBeTruthy();
    // 목록이 「관리자만」으로 오면 단추가 거두어지고 한 줄이 선다.
    act(() => { snapshot = { ...original, cache: { ...original.cache, addPolicy: "admins" } }; listeners.forEach((listener) => listener()); });
    expect(member.queryByRole("button", { name: "거부하기" })).toBeNull();
    expect(member.queryByTestId("expression-draft-link-approve")).toBeNull();
    expect(member.getByTestId("expression-approval-not-decider").textContent).toBe("소유자와 관리자가 결정할 수 있어요.");
    cleanup();
    const admin = mountAs("admin");
    expect(admin.getByRole("button", { name: "거부하기" })).toBeTruthy();
    expect(admin.queryByTestId("expression-approval-not-decider")).toBeNull();
  });

  it("멤버 · 관리자에게는(팀이 누구나 추가하는 정책) 단추가 그대로 서요", () => {
    for (const role of ["member", "admin", "owner"] as const) {
      const view = mountKo(approval(fixtureGeneratedDraft(1), link), role);
      // 기다리는 링크 줄은 결정할 수 있는 사람에게도 경로를 어느 속성에도 싣지 않아요.
      expect(linkRow(view).outerHTML).not.toContain("/cats");
      expect(view.getByRole("button", { name: "거부하기" })).toBeTruthy();
      expect(view.getByTestId("expression-draft-link-approve")).toBeTruthy();
      expect(view.queryByTestId("expression-approval-not-decider")).toBeNull();
      cleanup();
    }
  });
});

describe("문구", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (name: string) => readFileSync(join(here, name), "utf8");
  const core = (name: string) => `../../../../../packages/momo-core/src/features/${name}`;
  it("화면에 선 글자와 이번 칸의 모든 소스에 손으로 그린다는 말이 없어요", async () => {
    const view = mount(FIXTURE_AI_APPROVAL);
    await waitFor(() => expect(source(view)?.getAttribute("data-state")).toBe("ready"));
    const shown = view.container.textContent ?? "";
    expect(shown.length).toBeGreaterThan(40);
    const files = ["../../../../../packages/momo-core/src/i18n/catalogs/ko-KR/expressions.json", "ExpressionSourceRow.tsx", "ExpressionApprovalCard.tsx", "ExpressionApprovalCard.test.tsx", core("expressions/cardCopy.ts"), core("expressions/cards.ts"), core("expressions/fixtures.ts"), core("expressions/generatedCards.test.ts"), core("approvals/approvalOutcome.ts"), core("approvals/expression-failure-copy.json")];
    const hits = [shown, ...files.map(read)].flatMap((text, index) => text.length === 0 ? [`empty:${index}`] : BANNED.filter((word) => text.includes(word)).map((word) => `${index}:${word.length}`));
    expect(hits).toEqual([]);
    expect(BANNED.some((word) => ["그림을 ", "그", "려요"].join("").includes(word))).toBe(true);
  });
});
