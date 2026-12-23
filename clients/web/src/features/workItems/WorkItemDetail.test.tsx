// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { catalog as en } from "@momo/core/i18n/generated/en-US";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { RosterMember } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { WorkItemDetail } from "./WorkItemDetail";
import { EMPTY_EXTRAS, type WorkItemDetailExtras } from "./workItemDetailModel";

// #7270: 업무 상세(읽기)의 칸 · 카드 · 꼬리표 · 노란 줄.

const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const BOT = "00000000-0000-7000-8000-000000000201";
const member = (id: string, kind: "human" | "agent", displayName: string) =>
  ({ id, kind, displayName, handle: displayName, status: "active", workspaceId: "w", channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }) as RosterMember;
const directory = makeDirectory([member(ME, "human", "멤버 하나"), member(PEER, "human", "멤버 둘"), member(BOT, "agent", "에이전트 셋")]);

const base: WorkItem = {
  id: "wi-1", number: 7, title: "업무 제목 하나", homeChannelId: "ch-1", status: "inProgress",
  assigneeMemberId: ME, doerMemberId: null, requestedByMemberId: PEER, onBehalfOfMemberId: PEER,
  createdAtMs: Date.UTC(2026, 11, 11, 3), closedAtMs: null, pendingHandoff: false, participants: [],
  dots: { inProgress: false, approvalRequested: false },
};

let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
let enLocale: AppLocale;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
  enLocale = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => en, applyLang: () => undefined },
  );
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

function mount(item: Partial<WorkItem> = {}, extras: Partial<WorkItemDetailExtras> = {}, locale: AppLocale = ko, channelName: string | null = "채널-하나") {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onClose = vi.fn();
  act(() => {
    root?.render(createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(MemoryRouter, null, createElement(LocaleProvider, { locale, children:
        createElement(WorkItemDetail, { item: { ...base, ...item }, extras: { ...EMPTY_EXTRAS, ...extras },
          directory, selfMemberId: ME, channelName, onClose }) }))));
  });
  const $ = (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  return { $, onClose };
}

