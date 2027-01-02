// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { KeysScreen } from "@/testing/teamKeysScreen";
import { createKeysServer, fakeKey, type KeysServer, type KeysServerOptions } from "@/testing/teamKeysServer";

// 팀 AI 키를 한 목록으로(#8099, 시안 A). 계약대로 답하는 가짜 서버에 실제 화면을 붙여 누른다.

let locale: AppLocale;
let client: QueryClient;
beforeAll(async () => {
  locale = await koreanLocale();
  Element.prototype.scrollIntoView ??= () => undefined;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

async function open(options: KeysServerOptions = {}, screenProps: { offline?: boolean; at?: string } = {}): Promise<KeysServer> {
  const server = createKeysServer(options);
  vi.stubGlobal("fetch", server.fetch);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<KeysScreen client={client} locale={locale} {...screenProps} />);
  return server;
}
const rows = () => screen.findAllByTestId("team-key-row");
const lead = () => screen.getByTestId("team-keys-lead").textContent;
const names = () => screen.getAllByTestId("team-key-row").map((row) => row.querySelector("b")?.textContent);
const typed = () => `k-${crypto.randomUUID()}`;
const type = (value: string) => fireEvent.change(screen.getByTestId("team-key-input"), { target: { value } });
const two = () => [fakeKey("anthropic"), fakeKey("openai", { linkPosition: 1, last4: "7mTe" })];

describe("누구에게 어느 화면인가", () => {
  it("처음 읽기가 404인 옛 서버는 앞의 화면 그대로다", async () => {
    await open({ mode: "old" });
    await screen.findByTestId("ai-link-row");
    expect(screen.queryByTestId("team-keys-list")).toBeNull();
  });
  it("운영자가 아니면 자물쇠와 「운영자만 바꿔요」, 운영자에게는 자물쇠가 없다", async () => {
    await open({ mode: "member" });
    expect((await screen.findByTestId("ai-team-keys-permission")).textContent).toBe("운영자만 바꿔요");
    expect(screen.queryByTestId("team-key-add")).toBeNull();
    cleanup();
    await open();
    await rows();
    expect(screen.getByTestId("ai-hub-pane-teamKeys").querySelector("[data-permission-indicator]")).toBeNull();
  });
  it("읽지 못하면 오류와 다시 시도, 키가 없으면 넣는 칸만 선다", async () => {
    await open({ mode: "broken" });
    await screen.findByTestId("ai-team-keys-error");
    cleanup();
    await open({ keys: [] });
    await screen.findByTestId("team-key-add");
    expect(lead()).toBe("아직 넣은 키가 없어요. 키를 넣으면 에이전트가 답할 수 있어요.");
    expect(screen.queryByTestId("ai-models-card")).toBeNull();
  });
});

describe("키 목록", () => {
  it("거절된 키는 「잘 돼요」로도 「연결됨」으로도 보이지 않는다", async () => {
    await open({ keys: [fakeKey("anthropic", { status: "rejected" })] });
    await rows();
    const card = screen.getByTestId("ai-hub-pane-teamKeys");
    expect(screen.getByTestId("team-key-status").textContent).toBe("거절됐어요");
    expect(card.textContent).not.toMatch(/잘 돼요|연결됨/);
    expect(lead()).toBe("키가 거절돼서 에이전트가 답하지 못해요. 키를 바꿔 주세요.");
  });
  it("줄은 이름 · 끝 네 글자 · 확인한 때 · 상태 · 보이는 「키 바꾸기」다", async () => {
    await open();
    const [row] = await rows();
    expect(row!.textContent).toBe("Anthropic···· k3Qa · 오늘 확인잘 돼요키 바꾸기");
    expect(within(row!).queryByTestId("team-key-up")).toBeNull();
  });
  it("이어받기가 꺼진 서버에서는 「이어받아요」가 없고 둘째 줄이 「지금은 첫 키만 써요」라고 한다", async () => {
    await open({ keys: two() });
    const list = await rows();
    expect(screen.getByTestId("ai-hub-pane-teamKeys").textContent).not.toContain("이어받");
    expect(list[1]!.textContent).toContain("지금은 첫 키만 써요");
    expect(list[0]!.textContent).not.toContain("지금은 첫 키만 써요");
  });
  it("이어받기가 켜진 서버에서 첫 키가 거절되면 2번 키로 답한다고 말한다", async () => {
    const keys = two();
    keys[0]!.status = "rejected";
    await open({ keys, relayEnabled: true });
    await rows();
    expect(lead()).toBe("첫 키가 거절돼서 지금은 2번 키로 답하고 있어요.");
  });
  it("서버 설정의 키에는 단추가 없고, 오프라인이면 잠그고 까닭을 말한다", async () => {
    await open({ keys: [fakeKey("anthropic", { id: "environment", editable: false, last4: null, status: "unknown", reason: "not_checked", statusAtMs: null })] });
    const [row] = await rows();
    expect(row!.textContent).toContain("서버 설정에서 넣은 키예요");
    expect(within(row!).queryByRole("button")).toBeNull();
    cleanup();
    const server = await open({}, { offline: true });
    await rows();
    expect(screen.getByTestId("team-keys-offline").textContent).toMatch(/오프라인|닿지/);
    fireEvent.click(screen.getByTestId("team-key-add"));
    expect(screen.queryByTestId("team-key-form")).toBeNull();
    expect(server.sent("POST", "/check")).toHaveLength(0);
  });
});

describe("차례 바꾸기", () => {
  it("단추와 끌기로 옮기고, 저장된 키의 번호만 싣는다", async () => {
    const server = await open({ keys: two() });
    await rows();
    fireEvent.click(screen.getAllByTestId("team-key-down")[0]!);
    await waitFor(() => expect(names()).toEqual(["OpenAI", "Anthropic"]));
    await waitFor(() => expect(server.sent("PUT", "/order")).toHaveLength(1));
    await waitFor(() => expect(screen.getAllByTestId("team-key-row")[0]!.getAttribute("draggable")).toBe("true"));
    const [first, second] = screen.getAllByTestId("team-key-row");
    const dataTransfer = { setData: () => undefined, effectAllowed: "" };
    fireEvent.dragStart(second!, { dataTransfer });
    fireEvent.dragOver(first!, { dataTransfer });
    fireEvent.drop(first!, { dataTransfer });
    await waitFor(() => expect(names()).toEqual(["Anthropic", "OpenAI"]));
    await waitFor(() => expect(server.state.keys.map((key) => key.company)).toEqual(["anthropic", "openai"]));
    for (const call of server.sent("PUT", "/order")) expect((call.body!.keyIds as string[]).every((id) => id.startsWith("0199cccc"))).toBe(true);
  });
  it("그사이 목록이 바뀐 409면 새 목록을 읽고 그렇다고 말한다", async () => {
    const server = await open({ keys: two() });
    await rows();
    server.state.keys = [...server.state.keys, fakeKey("xai", { linkPosition: 2 })];
    fireEvent.click(screen.getAllByTestId("team-key-down")[0]!);
    await waitFor(() => expect(names()).toEqual(["Anthropic", "OpenAI", "xAI"]));
    expect(screen.getByTestId("team-keys-problem").textContent).toContain("그사이 키 목록이 바뀌었어요");
  });
  it("늦게 온 첫 확인의 답이 그사이 바꾼 차례를 되돌리지 않는다", async () => {
    const server = createKeysServer({ keys: two() });
    let release = () => {};
    server.state.hold = new Promise((resolve) => (release = resolve));
    vi.stubGlobal("fetch", server.fetch);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<KeysScreen client={client} locale={locale} />);
    await rows();
    await waitFor(() => expect(server.sent("POST", "/check")).toHaveLength(1));
    fireEvent.click(screen.getAllByTestId("team-key-down")[0]!);
    await waitFor(() => expect(names()).toEqual(["OpenAI", "Anthropic"]));
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(names()).toEqual(["OpenAI", "Anthropic"]);
  });
});

