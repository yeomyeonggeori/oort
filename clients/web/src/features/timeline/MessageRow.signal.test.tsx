// @vitest-environment jsdom
// #7468 (wh-U1 · ADR-0235 D1 · D3 · D5 · D7 · D10): 신호 글 출처 · 평문 요약 · 13상태 · 조작 · 가려진 원문 보기.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import type { MessageUnfurl } from "@momo/core/features/timeline/unfurl";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { WorkItemDetail } from "@/features/workItems/WorkItemDetail";
import { EMPTY_EXTRAS } from "@/features/workItems/workItemDetailModel";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { MessageRow } from "./MessageRow";
import type { SignalRowHandlers } from "./SignalMessageParts";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const HUMAN_ASSIGNEE = "00000000-0000-7000-8000-000000000101";
const HUMAN_ADMIN = "00000000-0000-7000-8000-000000000102";
const HUMAN_OTHER = "00000000-0000-7000-8000-000000000103";
const AGENT_ID = "00000000-0000-7000-8000-000000000201";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
let en: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() {
      return this.parentElement;
    },
  });
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() { return undefined; }
      unobserve() { return undefined; }
      disconnect() { return undefined; }
    };
  }
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  ko = await koreanLocaleForTest();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => {},
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { applyLang: () => {} }
  );
});

function unmountCurrent() {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
}

afterEach(() => {
  unmountCurrent();
});

function roster(): RosterMember[] {
  return [
    {
      id: HUMAN_ASSIGNEE,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "민지",
      handle: "minji",
      role: "member",
      channelCount: 1,
      channelIds: [CH],
      capabilities: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    {
      id: HUMAN_ADMIN,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "서연",
      handle: "seoyeon",
      role: "admin",
      channelCount: 1,
      channelIds: [CH],
      capabilities: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    {
      id: HUMAN_OTHER,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "도현",
      handle: "dohyun",
      role: "member",
      channelCount: 1,
      channelIds: [CH],
      capabilities: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    {
      id: AGENT_ID,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "코더",
      handle: "coder",
      role: "member",
      channelCount: 1,
      channelIds: [CH],
      capabilities: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
  ];
}

function sessionFor(memberId: string): SessionContextValue {
  const m = roster().find((r) => r.id === memberId) ?? roster()[0]!;
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: m.id, workspaceId: WS, kind: m.kind, displayName: m.displayName, handle: m.handle },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function renderEl(el: ReactElement, opts: { locale?: AppLocale; viewerId?: string } = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  mountedRoot = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    mountedRoot!.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LocaleContext.Provider,
          { value: opts.locale ?? ko },
          createElement(
            SessionProvider,
            { value: sessionFor(opts.viewerId ?? HUMAN_ASSIGNEE) },
            createElement(
              MemoryRouter,
              null,
              createElement(OpenMemberProfileContext.Provider, { value: () => undefined }, el)
            )
          )
        )
      )
    );
  });
  return {
    root: host,
    $: (testId: string) => host!.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null,
    $$: (testId: string) => Array.from(host!.querySelectorAll(`[data-testid="${testId}"]`)) as HTMLElement[],
  };
}

function signalMessage(
  over: Partial<Message> = {},
  signalOver: Record<string, unknown> = {},
  stateOver: Record<string, unknown> = {}
): Message {
  return {
    id: "m-sig-1",
    channelId: CH,
    seq: 10,
    hlcTs: 1_700_000_000_000,
    hlcCount: 0,
    authorMemberId: HUMAN_OTHER,
    type: "text",
    body: "결제 화면이 느려요\n@minji /deploy https://tracker.example.com/1 **굵게**",
    state: "sent",
    createdAtMs: 1_700_000_000_000,
    props: {
      signal: {
        v: 1,
        id: "sig-1",
        origin: { kind: "webhook", address_id: "addr-1", label: "QA 피드백" },
        type: "feedback",
        severity: "normal",
        group_key: "ticket-42",
        source_url: "https://tracker.example.com/tickets/42",
        trust: "external",
        payload: { stored: true, masked: 2, bytes: 1840, truncated_values: 1 },
        state: {
          status: "working",
          status_origin: "server",
          agent_member_id: AGENT_ID,
          assignee_member_id: HUMAN_ASSIGNEE,
          work_item_number: 12,
          pr_number: 345,
          agent_step: "원인 찾는 중",
          ...stateOver,
        },
        ...signalOver,
      },
    },
    ...over,
  };
}

