import { describe, expect, it } from "vitest";
import { parseInboxPage } from "./serverInbox";
import {
  projectSignalInboxItems,
  safeSignalPrUrl,
  SIGNAL_UNCLAIMED_ESCALATION_MS,
  signalAddressActionPolicy,
  type ServerInboxSignalItem,
} from "./signalInbox";

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const ASSIGNEE = "member-assignee-1";
const OTHER_MEMBER = "member-other-2";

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
      nowMs: NOW,
    });
    expect(forOther).toHaveLength(0);
  });

  it("역할 경계: 관리자는 주소 열기 · 자동 실행 다시 켜기 허용, 비관리자는 0개이고 관리자 안내만", () => {
    expect(signalAddressActionPolicy("owner")).toEqual({
      canOpenAddress: true,
      canResumeAutomation: true,
      showAdminOnlyNotice: false,
    });
    expect(signalAddressActionPolicy("admin")).toEqual({
      canOpenAddress: true,
      canResumeAutomation: true,
      showAdminOnlyNotice: false,
    });
    for (const nonAdmin of ["member", "guest", undefined] as const) {
      expect(signalAddressActionPolicy(nonAdmin)).toEqual({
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
});