describe("키 넣기와 바꾸기", () => {
  it("넣으면 그 줄이 결과를 말하고, 키 글자는 화면 · 저장소 · 주소 · 캐시에 남지 않는다", async () => {
    const server = await open();
    await rows();
    fireEvent.click(screen.getByTestId("team-key-add"));
    fireEvent.click(screen.getByTestId("team-key-company-openai"));
    expect(screen.getByTestId("team-key-create-link").getAttribute("href")).toBe("https://platform.openai.com/api-keys");
    const field = screen.getByTestId("team-key-input") as HTMLInputElement;
    expect(field.type).toBe("password");
    const secret = typed();
    type(secret);
    expect(document.documentElement.outerHTML).not.toContain(secret);
    fireEvent.click(screen.getByTestId("team-key-save"));
    await waitFor(() => expect(names()).toEqual(["Anthropic", "OpenAI"]));
    expect(server.sent("POST", "/keys")[0]!.body).toEqual({ company: "openai", key: secret });
    expect(screen.queryByTestId("team-key-form")).toBeNull();
    expect(field.value).toBe("");
    expect(screen.getAllByTestId("team-key-facts")[1]!.textContent).toContain(`${secret.slice(-4)} · 방금 확인`);
    const kept = [document.documentElement.outerHTML, location.href, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }),
      JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data)), JSON.stringify(client.getMutationCache().getAll().map((one) => one.state))];
    for (const text of kept) expect(text).not.toContain(secret);
  });
  it("확인에 실패해도 저장은 된다. 그 줄이 「거절됐어요」라고 한다", async () => {
    await open({ verdict: () => "rejected" });
    await rows();
    fireEvent.click(screen.getByTestId("team-key-change"));
    type(typed());
    fireEvent.click(screen.getByTestId("team-key-save"));
    await waitFor(() => expect(screen.getByTestId("team-key-status").textContent).toBe("거절됐어요"));
    expect(screen.queryByTestId("team-key-form")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("team-key-change")));
  });
  it("저장이 안 되면 친 키가 그대로 남고 까닭을 말한다", async () => {
    const server = await open();
    await rows();
    fireEvent.click(screen.getByTestId("team-key-add"));
    fireEvent.click(screen.getByTestId("team-key-save"));
    expect(screen.getByTestId("team-key-form-error").textContent).toBe("키를 먼저 붙여 넣어 주세요.");
    const secret = typed();
    type(secret);
    server.state.refuse = { on: "POST keys", status: 503, code: "model_vault_unavailable" };
    fireEvent.click(screen.getByTestId("team-key-save"));
    await waitFor(() => expect(screen.getByTestId("team-key-form-error").textContent).toContain("보관함"));
    expect((screen.getByTestId("team-key-input") as HTMLInputElement).value).toBe(secret);
  });
  it("바꾸는 사이 다른 사람이 키를 바꿨으면 목록을 다시 읽고, 친 키를 지우지 않으며, 다시 누르면 새 번호로 간다", async () => {
    const server = await open();
    await rows();
    fireEvent.click(screen.getByTestId("team-key-change"));
    const secret = typed();
    type(secret);
    server.state.keys = [fakeKey("anthropic", { last4: "other".slice(-4) })];
    const fresh = server.state.keys[0]!.id;
    fireEvent.click(screen.getByTestId("team-key-save"));
    await waitFor(() => expect(screen.getByTestId("team-key-form-error").textContent).toContain("그사이 키 목록이 바뀌었어요"));
    expect((screen.getByTestId("team-key-input") as HTMLInputElement).value).toBe(secret);
    fireEvent.click(screen.getByTestId("team-key-save"));
    await waitFor(() => expect(server.sent("PUT", fresh)).toHaveLength(1));
    expect(screen.queryByTestId("ai-link-row")).toBeNull();
  });
  it("누군가 그 키를 뺐어도 친 키는 남고, 다시 누르면 새로 넣는다", async () => {
    const server = await open({ keys: two() });
    await rows();
    fireEvent.click(screen.getAllByTestId("team-key-change")[1]!);
    const secret = typed();
    type(secret);
    server.state.keys = server.state.keys.slice(0, 1);
    fireEvent.click(screen.getByTestId("team-key-save"));
    await waitFor(() => expect(screen.getByTestId("team-key-form-error").textContent).toContain("바뀌었어요"));
    expect((screen.getByTestId("team-key-input") as HTMLInputElement).value).toBe(secret);
    fireEvent.click(screen.getByTestId("team-key-save"));
    await waitFor(() => expect(server.sent("POST", "/keys")).toHaveLength(1));
  });
  it("다른 곳이면 주소를 함께 묻고, 주소가 비면 보내지 않는다", async () => {
    const server = await open();
    await rows();
    fireEvent.click(screen.getByTestId("team-key-add"));
    fireEvent.click(screen.getByTestId("team-key-company-other"));
    expect(screen.queryByTestId("team-key-create-link")).toBeNull();
    type(typed());
    fireEvent.click(screen.getByTestId("team-key-save"));
    expect(screen.getByTestId("team-key-form-error")).toBeTruthy();
    expect(server.sent("POST", "/keys")).toHaveLength(0);
    fireEvent.change(screen.getByTestId("team-key-address"), { target: { value: "https://llm.example.test/v1" } });
    fireEvent.click(screen.getByTestId("team-key-save"));
    await waitFor(() => expect(names()).toEqual(["Anthropic", "llm.example.test"]));
    expect(server.sent("POST", "/keys")[0]!.body).toMatchObject({ company: "other", baseUrl: "https://llm.example.test/v1" });
  });
  it("빼기는 「키 바꾸기」 안에 있고, 그 키로 답하던 것이 무엇인지 말한 뒤에 뺀다", async () => {
    const server = await open();
    await rows();
    await screen.findByTestId("team-model-planner");
    expect(screen.queryByTestId("team-key-remove")).toBeNull();
    fireEvent.click(screen.getByTestId("team-key-change"));
    fireEvent.click(screen.getByTestId("team-key-remove"));
    const dialog = await screen.findByTestId("team-key-remove-dialog");
    await waitFor(() => expect(dialog.textContent).toContain("이 키로 답하던 것: 팀 기본, 첫 인사와 채널 요약, 기획 담당. 빼면 에이전트가 답하지 못해요."));
    expect(server.sent("DELETE", "")).toHaveLength(0);
    await waitFor(() => expect(screen.getByTestId("team-key-remove-dialog-confirm").getAttribute("data-armed")).toBe("true"));
    fireEvent.click(screen.getByTestId("team-key-remove-dialog-confirm"));
    await waitFor(() => expect(screen.queryByTestId("team-key-row")).toBeNull());
  });
});

