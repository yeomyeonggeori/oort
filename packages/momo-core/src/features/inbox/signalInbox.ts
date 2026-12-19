import type { MembershipRole } from "../../lib/api";
import { isTeamMemoryAdminRole } from "../memory/agentGrantsModel";

// =============================================================================
// 담당 사람 받은함 「처리할 일」 신호 투영 모델 (#7471, wh-U4, S11).
//
// ADR-0235 D5 · D9 · D10:
//   - 집히지 않은 신호가 15분을 넘거나 `failed` · `paused`가 되면 담당 사람의
//     「처리할 일」에 같은 신호를 **1건**만 올린다.
//   - 15분 전 미수령, 단순 알림(`notify_only` 또는 중요도 `info`)의 추가 울림은 0회.
//   - 채널 전체 재알림은 0회(담당 사람 본인에게만 노출).
//   - 「내가 맡을게요」는 한 번에 인계하고 신호와 PR을 연다.
//   - 비관리자에게 「주소 열기」 · 「자동 실행 다시 켜기」는 0개이고 관리자 안내만 보인다.
// =============================================================================

/** 15분 초과 미수령 기준(ms). 15분 이하(<= 900_000ms)는 올리지 않는다. */
export const SIGNAL_UNCLAIMED_ESCALATION_MS = 15 * 60 * 1000;

export type ServerSignalStatus =
  | "received"
  | "triaging"
  | "work_opened"
  | "working"
  | "pr_opened"
  | "awaiting_merge"
  | "resolved"
  | "dismissed"
  | "handed_off"
  | "paused"
  | "failed";

export type ServerSignalSeverity = "info" | "normal" | "urgent";

export type ServerSignalAutomationStage =
  | "notify_only"
  | "triage_and_work"
  | "pull_request";

export interface ServerInboxSignalItem {
  id: string;
  signalId: string;
  installationId: string;
  channelId: string;
  channelName: string | null;
  messageId: string;
  messageSeq: number;
  addressLabel: string;
  assignedHumanId: string;
  status: ServerSignalStatus;
  severity: ServerSignalSeverity;
  automationStage: ServerSignalAutomationStage;
  summary: string;
  createdAtMs: number;
  updatedAtMs: number;
  claimedAtMs: number | null;
  readAtMs: number | null;
  prUrl?: string | null;
  prNumber?: number | null;
  pausedReason?: string | null;
  failureReason?: string | null;
  automationPaused?: boolean;
}

export type SignalEscalationKind =
  | "unclaimed_overdue"
  | "failed"
  | "address_paused"
  | "review_waiting";

export type SignalInboxUiKind = "unclaimed" | "review_waiting" | "address_paused";

export interface SignalAddressActionPolicy {
  canOpenAddress: boolean;
  canResumeAutomation: boolean;
  showAdminOnlyNotice: boolean;
}

export interface ProjectedSignalInboxItem {
  /** 중복 제거된 신호 고유 키(소문자 signalId). */
  signalId: string;
  installationId: string;
  channelId: string;
  channelName: string;
  messageId: string;
  messageSeq: number;
  title: string;
  summary: string;
  escalation: SignalEscalationKind;
  uiKind: SignalInboxUiKind;
  atMs: number;
  unread: boolean;
  settled: boolean;
  /** 안전한 `https://` 또는 `http://` PR 주소. 위험 스킴은 null. */
  prUrl: string | null;
  prNumber: number | null;
  pausedReason: string | null;
  failureReason: string | null;
  /** 채널 전체 재알림은 항상 0회다(불변식). */
  channelBroadcastCount: 0;
  /** 비관리자 주소 열기 · 자동 실행 다시 켜기 정책. */
  addressPolicy: SignalAddressActionPolicy;
}

/**
 * 비관리자에게 주소 열기 · 자동 실행 다시 켜기는 0개이고 관리자 안내만 보인다.
 * 소유자(`owner`) · 관리자(`admin`)만 주소를 열고 자동 실행을 다시 켤 수 있다.
 */
export function signalAddressActionPolicy(
  role: MembershipRole | undefined
): SignalAddressActionPolicy {
  const isAdmin = isTeamMemoryAdminRole(role);
  return {
    canOpenAddress: isAdmin,
    canResumeAutomation: isAdmin,
    showAdminOnlyNotice: !isAdmin,
  };
}

/**
 * 외부 PR 링크는 `https://` · `http://`만 통과시킨다(`javascript:`, `data:` 차단).
 */
