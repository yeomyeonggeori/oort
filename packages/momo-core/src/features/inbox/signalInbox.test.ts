import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import { parseInboxPage } from "./serverInbox";
import {
  filterAccessibleSignalItems,
  hasAccessibleSignalChannel,
  omitChannelSignalsFromPage,
  projectSignalInboxItems,
  pruneInaccessibleSignalsFromPage,
  safeSignalPrUrl,
  SIGNAL_UNCLAIMED_ESCALATION_MS,
  signalAddressActionPolicy,
  signalHandoffActionAvailable,
  type ServerInboxSignalItem,
} from "./signalInbox";

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const ASSIGNEE = "member-assignee-1";
const OTHER_MEMBER = "member-other-2";
const QA_CHANNEL = { id: "ch-qa", kind: "private", name: "qa-signals" } as const;
const PUB_CHANNEL = { id: "ch-pub", kind: "public", name: "general" } as const;

function makeSignal(overrides: Partial<ServerInboxSignalItem> = {}): ServerInboxSignalItem {
  return {
    id: overrides.id ?? "item-1",
    signalId: overrides.signalId ?? "sig-100",
    installationId: overrides.installationId ?? "wh-1",
    channelId: overrides.channelId ?? "ch-qa",
    channelName: overrides.channelName ?? "qa-signals",
    messageId: overrides.messageId ?? "msg-100",
    messageSeq: overrides.messageSeq ?? 42,
    addressLabel: overrides.addressLabel ?? "QA 피드백",
    assignedHumanId: overrides.assignedHumanId ?? ASSIGNEE,
    status: overrides.status ?? "received",
    severity: overrides.severity ?? "normal",
    automationStage: overrides.automationStage ?? "triage_and_work",
    summary: overrides.summary ?? "결제 화면 버튼이 반응하지 않아요",
    createdAtMs: overrides.createdAtMs ?? NOW - SIGNAL_UNCLAIMED_ESCALATION_MS - 1_000,
    updatedAtMs: overrides.updatedAtMs ?? NOW - SIGNAL_UNCLAIMED_ESCALATION_MS - 1_000,
    claimedAtMs: overrides.claimedAtMs ?? null,
    readAtMs: overrides.readAtMs ?? null,
    prUrl: overrides.prUrl ?? null,
    prNumber: overrides.prNumber ?? null,
    pausedReason: overrides.pausedReason ?? null,
    failureReason: overrides.failureReason ?? null,
    automationPaused: overrides.automationPaused ?? false,
  };
}

