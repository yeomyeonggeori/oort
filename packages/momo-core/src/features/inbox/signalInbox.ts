import type { Member, MembershipRole } from "../../lib/api";
import {
  canViewExternalWebhooks,
  type VisibleChannelFact,
} from "../webhooks/readonlyStatus";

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
  /** 신호 인수 API가 열려 있고 아직 미처리일 때만 true(#7997: 인수 API 미구현 동안 기본 false). */
  canClaim: boolean;
  /** 비관리자 주소 열기 · 자동 실행 다시 켜기 정책. */
  addressPolicy: SignalAddressActionPolicy;
}

/**
 * 신호 인수 API(`POST /v1/workspaces/{ws}/signals/{id}/handoff`) 지원 여부 판정(#7997).
 * 서버에 인수 API가 열리기 전에는 기본 `false`로 닫아 두어 동작하지 않는 「내가 맡을게요」 단추를 노출하지 않는다.
 */
export function signalHandoffActionAvailable(handoffApiAvailable = false): boolean {
  return handoffApiAvailable === true;
}

export interface SignalAddressActionPolicyInput {
  role: MembershipRole | undefined;
  memberKind: Member["kind"] | null | undefined;
  hasChannelAccess: boolean;
  rosterReady: boolean;
  rosterError?: unknown;
}

function normalizedId(id: string): string {
  return id.trim().toLowerCase();
}

function accessibleSignalChannelIds(
  channels: readonly VisibleChannelFact[] | undefined
): Set<string> {
  const ids = new Set<string>();
  if (!channels) return ids;
  for (const channel of channels) {
    if (channel.archivedAtMs !== undefined) continue;
    if (channel.kind !== "public" && channel.kind !== "private") continue;
    const key = normalizedId(channel.id);
    if (key !== "") ids.add(key);
  }
  return ids;
}

/**
 * 현재 뷰어가 해당 채널의 활성 멤버(public/private, 미보관)인지 확인한다.
 * 채널 목록이 아직 준비되지 않았거나 오류(`channelsReady === false`)이면 닫힌 쪽(`false`)을 돌려준다.
 */
export function hasAccessibleSignalChannel(
  accessibleChannels: readonly VisibleChannelFact[] | undefined,
  channelsReady: boolean,
  channelId: string
): boolean {
  if (!channelsReady || !accessibleChannels) return false;
  const target = normalizedId(channelId);
  if (target === "") return false;
  return accessibleSignalChannelIds(accessibleChannels).has(target);
}

/**
 * 현재 활성 채널 멤버십이 확인된 신호만 남긴다(채널 이탈 · 보관 · 조회 실패 시 즉시 숨김).
 */
export function filterAccessibleSignalItems(
  signals: readonly ServerInboxSignalItem[],
  accessibleChannels: readonly VisibleChannelFact[] | undefined,
  channelsReady: boolean
): ServerInboxSignalItem[] {
  if (!channelsReady || !accessibleChannels || signals.length === 0) return [];
  const allowed = accessibleSignalChannelIds(accessibleChannels);
  if (allowed.size === 0) return [];
  return signals.filter((signal) => allowed.has(normalizedId(signal.channelId)));
}

/**
 * 채널을 떠난 직후 캐시된 받은함 페이지에서 해당 채널의 신호 항목을 즉시 뺀다.
 */
export function omitChannelSignalsFromPage<
  T extends { signalItems?: readonly ServerInboxSignalItem[] },
>(page: T, channelId: string): T {
  if (!page.signalItems || page.signalItems.length === 0) return page;
  const target = normalizedId(channelId);
  const filtered = page.signalItems.filter(
    (signal) => normalizedId(signal.channelId) !== target
  );
  if (filtered.length === page.signalItems.length) return page;
  return { ...page, signalItems: filtered };
}

/**
 * 현재 채널 목록에서 빠진 채널의 신호를 캐시된 받은함 페이지에서 정리한다.
 */
export function pruneInaccessibleSignalsFromPage<
  T extends { signalItems?: readonly ServerInboxSignalItem[] },