export function safeSignalPrUrl(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

const ESCALATION_PRIORITY: Readonly<Record<SignalEscalationKind, number>> = {
  address_paused: 4,
  failed: 3,
  unclaimed_overdue: 2,
  review_waiting: 1,
};

function classifySignalEscalation(
  signal: ServerInboxSignalItem,
  nowMs: number
): { escalation: SignalEscalationKind; settled: boolean } | null {
  // 단순 알림(`notify_only`)과 중요도 `info`(알림)는 처음부터 무음 — 추가 울림 0회.
  if (signal.automationStage === "notify_only" || signal.severity === "info") {
    return null;
  }

  // 이미 끝났거나 사람이 맡은 신호는 「끝난 일」로 내린다.
  if (
    signal.status === "resolved" ||
    signal.status === "handed_off" ||
    signal.status === "dismissed"
  ) {
    const settledEscalation: SignalEscalationKind =
      safeSignalPrUrl(signal.prUrl) !== null ? "review_waiting" : "unclaimed_overdue";
    return { escalation: settledEscalation, settled: true };
  }

  if (signal.status === "paused" || signal.automationPaused === true) {
    return { escalation: "address_paused", settled: false };
  }

  if (signal.status === "failed") {
    return { escalation: "failed", settled: false };
  }

  if (
    signal.status === "awaiting_merge" ||
    (signal.status === "pr_opened" && safeSignalPrUrl(signal.prUrl) !== null)
  ) {
    return { escalation: "review_waiting", settled: false };
  }

  if (signal.status === "received" && signal.claimedAtMs === null) {
    const elapsedMs = nowMs - signal.createdAtMs;
    // 15분 초과(`> 15분`)일 때만 올린다. 15분 전(`<= 15분`)은 0건.
    if (elapsedMs > SIGNAL_UNCLAIMED_ESCALATION_MS) {
      return { escalation: "unclaimed_overdue", settled: false };
    }
    return null;
  }

  return null;
}

function toUiKind(escalation: SignalEscalationKind): SignalInboxUiKind {
  switch (escalation) {
    case "address_paused":
      return "address_paused";
    case "review_waiting":
      return "review_waiting";
    case "failed":
    case "unclaimed_overdue":
      return "unclaimed";
  }
}

export interface ProjectSignalInboxOptions {
  viewerMemberId: string | undefined;
  viewerRole: MembershipRole | undefined;
  nowMs: number;
}

/**
 * 담당 사람의 받은함 「처리할 일」에 올릴 신호 목록을 투영한다.
 * - 담당 사람 본인(`assignedHumanId === viewerMemberId`)이 아닌 신호는 제외(채널 전체 재알림 0회).
 * - 15분 미만 미수령 · 단순 알림(`notify_only` / `info`)은 0건.
 * - 같은 `signalId`가 미수령 · 실패 · 멈춤 등 여러 사건으로 들어와도 **단 1건**으로 병합한다.
 */
export function projectSignalInboxItems(
  signals: readonly ServerInboxSignalItem[],
  options: ProjectSignalInboxOptions
): ProjectedSignalInboxItem[] {
  const viewer = options.viewerMemberId?.trim().toLowerCase();
  if (!viewer) return [];

  const addressPolicy = signalAddressActionPolicy(options.viewerRole);
  const bySignalId = new Map<string, ProjectedSignalInboxItem>();

  for (const signal of signals) {
    // 담당 사람 본인만 받는다(다른 멤버·채널 전체 재알림 0회).
    if (signal.assignedHumanId.trim().toLowerCase() !== viewer) continue;

    const classified = classifySignalEscalation(signal, options.nowMs);
    if (classified === null) continue;

    const key = signal.signalId.trim().toLowerCase();
    if (key === "") continue;

    const prUrl = safeSignalPrUrl(signal.prUrl);
    const candidate: ProjectedSignalInboxItem = {
      signalId: key,
      installationId: signal.installationId,
      channelId: signal.channelId,
      channelName: (signal.channelName ?? "").trim().replace(/^#/, ""),
      messageId: signal.messageId,
      messageSeq: signal.messageSeq,
      title: signal.addressLabel.trim(),
      summary: signal.summary.trim(),
      escalation: classified.escalation,
      uiKind: toUiKind(classified.escalation),
      atMs: Math.max(signal.createdAtMs, signal.updatedAtMs),
      unread: !classified.settled && signal.readAtMs === null,
      settled: classified.settled,
      prUrl,
      prNumber: prUrl !== null && typeof signal.prNumber === "number" ? signal.prNumber : null,
      pausedReason: signal.pausedReason?.trim() || null,
      failureReason: signal.failureReason?.trim() || null,
      channelBroadcastCount: 0,
      addressPolicy,
    };

    const existing = bySignalId.get(key);
    if (!existing) {
      bySignalId.set(key, candidate);
      continue;
    }

    // 같은 신호가 여러 번 들어오면 최신/높은 우선순위 1건으로 합친다.
    const existingPriority = ESCALATION_PRIORITY[existing.escalation];
    const candidatePriority = ESCALATION_PRIORITY[candidate.escalation];
    const shouldReplace =
      (existing.settled && !candidate.settled) ||
      (!existing.settled &&
        !candidate.settled &&
        (candidatePriority > existingPriority ||
          (candidatePriority === existingPriority && candidate.atMs > existing.atMs))) ||
      (existing.settled && candidate.settled && candidate.atMs > existing.atMs);

    if (shouldReplace) {
      bySignalId.set(key, {
        ...candidate,
        prUrl: candidate.prUrl ?? existing.prUrl,
        prNumber: candidate.prNumber ?? existing.prNumber,
      });
    } else if (existing.prUrl === null && candidate.prUrl !== null) {
      bySignalId.set(key, {
        ...existing,
        prUrl: candidate.prUrl,
        prNumber: candidate.prNumber,
      });
    }
  }

  return Array.from(bySignalId.values()).sort((a, b) => b.atMs - a.atMs);
}
