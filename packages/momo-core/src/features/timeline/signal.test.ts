import { describe, expect, it } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageService } from "../../i18n/service";
import type { Message } from "../../lib/api";
import { notifyDecision } from "../notifications/model";
import { requestMarker } from "../workItems/cards";
import { workItemFromWire } from "../workItems/model";
import {
  canControlSignal,
  canViewSignalRawPayload,
  containsSignalRawMarker,
  formatSignalSummary,
  parseSignalMessage,
  parseSignalRawPayload,
  resolveSignalGroupRootId,
  resolveSignalStatusLine,
  safeSignalSourceUrl,
  signalAvailableActions,
  SIGNAL_DETAIL_MAX_CHARS,
  SIGNAL_HEADLINE_MAX_CHARS,
  type SignalStateSnapshot,
} from "./signal";

const ko = createMessageService({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageService({ messageLocale: "en-US", catalog: enCatalog });

function makeSignalMessage(over: Partial<Message> = {}, signalOver: Record<string, unknown> = {}): Message {
  return {
    id: "m-sig-1",
    channelId: "ch-1",
    seq: 10,
    hlcTs: 1_700_000_000_000,
    hlcCount: 0,
    authorMemberId: "m-webhook",
    type: "text",
    body: "결제 화면이 느려요\n@alice /deploy https://example.com/issue/1",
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
        payload: { stored: true, masked: 2, bytes: 1840 },
        ...signalOver,
      },
    },
    ...over,
  };
}

function baseState(over: Partial<SignalStateSnapshot> = {}): SignalStateSnapshot {
  return {
    status: "received",
    statusOrigin: "server",
    agentMemberId: "m-agent",
    agentName: "코더",
    assigneeMemberId: "m-human",
    assigneeName: "민지",
    workItemNumber: 12,
    prNumber: 345,
    prVerifiedByServer: true,
    mergeVerifiedByServer: true,
    agentStep: "원인 찾는 중",
    dismissKind: null,
    dismissReason: "중복 문의",
    duplicateOfMessageId: null,
    decisionReversible: false,
    pauseKind: null,
    failureReason: "실행 시간 초과",
    ...over,
  };
}

