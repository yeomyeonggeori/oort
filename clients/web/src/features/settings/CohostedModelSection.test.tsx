// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { chooseListbox, listboxChoices, listboxGroupHeaders, listboxOptions, openListbox } from "@/design/ui/listboxTestKit";
import { CohostedModelSection, modelPickerLabel } from "./CohostedModelSection";

// #4145 (#4143 화면): 연결된 Hermes의 「모델」 구획. 고르면 PUT 에 provider·model 이 함께 가고, 추린 모델만 기본으로
// 보이며, 서버가 거절하면 이유를 말하고 화면은 서버의 지금 모양으로 돌아온다. API 는 mock 이다(엔진 PR #4149 계약).

const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  settingsRequest: api.request,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const MODELS = {
  schema: "momo.cohosted_agent.models.v0",
  agentId: "a1",
  pinned: true,
  current: { provider: "anthropic", model: "claude-sonnet-5-5" },
  providers: [
    {
      provider: "anthropic",
      models: [
        { id: "claude-sonnet-5-5", featured: true, current: true },
        { id: "claude-opus-5", featured: true, current: false },
        { id: "claude-haiku-4-5", featured: true, current: false },
        { id: "claude-3-opus", featured: false, current: false },
        { id: "claude-fable-5", featured: false, current: false },
      ],
    },
    { provider: "openai-codex", models: [{ id: "gpt-5.5", featured: true, current: false }] },
  ],
};
const SAVED = (provider: string, model: string) => ({
  schema: "momo.cohosted_agent.model.v0",
  agentId: "a1",
  pinned: true,
  current: { provider, model },
});

const flags = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(opts: { offline?: boolean; invite?: boolean; variant?: "default" | "overview" } = {}): HTMLElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(CohostedModelSection, {
          workspaceId: WS,
          offline: opts.offline ?? false,
          invite: opts.invite ?? false,
          variant: opts.variant,
        })
      )
    );
  });
  return host;
}
const q = (id: string) => host?.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? null;
async function until(id: string): Promise<HTMLElement> {
  await waitFor(() => {
    if (!q(id)) throw new Error(id);
  });
  return q(id) as HTMLElement;
}
const calls = () =>
  api.request.mock.calls.map((call) => `${(call[1] as RequestInit | undefined)?.method ?? "GET"} ${call[0]}`);
const putBodies = () =>
  api.request.mock.calls
    .filter((call) => (call[1] as RequestInit | undefined)?.method === "PUT")
    .map((call) => JSON.parse(String((call[1] as RequestInit).body)));
const MODELS_PATH = `/v1/workspaces/${WS}/cohosted-agent/models`;

beforeEach(() => {
  flags.IS_REACT_ACT_ENVIRONMENT = true;
  api.request.mockReset();
  api.request.mockImplementation((_path: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      return Promise.resolve(SAVED(body.provider, body.model));
    }
    return Promise.resolve(MODELS);
  });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = "";
});

