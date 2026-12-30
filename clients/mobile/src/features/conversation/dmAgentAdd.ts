import type {RosterMember} from '@momo/core/lib/api';
import {channelDraftKey, seedDraft} from './drafts';

// =============================================================================
// DM 의 「에이전트 추가」가 옛 서버에서 하는 일 (#8126). 글 없이 부르는 길(`POST …/dm-agents`)이 없는 서버에서는 누군가 @이름으로 부르는 글을 보내야 한다
// (ADR-0217). 여기는 그 @이름을 입력창에 넣어 줄 뿐이고, 보내는 것은 사람이다. 누구를 보일지는 코어 `dmAgentPicks` 가 정한다(웹 · 맥과 같다).
// =============================================================================

/** 입력창에 「@핸들 」을 넣는다. 쓰던 글이 있으면 덮지 않고 거짓이다(`seedDraft`). */
export function seedDmAgentMention(channelId: string, agent: Pick<RosterMember, 'handle'>): boolean {
  return seedDraft(channelDraftKey(channelId), `@${agent.handle} `, Date.now(), channelId);
}