>(
  page: T,
  accessibleChannels: readonly VisibleChannelFact[],
  channelsReady: boolean
): T {
  if (!channelsReady || !page.signalItems || page.signalItems.length === 0) return page;
  const filtered = filterAccessibleSignalItems(
    page.signalItems,
    accessibleChannels,
    channelsReady
  );
  if (filtered.length === page.signalItems.length) return page;
  return { ...page, signalItems: filtered };
}

/**
 * 비관리자 · 에이전트 · 채널 접근권 상실 · 미확인 명부에서는 주소 열기 · 자동 실행 다시 켜기가 0개이고 관리자 안내만 보인다.
 * 사람(`memberKind === "human"`) 소유자(`owner`) · 관리자(`admin`)이면서 현재 채널 접근권이 확인된 경우에만 허용한다.
 */
export function signalAddressActionPolicy(
  input: SignalAddressActionPolicyInput
): SignalAddressActionPolicy {
  const canManage =
    input.hasChannelAccess &&
    canViewExternalWebhooks({
      rosterReady: input.rosterReady,
      rosterError: input.rosterError,
      memberKind: input.memberKind,
      role: input.role,
    });
  return {
    canOpenAddress: canManage,
    canResumeAutomation: canManage,
    showAdminOnlyNotice: !canManage,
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
  /** 현재 멤버 종류. 사람(`human`) 소유자·관리자만 주소 조작을 허용한다. */
  viewerMemberKind: Member["kind"] | null | undefined;
  /** 명부 조회 완료 여부. 미완료·오류이면 주소 조작을 차단한다(fail-closed). */
  rosterReady: boolean;
  rosterError?: unknown;
  /** 현재 가입된 활성 채널 목록. 이탈·보관·미확인 채널의 신호는 즉시 숨긴다(fail-closed). */
  accessibleChannels: readonly VisibleChannelFact[] | undefined;
  /** 채널 목록 조회 완료 여부. 미완료·오류이면 신호 0건(fail-closed). */
  channelsReady: boolean;
  /** 서버가 신호 인수 API를 지원하는지 여부. 미확인/미지원 기본값 `false`(#7997). */
  handoffApiAvailable?: boolean;
  nowMs: number;
}

/**
 * 담당 사람의 받은함 「처리할 일」에 올릴 신호 목록을 투영한다.
 * - 담당 사람 본인(`assignedHumanId === viewerMemberId`)이 아닌 신호는 제외(채널 전체 재알림 0회).
 * - 현재 채널 멤버 자격을 잃었거나 보관된 채널, 채널 목록 미확인 상태의 신호는 즉시 숨긴다(fail-closed).
 * - 15분 미만 미수령 · 단순 알림(`notify_only` / `info`)은 0건.
 * - 같은 `signalId`가 미수령 · 실패 · 멈춤 등 여러 사건으로 들어와도 **단 1건**으로 병합한다.
 */
export function projectSignalInboxItems(
  signals: readonly ServerInboxSignalItem[],
  options: ProjectSignalInboxOptions
): ProjectedSignalInboxItem[] {
  const viewer = options.viewerMemberId?.trim().toLowerCase();
  if (!viewer) return [];
  if (!options.channelsReady || !options.accessibleChannels) return [];

  const allowedChannels = accessibleSignalChannelIds(options.accessibleChannels);
  if (allowedChannels.size === 0) return [];

  const bySignalId = new Map<string, ProjectedSignalInboxItem>();

  for (const signal of signals) {
    // 담당 사람 본인만 받는다(다른 멤버·채널 전체 재알림 0회).
    if (signal.assignedHumanId.trim().toLowerCase() !== viewer) continue;

    // 현재 채널 멤버 자격을 잃었거나 보관된 채널의 신호는 즉시 숨긴다.
    const hasChannelAccess = allowedChannels.has(normalizedId(signal.channelId));
    if (!hasChannelAccess) continue;

    const classified = classifySignalEscalation(signal, options.nowMs);
    if (classified === null) continue;

    const key = signal.signalId.trim().toLowerCase();
    if (key === "") continue;

    const addressPolicy = signalAddressActionPolicy({
      role: options.viewerRole,
      memberKind: options.viewerMemberKind,
      hasChannelAccess,
      rosterReady: options.rosterReady,
      rosterError: options.rosterError,
    });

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
      canClaim: !classified.settled && signalHandoffActionAvailable(options.handoffApiAvailable),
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