describe("CohostedModelSection", () => {
  it("says which model answers now, with the provider", async () => {
    mount();
    const now = await until("ai-cohosted-model-select");
    expect(now.textContent).toBe("Claude Sonnet 5.5 · Anthropic");
    expect(calls()).toEqual([`GET ${MODELS_PATH}`]);
  });

  it("choosing a model PUTs provider and model together, then says so in place", async () => {
    mount();
    await until("ai-cohosted-model-select");
    chooseListbox(q("ai-cohosted-model-select"), `openai-codex\u0000gpt-5.5`);
    await until("ai-cohosted-model-saved");
    expect(putBodies()).toEqual([{ provider: "openai-codex", model: "gpt-5.5" }]);
    expect(calls().filter((c) => c.startsWith("PUT"))).toEqual([`PUT /v1/workspaces/${WS}/cohosted-agent/model`]);
    expect(q("ai-cohosted-model-select")?.textContent).toBe("GPT-5.5 · OpenAI Codex");
    expect(q("ai-cohosted-model-saved")?.textContent).toContain("모델을 바꿨어요");
  });

  it("shows featured models only by default and opens the rest behind 전체 보기", async () => {
    mount();
    await until("ai-cohosted-model-select");
    const featured = listboxChoices(q("ai-cohosted-model-select")).map((c) => c.value.split("\u0000")[1]);
    expect(featured).toEqual(["claude-sonnet-5-5", "claude-opus-5", "claude-haiku-4-5", "gpt-5.5"]);
    await act(async () => q("ai-cohosted-model-toggle")?.click());
    const all = listboxChoices(q("ai-cohosted-model-select")).map((c) => c.value.split("\u0000")[1]);
    expect(all).toContain("claude-3-opus");
    // owner 결정(2026-10-21, #4161): 모델 차단 목록이 없다. 로그인된 제공자의 모델은 Fable 까지 전부 「전체 보기」에 든다.
    expect(all).toContain("claude-fable-5");
    expect(all).toEqual(MODELS.providers.flatMap((p) => p.models.map((m) => m.id)));
    expect(q("ai-cohosted-model-toggle")?.textContent).toBe("추천만 보기");
  });

  it("choosing the model already in use sends nothing", async () => {
    mount();
    await until("ai-cohosted-model-select");
    chooseListbox(q("ai-cohosted-model-select"), `anthropic\u0000claude-sonnet-5-5`);
    await act(async () => undefined);
    expect(putBodies()).toEqual([]);
  });

  it("a refusal (422) is said in words, the pick is not kept, and the list is read again", async () => {
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === "PUT" ? Promise.reject(new ApiError(422, "x", "cohosted_model_not_offered")) : Promise.resolve(MODELS)
    );
    mount();
    await until("ai-cohosted-model-select");
    chooseListbox(q("ai-cohosted-model-select"), `anthropic\u0000claude-opus-5`);
    const banner = await until("ai-cohosted-model-save-error");
    expect(banner.textContent).toContain("다시 골라");
    expect(q("ai-cohosted-model-select")?.textContent).toBe("Claude Sonnet 5.5 · Anthropic");
    expect(q("ai-cohosted-model-saved")).toBeNull();
    await waitFor(() => expect(calls().filter((c) => c === `GET ${MODELS_PATH}`).length).toBe(2));
  });

  it("draws nothing for a stranger, and nothing is written", async () => {
    api.request.mockRejectedValue(new ApiError(403, "no"));
    const el = mount();
    // 보임은 서버 답이다: 답이 오기 전에는 낯선 사람에게도 「불러오는 중」 껍데기가 선다(카드가 연결 직후 초점을 그 구획으로 보내는 근거다).
    // 요청이 나갔다는 것만 기다리면 답이 화면에 닿기 전에 잰다: 요청은 마운트 때 이미 나갔고, 그 답을 구독자에게 알리는 react-query 는
    // 알림을 setTimeout(0) 으로 미뤄서 act 가 끝나는 틱과의 경쟁이 부하에서 졌다(#4208).
    expect(q("ai-cohosted-model-loading")).not.toBeNull();
    // 껍데기는 쿼리가 아직 pending 이라는 뜻이다. 껍데기가 걷혔다 = 답이 와서 화면까지 번졌다.
    await waitFor(() => expect(q("ai-cohosted-model-loading")).toBeNull());
    // 껍데기뿐 아니라 초점을 받을 빈 상자도 남기지 않는다(구획 하나가 아니라 아무것도 없다).
    expect(el.innerHTML).toBe("");
    // 읽기는 한 번, 쓰기는 없다.
    expect(calls()).toEqual([`GET ${MODELS_PATH}`]);
    expect(putBodies()).toEqual([]);
  });

  it("with no logged-in provider there is nothing to choose, and it points at logging in", async () => {
    api.request.mockResolvedValue({ ...MODELS, providers: [], current: undefined, pinned: false });
    mount();
    const none = await until("ai-cohosted-model-none");
    expect(none.textContent).toBe("Sign in to choose a model.");
    expect(q("ai-cohosted-model-select")).toBeNull();
  });

  it("when Hermes does not answer (502) it says so with a retry; a later read recovers", async () => {
    api.request.mockRejectedValueOnce(new ApiError(502, "x", "cohosted_models_unavailable"));
    mount();
    const banner = await until("ai-cohosted-model-error");
    expect(banner.textContent).toContain("모델 목록을 주지 않았어요");
    await act(async () => banner.querySelector("button")?.click());
    await until("ai-cohosted-model-select");
  });

  it("right after connecting it asks 「어떤 모델로 쓸까요?」 instead of the plain title", async () => {
    mount({ invite: true });
    await until("ai-cohosted-model-select");
    expect(q("ai-cohosted-model")?.querySelector("h4")?.textContent).toBe("어떤 모델로 쓸까요?");
  });

  it("offline locks the choice and says why", async () => {
    mount({ offline: true });
    await until("ai-cohosted-model-select");
    expect(q("ai-cohosted-model-select")?.hasAttribute("disabled")).toBe(true);
    expect(q("ai-cohosted-model-offline")).not.toBeNull();
  });

  it("says the current model once: the select carries it, no second bold sentence (#4161)", async () => {
    mount();
    await until("ai-cohosted-model-select");
    const text = q("ai-cohosted-model")?.textContent ?? "";
    expect(text.split("Claude Sonnet 5.5 · Anthropic").length - 1).toBe(1);
    expect(q("ai-cohosted-model-now")).toBeNull();
  });

  it("the save notice has its slot from the start: same live region before, during and after (#4161)", async () => {
    mount();
    await until("ai-cohosted-model-select");
    const slot = q("ai-cohosted-model-status");
    expect(slot?.getAttribute("role")).toBe("status");
    expect(slot?.textContent).toBe("");
    chooseListbox(q("ai-cohosted-model-select"), `openai-codex\u0000gpt-5.5`);
    await until("ai-cohosted-model-saved");
    expect(q("ai-cohosted-model-status")).toBe(slot);
    expect(slot?.contains(q("ai-cohosted-model-saved"))).toBe(true);
  });

  it("the focus target is a named group (#4161)", async () => {
    mount();
    await until("ai-cohosted-model-select");
    const anchor = q("ai-cohosted-model-anchor");
    expect(anchor?.getAttribute("role")).toBe("group");
    const id = anchor?.getAttribute("aria-labelledby") ?? "";
    expect(document.getElementById(id)?.textContent).toBe("모델");
  });

  it("overview variant gives the model select a pane-sm floor width inside a wrapping row while default stays untouched", async () => {
    mount({ variant: "overview" });
    const select = await until("ai-cohosted-model-select");
    const row = q("ai-cohosted-model-current");
    const slot = select.parentElement;
    const perm = q("ai-cohosted-model-permission");
    expect(row?.className.split(/\s+/)).toContain("flex-wrap");
    expect(slot?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["min-w-0", "grow", "basis-pane-sm", "sm:max-w-sm", "sm:flex-none"])
    );
    expect(slot?.className.split(/\s+/)).not.toContain("flex-1");
    expect(perm?.getAttribute("data-permission-scope")).toBe("operator");

    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;

    mount({ variant: "default" });
    const defaultSelect = await until("ai-cohosted-model-select");
    const defaultSlot = defaultSelect.parentElement;
    expect(defaultSlot?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["min-w-0", "flex-1", "sm:max-w-sm", "sm:flex-none"])
    );
    expect(defaultSlot?.className.split(/\s+/)).not.toContain("basis-pane-sm");
    expect(q("ai-cohosted-model-permission")).toBeNull();
  });

  it("groups models under provider headers without repeating provider names per row, formats model labels, and has no underlined toggle button (#6590)", async () => {
    expect(modelPickerLabel("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
    expect(modelPickerLabel("claude-3-opus")).toBe("Claude 3 Opus");
    expect(modelPickerLabel("claude-3-5-sonnet-20241022")).toBe("Claude 3.5 Sonnet");
    expect(modelPickerLabel("gpt-5.5")).toBe("GPT-5.5");
    expect(modelPickerLabel("gpt-5.4-codex")).toBe("GPT-5.4 Codex");
    expect(modelPickerLabel("gpt-4o-mini")).toBe("GPT-4o Mini");
    expect(modelPickerLabel("gemini-2.5-pro")).toBe("Gemini 2.5 Pro");
    expect(modelPickerLabel("claude-fable-5-2")).toBe("Claude Fable 5.2");
    expect(modelPickerLabel("claude-unknown-5")).toBe("claude-unknown-5");

    mount();
    const trigger = await until("ai-cohosted-model-select");
    const toggle = q("ai-cohosted-model-toggle");
    expect(toggle).not.toBeNull();
    const restClasses = (toggle?.className ?? "").split(/\s+/);
    expect(restClasses).not.toContain("underline");
    expect(restClasses).not.toContain("-ml-3");
    expect(restClasses).toContain("press");
    expect(restClasses).not.toContain("bg-control");
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");

    // 고른 상태(aria-pressed="true")에서는 공용 단추 secondary 채움(bg-control)과 눌림(press)이 선다(#6624).
    await act(async () => toggle?.click());
    const activeClasses = (q("ai-cohosted-model-toggle")?.className ?? "").split(/\s+/);
    expect(q("ai-cohosted-model-toggle")?.getAttribute("aria-pressed")).toBe("true");
    expect(activeClasses).toContain("press");
    expect(activeClasses).toContain("bg-control");
    expect(activeClasses).not.toContain("underline");
    await act(async () => q("ai-cohosted-model-toggle")?.click());

    openListbox(trigger);
    expect(listboxGroupHeaders().map((h) => h.textContent)).toEqual(["Anthropic", "OpenAI Codex"]);
    const rows = listboxOptions().map((o) => o.textContent);
    expect(rows).toEqual(["Claude Sonnet 5.5", "Claude Opus 5", "Claude Haiku 4.5", "GPT-5.5"]);
    expect(rows.some((text) => text?.includes("Anthropic") || text?.includes("OpenAI Codex"))).toBe(false);
  });

  it("overview variant 「전체 보기」 단추도 공용 단추 눌림 · 고른 상태 신호를 따른다 (#6624)", async () => {
    mount({ variant: "overview" });
    await until("ai-cohosted-model-select");
    const toggle = q("ai-cohosted-model-toggle");
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    expect((toggle?.className ?? "").split(/\s+/)).toContain("press");
    expect((toggle?.className ?? "").split(/\s+/)).not.toContain("bg-control");

    await act(async () => toggle?.click());
    expect(q("ai-cohosted-model-toggle")?.getAttribute("aria-pressed")).toBe("true");
    expect((q("ai-cohosted-model-toggle")?.className ?? "").split(/\s+/)).toContain("press");
    expect((q("ai-cohosted-model-toggle")?.className ?? "").split(/\s+/)).toContain("bg-control");
  });
});