describe("오른쪽 칸", () => {
  it("담당 · 진행 · 함께 · 기한이 비면 그 낱말로", () => {
    const { $ } = mount({ assigneeMemberId: null });
    expect($("prop-assignee")?.textContent).toContain("담당 없음");
    expect($("prop-doer")?.textContent).toContain("대기 중");
    expect($("prop-participants")?.textContent).toContain("아직 없어요");
    expect($("prop-due")?.textContent).toContain("없음");
  });
  it("채널 없는 업무는 채널 줄이 없고, 이름을 아직 모르는 채널은 줄이 그대로 선다 (#8084)", () => {
    const none = mount({ homeChannelId: null }, {}, ko, null);
    expect(none.$("prop-channel")).toBeNull();
    expect(none.$("prop-created")).not.toBeNull();
    act(() => root?.unmount()); root = null;
    expect(mount({}, {}, ko, null).$("prop-channel")?.querySelector("svg")).not.toBeNull();
    act(() => root?.unmount()); root = null;
    expect(mount().$("prop-channel")?.textContent).toBe("채널채널-하나");
  });
  it("담당은 사람 이름(나), 진행은 에이전트도 그린다", () => {
    const { $ } = mount({ doerMemberId: BOT });
    expect($("prop-assignee")?.textContent).toContain("멤버 하나 (나)");
    expect($("prop-doer")?.textContent).toContain("에이전트 셋");
    expect($("prop-doer")?.textContent).not.toContain("대기 중");
  });
  it("요청 칸은 코어가 고른 표식 — 사람 요청은 「○○ 님 요청으로」, 에이전트 요청은 「에이전트가 연 업무」", () => {
    expect(mount().$("prop-request")?.textContent).toContain("멤버 둘 님 요청으로");
    act(() => root?.unmount()); root = null;
    expect(mount({ requestedByMemberId: BOT }).$("prop-request")?.textContent).toContain("에이전트가 연 업무");
  });
  it("신호에서 시작한 업무는 「신호에서 시작」 + 「담당 ○○」", () => {
    const text = mount({}, { startedFrom: "signal" }).$("prop-request")?.textContent ?? "";
    expect(text).toContain("신호에서 시작");
    expect(text).toContain("담당 멤버 하나");
  });
  it("createdVia가 dev인 업무는 요청 칸에 「명령줄에서 만듦」 1개, 앱/누락/닫은 길만 dev는 0개 (#7458)", () => {
    const { $ } = mount({ createdVia: "dev" });
    const req = $("prop-request")!;
    expect(req.querySelectorAll('[data-marker="cli"]').length).toBe(1);
    expect(req.textContent?.match(/명령줄에서 만듦/g)?.length).toBe(1);
    expect(req.textContent).not.toContain("님 요청으로");
    expect(req.textContent).not.toContain("신호에서 시작");
    act(() => root?.unmount()); root = null;

    for (const negative of [
      { createdVia: null as WorkItem["createdVia"] },
      {},
      { status: "done" as const, createdVia: null as WorkItem["createdVia"] },
    ]) {
      const negReq = mount(negative).$("prop-request")!;
      expect(negReq.querySelectorAll('[data-marker="cli"]').length).toBe(0);
      expect(negReq.textContent).not.toContain("명령줄에서 만듦");
      act(() => root?.unmount()); root = null;
    }
  });
  it("신호에서 시작한 업무는 createdVia가 dev여도 「신호에서 시작」만 1줄(겹친 줄 0개, #7458)", () => {
    const req = mount({ createdVia: "dev" }, { startedFrom: "signal" }).$("prop-request")!;
    expect(req.querySelectorAll('[data-marker="signal"]').length).toBe(1);
    expect(req.querySelectorAll('[data-marker="cli"]').length).toBe(0);
    expect(req.textContent).toContain("신호에서 시작");
    expect(req.textContent).not.toContain("명령줄에서 만듦");
  });
  it("영어 화면에서 createdVia가 dev인 요청 칸은 영문이고 새 한글 문구가 0개다 (#7458)", () => {
    const req = mount({ createdVia: "dev" }, {}, enLocale).$("prop-request")!;
    expect(req.querySelectorAll('[data-marker="cli"]').length).toBe(1);
    expect(req.textContent).toContain("Created from the command line");
    expect(req.textContent).not.toMatch(/[가-힣]/);
  });
  it("함께는 겹친 원 + 「이름 외 n」", () => {
    const { $ } = mount({ participants: [{ memberId: PEER, kind: "human" }, { memberId: BOT, kind: "agent" }] });
    expect($("prop-participants")?.textContent).toContain("멤버 둘 외 1");
    expect($("prop-participants")?.querySelectorAll('[data-testid="member-avatar"]').length).toBe(2);
  });
  it("칸 목록의 구분선은 dl 바깥(dl 안에는 dt · dd 묶음만)", () => {
    const props = mount().$("work-item-props")!;
    expect(props.querySelectorAll("dl").length).toBe(2);
    expect(props.querySelector("dl hr, dl [role=separator]")).toBeNull();
    for (const dl of Array.from(props.querySelectorAll("dl"))) {
      for (const child of Array.from(dl.children)) expect(child.querySelector(":scope > dt")).not.toBeNull();
    }
  });
  it("상태와 승인 요청 점", () => {
    const { $ } = mount({ dots: { inProgress: false, approvalRequested: true } });
    expect($("prop-status")?.textContent).toContain("진행 중");
    expect($("prop-status")?.querySelector('[aria-label="승인 요청"]')).not.toBeNull();
  });
});

describe("명부에 없는 멤버", () => {
  const GONE = "00000000-0000-7000-8000-000000000999";
  it("떠난 담당은 빈 이름이 아니라 사전 낱말 하나(「(떠남)」을 겹치지 않는다)", () => {
    const text = mount({ assigneeMemberId: GONE, pendingHandoff: true }).$("prop-assignee")?.querySelector("dd .truncate")?.textContent;
    expect(text).toBe("떠난 멤버");
  });
  it("「○○ 님 요청으로」도 빈 이름이 아니라 사전 낱말", () => {
    const text = mount({ requestedByMemberId: GONE, onBehalfOfMemberId: GONE }).$("prop-request")?.textContent ?? "";
    expect(text).toContain("떠난 멤버 님 요청으로");
    expect(text).not.toMatch(/^\s*님 요청으로/);
  });
  it("명부에 있는 사람은 이름 그대로(양성 짝)", () => {
    const { $ } = mount({ pendingHandoff: true });
    expect($("prop-assignee")?.querySelector("dd .truncate")?.textContent).toBe("멤버 하나 (떠남)");
    expect($("prop-request")?.textContent).toContain("멤버 둘 님 요청으로");
  });
});