describe("signal message model (#7468 wh-U1)", () => {
  it("parses valid external signal envelopes and rejects untrusted/deleted/non-signal rows", () => {
    const parsed = parseSignalMessage(makeSignalMessage({}, { test: true }));
    expect(parsed).not.toBeNull();
    expect(parsed!.addressLabel).toBe("QA 피드백");
    expect(parsed!.isTest).toBe(true);
    expect(parsed!.payload.maskedCount).toBe(2);
    expect(parsed!.sourceUrl).toBe("https://tracker.example.com/tickets/42");

    expect(parseSignalMessage(makeSignalMessage({ state: "deleted" }))).toBeNull();
    expect(parseSignalMessage(makeSignalMessage({}, { trust: "internal" }))).toBeNull();
    expect(parseSignalMessage(makeSignalMessage({}, { v: 2 }))).toBeNull();
    expect(parseSignalMessage({ props: {}, state: "sent" })).toBeNull();
  });

  it("clamps summary to 120-char headline and 300-char detail as plain text", () => {
    const longHeadline = "가".repeat(150);
    const longDetail = "나".repeat(360);
    const summary = formatSignalSummary(
      ko.formatMessage,
      `${longHeadline}\n${longDetail}`,
      "QA 피드백"
    );
    expect(Array.from(summary.headline).length).toBe(SIGNAL_HEADLINE_MAX_CHARS);
    expect(Array.from(summary.detail!).length).toBe(SIGNAL_DETAIL_MAX_CHARS);

    const fallback = formatSignalSummary(ko.formatMessage, "   ", "QA 피드백");
    expect(fallback.headline).toBe("QA 피드백에서 신호가 들어왔어요");
    expect(fallback.detail).toBeNull();
  });

  it("routes a second signal with the same group_key into the first signal's thread", () => {
    const first = makeSignalMessage({ id: "m-sig-1" }, { group_key: "inc-99" });
    const secondSame = makeSignalMessage({ id: "m-sig-2" }, { group_key: "inc-99" });
    const secondOtherGroup = makeSignalMessage({ id: "m-sig-3" }, { group_key: "inc-100" });
    const secondOtherAddr = makeSignalMessage(
      { id: "m-sig-4" },
      { group_key: "inc-99", origin: { kind: "webhook", address_id: "addr-2", label: "다른 주소" } }
    );

    expect(resolveSignalGroupRootId(secondSame, [first])).toBe("m-sig-1");
    expect(resolveSignalGroupRootId(secondOtherGroup, [first])).toBeNull();
    expect(resolveSignalGroupRootId(secondOtherAddr, [first])).toBeNull();
  });

  it("renders all 13 S3 status sentences (7 mainline + 4 side-path kinds) in ko-KR and en-US with 0 Hangul in en-US", () => {
    const cases: Array<[string, Partial<SignalStateSnapshot>, string]> = [
      ["received", { status: "received" }, "받았어요"],
      ["triaging", { status: "triaging" }, "코더가 보는 중"],
      ["work_opened", { status: "work_opened" }, "업무 #12 · 담당 민지"],
      ["working", { status: "working", agentStep: "패치 작성" }, "코더가 고치는 중 · 패치 작성"],
      ["pr_opened", { status: "pr_opened" }, "PR #345 올림"],
      ["awaiting_merge", { status: "awaiting_merge" }, "민지 님의 확인을 기다려요"],
      ["resolved", { status: "resolved" }, "끝 · 머지됨"],
      [
        "dismissed_not_task",
        { status: "dismissed", dismissKind: "not_a_task", dismissReason: "단순 안내", decisionReversible: true },
        "할 일 아님 · 단순 안내",
      ],
      [
        "dismissed_duplicate",
        { status: "dismissed", dismissKind: "duplicate", duplicateOfMessageId: "m-prev", decisionReversible: true },
        "겹침 → 앞 신호",
      ],
      ["handed_off", { status: "handed_off" }, "사람에게 넘김 · 민지"],
      ["paused_limit", { status: "paused", pauseKind: "limit_hit" }, "상한에 닿아 기다려요"],
      ["paused_automation", { status: "paused", pauseKind: "automation_paused" }, "자동 실행이 멈춰 있어요"],
      ["failed", { status: "failed", failureReason: "실행 시간 초과" }, "실패 · 실행 시간 초과"],
    ];

    expect(cases).toHaveLength(13);
    const seenKinds = new Set<string>();
    for (const [expectedKind, patch, expectedKo] of cases) {
      const state = baseState(patch);
      const koLine = resolveSignalStatusLine(ko.formatMessage, state);
      expect(koLine.kind).toBe(expectedKind);
      expect(koLine.text).toBe(expectedKo);
      seenKinds.add(koLine.kind);

      const enState = baseState({
        ...patch,
        agentStep: "Writing patch",
        dismissReason: "Info only",
        failureReason: "Timed out",
      });
      const enLine = resolveSignalStatusLine(en.formatMessage, enState, {
        agentName: "Coder",
        assigneeName: "Alex",
      });
      expect(enLine.kind).toBe(expectedKind);
      expect(enLine.text).not.toMatch(/[가-힣]/);
    }
    expect(seenKinds.size).toBe(13);
  });

  it("never displays PR opened or merge done without server verification (0 false server-truth claims)", () => {
    const fakePr = resolveSignalStatusLine(
      ko.formatMessage,
      baseState({
        status: "pr_opened",
        statusOrigin: "agent_report",
        prVerifiedByServer: false,
        serverVerifiedStatus: "working",
        agentStep: "PR을 열었다고 보고함",
      })
    );
    expect(fakePr.kind).toBe("working");
    expect(fakePr.text).not.toContain("PR #345 올림");

    // Unverified PR must fall back even when statusOrigin is "server" and prNumber is present.
    const unverifiedPr = resolveSignalStatusLine(
      ko.formatMessage,
      baseState({
        status: "pr_opened",
        statusOrigin: "server",
        prNumber: 345,
        prVerifiedByServer: false,
        serverVerifiedStatus: "working",
      })
    );
    expect(unverifiedPr.kind).toBe("working");
    expect(unverifiedPr.text).not.toContain("PR #345 올림");

    const parsedUnverifiedPr = parseSignalMessage(
      makeSignalMessage(
        {},
        {
          state: {
            status: "pr_opened",
            status_origin: "server",
            pr_number: 345,
            pr_verified_by_server: false,
            server_verified_status: "working",
            agent_name: "코더",
          },
        }
      )
    );
    expect(parsedUnverifiedPr).not.toBeNull();
    expect(parsedUnverifiedPr!.state.prVerifiedByServer).toBe(false);
    const parsedUnverifiedPrLine = resolveSignalStatusLine(
      ko.formatMessage,
      parsedUnverifiedPr!.state
    );
    expect(parsedUnverifiedPrLine.kind).toBe("working");
    expect(parsedUnverifiedPrLine.text).not.toContain("PR #345 올림");

    // Agent-reported PR must fall back even if prVerifiedByServer were somehow true.
    const agentReportedPr = resolveSignalStatusLine(
      ko.formatMessage,
      baseState({
        status: "pr_opened",
        statusOrigin: "agent_report",
        prNumber: 345,
        prVerifiedByServer: true,
        serverVerifiedStatus: "working",
      })
    );
    expect(agentReportedPr.kind).toBe("working");
    expect(agentReportedPr.text).not.toContain("PR #345 올림");

    // Missing PR number must fall back even when statusOrigin is "server" and prVerifiedByServer is true.
    const missingPrNumber = resolveSignalStatusLine(
      ko.formatMessage,
      baseState({
        status: "pr_opened",
        statusOrigin: "server",
        prNumber: null,
        prVerifiedByServer: true,
        serverVerifiedStatus: "working",
      })
    );
    expect(missingPrNumber.kind).toBe("working");
    expect(missingPrNumber.text).not.toContain("PR #");

    const fakeMerge = resolveSignalStatusLine(
      ko.formatMessage,
      baseState({
        status: "resolved",
        statusOrigin: "agent_report",
        mergeVerifiedByServer: false,
        serverVerifiedStatus: "awaiting_merge",
      })
    );
    expect(fakeMerge.kind).toBe("awaiting_merge");
    expect(fakeMerge.text).not.toContain("머지됨");

    // Unverified merge must fall back even when statusOrigin is "server".
    const unverifiedMerge = resolveSignalStatusLine(
      ko.formatMessage,
      baseState({
        status: "resolved",
        statusOrigin: "server",
        mergeVerifiedByServer: false,
        serverVerifiedStatus: "awaiting_merge",
      })
    );
    expect(unverifiedMerge.kind).toBe("awaiting_merge");
    expect(unverifiedMerge.text).not.toContain("머지됨");

    // Agent-reported merge must fall back even if mergeVerifiedByServer were somehow true.
    const agentReportedMerge = resolveSignalStatusLine(
      ko.formatMessage,
      baseState({
        status: "resolved",
        statusOrigin: "agent_report",
        mergeVerifiedByServer: true,
        serverVerifiedStatus: "awaiting_merge",
      })
    );
    expect(agentReportedMerge.kind).toBe("awaiting_merge");
    expect(agentReportedMerge.text).not.toContain("머지됨");
  });

  it("authorizes pause/take-over/revert only for assigned human or workspace owner/admin", () => {
    const dismissed = baseState({
      status: "dismissed",
      dismissKind: "duplicate",
      duplicateOfMessageId: "m-earlier",
      decisionReversible: true,
    });

    // Positive controls: assigned human, admin, owner
    expect(
      canControlSignal({ viewerMemberId: "m-human", viewerRole: "member", assignedHumanId: "m-human" })
    ).toBe(true);
    expect(
      canControlSignal({ viewerMemberId: "m-other", viewerRole: "admin", assignedHumanId: "m-human" })
    ).toBe(true);
    expect(
      canControlSignal({ viewerMemberId: "m-other", viewerRole: "owner", assignedHumanId: "m-human" })
    ).toBe(true);

    const allowedActions = signalAvailableActions(dismissed, {
      viewerMemberId: "m-human",
      viewerRole: "member",
      assignedHumanId: "m-human",
    });
    expect(allowedActions).toEqual({
      canPause: true,
      canTakeOver: true,
      canRevertDecision: true,
      earlierSignalMessageId: "m-earlier",
    });

    // Negative controls: unrelated member, guest, agent
    for (const deniedCtx of [
      { viewerMemberId: "m-other", viewerRole: "member" as const, assignedHumanId: "m-human" },
      { viewerMemberId: "m-human", viewerRole: "guest" as const, assignedHumanId: "m-human" },
      { viewerMemberId: "m-human", viewerRole: "admin" as const, viewerIsAgent: true, assignedHumanId: "m-human" },
    ]) {
      expect(canControlSignal(deniedCtx)).toBe(false);
      const deniedActions = signalAvailableActions(dismissed, deniedCtx);
      expect(deniedActions.canPause).toBe(false);
      expect(deniedActions.canTakeOver).toBe(false);
      expect(deniedActions.canRevertDecision).toBe(false);
    }
  });

  it("restricts raw payload viewing to web/desktop active channel members and never phone", () => {
    expect(canViewSignalRawPayload({ surface: "web", isChannelActiveMember: true })).toBe(true);
    expect(canViewSignalRawPayload({ surface: "desktop", isChannelActiveMember: true })).toBe(true);
    expect(canViewSignalRawPayload({ surface: "web", isChannelActiveMember: false })).toBe(false);
    expect(canViewSignalRawPayload({ surface: "desktop", isChannelActiveMember: false })).toBe(false);
    expect(canViewSignalRawPayload({ surface: "phone", isChannelActiveMember: true })).toBe(false);
  });

  it("parses raw payload states (masked count, 16KiB truncation, 30d expiry) and validates source_url", () => {
    const truncated = parseSignalRawPayload({
      signal_id: "sig-1",
      masked_payload: { title: "hello", token: "[REDACTED]" },
      masked_count: 3,
      truncated_values: 1,
      expired: false,
      source_url: "https://example.com/hook/1",
    });
    expect(truncated).toMatchObject({
      signalId: "sig-1",
      maskedCount: 3,
      truncated16k: true,
      expired30d: false,
      sourceUrl: "https://example.com/hook/1",
    });
    expect(truncated!.maskedJson).toContain("[REDACTED]");

    const expired = parseSignalRawPayload({
      signal_id: "sig-2",
      masked_count: 1,
      expired: true,
      masked_payload: { shouldBeIgnored: true },
    });
    expect(expired!.expired30d).toBe(true);
    expect(expired!.maskedJson).toBeNull();

    expect(safeSignalSourceUrl("https://ok.example/path")).toBe("https://ok.example/path");
    expect(safeSignalSourceUrl("javascript:alert(1)")).toBeNull();
    expect(safeSignalSourceUrl("data:text/html,hi")).toBeNull();
    expect(safeSignalSourceUrl("https://evil.example/\u0000bad")).toBeNull();
  });

  it("prioritizes signal over cli in work item requestMarker without overlap", () => {
    const wireItem = workItemFromWire({
      id: "wi-1",
      number: 7,
      title: "결제 느림",
      homeChannelId: "ch-1",
      state: "open",
      openStatus: "in_progress",
      requestedByMemberId: "m-agent",
      onBehalfOfMemberId: "m-human",
      createdAtMs: 1_700_000_000_000,
      startedFrom: "signal",
    });
    expect(wireItem?.startedFrom).toBe("signal");
    expect(
      requestMarker({
        startedFrom: wireItem?.startedFrom ?? null,
        requesterIsAgent: true,
        onBehalfOfMemberId: "m-human",
      })
    ).toEqual({ kind: "signal" });
  });

  it("keeps signal raw payload markers out of push notifications and silences notice severity", () => {
    const decision = notifyDecision(
      {
        v: 1,
        ts: 1_700_000_000_000,
        seq: 11,
        type: "message.new",
        payload: {
          id: "m-sig-notice",
          channel_id: "ch-1",
          seq: 11,
          hlc_ts: 1_700_000_000_000,
          hlc_count: 0,
          author_member_id: "m-webhook",
          type: "text",
          body: "단순 알림 신호",
          created_at_ms: 1_700_000_000_000,
          props: {
            signal: {
              v: 1,
              id: "sig-notice",
              origin: { kind: "webhook", address_id: "addr-1", label: "모니터링" },
              severity: "notice",
              trust: "external",
              payload: { stored: true, masked: 1, bytes: 100 },
            },
          },
        },
      },
      {
        isDesktop: true,
        selfMemberId: "m-human",
        windowFocused: false,
        nowMs: 1_700_000_001_000,
        isMuted: () => false,
        isAnnounced: () => false,
        actorFor: () => "모니터링",
        inviteLinkSentence: () => "",
        formatMessage: (k, v) => ko.formatMessage(k, v as never),
      }
    );
    expect(decision).toEqual({ show: false, skip: "not-notifiable" });
    expect(containsSignalRawMarker({ body: "요약", rawPayload: "{}" })).toBe(true);
    expect(containsSignalRawMarker({ body: "요약" })).toBe(false);
  });
});