describe("MessageRow signal rendering (#7468 wh-U1)", () => {
  it("renders address name once, external badge next to name, test badge, and strict plaintext summary with 0 links/mentions/commands/unfurls", () => {
    const dir = makeDirectory(roster());
    const unfurl: MessageUnfurl = {
      id: "u-1",
      messageId: "m-sig-1",
      url: "https://tracker.example.com/1",
      status: "ok",
      title: "외부 미리보기",
      description: "보이면 안 돼요",
      siteName: "Tracker",
    };

    const { root, $, $$ } = renderEl(
      createElement(MessageRow, {
        message: signalMessage({}, { test: true }),
        startsGroup: true,
        directory: dir,
        unfurls: [unfurl],
      })
    );

    const author = $("signal-author-name");
    expect(author?.textContent).toBe("QA 피드백");
    expect(root.textContent?.match(/QA 피드백/g)?.length).toBe(1);
    expect($("signal-external-badge")?.textContent).toContain("바깥에서 온 글");
    expect($("signal-test-badge")?.textContent).toContain("시험 신호");

    const plainBody = $("signal-plain-body")!;
    expect(plainBody).not.toBeNull();
    expect(plainBody.querySelectorAll("a").length).toBe(0);
    expect(plainBody.querySelectorAll("strong").length).toBe(0);
    expect(plainBody.textContent).toContain("@minji /deploy https://tracker.example.com/1 **굵게**");
    expect(root.textContent).not.toContain("외부 미리보기");
    expect($$("signal-status-line")).toHaveLength(1);
  });

  it("blocks PR opened / merge done when only an agent report claims it", () => {
    const dir = makeDirectory(roster());
    const { $ } = renderEl(
      createElement(MessageRow, {
        message: signalMessage({}, {}, {
          status: "pr_opened",
          status_origin: "agent_report",
          pr_verified_by_server: false,
          server_verified_status: "working",
          agent_step: "PR 올렸다고 주장",
        }),
        startsGroup: true,
        directory: dir,
      })
    );
    const statusLine = $("signal-status-line");
    expect(statusLine?.dataset.signalStatus).toBe("working");
    expect(statusLine?.textContent).not.toContain("PR #345 올림");
    expect($("signal-agent-report-tag")?.textContent).toBe("에이전트 보고");
  });

  it("shows pause/take-over/revert only to assigned human and admin, plus jump to earlier signal on duplicate", () => {
    const dir = makeDirectory(roster());
    const onPause = vi.fn();
    const onTakeOver = vi.fn();
    const onRevert = vi.fn();
    const onJump = vi.fn();
    const dupMsg = signalMessage({}, {}, {
      status: "dismissed",
      dismiss_kind: "duplicate",
      duplicate_of_message_id: "m-earlier-1",
      decision_reversible: true,
    });

    // Positive: assigned human sees pause, take-over, revert, jump-earlier
    const allowed = renderEl(
      createElement(MessageRow, {
        message: dupMsg,
        startsGroup: true,
        directory: dir,
        signalHandlers: {
          viewerMemberId: HUMAN_ASSIGNEE,
          viewerRole: "member",
          isChannelActiveMember: true,
          onPauseSignal: onPause,
          onTakeOverSignal: onTakeOver,
          onRevertSignalDecision: onRevert,
          onJumpToMessage: onJump,
        },
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(allowed.$("signal-action-pause")).not.toBeNull();
    expect(allowed.$("signal-action-take-over")).not.toBeNull();
    expect(allowed.$("signal-action-revert")).not.toBeNull();
    expect(allowed.$("signal-jump-earlier")).not.toBeNull();

    act(() => {
      allowed.$("signal-jump-earlier")!.click();
      allowed.$("signal-action-pause")!.click();
    });
    expect(onJump).toHaveBeenCalledWith("m-earlier-1");
    expect(onPause).toHaveBeenCalledWith("sig-1");

    // Cleanup & negative: regular unrelated member sees 0 control buttons
    unmountCurrent();

    const denied = renderEl(
      createElement(MessageRow, {
        message: dupMsg,
        startsGroup: true,
        directory: dir,
        signalHandlers: {
          viewerMemberId: HUMAN_OTHER,
          viewerRole: "member",
          isChannelActiveMember: true,
        },
      }),
      { viewerId: HUMAN_OTHER }
    );
    expect(denied.$("signal-action-pause")).toBeNull();
    expect(denied.$("signal-action-take-over")).toBeNull();
    expect(denied.$("signal-action-revert")).toBeNull();
  });

  it("shows masked raw payload viewer only to active channel members, distinguishes masked/16KiB/30d, and renders source_url as plain text with 0 copy buttons", async () => {
    const dir = makeDirectory(roster());
    const onLoadRaw = vi.fn().mockResolvedValue({
      signalId: "sig-1",
      maskedJson: '{"token": "[REDACTED]"}',
      maskedCount: 2,
      truncated16k: true,
      expired30d: false,
      sourceUrl: "https://tracker.example.com/tickets/42",
    });

    // Negative: non-member cannot see raw button
    const nonMember = renderEl(
      createElement(MessageRow, {
        message: signalMessage(),
        startsGroup: true,
        directory: dir,
        signalHandlers: {
          viewerMemberId: HUMAN_OTHER,
          viewerRole: "member",
          isChannelActiveMember: false,
          onLoadSignalRaw: onLoadRaw,
        },
      })
    );
    expect(nonMember.$("signal-action-view-raw")).toBeNull();

    // Positive: active channel member opens viewer
    unmountCurrent();

    const memberView = renderEl(
      createElement(MessageRow, {
        message: signalMessage(),
        startsGroup: true,
        directory: dir,
        signalHandlers: {
          viewerMemberId: HUMAN_ASSIGNEE,
          viewerRole: "member",
          isChannelActiveMember: true,
          onLoadSignalRaw: onLoadRaw,
        },
      })
    );
    await act(async () => {
      memberView.$("signal-action-view-raw")!.click();
    });
    expect(onLoadRaw).toHaveBeenCalledWith("sig-1");
    const viewer = memberView.$("signal-raw-viewer")!;
    expect(viewer).not.toBeNull();
    expect(memberView.$("signal-raw-masked")?.textContent).toContain("2");
    expect(memberView.$("signal-raw-truncated")?.textContent).toContain("16KiB");
    const sourceUrlEl = memberView.$("signal-raw-source-url")!;
    expect(sourceUrlEl.tagName).toBe("SPAN");
    expect(sourceUrlEl.textContent).toBe("https://tracker.example.com/tickets/42");
    expect(viewer.querySelectorAll("a").length).toBe(0);
    // Only the close button exists inside the raw viewer (0 copy buttons)
    expect(viewer.querySelectorAll("button").length).toBe(1);
    expect(viewer.querySelector("button")?.dataset.testid).toBe("signal-raw-close");

    // 30-day expired state
    unmountCurrent();

    const expiredView = renderEl(
      createElement(MessageRow, {
        message: signalMessage({}, { payload: { stored: false, masked: 1, bytes: 200, expired: true } }),
        startsGroup: true,
        directory: dir,
        signalHandlers: {
          viewerMemberId: HUMAN_ASSIGNEE,
          viewerRole: "member",
          isChannelActiveMember: true,
        },
      })
    );
    await act(async () => {
      expiredView.$("signal-action-view-raw")!.click();
    });
    expect(expiredView.$("signal-raw-expired")?.textContent).toContain("30일");
    expect(expiredView.$("signal-raw-json")).toBeNull();
  });

  it("renders WorkItemDetail signal request marker once without overlapping CLI marker", () => {
    const dir = makeDirectory(roster());
    const item: WorkItem = {
      id: "wi-1",
      number: 12,
      title: "결제 화면 속도 개선",
      homeChannelId: CH,
      status: "inProgress",
      assigneeMemberId: HUMAN_ASSIGNEE,
      doerMemberId: AGENT_ID,
      requestedByMemberId: AGENT_ID,
      onBehalfOfMemberId: HUMAN_ASSIGNEE,
      createdAtMs: 1_700_000_000_000,
      closedAtMs: null,
      pendingHandoff: false,
      participants: [],
      dots: { inProgress: true, approvalRequested: false },
      startedFrom: "signal",
    };

    const { $ } = renderEl(
      createElement(WorkItemDetail, {
        item,
        extras: EMPTY_EXTRAS,
        directory: dir,
        selfMemberId: HUMAN_ASSIGNEE,
        channelName: "qa",
        onClose: () => undefined,
      })
    );
    const reqText = $("prop-request")?.textContent ?? "";
    expect(reqText.match(/신호에서 시작/g)?.length).toBe(1);
    expect(reqText).not.toContain("명령줄에서 만듦");
  });

  it("renders en-US locale with 0 Hangul characters", async () => {
    const dir = makeDirectory([
      { ...roster()[0]!, displayName: "Minji" },
      { ...roster()[1]!, displayName: "Seoyeon" },
      { ...roster()[2]!, displayName: "Dohyun" },
      { ...roster()[3]!, displayName: "Coder" },
    ]);
    const handlers: SignalRowHandlers = {
      viewerMemberId: HUMAN_ASSIGNEE,
      viewerRole: "member",
      isChannelActiveMember: true,
      onLoadSignalRaw: vi.fn().mockResolvedValue({
        signalId: "sig-1",
        maskedJson: '{"ok": true}',
        maskedCount: 1,
        truncated16k: true,
        expired30d: false,
        sourceUrl: "https://tracker.example.com/tickets/42",
      }),
    };
    const { root, $ } = renderEl(
      createElement(MessageRow, {
        message: signalMessage(
          { body: "Checkout is slow\nDetails here" },
          {
            origin: { kind: "webhook", address_id: "addr-1", label: "QA Feedback" },
            test: true,
          },
          { agent_step: "Checking logs" }
        ),
        startsGroup: true,
        directory: dir,
        signalHandlers: handlers,
      }),
      { locale: en }
    );
    await act(async () => {
      $("signal-action-view-raw")!.click();
    });
    expect(root.textContent ?? "").not.toMatch(/[가-힣]/);
  });
});
