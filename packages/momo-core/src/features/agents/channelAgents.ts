import type { Channel, RosterMember } from "../../lib/api";
import { isChannelMember } from "../channels/memberAdd";
import { isTeamOutsideAgent } from "../hostedAgents/channelSeat";
import { isMyExternalAgent } from "../hostedAgents/entry";
import { canOpenChannelAgentInvite, canRequestChannelPersonalAgent, canViewTeamQuickAdd } from "../hostedAgents/quickAdd";
import { idKey, memberFor, type Directory } from "../workspace/directory";
import { agentNameParts } from "./agentOwner";
import { dmListedAgent } from "./dmAdmission";
import type { DmAgentPick } from "./dmAgents";

// =============================================================================
// 채널에서 이름 옆의 ＋로 여는 고르는 목록 (#8126, ADR-0217 증보 3). 사람과의 대화의 목록(`dmAgentPicks`)과 같은 모양이고, 관문은 있는 채널 추가의 것이다:
//
//   팀 에이전트          공간 관리자가 바로 넣는다. 관리자가 아니면 줄이 없고 「관리자에게 말해 주세요」 한 줄이다(`adminOnly`).
//   팀의 바깥 에이전트   같은 길이다. 넣는 것이 그 채널의 허락이라, 무엇을 읽게 되는지 한 줄이 먼저 서야 한다(ADR-0162 증보 20).
//   내 바깥 에이전트     누구나 추가를 요청하고, 채널의 다른 관리자가 정한다(ADR-0229 R91). 관리자의 것도 같다.
//
// 동료의 개인 에이전트와 내 컴퓨터의 개인 에이전트(ADR-0198)는 서지 않는다. 표시는 권한이 아니다 — 서버가 다시 판정한다.
// =============================================================================

/** 고르면 가는 길. 이미 있는 줄에는 없다. */
export type ChannelAgentWay = "seat" | "outside" | "request";

export interface ChannelAgentPick extends DmAgentPick {
  way: ChannelAgentWay | null;
}

export interface ChannelAgents {
  /** 여기 있는 것 → 기다리는 것 → 고를 수 있는 것. 고를 수 있는 것은 팀의 것이 먼저다. */
  picks: ChannelAgentPick[];
  /** 관리자만 넣을 수 있는 팀 에이전트가 더 있다. */
  adminOnly: boolean;
}

const NONE: ChannelAgents = { picks: [], adminOnly: false };
const WAYS: readonly (ChannelAgentWay | null)[] = [null, "seat", "outside", "request"];

export function channelAgents(
  channel: Channel | null | undefined,
  directory: Directory,
  selfId: string,
  {
    waiting = new Set(),
    adding = new Set(),
    onlyMeLabel,
  }: {
    /** 추가를 요청해 허락을 기다리는 내 에이전트. */
    waiting?: ReadonlySet<string>;
    /** 지금 넣고 있는 에이전트. 명부에는 먼저 적히지만, 서버가 받을 때까지는 여기 있는 것이 아니다. */
    adding?: ReadonlySet<string>;
    /** 개인 에이전트 이름표(「나만」). 주면 내 개인 에이전트는 「○○ · 나만」이 된다. */
    onlyMeLabel?: string;
  } = {}
): ChannelAgents {
  const viewer = memberFor(directory, selfId);
  if (
    channel == null ||
    !canOpenChannelAgentInvite(viewer?.role, channel.kind, channel.archivedAtMs !== undefined) ||
    !canRequestChannelPersonalAgent(viewer, channel.id)
  )
    return NONE;
  const admin = canViewTeamQuickAdd(viewer?.role);
  const has = (ids: ReadonlySet<string>, member: RosterMember) => ids.has(member.id) || ids.has(idKey(member.id));
  const picks: ChannelAgentPick[] = [];
  let adminOnly = false;
  const put = (member: RosterMember, state: DmAgentPick["state"], way: ChannelAgentWay | null) =>
    picks.push({
      member,
      state,
      way,
      handle: agentNameParts(directory, member, onlyMeLabel === undefined ? undefined : { viewerId: selfId, onlyMeLabel }).handle ?? null,
    });
  for (const member of directory.members) {
    if (member.kind !== "agent" || member.status !== "active") continue;
    if (isChannelMember(member, channel.id) && !has(adding, member)) {
      put(member, "here", null);
      continue;
    }
    if (!dmListedAgent(member, selfId) || ("personalAgent" in member && member.personalAgent != null)) continue;
    if (isMyExternalAgent(member, selfId)) {
      put(member, has(waiting, member) ? "waiting" : "open", "request");
      continue;
    }
    // 분류가 끝나지 않은 바깥 연결은 누구의 것인지 모른다.
    const outside = member.executionPlace === "external_connection";
    if (outside && !isTeamOutsideAgent(member)) continue;
    if (admin) put(member, "open", outside ? "outside" : "seat");
    else adminOnly = true;
  }
  return {
    picks: (["here", "waiting", "open"] as const).flatMap((state) =>
      WAYS.flatMap((way) => picks.filter((pick) => pick.state === state && pick.way === way))
    ),
    adminOnly,
  };
}

/** 채널의 이름 옆에 ＋를 세울 것인가. 더할 에이전트가 없는 공간 · 게스트 · 보관된 채널 · 들어가 있지 않은 채널에는 없다. */
export const canAddChannelAgent = ({ picks, adminOnly }: ChannelAgents): boolean =>
  adminOnly || picks.some((pick) => pick.state !== "here");