describe("모델", () => {
  const pick = async (row: string, label: string) => {
    fireEvent.click(screen.getByTestId(`${row}-pick`));
    const option = (await screen.findAllByRole("option")).find((one) => one.textContent?.includes(label))!;
    fireEvent.click(option);
  };
  it("팀 기본 · 요약 · 에이전트마다 한 줄. 바깥 에이전트는 없다", async () => {
    await open({ teamModel: "claude-sonnet-5-6" });
    await screen.findByTestId("team-model-planner");
    const text = (id: string) => screen.getByTestId(`${id}-pick`).textContent;
    await waitFor(() => expect(text("team-model-planner")).toBe("Claude Opus 5.6"));
    expect([text("team-model-teamAgent"), text("team-model-summary"), text("team-model-cometto")]).toEqual(["Claude Sonnet 5.6", "Claude Haiku 5.5", "팀 기본 따라가기"]);
    expect(screen.queryByTestId("team-model-outside")).toBeNull();
  });
  it("팀 기본은 그 모델을 내는 키의 자리로 저장한다", async () => {
    const server = await open({ keys: [fakeKey("anthropic", { linkPosition: 4 }), fakeKey("openai", { linkPosition: 2 })] });
    await screen.findByTestId("team-model-teamAgent");
    await pick("team-model-teamAgent", "GPT-5.6");
    await waitFor(() => expect(server.sent("PUT", "/default-ai")[0]?.body).toEqual({ teamAgent: { source: "team_link", linkPosition: 2, modelId: "gpt-5.6" } }));
    await waitFor(() => expect(screen.getByTestId("team-model-teamAgent-pick").textContent).toBe("GPT-5.6"));
  });
  it("이어받기가 꺼져 있어도 둘째 키의 모델을 고른 일이 있으면 「지금은 첫 키만 써요」라고 하지 않는다", async () => {
    await open({ keys: two() });
    const note = async () => (await rows())[1]!.textContent;
    await waitFor(() => expect(screen.getByTestId("team-model-summary-pick").textContent).toBe("Claude Haiku 5.5"));
    expect(await note()).toContain("지금은 첫 키만 써요");
    await pick("team-model-summary", "GPT-5.6");
    await waitFor(async () => expect(await note()).not.toContain("지금은 첫 키만 써요"));
  });
  it("에이전트의 모델은 프로필로 가고, 「이 모델로만 답하기」도 그 창에서 켠다", async () => {
    const server = await open();
    await waitFor(() => expect(screen.getByTestId("team-model-cometto-pick").getAttribute("aria-disabled")).toBeNull());
    await pick("team-model-cometto", "Claude Haiku 5.5");
    await waitFor(() => expect(server.sent("PUT", "/profile")[0]?.body).toMatchObject({ modelPref: "claude-haiku-5-5", modelSource: "agent", enabledTools: ["card_suggest"] }));
    await waitFor(() => expect(screen.getByTestId("team-model-cometto-pick").textContent).toBe("Claude Haiku 5.5"));
    fireEvent.click(screen.getByTestId("team-model-cometto-pick"));
    fireEvent.keyDown(await screen.findByRole("combobox", { name: "모델 고르기" }), { key: "Tab" });
    const only = screen.getByTestId("team-model-cometto-only");
    await waitFor(() => expect(document.activeElement).toBe(only));
    fireEvent.click(only);
    await waitFor(() => expect(server.sent("PUT", "/profile")[1]?.body).toMatchObject({ modelOnly: true, modelPref: "claude-haiku-5-5" }));
  });
  it("공간이 막아 둔 모델이면 그 줄에서 말하고 앞의 값을 지킨다", async () => {
    await open({ allowed: ["claude-opus-5-6"] });
    await waitFor(() => expect(screen.getByTestId("team-model-planner-pick").textContent).toBe("Claude Opus 5.6"));
    await pick("team-model-planner", "Claude Haiku 5.5");
    await waitFor(() => expect(screen.getByTestId("team-model-planner-note").textContent).toBe("이 에이전트에게는 쓸 수 없는 모델이에요. 다른 모델을 골라 주세요."));
    expect(screen.getByTestId("team-model-planner-pick").textContent).toBe("Claude Opus 5.6");
  });
  it("고른 모델이 사라졌으면 남겨 두고 까닭을 말한다", async () => {
    await open({ teamModel: "claude-opus-5", attention: [{ kind: "model_gone", modelId: "claude-opus-5", label: "Claude Opus 5", roles: ["team_agent"], agentMemberIds: [] }] });
    await screen.findByTestId("team-model-teamAgent");
    expect(screen.getByTestId("team-model-teamAgent-pick").textContent).toBe("Claude Opus 5");
    expect(screen.getByTestId("team-model-teamAgent-note").textContent).toBe("없어진 모델이에요. 다른 모델을 골라 주세요.");
  });
});

describe("인박스에서 온 길", () => {
  it("그 키의 줄로 가고, 없으면 카드의 제목으로 간다", async () => {
    const key = fakeKey("anthropic", { status: "rejected" });
    await open({ keys: [key] }, { at: `/ai/team-keys#ai-key-${key.id}` });
    await waitFor(() => expect(document.activeElement?.id).toBe(`ai-key-${key.id}`));
    cleanup();
    await open({}, { at: "/ai/team-keys#ai-key-gone" });
    await waitFor(() => expect(document.activeElement?.id).toBe("ai-team-keys-card-title"));
  });
});
