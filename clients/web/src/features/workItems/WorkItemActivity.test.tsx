// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { WorkItemEvent } from "@momo/core/features/workItems/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// #7269: 활동 한 줄기 — 쪽 잇기 · 프레임 · 접기 · 승인 카드(결정할 사람에게만 단추) · 남길 말.

const api = vi.hoisted(() => ({ list: vi.fn(), post: vi.fn() }));
const gate = vi.hoisted(() => ({ mine: new Map<string, unknown>(), pending: [] as { approvalId?: string }[], known: true, offline: false }));
vi.mock("@momo/core/features/workItems/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/workItems/api")>()),
  listWorkItemEvents: (...args: unknown[]) => api.list(...args),
  postWorkItemNote: (...args: unknown[]) => api.post(...args),
}));
vi.mock("@/features/inbox/useNeedsMe", () => ({ useWorkDecisions: () => ({ byRun: gate.mine, ledgerKnown: gate.known }) }));
vi.mock("@/features/inbox/useInbox", () => ({ useNeedsAction: () => ({ items: gate.pending }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => gate.offline }));
vi.mock("@/features/common/blockedLines", () => ({ useApprovalBlockedLine: () => "끊긴 동안은 결정할 수 없어요" }));
vi.mock("@/features/inbox/InboxApprovalActions", () => ({
  InboxApprovalActions: ({ approvalId }: { approvalId: string }) => createElement("div", { "data-testid": "decision-part", "data-approval": approvalId }),
}));

import { WorkItemActivity } from "./WorkItemActivity";
import { readShowIntermediate, rememberShowIntermediate } from "./workItemActivityModel";

const AGENT = "00000000-0000-7000-8000-000000000301";
const RUN = "00000000-0000-7000-8000-0000000004aa";
function ev(over: Partial<WorkItemEvent>): WorkItemEvent {
  return {
    source: "work_item", seq: null, supersedesSeq: null, runEventKind: null, refApprovalId: null, kind: "action",
    origin: "agent", resultOrigin: null, isIntermediate: false, actorMemberId: null, runId: null, body: "글", createdAtMs: 1, ...over,
  };
}
const ask = ev({ source: "agent_run", runEventKind: "approval_requested", kind: "elicitation", refApprovalId: "ap-1", runId: RUN, actorMemberId: AGENT, body: "올려도 될까요?" });

let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
let onSubscribed: (() => void) | null = null;
let subscribed: string[] = [];
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});
beforeEach(() => {
  api.list = vi.fn();
  api.post = vi.fn().mockResolvedValue(undefined);
  gate.mine = new Map();
  gate.pending = [];
  gate.known = true;
  gate.offline = false;
  onSubscribed = null;
  subscribed = [];
  rememberShowIntermediate("w", 7, false);
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
async function mount(number = 7, homeChannelId: string | null = "ch-1") {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const realtime = { subscribeChannel: (_w: string, c: string, h: { onSubscribed: () => void }) => { subscribed.push(c); onSubscribed = h.onSubscribed; return () => undefined; } };
  const session = { workspaceId: "w", realtime, connStatus: "connected", session: { member: { id: "me" } } } as unknown as SessionContextValue;
  await act(async () => {
    root?.render(createElement(QueryClientProvider, { client },
      createElement(MemoryRouter, null,
        createElement(SessionProvider, { value: session },
          createElement(LocaleProvider, { locale: ko, children: createElement(WorkItemActivity, {
            workspaceId: "w", number, homeChannelId, directory: makeDirectory([]), nameOf: () => "에이전트 셋",
          }) })))));
  });
  await settle();
  return {
    one: (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`),
    all: (id: string) => [...host!.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)],
  };
}

describe("쪽 · 실시간", () => {
  it("서버 커서를 그대로 따라 다음 쪽을 잇고, 줄이 겹치거나 빠지지 않는다", async () => {
    api.list.mockImplementation((_w: string, _n: number, opts: { cursor?: string | null }) =>
      Promise.resolve(opts.cursor ? { events: [ev({ body: "둘째 쪽" })], nextCursor: null } : { events: [ev({ body: "첫 쪽" })], nextCursor: "c1" }));
    const $ = await mount();
    expect(api.list.mock.calls.map((c) => (c[2] as { cursor?: string | null }).cursor ?? null)).toEqual([null, "c1"]);
    expect($.all("work-item-event").map((e) => e.textContent)).toEqual([expect.stringContaining("첫 쪽"), expect.stringContaining("둘째 쪽")]);
  });
  it("첫 구독은 다시 읽지 않고, 다시 이어지면 같은 커서로 다시 읽어 새 줄이 끝에 붙는다", async () => {
    let rows = [ev({ body: "처음 줄", createdAtMs: 1 })];
    api.list.mockImplementation(() => Promise.resolve({ events: rows, nextCursor: null }));
    const $ = await mount();
    await act(async () => onSubscribed?.());
    await settle();
    expect(api.list).toHaveBeenCalledTimes(1);
    rows = [...rows, ev({ body: "새 줄", createdAtMs: 2 })];
    await act(async () => onSubscribed?.());
    await settle();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect($.all("work-item-event").map((e) => e.textContent)).toEqual([expect.stringContaining("처음 줄"), expect.stringContaining("새 줄")]);
  });
});

describe("채널 없는 업무 (#8084)", () => {
  it("기록은 그대로 읽고, 채널 구독은 하지 않는다(채널이 있으면 그 채널을 구독)", async () => {
    api.list.mockResolvedValue({ events: [ev({ body: "한 줄" })], nextCursor: null });
    const $ = await mount(7, null);
    expect($.all("work-item-event")).toHaveLength(1);
    expect(subscribed).toEqual([]);
    act(() => root?.unmount());
    root = null;
    await mount();
    expect(subscribed).toEqual(["ch-1"]);
  });
});

describe("다음 쪽 실패", () => {
  it("다음 쪽을 받지 못하면 받은 줄은 두고 안내 + 다시 시도, 누르면 그 쪽부터 다시 받는다", async () => {
    let fail = true;
    api.list.mockImplementation((_w: string, _n: number, opts: { cursor?: string | null }) => {
      if (!opts.cursor) return Promise.resolve({ events: [ev({ body: "첫 쪽" })], nextCursor: "c1" });
      return fail ? Promise.reject(new Error("boom")) : Promise.resolve({ events: [ev({ body: "둘째 쪽", createdAtMs: 2 })], nextCursor: null });
    });
    const $ = await mount();
    expect($.all("work-item-event")).toHaveLength(1);
    expect($.one("work-item-activity-failed")).toBeNull();
    const banner = $.one("work-item-activity-more-failed");
    expect(banner?.textContent).toContain("업무를 불러오지 못했어요.");
    fail = false;
    await act(async () => banner!.querySelector("button")!.click());
    await settle();
    expect(api.list.mock.calls.at(-1)?.[2]).toEqual({ cursor: "c1" });
    expect($.all("work-item-event").map((e) => e.textContent)).toEqual([expect.stringContaining("첫 쪽"), expect.stringContaining("둘째 쪽")]);
    expect($.one("work-item-activity-more-failed")).toBeNull();
  });
});

describe("접기 · 꼬리표", () => {
  it("서버가 글 없이 준 실패 줄도 늘 보인다(작업 기록 칸과 같은 낱말)", async () => {
    api.list.mockResolvedValue({ events: [ev({ source: "agent_run", runEventKind: "failed", kind: "error", origin: "server", body: null })], nextCursor: null });
    const $ = await mount();
    expect($.all("work-item-event")).toHaveLength(1);
    expect($.one("work-item-event")?.textContent).toContain("실패했어요");
    expect($.one("work-item-event")?.querySelector('[data-testid="work-item-tag"]')).toBeNull();
  });
  it("중간 과정은 「중간 과정 n개 펼치기」로 접히고, 누르면 펼쳐진다", async () => {
    api.list.mockResolvedValue({ events: [ev({ kind: "error", origin: "server", body: "멈췄어요" }), ev({ isIntermediate: true, body: "단계 하나" }), ev({ isIntermediate: true, body: "단계 둘" })], nextCursor: null });
    const $ = await mount();
    expect($.all("work-item-event")).toHaveLength(1);
    expect($.one("work-item-fold")?.textContent).toContain("중간 과정 2개 펼치기");
    await act(async () => $.one("work-item-fold")?.click());
    expect($.one("work-item-fold")?.getAttribute("aria-expanded")).toBe("true");
    expect($.all("work-item-event")).toHaveLength(3);
  });
  it("접힘 줄은 테두리 있는 전폭 줄이고 화살표는 줄 오른쪽 끝 — 펼치면 아래에서 위 화살표로", async () => {
    api.list.mockResolvedValue({ events: [ev({ isIntermediate: true, body: "단계 하나" })], nextCursor: null });
    const $ = await mount();
    const fold = $.one("work-item-fold")!;
    expect(fold.className.split(/\s+/)).toEqual(expect.arrayContaining(["w-full", "justify-between", "border", "border-line"]));
    expect(fold.lastElementChild?.getAttribute("class")).toContain("lucide-chevron-down");
    expect(fold.firstElementChild?.textContent).toBe("중간 과정 1개 펼치기");
    await act(async () => fold.click());
    expect($.one("work-item-fold")!.lastElementChild?.getAttribute("class")).toContain("lucide-chevron-up");
  });
  it("펼친 접힘은 앞에 이른 줄이 새로 들어와도 펼친 채로 남는다", async () => {
    let rows = [ev({ seq: 1, kind: "prompt", origin: "human", actorMemberId: AGENT, body: "말", createdAtMs: 10 }), ev({ seq: 2, isIntermediate: true, body: "단계", createdAtMs: 20 })];
    api.list.mockImplementation(() => Promise.resolve({ events: rows, nextCursor: null }));
    const $ = await mount();
    await act(async () => $.one("work-item-fold")?.click());
    rows = [ev({ source: "agent_run", runId: RUN, runEventKind: "failed", kind: "error", origin: "server", body: null, createdAtMs: 5 }), ...rows];
    await act(async () => onSubscribed?.());
    await act(async () => onSubscribed?.());
    await settle();
    expect($.all("work-item-event")).toHaveLength(3);
    expect($.one("work-item-fold")?.getAttribute("aria-expanded")).toBe("true");
  });
  it("「중간 과정 보이기」를 켜면 이 업무에만 기억하고, 다시 열어도 켜져 있다", async () => {
    api.list.mockResolvedValue({ events: [ev({ isIntermediate: true, body: "단계" })], nextCursor: null });
    const $ = await mount();
    expect($.one("work-item-fold")).not.toBeNull();
    await act(async () => $.one("work-item-show-intermediate")?.click());
    expect($.one("work-item-fold")).toBeNull();
    expect(readShowIntermediate("w", 7)).toBe(true);
    expect(readShowIntermediate("w", 8)).toBe(false);
    act(() => root?.unmount());
    root = null;
    const again = await mount();
    expect(again.one("work-item-show-intermediate")?.getAttribute("aria-pressed")).toBe("true");
    expect(again.one("work-item-fold")).toBeNull();
  });
  it("서버 사실 · 사람의 말에는 꼬리표가 없고, 에이전트 글과 출처 없는 글에는 「에이전트 보고」", async () => {
    api.list.mockResolvedValue({ events: [ev({ origin: "server", body: "서버" }), ev({ kind: "prompt", origin: "human", actorMemberId: AGENT, body: "사람" }), ev({ origin: "agent", body: "보고" }), ev({ origin: null, body: "모름" })], nextCursor: null });
    const $ = await mount();
    const tags = $.all("work-item-event").map((row) => row.querySelector('[data-testid="work-item-tag"]')?.textContent ?? null);
    expect(tags).toEqual([null, null, "에이전트 보고", "에이전트 보고"]);
  });
});

describe("승인 카드(D4)", () => {
  beforeEach(() => {
    api.list.mockResolvedValue({ events: [ask], nextCursor: null });
  });
  it("결정할 사람에게는 대화와 같은 결정 부품이 같은 승인 id로 선다", async () => {
    gate.mine = new Map([[RUN, { approvalId: "ap-1", runId: RUN, item: { kind: "approval", pending: true, approvalId: "ap-1", channelId: "ch-1" } }]]);
    gate.pending = [{ approvalId: "ap-1" }];
    const $ = await mount();
    expect($.one("decision-part")?.dataset.approval).toBe("ap-1");
    expect($.one("work-item-approval-waiting")).toBeNull();
  });
  it("카드를 열어서 결정하는 승인은 단추 대신 「열기」 — 받은함과 같은 판정", async () => {
    gate.mine = new Map([[RUN, { approvalId: "ap-1", runId: RUN, item: { kind: "approval", pending: true, approvalId: "ap-1", channelId: "ch-1", workspaceActionId: "expression.set.plan" } }]]);
    gate.pending = [{ approvalId: "ap-1" }];
    const $ = await mount();
    expect($.one("decision-part")).toBeNull();
    expect($.one("work-item-approval-open")?.getAttribute("href")).toContain("ch-1");
  });
  it("연결이 끊기면 내 결정이어도 단추 대신 막힌 까닭 한 줄", async () => {
    gate.offline = true;
    gate.mine = new Map([[RUN, { approvalId: "ap-1", runId: RUN, item: { kind: "approval", pending: true, approvalId: "ap-1", channelId: "ch-1" } }]]);
    gate.pending = [{ approvalId: "ap-1" }];
    const $ = await mount();
    expect($.one("decision-part")).toBeNull();
    expect($.one("work-item-approval-blocked")?.textContent).toBe("끊긴 동안은 결정할 수 없어요");
  });
  it("결정할 사람이 아니면 단추 없이 대기 줄 한 줄", async () => {
    gate.pending = [{ approvalId: "ap-1" }];
    const $ = await mount();
    expect($.one("decision-part")).toBeNull();
    expect($.one("work-item-approval")?.querySelector("button")).toBeNull();
    expect($.one("work-item-approval-waiting")?.textContent).toContain("기다려요");
  });
  it("같은 run의 다른 승인이 내 몫이어도 이 카드에는 단추가 서지 않는다", async () => {
    gate.mine = new Map([[RUN, { approvalId: "ap-2", runId: RUN, item: { kind: "approval", pending: true, approvalId: "ap-2", channelId: "ch-1" } }]]);
    gate.pending = [{ approvalId: "ap-1" }];
    const $ = await mount();
    expect($.one("decision-part")).toBeNull();
  });
  it("원장에 대기로 없는(끝난) 승인에는 대기 줄을 지어내지 않는다", async () => {
    const $ = await mount();
    expect($.one("work-item-approval")?.textContent).toContain("올려도 될까요?");
    expect($.one("work-item-approval-waiting")).toBeNull();
  });
});

describe("남길 말", () => {
  it("사람의 말 길(`postWorkItemNote`) 하나로만 보내고 칸을 비운다", async () => {
    api.list.mockResolvedValue({ events: [], nextCursor: null });
    const $ = await mount();
    const input = $.one("work-item-note")!.querySelector("input")!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "  남길 말 하나  ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => $.one("work-item-note")!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith("w", 7, "남길 말 하나");
    expect(input.value).toBe("");
  });
  it("연결이 없으면 보내지 않고 막힌 까닭을 한 줄로", async () => {
    gate.offline = true;
    api.list.mockResolvedValue({ events: [], nextCursor: null });
    const $ = await mount();
    expect($.one("work-item-note")?.textContent).toContain("연결이 없어 지금은 바꿀 수 없어요.");
    expect($.one("work-item-note")!.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  });
});