describe("허락 카드 · 노란 줄", () => {
  const claim = { approvalId: "a1", agentMemberId: BOT, canAllow: true, canDeny: true, expiresAtMs: null };
  it("담당 없는 업무에 서버가 띄운 카드가 있을 때만 「제가 맡아도 될까요?」", () => {
    const { $ } = mount({ assigneeMemberId: null }, { claim });
    expect($("work-item-claim")?.textContent).toContain("제가 맡아도 될까요?");
    expect($("work-item-claim")?.textContent).toContain("에이전트 셋이 물어요");
  });
  it("카드가 없으면 담당이 비어도 그리지 않고, 담당이 있으면 카드가 와도 그리지 않는다", () => {
    expect(mount({ assigneeMemberId: null }).$("work-item-claim")).toBeNull();
    act(() => root?.unmount()); root = null;
    expect(mount({}, { claim }).$("work-item-claim")).toBeNull();
  });
  it("인계 대기면 맨 위 노란 줄 한 문장, 담당은 「(떠남)」", () => {
    const { $ } = mount({ pendingHandoff: true });
    expect($("work-item-handoff")?.textContent?.trim()).toBe("담당자가 공간을 떠났어요.");
    expect($("work-item-handoff")?.querySelector("button")).toBeNull();
    expect($("prop-assignee")?.textContent).toContain("(떠남)");
  });
  it("인계 대기가 아니면 노란 줄이 없다", () => {
    expect(mount().$("work-item-handoff")).toBeNull();
  });
});

describe("연결 · 관련 작업", () => {
  const pr = (over: object) => ({ kind: "pr" as const, id: "l", number: 11, title: "PR 제목 하나", url: "https://github.com/o/r/pull/11",
    status: "reviewWaiting" as const, attachedByAgent: false, confirmed: false, statusOrigin: "external" as const, ...over });
  it("PR 줄: 상태 칩만 뜻 색, 「GitHub 기준」 · 「에이전트가 붙인 링크」는 흐린 글자(칩이 아님)", () => {
    const { $ } = mount({}, { links: [pr({ id: "a" }), pr({ id: "b", number: 12, status: "open", attachedByAgent: true })] });
    const rows = $("work-item-links")!.querySelectorAll('[data-testid="work-item-link-pr"]');
    expect(rows[0]!.querySelector("[data-status-chip]")?.getAttribute("data-status-chip")).toBe("warn");
    expect(rows[1]!.querySelector("[data-status-chip]")?.getAttribute("data-status-chip")).toBe("ok");
    const github = rows[0]!.querySelector('[data-tag="workItems.origin.github"]')!;
    const agentLink = rows[1]!.querySelector('[data-tag="workItems.origin.agentLink"]')!;
    expect(github.textContent).toBe("GitHub 기준");
    expect(agentLink.textContent).toBe("에이전트가 붙인 링크");
    expect(github.hasAttribute("data-status-chip")).toBe(false);
    expect(agentLink.hasAttribute("data-status-chip")).toBe(false);
    expect(rows[0]!.querySelectorAll("[data-status-chip]").length).toBe(1);
    expect(rows[0]!.querySelector("a")?.getAttribute("href")).toBe("https://github.com/o/r/pull/11");
  });
  it("https가 아닌 PR 주소는 링크로 그리지 않는다", () => {
    const { $ } = mount({}, { links: [pr({ url: "javascript:alert(1)" })] });
    expect($("work-item-link-pr")?.querySelector("a")).toBeNull();
    expect($("work-item-link-pr")?.textContent).toContain("#11 PR 제목 하나");
  });
  it("신호 줄은 그 글로 가는 링크", () => {
    const { $ } = mount({}, { links: [{ kind: "signal", id: "s", title: "신호 제목 하나", channelName: "채널-하나", atMs: base.createdAtMs!, path: "/c/ch-1?message=m1" }] });
    const link = $("work-item-link-signal") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/c/ch-1?message=m1");
    expect(link.textContent).toContain("신호 · 신호 제목 하나");
  });
  it("관련 작업: 서버 상태는 꼬리표 없음, 에이전트가 알린 단계만 「에이전트 보고」", () => {
    const { $ } = mount({}, { runs: [
      { runId: "r1", agentMemberId: BOT, title: "작업 하나", state: "running", step: { current: 3, total: 5 }, stepOrigin: "agent", atMs: null },
      { runId: "r2", agentMemberId: BOT, title: "작업 둘", state: "paused", step: null, stepOrigin: null, atMs: base.createdAtMs },
    ] });
    const [running, paused] = Array.from($("work-item-runs")!.querySelectorAll('[data-testid="work-item-run"]'));
    expect(running!.textContent).toContain("단계 3/5");
    expect(running!.querySelector('[data-tag="workItems.origin.agentReport"]')?.getAttribute("data-status-chip")).toBe("agent");
    expect(running!.querySelector('[data-status-chip="agent"]')?.textContent).toBe("진행 중");
    expect(paused!.querySelector('[data-status-chip="danger"]')?.textContent).toBe("멈춤");
    expect(paused!.querySelector("[data-tag]")).toBeNull();
  });
  it("관련 작업이 없으면 한 줄", () => {
    expect(mount().$("work-item-runs")?.textContent).toContain("관련 작업이 없어요.");
  });
});

describe("머리", () => {
  it("X 닫기는 목록으로", () => {
    const { $, onClose } = mount();
    act(() => $("work-item-close")!.click());
    expect(onClose).toHaveBeenCalledOnce();
  });
});
