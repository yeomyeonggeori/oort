import type { PlainMessageKey } from "../../i18n/keys";
import { uuidEq, type MembershipRole, type RosterMember } from "../../lib/api";

// ADR-0162 증보 14 EN1. DM과 그룹 DM은 채널 자리에 null을 넘긴다.
export type ExternalAgentStart =
  | { source: "channel"; channelId: string }
  | { source: "dm"; channelId: null }
  | { source: "mention" | "command" | "card"; channelId: string | null };

export function externalAgentEntry(input: {
  role: MembershipRole | undefined;
  registrationEnabled: boolean | undefined;
  device: "phone" | "desktop";
  start: ExternalAgentStart;
}) {
  const { role, registrationEnabled, device, start } = input;
  if (!role || role === "guest" || registrationEnabled === undefined ||
      (device === "phone" && start.source === "channel")) {
    return { kind: "hidden" } as const;
  }
  if (!registrationEnabled) {
    const admin = role === "owner" || role === "admin";
    const reasonKey: PlainMessageKey = admin ? "hostedAgents.entry.disabledAdmin"
      : start.source === "card" ? "hostedAgents.entry.lockedCard"
      : "hostedAgents.entry.disabledMember";
    return {
      kind: "locked",
      reasonKey,
      actionKey: admin ? "hostedAgents.entry.settings" : null,
    } as const;
  }
  if (device === "phone") {
    return {
      kind: "desktopRequired",
      reasonKey: start.source === "card" ? "hostedAgents.entry.phoneCard" : "hostedAgents.entry.desktop",
    } as const;
  }
  // EN3. 시작 채널은 연결 뒤 요청의 초깃값으로만 쓴다.
  return {
    kind: "open",
    start,
    next: start.channelId === null
      ? { kind: "openDm", leadKey: "hostedAgents.entry.dmLead" }
      : { kind: "requestAddition", channelId: start.channelId, leadKey: "hostedAgents.entry.channelLead" },
  } as const;
}

/** 내가 이어 둔 바깥 에이전트. 팀 에이전트(초대로 들인 것)는 이은 사람이 나여도 내 것이 아니다. 분류를 주지 않는 옛 서버에서는 지금처럼 내 것이다. */
export function isMyExternalAgent(member: RosterMember, viewerId: string): boolean {
  return member.kind === "agent" && member.executionPlace === "external_connection" && member.classification !== "team" &&
    typeof member.ownerHumanId === "string" && uuidEq(member.ownerHumanId, viewerId);
}

export function myExternalAgentsOutsideChannel(
  roster: readonly RosterMember[],
  viewerId: string,
  channelId: string | null
): RosterMember[] {
  if (!channelId) return [];
  return roster.filter((member) =>
    member.status === "active" && isMyExternalAgent(member, viewerId) &&
    !member.channelIds.some((id) => uuidEq(id, channelId))
  );
}