describe("signalInbox (S11 · #7471)", () => {
  it("15분 초과 미수령 · 실패 · 멈춤에서 같은 신호는 담당자의 처리할 일에 1건만 올라간다", () => {
    const overdue = makeSignal({
      id: "ev-1",
      signalId: "sig-same",
      status: "received",
      createdAtMs: NOW - SIGNAL_UNCLAIMED_ESCALATION_MS - 1,
    });
    const failed = makeSignal({
      id: "ev-2",
      signalId: "SIG-SAME",
      status: "failed",
      failureReason: "lease_expired",
      updatedAtMs: NOW - 10_000,
    });
    const paused = makeSignal({
      id: "ev-3",
      signalId: "sig-same",
      status: "paused",
      automationPaused: true,
      pausedReason: "repeated_failure",
      updatedAtMs: NOW - 5_000,
    });

    const items = projectSignalInboxItems([overdue, failed, paused], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "member",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.signalId).toBe("sig-same");
    expect(items[0]?.escalation).toBe("address_paused");
    expect(items[0]?.channelBroadcastCount).toBe(0);
  });

  it("음성 대조: 15분 전 미수령(14분 59초 · 정확히 15분)과 단순 알림(notify_only · info)은 0건이다", () => {
    const before15m = makeSignal({
      signalId: "sig-early",
      status: "received",
      createdAtMs: NOW - SIGNAL_UNCLAIMED_ESCALATION_MS + 1_000,
    });
    const exact15m = makeSignal({
      signalId: "sig-exact-15m",
      status: "received",
      createdAtMs: NOW - SIGNAL_UNCLAIMED_ESCALATION_MS,
    });
    const notifyOnly = makeSignal({
      signalId: "sig-notify-only",
      status: "failed",
      automationStage: "notify_only",
    });
    const infoSeverity = makeSignal({
      signalId: "sig-info",
      status: "received",
      severity: "info",
      createdAtMs: NOW - 60 * 60 * 1000,
    });

    const items = projectSignalInboxItems(
      [before15m, exact15m, notifyOnly, infoSeverity],
      {
        viewerMemberId: ASSIGNEE,
        viewerRole: "admin",
        viewerMemberKind: "human",
        rosterReady: true,
        accessibleChannels: [QA_CHANNEL],
        channelsReady: true,
        nowMs: NOW,
      }
    );
    expect(items).toHaveLength(0);
  });

  it("음성 대조: 담당자가 아닌 채널 멤버에게는 0건이고 채널 전체 재알림은 0회다", () => {
    const overdue = makeSignal({
      signalId: "sig-other",
      assignedHumanId: ASSIGNEE,
    });
    const forOther = projectSignalInboxItems([overdue], {
      viewerMemberId: OTHER_MEMBER,
      viewerRole: "admin",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });
    expect(forOther).toHaveLength(0);
  });

  it("보안 대조(High 2): 비공개 채널을 나가거나 채널 목록이 미확인·보관 상태면 해당 신호를 즉시 숨기고 이전 자료에서도 뺀다", () => {
    const privateSignal = makeSignal({
      signalId: "sig-private",
      channelId: QA_CHANNEL.id,
      channelName: "qa-signals",
      status: "paused",
      automationPaused: true,
      prUrl: "https://github.com/acme/oort/pull/777",
    });
    const publicSignal = makeSignal({
      signalId: "sig-public",
      channelId: PUB_CHANNEL.id,
      channelName: "general",
      status: "failed",
    });

    // 양성 대조: 현재 비공개 채널 멤버인 사람 관리자에게는 둘 다 보이고 주소 조작도 허용된다.
    const whileJoined = projectSignalInboxItems([privateSignal, publicSignal], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "admin",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL, PUB_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });
    expect(whileJoined.map((item) => item.signalId)).toEqual(["sig-private", "sig-public"]);
    expect(whileJoined[0]?.addressPolicy.canOpenAddress).toBe(true);
    expect(whileJoined[0]?.addressPolicy.canResumeAutomation).toBe(true);

    // 음성 대조: 같은 계정으로 비공개 채널을 떠난 뒤(채널 목록에서 빠짐) 이전 신호 자료가 남아도 즉시 숨긴다.
    const afterLeave = projectSignalInboxItems([privateSignal, publicSignal], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "admin",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [PUB_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });
    expect(afterLeave.map((item) => item.signalId)).toEqual(["sig-public"]);
    expect(hasAccessibleSignalChannel([PUB_CHANNEL], true, QA_CHANNEL.id)).toBe(false);

    // 채널 목록이 로딩/오류(`channelsReady: false`)이거나 보관된 채널이면 닫힌 쪽으로 0건이다.
    expect(
      projectSignalInboxItems([privateSignal], {
        viewerMemberId: ASSIGNEE,
        viewerRole: "admin",
        viewerMemberKind: "human",
        rosterReady: true,
        accessibleChannels: [QA_CHANNEL],
        channelsReady: false,
        nowMs: NOW,
      })
    ).toHaveLength(0);
    expect(
      projectSignalInboxItems([privateSignal], {
        viewerMemberId: ASSIGNEE,
        viewerRole: "admin",
        viewerMemberKind: "human",
        rosterReady: true,
        accessibleChannels: [{ ...QA_CHANNEL, archivedAtMs: NOW - 1_000 }],
        channelsReady: true,
        nowMs: NOW,
      })
    ).toHaveLength(0);

    // 캐시된 받은함 페이지 정리 보조 함수도 나간 채널 신호만 즉시 제거한다.
    const cachedPage = { items: [], nextCursor: null, unreadCount: 2, signalItems: [privateSignal, publicSignal] };
    expect(omitChannelSignalsFromPage(cachedPage, QA_CHANNEL.id).signalItems?.map((s) => s.signalId)).toEqual([
      "sig-public",
    ]);
    expect(
      pruneInaccessibleSignalsFromPage(cachedPage, [PUB_CHANNEL], true).signalItems?.map((s) => s.signalId)
    ).toEqual(["sig-public"]);
    expect(filterAccessibleSignalItems([privateSignal, publicSignal], [PUB_CHANNEL], true).map((s) => s.signalId)).toEqual([
      "sig-public",
    ]);
  });

  it("역할 · 사람 · 채널 접근 경계: 사람 관리자와 채널 접근이 모두 확인될 때만 주소 조작을 허용한다", () => {
    expect(
      signalAddressActionPolicy({
        role: "owner",
        memberKind: "human",
        hasChannelAccess: true,
        rosterReady: true,
      })
    ).toEqual({
      canOpenAddress: true,
      canResumeAutomation: true,
      showAdminOnlyNotice: false,
    });
    expect(
      signalAddressActionPolicy({
        role: "admin",
        memberKind: "human",
        hasChannelAccess: true,
        rosterReady: true,
      })
    ).toEqual({
      canOpenAddress: true,
      canResumeAutomation: true,
      showAdminOnlyNotice: false,
    });
    for (const deniedInput of [
      { role: "admin" as const, memberKind: "human" as const, hasChannelAccess: false, rosterReady: true },
      { role: "owner" as const, memberKind: "agent" as const, hasChannelAccess: true, rosterReady: true },
      { role: "admin" as const, memberKind: "agent" as const, hasChannelAccess: true, rosterReady: true },
      { role: "admin" as const, memberKind: "human" as const, hasChannelAccess: true, rosterReady: false },
      {
        role: "owner" as const,
        memberKind: "human" as const,
        hasChannelAccess: true,
        rosterReady: true,
        rosterError: new ApiError(403, "forbidden"),
      },
      { role: "member" as const, memberKind: "human" as const, hasChannelAccess: true, rosterReady: true },
      { role: "guest" as const, memberKind: "human" as const, hasChannelAccess: true, rosterReady: true },
      { role: undefined, memberKind: "human" as const, hasChannelAccess: true, rosterReady: true },
    ]) {
      expect(signalAddressActionPolicy(deniedInput)).toEqual({
        canOpenAddress: false,
        canResumeAutomation: false,
        showAdminOnlyNotice: true,
      });
    }
  });

  it("safeSignalPrUrl은 https/http만 통과시키고 위험 스킴(javascript:, data:)을 차단한다", () => {
    expect(safeSignalPrUrl("https://github.com/acme/oort/pull/345")).toBe(
      "https://github.com/acme/oort/pull/345"
    );
    expect(safeSignalPrUrl("javascript:alert(1)")).toBeNull();
    expect(safeSignalPrUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeSignalPrUrl("")).toBeNull();
  });

  it("parseInboxPage는 signalItems를 파싱하고 구 서버(키 없음)와 호환된다", () => {
    const legacy = parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 });
    expect(legacy).not.toBeNull();
    expect("signalItems" in legacy!).toBe(false);

    const parsed = parseInboxPage({
      items: [],
      nextCursor: null,
      unreadCount: 1,
      signalItems: [
        {
          id: "sig-row-1",
          signalId: "sig-1",
          installationId: "wh-1",
          channelId: "ch-1",
          channelName: "qa",
          messageId: "msg-1",
          messageSeq: 7,
          addressLabel: "QA 피드백",
          assignedHumanId: ASSIGNEE,
          status: "failed",
          severity: "normal",
          automationStage: "pull_request",
          summary: "결제 실패 신호",
          createdAt: "2026-12-19T11:30:00Z",
          prUrl: "https://github.com/acme/oort/pull/12",
          prNumber: 12,
        },
        { id: "broken-row-without-required-fields" },
      ],
    });
    expect(parsed?.signalItems).toHaveLength(1);
    expect(parsed?.signalItems?.[0]?.signalId).toBe("sig-1");
    expect(parsed?.signalItems?.[0]?.prNumber).toBe(12);
  });

  it("#7997: 인수 API가 없는 기본 상태에서는 projected 항목의 canClaim이 닫혀 있다(양성 대조 포함)", () => {
    expect(signalHandoffActionAvailable()).toBe(false);
    expect(signalHandoffActionAvailable(false)).toBe(false);
    expect(signalHandoffActionAvailable(true)).toBe(true);

    const defaultItems = projectSignalInboxItems([makeSignal({ signalId: "sig-closed" })], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "admin",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });
    expect(defaultItems).toHaveLength(1);
    expect(defaultItems[0]?.canClaim).toBe(false);

    const enabledItems = projectSignalInboxItems(
      [
        makeSignal({ signalId: "sig-open" }),
        makeSignal({ signalId: "sig-settled", status: "handed_off" }),
      ],
      {
        viewerMemberId: ASSIGNEE,
        viewerRole: "admin",
        viewerMemberKind: "human",
        rosterReady: true,
        accessibleChannels: [QA_CHANNEL],
        channelsReady: true,
        handoffApiAvailable: true,
        nowMs: NOW,
      }
    );
    const openItem = enabledItems.find((item) => item.signalId === "sig-open");
    const settledItem = enabledItems.find((item) => item.signalId === "sig-settled");
    expect(openItem?.canClaim).toBe(true);
    expect(settledItem?.canClaim).toBe(false);
  });
});
