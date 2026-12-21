// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
afterEach(cleanup);
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { createAppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import {
  projectSignalInboxItems,
  SIGNAL_UNCLAIMED_ESCALATION_MS,
  type ServerInboxSignalItem,
} from "@momo/core/features/inbox/signalInbox";
import { SignalInboxSection } from "./SignalInboxSection";

async function englishLocale() {
  return createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
}

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const ASSIGNEE = "member-assignee-1";
const HANGUL = /[\uAC00-\uD7A3]/;
const QA_CHANNEL = { id: "ch-qa", kind: "private", name: "qa-signals" } as const;

function makeSignal(overrides: Partial<ServerInboxSignalItem> = {}): ServerInboxSignalItem {
  return {
    id: overrides.id ?? "row-1",
    signalId: overrides.signalId ?? "sig-1",
    installationId: overrides.installationId ?? "wh-1",
    channelId: overrides.channelId ?? "ch-qa",
    channelName: overrides.channelName ?? "qa-signals",
    messageId: overrides.messageId ?? "msg-1",
    messageSeq: overrides.messageSeq ?? 15,
    addressLabel: overrides.addressLabel ?? "QA Feedback",
    assignedHumanId: overrides.assignedHumanId ?? ASSIGNEE,
    status: overrides.status ?? "received",
    severity: overrides.severity ?? "normal",
    automationStage: overrides.automationStage ?? "pull_request",
    summary: overrides.summary ?? "Checkout button unresponsive on mobile",
    createdAtMs: overrides.createdAtMs ?? NOW - SIGNAL_UNCLAIMED_ESCALATION_MS - 5_000,
    updatedAtMs: overrides.updatedAtMs ?? NOW - SIGNAL_UNCLAIMED_ESCALATION_MS - 5_000,
    claimedAtMs: overrides.claimedAtMs ?? null,
    readAtMs: overrides.readAtMs ?? null,
    prUrl: overrides.prUrl ?? "https://github.com/acme/oort/pull/345",
    prNumber: overrides.prNumber ?? 345,
    pausedReason: overrides.pausedReason ?? null,
    failureReason: overrides.failureReason ?? null,
    automationPaused: overrides.automationPaused ?? false,
  };
}

describe("SignalInboxSection (S11 · #7471)", () => {
  it("내가 맡을게요는 한 번에 인계하고 신호 열기와 PR 열기를 제공한다", async () => {
    const items = projectSignalInboxItems([makeSignal()], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "member",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      handoffApiAvailable: true,
      nowMs: NOW,
    });
    const onClaim = vi.fn().mockResolvedValue(undefined);
    const onOpenSignal = vi.fn();

    const ko = await koreanLocale();
    render(
      <LocaleProvider locale={ko}>
        <SignalInboxSection
          items={items}
          nowMs={NOW}
          onClaim={onClaim}
          onOpenSignal={onOpenSignal}
        />
      </LocaleProvider>
    );

    const claimBtn = screen.getByTestId("inbox-signal-claim-sig-1");
    fireEvent.click(claimBtn);
    await waitFor(() => {
      expect(onClaim).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("inbox-signal-claimed-sig-1")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("inbox-signal-open-sig-1"));
    expect(onOpenSignal).toHaveBeenCalledTimes(1);

    const prLink = screen.getByTestId("inbox-signal-open-pr-sig-1") as HTMLAnchorElement;
    expect(prLink.getAttribute("href")).toBe("https://github.com/acme/oort/pull/345");
    expect(prLink.getAttribute("rel")).toContain("noopener");
  });

  it("음성 대조: 비관리자에게 주소 열기 · 자동 실행 다시 켜기는 0개이고 관리자 안내만 보인다", async () => {
    const pausedSignal = makeSignal({
      signalId: "sig-paused",
      status: "paused",
      automationPaused: true,
    });
    const items = projectSignalInboxItems([pausedSignal], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "member",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });

    const ko = await koreanLocale();
    render(
      <LocaleProvider locale={ko}>
        <SignalInboxSection
          items={items}
          nowMs={NOW}
          onClaim={vi.fn()}
          onOpenSignal={vi.fn()}
          onOpenAddress={vi.fn()}
          onResumeAutomation={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.queryByTestId("inbox-signal-open-address-sig-paused")).toBeNull();
    expect(screen.queryByTestId("inbox-signal-resume-sig-paused")).toBeNull();
    expect(screen.getByTestId("inbox-signal-admin-only-sig-paused")).toBeTruthy();
  });

  it("양성 대조: 관리자에게는 멈춤 신호에서 주소 열기와 자동 실행 다시 켜기가 보인다", async () => {
    const pausedSignal = makeSignal({
      signalId: "sig-paused-admin",
      status: "paused",
      automationPaused: true,
    });
    const items = projectSignalInboxItems([pausedSignal], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "admin",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });
    const onOpenAddress = vi.fn();
    const onResumeAutomation = vi.fn().mockResolvedValue(undefined);

    const ko = await koreanLocale();
    render(
      <LocaleProvider locale={ko}>
        <SignalInboxSection
          items={items}
          nowMs={NOW}
          onClaim={vi.fn()}
          onOpenSignal={vi.fn()}
          onOpenAddress={onOpenAddress}
          onResumeAutomation={onResumeAutomation}
        />
      </LocaleProvider>
    );

    expect(screen.queryByTestId("inbox-signal-admin-only-sig-paused-admin")).toBeNull();
    fireEvent.click(screen.getByTestId("inbox-signal-open-address-sig-paused-admin"));
    expect(onOpenAddress).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("inbox-signal-resume-sig-paused-admin"));
    await waitFor(() => {
      expect(onResumeAutomation).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("inbox-signal-resumed-sig-paused-admin")).toBeTruthy();
    });
  });

  it("키보드(ArrowDown/ArrowUp)로 신호 카드 사이를 이동하고 영어 화면에 한글 문구가 0개다", async () => {
    const items = projectSignalInboxItems(
      [
        makeSignal({ signalId: "sig-a", status: "failed" }),
        makeSignal({ signalId: "sig-b", status: "paused", automationPaused: true }),
      ],
      {
        viewerMemberId: ASSIGNEE,
        viewerRole: "member",
        viewerMemberKind: "human",
        rosterReady: true,
        accessibleChannels: [QA_CHANNEL],
        channelsReady: true,
        nowMs: NOW,
      }
    );

    const en = await englishLocale();
    const { container } = render(
      <LocaleProvider locale={en}>
        <SignalInboxSection
          items={items}
          nowMs={NOW}
          onClaim={vi.fn()}
          onOpenSignal={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(container.textContent ?? "").not.toMatch(HANGUL);

    const cardA = screen.getByTestId("inbox-signal-card-sig-a");
    const cardB = screen.getByTestId("inbox-signal-card-sig-b");
    cardA.focus();
    expect(document.activeElement).toBe(cardA);
    fireEvent.keyDown(cardA, { key: "ArrowDown" });
    expect(document.activeElement).toBe(cardB);
    fireEvent.keyDown(cardB, { key: "ArrowUp" });
    expect(document.activeElement).toBe(cardA);
  });

  it("보안 대조(High 2): 같은 사람 관리자가 비공개 채널을 떠난 뒤 이전 신호 자료가 남아도 카드 · 요약 · PR 링크 · 주소 조작이 모두 사라진다", async () => {
    const pausedPrivateSignal = makeSignal({
      signalId: "sig-priv-leave",
      channelId: QA_CHANNEL.id,
      channelName: "qa-signals",
      status: "paused",
      automationPaused: true,
      summary: "비공개 채널 결제 오류",
      prUrl: "https://github.com/acme/oort/pull/888",
    });

    const ko = await koreanLocale();
    const joinedItems = projectSignalInboxItems([pausedPrivateSignal], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "admin",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });
    const { rerender } = render(
      <LocaleProvider locale={ko}>
        <SignalInboxSection
          items={joinedItems}
          nowMs={NOW}
          onClaim={vi.fn()}
          onOpenSignal={vi.fn()}
          onOpenAddress={vi.fn()}
          onResumeAutomation={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.getByTestId("inbox-signal-card-sig-priv-leave")).toBeTruthy();
    expect(screen.getByTestId("inbox-signal-open-pr-sig-priv-leave")).toBeTruthy();
    expect(screen.getByTestId("inbox-signal-open-address-sig-priv-leave")).toBeTruthy();
    expect(screen.getByTestId("inbox-signal-resume-sig-priv-leave")).toBeTruthy();

    // 비공개 채널을 떠난 뒤(채널 목록에서 빠짐) 이전 신호 자료를 그대로 넘겨도 즉시 0건.
    const afterLeaveItems = projectSignalInboxItems([pausedPrivateSignal], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "admin",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [],
      channelsReady: true,
      nowMs: NOW,
    });
    rerender(
      <LocaleProvider locale={ko}>
        <SignalInboxSection
          items={afterLeaveItems}
          nowMs={NOW}
          onClaim={vi.fn()}
          onOpenSignal={vi.fn()}
          onOpenAddress={vi.fn()}
          onResumeAutomation={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.queryByTestId("inbox-signal-section")).toBeNull();
    expect(screen.queryByTestId("inbox-signal-card-sig-priv-leave")).toBeNull();
    expect(screen.queryByTestId("inbox-signal-open-pr-sig-priv-leave")).toBeNull();
    expect(screen.queryByTestId("inbox-signal-open-address-sig-priv-leave")).toBeNull();
    expect(screen.queryByTestId("inbox-signal-resume-sig-priv-leave")).toBeNull();
  });

  it("#7997: 인수 API가 없는 기본 상태에서는 내가 맡을게요 단추가 닫혀 있고 신호 열기 · PR 열기만 보인다", async () => {
    const items = projectSignalInboxItems([makeSignal({ signalId: "sig-no-handoff" })], {
      viewerMemberId: ASSIGNEE,
      viewerRole: "admin",
      viewerMemberKind: "human",
      rosterReady: true,
      accessibleChannels: [QA_CHANNEL],
      channelsReady: true,
      nowMs: NOW,
    });
    const onClaim = vi.fn().mockResolvedValue(undefined);
    const onOpenSignal = vi.fn();

    const ko = await koreanLocale();
    render(
      <LocaleProvider locale={ko}>
        <SignalInboxSection
          items={items}
          nowMs={NOW}
          onClaim={onClaim}
          onOpenSignal={onOpenSignal}
        />
      </LocaleProvider>
    );

    expect(screen.queryByTestId("inbox-signal-claim-sig-no-handoff")).toBeNull();
    expect(screen.getByTestId("inbox-signal-open-sig-no-handoff")).toBeTruthy();
    expect(screen.getByTestId("inbox-signal-open-pr-sig-no-handoff")).toBeTruthy();
    expect(onClaim).not.toHaveBeenCalled();
  });
});
