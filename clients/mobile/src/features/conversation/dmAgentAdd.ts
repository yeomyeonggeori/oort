import {dmCallableAgent} from '@momo/core/features/agents/dmAdmission';
import {idKey, type Directory} from '@momo/core/features/workspace/directory';
import type {Channel, RosterMember} from '@momo/core/lib/api';
import {channelDraftKey, seedDraft} from './drafts';

// =============================================================================
// DM 의 「에이전트 추가」 (#8126) — **새 서버 길이 아니다.** 사람끼리의 대화에 에이전트가 들어오는 길은 하나다: 누군가 @이름으로 부르고, 다른
// 사람이 허락하면 자리가 생긴다(ADR-0217). 여기는 그 @이름을 입력창에 넣어 줄 뿐이고, 보내는 것은 사람이다.
// 누구를 보일지는 입력창의 안내(`dmAdmissionHint`)와 같은 조건이다 — 고른 뒤에 안내가 서지 않는 에이전트를 내밀지 않는다.
// =============================================================================

/** 이 DM 에 부를 수 있는데 아직 없는 에이전트. 허락할 다른 사람이 없으면(에이전트와의 1:1) 비어 있다. */
export function dmAgentAddCandidates(
  channel: Channel | null | undefined,
  directory: Directory,
  selfId: string,
): RosterMember[] {
  if (channel?.kind !== 'dm' || channel.archivedAtMs !== undefined) return [];
  const seated = new Set((channel.memberIds ?? []).map(idKey));
  const others = directory.members.some(
    member =>
      member.kind === 'human' &&
      member.status === 'active' &&
      seated.has(idKey(member.id)) &&
      idKey(member.id) !== idKey(selfId),
  );
  if (!others) return [];
  return directory.members.filter(
    member =>
      !seated.has(idKey(member.id)) &&
      dmCallableAgent(member, selfId) &&
      // 내 컴퓨터의 개인 에이전트는 따로 부르는 길이 있다(ADR-0198).
      !('personalAgent' in member && member.personalAgent != null),
  );
}

/** 입력창에 「@핸들 」을 넣는다. 쓰던 글이 있으면 덮지 않고 거짓이다(`seedDraft`). */
export function seedDmAgentMention(channelId: string, agent: Pick<RosterMember, 'handle'>): boolean {
  return seedDraft(channelDraftKey(channelId), `@${agent.handle} `, Date.now(), channelId);
}
