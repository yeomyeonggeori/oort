import { afterEach, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageService } from "../../i18n/service";
import { ApiError, searchMessages, type Message, type RosterMember } from "../../lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { parseMemoryDigest } from "../memory/model";
import { notifyDecision } from "../notifications/model";
import { requestMarker } from "../workItems/cards";
import { workItemFromWire } from "../workItems/model";
import { bubbleLayout } from "./bubbleLayout";
import { startsAuthorGroup } from "./model";
import {
  applySignalControlResult,
  canControlSignal,
  canViewSignalRawPayload,
  containsSignalRawMarker,
  formatSignalSummary,
  hasSignalRawPayload,
  isSignalRawPayloadExpired,
  lookupSignalState,
  parseSignalMessage,
  parseSignalRawPayload,
  parseSignalStateSnapshot,
  resolveEffectiveSignalStatus,
  resolveSignalGroupRootId,
  resolveSignalState,
  resolveSignalStatusLine,
  resolveSignalViewerMembership,
  safeSignalSourceUrl,
  signalAvailableActions,
  signalGroupingKey,
  SIGNAL_DETAIL_MAX_CHARS,
  SIGNAL_HEADLINE_MAX_CHARS,
  SIGNAL_RAW_RETENTION_MS,
  type SignalStateSnapshot,
} from "./signal";
import { fetchSignalRawPayload } from "./signalApi";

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
    workItemVerifiedByServer: true,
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

  // ---- Security review #7468 r1 regression coverage (High 1–4 · Medium 1–2) ----

  describe("security review regressions (High 1–4 · Medium 1–2)", () => {
    function installTestHost(): void {
      const session: SessionPort = {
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
        session,
      });
    }

    afterEach(() => {
      vi.restoreAllMocks();
      resetCoreHost();
    });

    it("High 1: fails closed on control and raw-view eligibility when roster/role/human/workspace/channel is missing or revoked", () => {
      const ws = "00000000-0000-7000-8000-000000000001";
      const otherWs = "00000000-0000-7000-8000-000000000099";
      const ch = "00000000-0000-7000-8000-000000000002";
      const assigneeId = "00000000-0000-7000-8000-000000000101";

      // Control must fail closed when roster is unloaded (viewerRole is null/undefined), even if viewerMemberId === assignedHumanId.
      expect(
        canControlSignal({ viewerMemberId: assigneeId, viewerRole: null, assignedHumanId: assigneeId })
      ).toBe(false);
      expect(
        canControlSignal({ viewerMemberId: assigneeId, viewerRole: undefined, assignedHumanId: assigneeId })
      ).toBe(false);
      expect(
        canControlSignal({
          viewerMemberId: assigneeId,
          viewerRole: "member",
          viewerIsHuman: false,
          assignedHumanId: assigneeId,
        })
      ).toBe(false);
      expect(
        canControlSignal({
          viewerMemberId: assigneeId,
          viewerRole: "admin",
          viewerStatus: "suspended",
          assignedHumanId: assigneeId,
        })
      ).toBe(false);
      expect(
        canControlSignal({
          viewerMemberId: assigneeId,
          viewerRole: "member",
          workspaceId: ws,
          viewerWorkspaceId: otherWs,
          assignedHumanId: assigneeId,
        })
      ).toBe(false);
      expect(
        canControlSignal({
          viewerMemberId: assigneeId,
          viewerRole: "member",
          isChannelActiveMember: false,
          assignedHumanId: assigneeId,
        })
      ).toBe(false);

      // Raw payload viewing denies agents, suspended members, and mismatched workspaces even if isChannelActiveMember is true.
      expect(
        canViewSignalRawPayload({ surface: "web", isChannelActiveMember: true, viewerIsAgent: true })
      ).toBe(false);
      expect(
        canViewSignalRawPayload({ surface: "desktop", isChannelActiveMember: true, viewerIsHuman: false })
      ).toBe(false);
      expect(
        canViewSignalRawPayload({ surface: "web", isChannelActiveMember: true, viewerStatus: "suspended" })
      ).toBe(false);
      expect(
        canViewSignalRawPayload({
          surface: "web",
          isChannelActiveMember: true,
          workspaceId: ws,
          viewerWorkspaceId: otherWs,
        })
      ).toBe(false);

      // resolveSignalViewerMembership: active human in channel vs departed / suspended / agent / unloaded / wrong workspace
      const activeHuman: RosterMember = {
        id: assigneeId,
        workspaceId: ws,
        kind: "human",
        status: "active",
        displayName: "민지",
        handle: "minji",
        role: "member",
        channelCount: 1,
        channelIds: [ch],
        capabilities: [],
        createdAtMs: 1,
        updatedAtMs: 1,
      };
      const sessionHuman = { id: assigneeId, workspaceId: ws, kind: "human" as const };

      expect(
        resolveSignalViewerMembership({
          workspaceId: ws,
          channelId: ch,
          viewerMember: activeHuman,
          sessionMember: sessionHuman,
        }).isChannelActiveMember
      ).toBe(true);
      expect(
        resolveSignalViewerMembership({
          workspaceId: ws,
          channelId: ch,
          viewerMember: null,
          sessionMember: sessionHuman,
        }).isChannelActiveMember
      ).toBe(false);
      expect(
        resolveSignalViewerMembership({
          workspaceId: ws,
          channelId: ch,
          viewerMember: { ...activeHuman, channelIds: [] },
          sessionMember: sessionHuman,
        }).isChannelActiveMember
      ).toBe(false);
      expect(
        resolveSignalViewerMembership({
          workspaceId: ws,
          channelId: ch,
          viewerMember: { ...activeHuman, kind: "agent" },
          sessionMember: sessionHuman,
        }).isChannelActiveMember
      ).toBe(false);
      expect(
        resolveSignalViewerMembership({
          workspaceId: ws,
          channelId: ch,
          viewerMember: { ...activeHuman, status: "suspended" },
          sessionMember: sessionHuman,
        }).isChannelActiveMember
      ).toBe(false);
      expect(
        resolveSignalViewerMembership({
          workspaceId: ws,
          channelId: ch,
          viewerMember: activeHuman,
          sessionMember: sessionHuman,
          hostChannelActive: false,
        }).isChannelActiveMember
      ).toBe(false);
    });

    it("High 3: parses live engine webhook_* props, fetches /messages/{id}/webhook-payload, rejects mismatched IDs, and never guesses expiry from 404", async () => {
      const ws = "00000000-0000-7000-8000-000000000001";
      const msgId = "00000000-0000-7000-8000-000000000501";
      const otherMsgId = "00000000-0000-7000-8000-000000000502";
      const now = 1_800_000_000_000;

      // Live engine webhook_ingress.rs raw_json message
      const rawJsonWebhookMsg: Message = {
        id: msgId,
        channelId: "ch-1",
        seq: 20,
        hlcTs: now,
        hlcCount: 0,
        authorMemberId: "m-webhook",
        type: "text",
        body: "결제 장애 감지\nhttps://ops.example.com/1",
        createdAtMs: now - 60_000,
        state: "sent",
        props: {
          source: "external_webhook",
          webhook_installation_id: "inst-1",
          webhook_mode: "raw_json",
          webhook_label: "결제 경보",
          webhook_has_raw_payload: true,
          webhook_redacted_count: 3,
          webhook_truncated_string_count: 1,
        },
      };
      const parsedWebhook = parseSignalMessage(rawJsonWebhookMsg);
      expect(parsedWebhook).not.toBeNull();
      expect(parsedWebhook!.originFormat).toBe("webhook_props");
      expect(parsedWebhook!.addressLabel).toBe("결제 경보");
      expect(parsedWebhook!.payload.stored).toBe(true);
      expect(parsedWebhook!.payload.maskedCount).toBe(3);
      expect(parsedWebhook!.payload.truncated16k).toBe(true);
      expect(hasSignalRawPayload(parsedWebhook!)).toBe(true);
      expect(isSignalRawPayloadExpired(parsedWebhook!, rawJsonWebhookMsg.createdAtMs, now)).toBe(false);
      expect(
        isSignalRawPayloadExpired(parsedWebhook!, now - SIGNAL_RAW_RETENTION_MS - 1, now)
      ).toBe(true);

      // Native webhook without raw_json sidecar has no raw payload viewer slot
      const nativeWebhook = parseSignalMessage({
        ...rawJsonWebhookMsg,
        props: {
          source: "external_webhook",
          webhook_installation_id: "inst-1",
          webhook_mode: "native",
          webhook_label: "배포 알림",
        },
      });
      expect(nativeWebhook).not.toBeNull();
      expect(hasSignalRawPayload(nativeWebhook!)).toBe(false);

      // Server-assigned rootId always wins over client group_key matching
      const first = makeSignalMessage({ id: "m-sig-1" }, { group_key: "inc-99" });
      const serverThreaded = makeSignalMessage(
        { id: "m-sig-2", rootId: "m-server-root" },
        { group_key: "inc-99" }
      );
      expect(resolveSignalGroupRootId(serverThreaded, [first])).toBe("m-server-root");

      // fetchSignalRawPayload calls real engine endpoint and parses WebhookRawPayloadResponse
      installTestHost();
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "raw-row-1",
            messageId: msgId,
            channelId: "ch-1",
            installationId: "inst-1",
            receiptId: "rcpt-1",
            payload: { alert: "checkout", secret: "[REDACTED]" },
            payloadBytes: 512,
            redactedCount: 2,
            truncatedStringCount: 1,
            createdAtMs: now - 1000,
            expiresAtMs: now + SIGNAL_RAW_RETENTION_MS,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
      const raw = await fetchSignalRawPayload(ws, msgId, { nowMs: now });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(String(calledUrl)).toBe(
        `https://api.oort.test/v1/workspaces/${ws}/messages/${msgId}/webhook-payload`
      );
      expect(calledInit?.cache).toBe("no-store");
      expect(raw.messageId).toBe(msgId);
      expect(raw.maskedCount).toBe(2);
      expect(raw.truncated16k).toBe(true);
      expect(raw.expired30d).toBe(false);
      expect(raw.maskedJson).toContain("[REDACTED]");

      // Mismatched messageId in response must be rejected (never rendered under wrong message)
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "raw-row-2",
            messageId: otherMsgId,
            payload: { leaked: true },
            redactedCount: 0,
            truncatedStringCount: 0,
            expiresAtMs: now + SIGNAL_RAW_RETENTION_MS,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
      await expect(fetchSignalRawPayload(ws, msgId, { nowMs: now })).rejects.toBeInstanceOf(ApiError);

      // HTTP 404 must propagate as ApiError(404) — NEVER fabricated as expired30d: true
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: "webhook payload not found" } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        })
      );
      await expect(fetchSignalRawPayload(ws, msgId, { nowMs: now })).rejects.toMatchObject({
        status: 404,
      });
    });

    it("High 4: fails closed on missing origin/verification flags, blocks agent-reported work_opened, and keeps controls open on unverified resolved", () => {
      // Missing status_origin & verification flags must NOT be treated as server facts
      const missingMetaPr = parseSignalMessage(
        makeSignalMessage({}, { state: { status: "pr_opened", pr_number: 345 } })
      );
      expect(missingMetaPr!.state.statusOrigin).toBe("unknown");
      expect(missingMetaPr!.state.prVerifiedByServer).toBe(false);
      expect(resolveSignalStatusLine(ko.formatMessage, missingMetaPr!.state).kind).toBe("working");

      const missingMetaResolved = parseSignalMessage(
        makeSignalMessage({}, { state: { status: "resolved" } })
      );
      expect(missingMetaResolved!.state.statusOrigin).toBe("unknown");
      expect(missingMetaResolved!.state.mergeVerifiedByServer).toBe(false);
      expect(resolveSignalStatusLine(ko.formatMessage, missingMetaResolved!.state).kind).toBe(
        "awaiting_merge"
      );

      // Agent-reported work_opened must NOT display confirmed work item number
      const agentWorkOpened = parseSignalMessage(
        makeSignalMessage(
          {},
          {
            state: {
              status: "work_opened",
              status_origin: "agent_report",
              work_item_number: 77,
              work_item_verified_by_server: true,
              server_verified_status: "triaging",
              agent_name: "코더",
              assignee_name: "민지",
            },
          }
        )
      );
      expect(agentWorkOpened!.state.workItemVerifiedByServer).toBe(false);
      const agentWorkLine = resolveSignalStatusLine(ko.formatMessage, agentWorkOpened!.state);
      expect(agentWorkLine.kind).toBe("triaging");
      expect(agentWorkLine.text).not.toContain("#77");

      // Missing work_item_verified_by_server must also fail closed even with status_origin: "server"
      const unverifiedWork = parseSignalMessage(
        makeSignalMessage(
          {},
          {
            state: {
              status: "work_opened",
              status_origin: "server",
              work_item_number: 77,
              agent_name: "코더",
              assignee_name: "민지",
            },
          }
        )
      );
      expect(unverifiedWork!.state.workItemVerifiedByServer).toBe(false);
      expect(resolveSignalStatusLine(ko.formatMessage, unverifiedWork!.state).kind).toBe("triaging");

      // Normal server-verified work_opened / pr_opened / resolved pass end-to-end from parser to status line
      const verifiedWork = parseSignalMessage(
        makeSignalMessage(
          {},
          {
            state: {
              status: "work_opened",
              status_origin: "server",
              work_item_number: 77,
              work_item_verified_by_server: true,
              assignee_name: "민지",
            },
          }
        )
      );
      expect(resolveSignalStatusLine(ko.formatMessage, verifiedWork!.state)).toMatchObject({
        kind: "work_opened",
        text: "업무 #77 · 담당 민지",
      });

      // Unverified resolved state must NOT disable human pause / take-over controls
      const unverifiedResolvedState = baseState({
        status: "resolved",
        statusOrigin: "agent_report",
        mergeVerifiedByServer: false,
        serverVerifiedStatus: "working",
      });
      expect(resolveEffectiveSignalStatus(unverifiedResolvedState)).toBe("working");
      const actions = signalAvailableActions(unverifiedResolvedState, {
        viewerMemberId: "m-human",
        viewerRole: "member",
        viewerIsHuman: true,
        viewerStatus: "active",
        assignedHumanId: "m-human",
      });
      expect(actions.canPause).toBe(true);
      expect(actions.canTakeOver).toBe(true);
    });

    it("Medium 1: breaks author groups and bubble shapes across test/non-test or signal/non-signal rows and never marks signals as mine", () => {
      const t0 = 1_700_000_000_000;
      const prodSig = makeSignalMessage({ id: "m-1", authorMemberId: "m-self", createdAtMs: t0 });
      const testSig = makeSignalMessage(
        { id: "m-2", authorMemberId: "m-self", createdAtMs: t0 + 1_000 },
        { test: true }
      );
      const normalMsg: Message = {
        ...prodSig,
        id: "m-3",
        createdAtMs: t0 + 2_000,
        props: {},
      };

      expect(startsAuthorGroup(prodSig, testSig)).toBe(true);
      expect(startsAuthorGroup(testSig, normalMsg)).toBe(true);

      const layout = bubbleLayout({
        rows: [
          {
            kind: "message",
            authorMemberId: prodSig.authorMemberId,
            createdAtMs: prodSig.createdAtMs,
            props: prodSig.props,
            state: prodSig.state,
          },
          {
            kind: "message",
            authorMemberId: testSig.authorMemberId,
            createdAtMs: testSig.createdAtMs,
            props: testSig.props,
            state: testSig.state,
          },
        ],
        viewerMemberId: "m-self",
        conversation: "channel",
        screen: "desktop",
      });
      expect(layout[0]?.showName).toBe(true);
      expect(layout[1]?.showName).toBe(true);
      expect(layout[0]?.shapePosition).toBe("single");
      expect(layout[1]?.shapePosition).toBe("single");

      // Precomputed signalGroupKey (mobile path, without touching message.props) yields identical breaks.
      const precomputedLayout = bubbleLayout({
        rows: [
          {
            kind: "message",
            authorMemberId: prodSig.authorMemberId,
            createdAtMs: prodSig.createdAtMs,
            signalGroupKey: signalGroupingKey(prodSig),
          },
          {
            kind: "message",
            authorMemberId: testSig.authorMemberId,
            createdAtMs: testSig.createdAtMs,
            signalGroupKey: signalGroupingKey(testSig),
          },
          {
            kind: "message",
            authorMemberId: normalMsg.authorMemberId,
            createdAtMs: normalMsg.createdAtMs,
            signalGroupKey: signalGroupingKey(normalMsg),
          },
        ],
        viewerMemberId: "m-self",
        conversation: "channel",
        screen: "phone",
      });
      expect(precomputedLayout[0]?.showName).toBe(true);
      expect(precomputedLayout[1]?.showName).toBe(true);
      expect(precomputedLayout[2]?.showName).toBe(false);
      expect(precomputedLayout[0]?.shapePosition).toBe("single");
      expect(precomputedLayout[1]?.shapePosition).toBe("single");
      expect(precomputedLayout[2]?.shapePosition).toBe("single");
    });

    it("Medium 2: silences info/notice in a followed thread while notifying normal, and keeps raw markers out of real search, push, and memory projections", async () => {
      const makeThreadSignalEvent = (severity: string) => ({
        v: 1 as const,
        ts: 1_700_000_000_000,
        seq: 12,
        type: "message.new" as const,
        payload: {
          id: `m-sig-${severity}`,
          channel_id: "ch-1",
          root_id: "m-thread-root",
          seq: 12,
          hlc_ts: 1_700_000_000_000,
          hlc_count: 0,
          author_member_id: "m-webhook",
          type: "text",
          body: "결제 지연 요약",
          created_at_ms: 1_700_000_000_000,
          props: {
            rawPayload: "SECRET_RAW_ONLY_MARKER",
            signal: {
              v: 1,
              id: `sig-${severity}`,
              origin: { kind: "webhook", address_id: "addr-1", label: "모니터링" },
              severity,
              trust: "external",
              payload: { stored: true, masked: 1, bytes: 100 },
            },
          },
        },
      });

      const ctx = {
        isDesktop: true,
        selfMemberId: "m-human",
        windowFocused: false,
        nowMs: 1_700_000_001_000,
        isMuted: () => false,
        isAnnounced: () => false,
        isFollowingThread: () => true,
        actorFor: () => "모니터링",
        inviteLinkSentence: () => "",
        formatMessage: (k: Parameters<typeof ko.formatMessage>[0], v?: unknown) =>
          ko.formatMessage(k, v as never),
      };

      // Differential: normal signal notifies in followed thread; info & notice are silent
      const normalPush = notifyDecision(makeThreadSignalEvent("normal"), ctx);
      expect(normalPush.show).toBe(true);
      if (normalPush.show) {
        expect(normalPush.notification.body).toContain("결제 지연 요약");
      }
      expect(containsSignalRawMarker(normalPush)).toBe(false);
      expect(JSON.stringify(normalPush)).not.toContain("SECRET_RAW_ONLY_MARKER");

      expect(notifyDecision(makeThreadSignalEvent("info"), ctx)).toEqual({
        show: false,
        skip: "not-notifiable",
      });
      expect(notifyDecision(makeThreadSignalEvent("notice"), ctx)).toEqual({
        show: false,
        skip: "not-notifiable",
      });

      // Real search projection drops raw-only fields and retains summary
      installTestHost();
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            hits: [
              {
                messageId: "m-sig-normal",
                channelId: "ch-1",
                seq: 12,
                authorMemberId: "m-webhook",
                body: "결제 지연 요약",
                snippet: "결제 지연 요약",
                createdAtMs: 1_700_000_000_000,
                rawPayload: "SECRET_RAW_ONLY_MARKER",
                masked_payload: { token: "SECRET_RAW_ONLY_MARKER" },
              },
            ],
            nextCursor: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
      const searchPage = await searchMessages("ws-1", "결제");
      expect(searchPage.hits).toHaveLength(1);
      expect(searchPage.hits[0]!.snippet).toContain("결제 지연 요약");
      expect(containsSignalRawMarker(searchPage)).toBe(false);
      expect(JSON.stringify(searchPage)).not.toContain("SECRET_RAW_ONLY_MARKER");

      // Real team memory digest projection drops raw-only fields and retains summary
      const digest = parseMemoryDigest({
        id: "dig-1",
        channelId: "ch-1",
        level: "window",
        fromSeq: 1,
        toSeq: 20,
        body: "결제 지연 요약",
        sourceCount: 1,
        createdAtMs: 1_700_000_000_000,
        evidence: [{ messageId: "m-sig-normal", channelId: "ch-1", seq: 12 }],
        rawPayload: "SECRET_RAW_ONLY_MARKER",
        webhook_raw_payload: { secret: "SECRET_RAW_ONLY_MARKER" },
      });
      expect(digest).not.toBeNull();
      expect(digest!.body).toContain("결제 지연 요약");
      expect(containsSignalRawMarker(digest)).toBe(false);
      expect(JSON.stringify(digest)).not.toContain("SECRET_RAW_ONLY_MARKER");
    });

    it("parses separate signal_state snapshots and enforces server verification on control outcomes", () => {
      const base = parseSignalStateSnapshot({
        status: "working",
        status_origin: "server",
        agent_member_id: "m-agent",
        agent_name: "신호봇",
        assignee_member_id: "m-human",
        assignee_name: "김담당",
      });
      expect(base).not.toBeNull();
      expect(parseSignalStateSnapshot({ status: "bogus" })).toBeNull();
      expect(parseSignalStateSnapshot(null)).toBeNull();

      // External signal_state map lookup matches by signalId or messageId (case-insensitive)
      const workOpened = parseSignalStateSnapshot({
        status: "work_opened",
        status_origin: "server",
        work_item_number: 42,
        work_item_verified_by_server: true,
        assignee_member_id: "m-human",
        assignee_name: "김담당",
      })!;
      const states = new Map<string, SignalStateSnapshot>([["SIG-UPPER-1", workOpened]]);
      expect(lookupSignalState(states, "sig-upper-1", "m-1")).toBe(workOpened);
      expect(resolveSignalState(base!, workOpened)).toBe(workOpened);
      expect(resolveSignalState(base!, null)).toBe(base);

      // Void handler preserves current state without fabricating optimistic success
      expect(applySignalControlResult(base!, "pause", undefined)).toEqual({
        ok: true,
        state: base!,
      });
      // Explicit null is rejected
      expect(applySignalControlResult(base!, "pause", null)).toEqual({
        ok: false,
        state: base!,
      });

      // Server-confirmed pause / takeOver / revert succeed
      const pausedServer = parseSignalStateSnapshot({
        status: "paused",
        status_origin: "server",
        pause_kind: "automation_paused",
      })!;
      expect(applySignalControlResult(base!, "pause", pausedServer)).toEqual({
        ok: true,
        state: pausedServer,
      });
      const handedOffServer = parseSignalStateSnapshot({
        status: "handed_off",
        status_origin: "server",
        assignee_name: "김담당",
      })!;
      expect(applySignalControlResult(base!, "takeOver", handedOffServer)).toEqual({
        ok: true,
        state: handedOffServer,
      });
      const dismissed = parseSignalStateSnapshot({
        status: "dismissed",
        status_origin: "agent_report",
        dismiss_kind: "not_a_task",
        decision_reversible: true,
      })!;
      const revertedServer = parseSignalStateSnapshot({
        status: "triaging",
        status_origin: "server",
        agent_name: "신호봇",
      })!;
      expect(applySignalControlResult(dismissed, "revert", revertedServer)).toEqual({
        ok: true,
        state: revertedServer,
      });

      // Unverified or mismatched post-action states MUST be rejected (never shown as success)
      const spoofedPause = parseSignalStateSnapshot({
        status: "paused",
        status_origin: "agent_report",
        pause_kind: "automation_paused",
      })!;
      expect(applySignalControlResult(base!, "pause", spoofedPause)).toEqual({
        ok: false,
        state: base!,
      });
      const wrongStatusOnPause = parseSignalStateSnapshot({
        status: "working",
        status_origin: "server",
      })!;
      expect(applySignalControlResult(base!, "pause", wrongStatusOnPause)).toEqual({
        ok: false,
        state: base!,
      });
      const wrongStatusOnTakeOver = parseSignalStateSnapshot({
        status: "paused",
        status_origin: "server",
      })!;
      expect(applySignalControlResult(base!, "takeOver", wrongStatusOnTakeOver)).toEqual({
        ok: false,
        state: base!,
      });
      const stillDismissedOnRevert = parseSignalStateSnapshot({
        status: "dismissed",
        status_origin: "server",
      })!;
      expect(applySignalControlResult(dismissed, "revert", stillDismissedOnRevert)).toEqual({
        ok: false,
        state: dismissed,
      });
    });
  });
});
