// @vitest-environment jsdom
// #7468 (wh-U1 · ADR-0235 D1 · D3 · D5 · D7 · D10): 신호 글 출처 · 평문 요약 · 13상태 · 조작 · 가려진 원문 보기.

import { act, createElement, forwardRef, useImperativeHandle, type ReactElement, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, type Message, type RosterMember } from "@momo/core/lib/api";
import { parseSignalStateSnapshot, type SignalStateSnapshot } from "@momo/core/features/timeline/signal";
import type { MessageUnfurl } from "@momo/core/features/timeline/unfurl";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { WorkItemDetail } from "@/features/workItems/WorkItemDetail";
import { EMPTY_EXTRAS } from "@/features/workItems/workItemDetailModel";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { MessageRow } from "./MessageRow";
import type { SignalRowHandlers } from "./SignalMessageParts";
import { ThreadPanel } from "./ThreadPanel";
import { Timeline } from "./Timeline";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const HUMAN_ASSIGNEE = "00000000-0000-7000-8000-000000000101";
const HUMAN_ADMIN = "00000000-0000-7000-8000-000000000102";
const HUMAN_OTHER = "00000000-0000-7000-8000-000000000103";
const AGENT_ID = "00000000-0000-7000-8000-000000000201";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));
vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: {
      data: { kind: string; key: string }[];
      itemContent: (index: number, item: { kind: string; key: string }) => ReactElement;
    },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    return createElement(
      "div",
      { "data-testid": "timeline-virtuoso" },
      props.data.map((item, index) =>
        createElement("div", { key: item.key }, props.itemContent(index, item))
      )
    );
  }),
}));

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
  vi.restoreAllMocks();
  resetCoreHost();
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

  // ---- Security review #7468 r1 regression coverage (High 1–4 · Medium 1) ----

  it("High 1: derives channel membership from directory/host (never session !== null), blocks departed/unloaded/agent/suspended, and works through ThreadPanel", () => {
    // 1) Active human member in directory WITHOUT signalHandlers override -> allowed
    const dir = makeDirectory(roster());
    const allowed = renderEl(
      createElement(MessageRow, {
        message: signalMessage(),
        startsGroup: true,
        directory: dir,
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(allowed.$("signal-action-view-raw")).not.toBeNull();
    unmountCurrent();

    // 2) Departed member (channelIds: []) WITHOUT signalHandlers override -> denied even though session exists
    const departedRoster = roster().map((m) =>
      m.id === HUMAN_ASSIGNEE ? { ...m, channelIds: [] } : m
    );
    const departed = renderEl(
      createElement(MessageRow, {
        message: signalMessage(),
        startsGroup: true,
        directory: makeDirectory(departedRoster),
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(departed.$("signal-action-view-raw")).toBeNull();
    unmountCurrent();

    // 3) Unloaded roster (empty directory) -> denied for both raw view and controls even if assignee ID matches
    const unloaded = renderEl(
      createElement(MessageRow, {
        message: signalMessage(),
        startsGroup: true,
        directory: makeDirectory([]),
        signalHandlers: {
          onPauseSignal: vi.fn(),
          onTakeOverSignal: vi.fn(),
        },
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(unloaded.$("signal-action-view-raw")).toBeNull();
    expect(unloaded.$("signal-action-pause")).toBeNull();
    expect(unloaded.$("signal-action-take-over")).toBeNull();
    unmountCurrent();

    // 4) Agent viewer in channel -> denied even when in channelIds
    const agentView = renderEl(
      createElement(MessageRow, {
        message: signalMessage(),
        startsGroup: true,
        directory: dir,
      }),
      { viewerId: AGENT_ID }
    );
    expect(agentView.$("signal-action-view-raw")).toBeNull();
    unmountCurrent();

    // 5) Suspended human viewer in channel -> denied
    const suspendedRoster = roster().map((m) =>
      m.id === HUMAN_ASSIGNEE ? { ...m, status: "suspended" as const } : m
    );
    const suspended = renderEl(
      createElement(MessageRow, {
        message: signalMessage(),
        startsGroup: true,
        directory: makeDirectory(suspendedRoster),
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(suspended.$("signal-action-view-raw")).toBeNull();
    unmountCurrent();

    // 6) Real caller ThreadPanel: enforces isChannelActiveMember and forwards onJumpToMessage (Medium 1)
    const onJump = vi.fn();
    const dupRoot = signalMessage(
      { id: "m-root-dup" },
      {},
      {
        status: "dismissed",
        dismiss_kind: "duplicate",
        duplicate_of_message_id: "m-prev-sig",
        decision_reversible: true,
      }
    );
    const threadDenied = renderEl(
      createElement(ThreadPanel, {
        workspaceId: WS,
        channelId: CH,
        root: dupRoot,
        directory: dir,
        channels: [],
        isChannelActiveMember: false,
        onJumpToMessage: onJump,
        onClose: () => undefined,
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(threadDenied.$("signal-action-view-raw")).toBeNull();
    expect(threadDenied.$("signal-jump-earlier")).not.toBeNull();
    act(() => {
      threadDenied.$("signal-jump-earlier")!.click();
    });
    expect(onJump).toHaveBeenCalledWith("m-prev-sig", null);
    unmountCurrent();

    const threadAllowed = renderEl(
      createElement(ThreadPanel, {
        workspaceId: WS,
        channelId: CH,
        root: dupRoot,
        directory: dir,
        channels: [],
        isChannelActiveMember: true,
        onJumpToMessage: onJump,
        onClose: () => undefined,
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(threadAllowed.$("signal-action-view-raw")).not.toBeNull();
  });

  it("High 2: clears loaded raw payload immediately on signal/message switch or permission loss and discards late/mismatched responses", async () => {
    const dir = makeDirectory(roster());
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement("div");
    document.body.appendChild(host);
    mountedRoot = createRoot(host);

    const wrap = (el: ReactElement, viewerId = HUMAN_ASSIGNEE) =>
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LocaleContext.Provider,
          { value: ko },
          createElement(
            SessionProvider,
            { value: sessionFor(viewerId) },
            createElement(
              MemoryRouter,
              null,
              createElement(OpenMemberProfileContext.Provider, { value: () => undefined }, el)
            )
          )
        )
      );

    const msgA = signalMessage(
      { id: "m-sig-a" },
      { id: "sig-a", source_url: "https://tracker.example.com/A" }
    );
    const msgB = signalMessage(
      { id: "m-sig-b" },
      { id: "sig-b", source_url: "https://tracker.example.com/B" }
    );

    // Case 1: already-loaded raw payload from Signal A must vanish immediately when switched to Signal B
    const loadA = vi.fn().mockResolvedValue({
      signalId: "sig-a",
      messageId: "m-sig-a",
      maskedJson: '{"secret_from":"signal-A"}',
      maskedCount: 1,
      truncated16k: false,
      expired30d: false,
      sourceUrl: "https://tracker.example.com/A",
    });

    act(() => {
      mountedRoot!.render(
        wrap(
          createElement(MessageRow, {
            message: msgA,
            startsGroup: true,
            directory: dir,
            signalHandlers: { isChannelActiveMember: true, onLoadSignalRaw: loadA },
          })
        )
      );
    });
    await act(async () => {
      (host!.querySelector('[data-testid="signal-action-view-raw"]') as HTMLElement).click();
    });
    expect(host!.querySelector('[data-testid="signal-raw-json"]')?.textContent).toContain("signal-A");
    expect(host!.querySelector('[data-testid="signal-raw-source-url"]')?.textContent).toContain("/A");

    // Switch same slot to Signal B
    act(() => {
      mountedRoot!.render(
        wrap(
          createElement(MessageRow, {
            message: msgB,
            startsGroup: true,
            directory: dir,
            signalHandlers: { isChannelActiveMember: true, onLoadSignalRaw: vi.fn() },
          })
        )
      );
    });
    expect(host!.querySelector('[data-testid="signal-raw-viewer"]')).toBeNull();
    expect(host!.textContent).not.toContain("signal-A");
    expect(host!.textContent).not.toContain("https://tracker.example.com/A");

    // Case 2: late-arriving response from Signal B must be discarded after switching to Signal A
    let resolveLateB!: (v: unknown) => void;
    const lateBPromise = new Promise((res) => {
      resolveLateB = res;
    });
    const loadLateB = vi.fn().mockReturnValue(lateBPromise);

    act(() => {
      mountedRoot!.render(
        wrap(
          createElement(MessageRow, {
            message: msgB,
            startsGroup: true,
            directory: dir,
            signalHandlers: { isChannelActiveMember: true, onLoadSignalRaw: loadLateB },
          })
        )
      );
    });
    act(() => {
      (host!.querySelector('[data-testid="signal-action-view-raw"]') as HTMLElement).click();
    });
    expect(host!.querySelector('[data-testid="signal-raw-loading"]')).not.toBeNull();

    // Switch away to Signal A before B's request resolves
    act(() => {
      mountedRoot!.render(
        wrap(
          createElement(MessageRow, {
            message: msgA,
            startsGroup: true,
            directory: dir,
            signalHandlers: { isChannelActiveMember: true, onLoadSignalRaw: loadA },
          })
        )
      );
    });
    await act(async () => {
      resolveLateB({
        signalId: "sig-b",
        messageId: "m-sig-b",
        maskedJson: '{"leaked":"late-B"}',
        maskedCount: 1,
        truncated16k: false,
        expired30d: false,
        sourceUrl: "https://tracker.example.com/B",
      });
      await Promise.resolve();
    });
    expect(host!.querySelector('[data-testid="signal-raw-viewer"]')).toBeNull();
    expect(host!.textContent).not.toContain("late-B");

    // Case 3: mismatched response ID is rejected and never rendered
    const mismatched = vi.fn().mockResolvedValue({
      signalId: "sig-other",
      messageId: "m-sig-other",
      maskedJson: '{"leaked":"wrong-id"}',
      maskedCount: 0,
      truncated16k: false,
      expired30d: false,
      sourceUrl: "https://tracker.example.com/WRONG",
    });
    act(() => {
      mountedRoot!.render(
        wrap(
          createElement(MessageRow, {
            message: msgA,
            startsGroup: true,
            directory: dir,
            signalHandlers: { isChannelActiveMember: true, onLoadSignalRaw: mismatched },
          })
        )
      );
    });
    await act(async () => {
      (host!.querySelector('[data-testid="signal-action-view-raw"]') as HTMLElement).click();
    });
    expect(host!.querySelector('[data-testid="signal-raw-error"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="signal-raw-json"]')).toBeNull();
    expect(host!.textContent).not.toContain("wrong-id");
  });

  it("High 3: renders live engine webhook_* messages, fetches /messages/{id}/webhook-payload, hides unconfirmed controls, surfaces action failures, and never guesses 404 as expiry", async () => {
    const dir = makeDirectory(roster());
    const now = Date.now();
    const webhookMsgId = "00000000-0000-7000-8000-000000000777";
    const liveEngineMsg: Message = {
      id: webhookMsgId,
      channelId: CH,
      seq: 30,
      hlcTs: now,
      hlcCount: 0,
      authorMemberId: HUMAN_OTHER,
      type: "text",
      body: "결제 API 500 증가\nhttps://ops.example.com/alert/1",
      state: "sent",
      createdAtMs: now - 30_000,
      props: {
        source: "external_webhook",
        webhook_installation_id: "inst-live-1",
        webhook_mode: "raw_json",
        webhook_label: "운영 경보",
        webhook_has_raw_payload: true,
        webhook_redacted_count: 2,
        webhook_truncated_string_count: 1,
      },
    };

    const sessionPort: SessionPort = {
      getAccessToken: () => "tok",
      getRefreshToken: () => null,
      getPersistedSession: () => null,
      applyLogin: () => {},
      applyRotation: () => {},
      markAuthExpired: () => {},
      clearSession: () => {},
    };
    installCoreHost({
      apiBase: () => "https://api.oort.test",
      absoluteApiBase: () => "https://api.oort.test",
      buildMode: () => "test",
      session: sessionPort,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "raw-1",
          messageId: webhookMsgId,
          channelId: CH,
          installationId: "inst-live-1",
          receiptId: "rcpt-1",
          payload: { service: "billing", apiKey: "[REDACTED]" },
          payloadBytes: 256,
          redactedCount: 2,
          truncatedStringCount: 1,
          createdAtMs: now - 30_000,
          expiresAtMs: now + 86_400_000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const liveView = renderEl(
      createElement(MessageRow, {
        message: liveEngineMsg,
        startsGroup: true,
        directory: dir,
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(liveView.$("signal-author-name")?.textContent).toBe("운영 경보");
    expect(liveView.$("signal-external-badge")).not.toBeNull();
    expect(liveView.$("signal-plain-body")?.querySelectorAll("a").length).toBe(0);
    // Unconfirmed control handlers are NOT passed -> 0 control buttons opened
    expect(liveView.$("signal-action-pause")).toBeNull();
    expect(liveView.$("signal-action-take-over")).toBeNull();
    expect(liveView.$("signal-action-revert")).toBeNull();

    await act(async () => {
      liveView.$("signal-action-view-raw")!.click();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe(
      `https://api.oort.test/v1/workspaces/${WS}/messages/${webhookMsgId}/webhook-payload`
    );
    expect(liveView.$("signal-raw-json")?.textContent).toContain("[REDACTED]");
    expect(liveView.$("signal-raw-masked")?.textContent).toContain("2");
    expect(liveView.$("signal-raw-truncated")?.textContent).toContain("16KiB");
    unmountCurrent();

    // HTTP 404 must render error, NEVER 30-day expired notice
    const view404 = renderEl(
      createElement(MessageRow, {
        message: signalMessage(),
        startsGroup: true,
        directory: dir,
        signalHandlers: {
          isChannelActiveMember: true,
          onLoadSignalRaw: vi.fn().mockRejectedValue(new ApiError(404, "not found")),
        },
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    await act(async () => {
      view404.$("signal-action-view-raw")!.click();
    });
    expect(view404.$("signal-raw-error")).not.toBeNull();
    expect(view404.$("signal-raw-expired")).toBeNull();
    unmountCurrent();

    // Control action failure surfaces inline alert to the user
    const failPause = vi.fn().mockRejectedValue(new Error("500"));
    const failView = renderEl(
      createElement(MessageRow, {
        message: signalMessage(),
        startsGroup: true,
        directory: dir,
        signalHandlers: {
          isChannelActiveMember: true,
          onPauseSignal: failPause,
        },
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    await act(async () => {
      failView.$("signal-action-pause")!.click();
    });
    expect(failPause).toHaveBeenCalledWith("sig-1");
    expect(failView.$("signal-action-error")?.getAttribute("role")).toBe("alert");
  });

  it("High 4 & Medium 1: blocks unverified work_opened/resolved on screen, keeps controls open on unverified resolved, and preserves origin/test badges on continuation rows", () => {
    const dir = makeDirectory(roster());

    // Agent-reported work_opened does not render confirmed work item number
    const unverifiedWork = renderEl(
      createElement(MessageRow, {
        message: signalMessage(
          {},
          {},
          {
            status: "work_opened",
            status_origin: "agent_report",
            work_item_number: 99,
            work_item_verified_by_server: true,
            server_verified_status: "triaging",
          }
        ),
        startsGroup: true,
        directory: dir,
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(unverifiedWork.$("signal-status-line")?.dataset.signalStatus).toBe("triaging");
    expect(unverifiedWork.$("signal-status-line")?.textContent).not.toContain("#99");
    unmountCurrent();

    // Unverified resolved keeps pause & take-over controls open
    const unverifiedResolved = renderEl(
      createElement(MessageRow, {
        message: signalMessage(
          {},
          {},
          {
            status: "resolved",
            status_origin: "agent_report",
            merge_verified_by_server: false,
            server_verified_status: "working",
          }
        ),
        startsGroup: true,
        directory: dir,
        signalHandlers: {
          isChannelActiveMember: true,
          onPauseSignal: vi.fn(),
          onTakeOverSignal: vi.fn(),
        },
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(unverifiedResolved.$("signal-status-line")?.dataset.signalStatus).toBe("working");
    expect(unverifiedResolved.$("signal-action-pause")).not.toBeNull();
    expect(unverifiedResolved.$("signal-action-take-over")).not.toBeNull();
    unmountCurrent();

    // Medium 1: continuation row (startsGroup: false) still shows external & test badges
    const continuation = renderEl(
      createElement(MessageRow, {
        message: signalMessage({}, { test: true }),
        startsGroup: false,
        directory: dir,
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(continuation.$("signal-external-badge")?.textContent).toContain("바깥에서 온 글");
    expect(continuation.$("signal-test-badge")?.textContent).toContain("시험 신호");
  });

  it("High 3 (r2): threads grouped signals under the first signal on real Timeline & ThreadPanel, overlays separate server signal_state, and transitions status only on server-confirmed control results", async () => {
    const dir = makeDirectory(roster());
    const now = Date.now();
    const firstId = "00000000-0000-7000-8000-000000000801";
    const secondId = "00000000-0000-7000-8000-000000000802";

    const firstSignal: Message = {
      id: firstId,
      channelId: CH,
      seq: 40,
      hlcTs: now,
      hlcCount: 0,
      authorMemberId: HUMAN_OTHER,
      type: "text",
      body: "결제 오류 첫 신호\n초기 장애 감지",
      state: "sent",
      createdAtMs: now - 60_000,
      props: {
        source: "external_webhook",
        webhook_installation_id: "inst-live-1",
        webhook_mode: "raw_json",
        webhook_label: "운영 경보",
        webhook_has_raw_payload: true,
        webhook_redacted_count: 1,
      },
    };
    const secondGroupedSignal: Message = {
      id: secondId,
      channelId: CH,
      rootId: firstId,
      seq: 41,
      hlcTs: now + 1000,
      hlcCount: 0,
      authorMemberId: HUMAN_OTHER,
      type: "text",
      body: "결제 오류 같은 묶음 둘째 신호\n추가 발생",
      state: "sent",
      createdAtMs: now - 30_000,
      props: {
        source: "external_webhook",
        webhook_installation_id: "inst-live-1",
        webhook_mode: "raw_json",
        webhook_label: "운영 경보",
        webhook_has_raw_payload: true,
        webhook_redacted_count: 1,
      },
    };

    const workOpenedState = parseSignalStateSnapshot({
      status: "work_opened",
      status_origin: "server",
      agent_member_id: AGENT_ID,
      assignee_member_id: HUMAN_ASSIGNEE,
      work_item_number: 42,
      work_item_verified_by_server: true,
    })!;
    const pausedServerState = parseSignalStateSnapshot({
      status: "paused",
      status_origin: "server",
      agent_member_id: AGENT_ID,
      assignee_member_id: HUMAN_ASSIGNEE,
      pause_kind: "automation_paused",
    })!;
    const handedOffServerState = parseSignalStateSnapshot({
      status: "handed_off",
      status_origin: "server",
      agent_member_id: AGENT_ID,
      assignee_member_id: HUMAN_ASSIGNEE,
    })!;
    const spoofedPausedState = parseSignalStateSnapshot({
      status: "paused",
      status_origin: "agent_report",
      agent_member_id: AGENT_ID,
      assignee_member_id: HUMAN_ASSIGNEE,
      pause_kind: "automation_paused",
    })!;

    // 1) Real Timeline: second grouped signal stays out of main flow; first signal shows rollup
    //    and reflects separate server signal_state overlay without mutating message.props.
    //    Without signalHandlers (current engine default), control buttons stay closed.
    const onOpenThread = vi.fn();
    const signalStates = new Map<string, SignalStateSnapshot>([[firstId, workOpenedState]]);
    const timelineClosed = renderEl(
      createElement(Timeline, {
        messages: [firstSignal, secondGroupedSignal],
        directory: dir,
        status: "ready",
        channelKind: "public",
        isChannelActiveMember: true,
        signalStates,
        onOpenThread,
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(timelineClosed.root.textContent).toContain("결제 오류 첫 신호");
    expect(timelineClosed.root.textContent).not.toContain("결제 오류 같은 묶음 둘째 신호");
    expect(timelineClosed.$("signal-status-line")?.dataset.signalStatus).toBe("work_opened");
    expect(timelineClosed.$("signal-status-line")?.textContent).toContain("#42");
    expect(timelineClosed.$("signal-action-pause")).toBeNull();
    expect(timelineClosed.$("signal-action-take-over")).toBeNull();

    const rollupBtn = timelineClosed.root.querySelector<HTMLButtonElement>(
      '[data-testid="thread-anchor"]'
    );
    expect(rollupBtn).not.toBeNull();
    expect(timelineClosed.$("thread-count")?.textContent).toContain("1");
    act(() => {
      rollupBtn!.click();
    });
    expect(onOpenThread).toHaveBeenCalledWith(firstSignal);
    unmountCurrent();

    // 2) Real Timeline with host-wired control handlers:
    //    - Rejected action or unverified agent_report response keeps status intact + shows alert.
    //    - Server-confirmed pause updates status line to paused and hides pause button.
    //    - Server-confirmed take-over updates status line to handed_off and hides pause/take-over.
    const pauseMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(403, "forbidden"))
      .mockResolvedValueOnce(spoofedPausedState)
      .mockResolvedValueOnce(pausedServerState);
    const takeOverMock = vi.fn().mockResolvedValueOnce(handedOffServerState);

    const timelineWired = renderEl(
      createElement(Timeline, {
        messages: [firstSignal, secondGroupedSignal],
        directory: dir,
        status: "ready",
        channelKind: "public",
        isChannelActiveMember: true,
        signalStates,
        signalHandlers: {
          onPauseSignal: pauseMock,
          onTakeOverSignal: takeOverMock,
        },
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    expect(timelineWired.$("signal-action-pause")).not.toBeNull();
    expect(timelineWired.$("signal-action-take-over")).not.toBeNull();

    // 2a) Server 403 refusal -> stays work_opened, surfaces alert
    await act(async () => {
      timelineWired.$("signal-action-pause")!.click();
    });
    expect(timelineWired.$("signal-status-line")?.dataset.signalStatus).toBe("work_opened");
    expect(timelineWired.$("signal-action-error")?.getAttribute("role")).toBe("alert");

    // 2b) Unverified agent_report response -> refused, stays work_opened, surfaces alert
    await act(async () => {
      timelineWired.$("signal-action-pause")!.click();
    });
    expect(timelineWired.$("signal-status-line")?.dataset.signalStatus).toBe("work_opened");
    expect(timelineWired.$("signal-action-error")?.getAttribute("role")).toBe("alert");

    // 2c) Server-confirmed pause -> transitions to paused_automation, error clears, pause hides
    await act(async () => {
      timelineWired.$("signal-action-pause")!.click();
    });
    expect(timelineWired.$("signal-status-line")?.dataset.signalStatus).toBe("paused_automation");
    expect(timelineWired.$("signal-action-error")).toBeNull();
    expect(timelineWired.$("signal-action-pause")).toBeNull();
    expect(timelineWired.$("signal-action-take-over")).not.toBeNull();

    // 2d) Server-confirmed take-over -> transitions to handed_off, controls close
    await act(async () => {
      timelineWired.$("signal-action-take-over")!.click();
    });
    expect(timelineWired.$("signal-status-line")?.dataset.signalStatus).toBe("handed_off");
    expect(timelineWired.$("signal-action-pause")).toBeNull();
    expect(timelineWired.$("signal-action-take-over")).toBeNull();
    unmountCurrent();

    // 3) Real ThreadPanel: renders first signal at top and second grouped signal under it,
    //    forwarding signalStates & host-wired revert action.
    const sessionPort: SessionPort = {
      getAccessToken: () => "tok",
      getRefreshToken: () => null,
      getPersistedSession: () => null,
      applyLogin: () => {},
      applyRotation: () => {},
      markAuthExpired: () => {},
      clearSession: () => {},
    };
    installCoreHost({
      apiBase: () => "https://api.oort.test",
      absoluteApiBase: () => "https://api.oort.test",
      buildMode: () => "test",
      session: sessionPort,
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/replies")) {
        return new Response(
          JSON.stringify({
            messages: [
              {
                id: secondGroupedSignal.id,
                channelId: CH,
                rootId: firstId,
                seq: 41,
                hlcTs: now + 1000,
                hlcCount: 0,
                authorMemberId: HUMAN_OTHER,
                type: "text",
                body: secondGroupedSignal.body,
                state: "sent",
                createdAtMs: secondGroupedSignal.createdAtMs,
                props: secondGroupedSignal.props,
              },
            ],
            following: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ places: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const dismissedState = parseSignalStateSnapshot({
      status: "dismissed",
      status_origin: "agent_report",
      agent_member_id: AGENT_ID,
      assignee_member_id: HUMAN_ASSIGNEE,
      dismiss_kind: "not_a_task",
      dismiss_reason: "단순 문의",
      decision_reversible: true,
    })!;
    const revertedTriagingState = parseSignalStateSnapshot({
      status: "triaging",
      status_origin: "server",
      agent_member_id: AGENT_ID,
      assignee_member_id: HUMAN_ASSIGNEE,
    })!;
    const revertMock = vi.fn().mockResolvedValueOnce(revertedTriagingState);

    const threadView = renderEl(
      createElement(ThreadPanel, {
        workspaceId: WS,
        channelId: CH,
        root: firstSignal,
        directory: dir,
        channels: [],
        isChannelActiveMember: true,
        signalStates: new Map<string, SignalStateSnapshot>([
          [firstId, dismissedState],
          [secondId, workOpenedState],
        ]),
        signalHandlers: {
          onRevertSignalDecision: revertMock,
        },
        onClose: () => undefined,
      }),
      { viewerId: HUMAN_ASSIGNEE }
    );
    // Wait for the replies query to render, including on a busy test worker.
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(threadView.$("thread-replies")?.textContent).toContain("결제 오류 같은 묶음 둘째 신호");
    });
    const statusLines = threadView.root.querySelectorAll<HTMLElement>(
      '[data-testid="signal-status-line"]'
    );
    expect(statusLines.length).toBe(2);
    expect(statusLines[0]!.dataset.signalStatus).toBe("dismissed_not_task");
    expect(statusLines[1]!.dataset.signalStatus).toBe("work_opened");

    await act(async () => {
      threadView.$("signal-action-revert")!.click();
    });
    expect(revertMock).toHaveBeenCalledWith(firstId);
    expect(
      threadView.root.querySelectorAll<HTMLElement>('[data-testid="signal-status-line"]')[0]!
        .dataset.signalStatus
    ).toBe("triaging");
    expect(threadView.$("signal-action-revert")).toBeNull();
  });
});
