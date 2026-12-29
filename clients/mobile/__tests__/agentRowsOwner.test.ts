import {createLocaleService} from '@momo/core/i18n';
import type {RosterMember} from '@momo/core/lib/api';

import {agentRowMeta, buildAgentRows} from '../src/features/agents/rows';

// 에이전트 목록의 둘째 줄이 주인으로 시작한다(#8092). 판정은 코어 `agentOwnerName` 하나다.

const formatMessage = createLocaleService({requestedLocale: 'ko-KR', systemLocale: 'ko-KR'} as never).formatMessage;
const row = (id: string, displayName: string, over: Partial<RosterMember> = {}): RosterMember => ({
  id, workspaceId: 'w', kind: 'agent', status: 'active', displayName, handle: id, paused: false,
  channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over,
});
const brought = {brain: 'external', executionPlace: 'external_connection'} as const;

it('두 사람의 뮤즈는 주인으로 갈리고, 코메토의 줄은 지금 그대로다', () => {
  const rows = buildAgentRows({
    members: [
      row('seoyeon', '이서연', {kind: 'human'}), row('doyun', '박도윤', {kind: 'human'}),
      row('seoyeon-muse', '뮤즈', {...brought, ownerHumanId: 'seoyeon'}), row('doyun-muse', '뮤즈', {...brought, ownerHumanId: 'doyun'}),
      row('cometto', '코메토', {defaultIdentity: true, ownerHumanId: 'seoyeon'}),
    ],
    channels: [], dms: [], sessions: undefined, formatMessage,
  });
  const said = Object.fromEntries(rows.map(one => [one.handle, agentRowMeta(one).split(' · ')[0]]));
  expect(said['seoyeon-muse']).toBe('이서연');
  expect(said['doyun-muse']).toBe('박도윤');
  expect(rows.find(one => one.handle === 'cometto')?.ownerName).toBeNull();
  expect(rows.find(one => one.handle === 'doyun-muse')?.accessibilityLabel).toContain('박도윤');
});

it('개인(classification=personal) 비서는 주인에게 「○○ · 나만」, 남에게는 주인 이름만 적는다', () => {
  const members = [
    row('seoyeon', '이서연', {kind: 'human'}),
    row('doyun', '박도윤', {kind: 'human'}),
    row('seoyeon-muse', '뮤즈', {
      ...brought,
      ownerHumanId: 'seoyeon',
      classification: 'personal',
      classificationStatus: 'classified',
      callableBy: 'everyone',
    }),
  ];
  const ownView = buildAgentRows({members, channels: [], dms: [], sessions: undefined, formatMessage, viewerId: 'seoyeon'});
  const peerView = buildAgentRows({members, channels: [], dms: [], sessions: undefined, formatMessage, viewerId: 'doyun'});
  const onlyMe = formatMessage('hostedAgents.invite.scopePersonal');
  expect(agentRowMeta(ownView[0]).split(' · ').slice(0, 2)).toEqual(['이서연', onlyMe]);
  expect(agentRowMeta(peerView[0])).toMatch(/^이서연 · /);
  expect(agentRowMeta(peerView[0])).not.toContain(onlyMe);
});
