import { describe, expect, it } from 'vitest';
import { argumentSpecs, messageKeys } from './generated/messages';
import type { MessageKey } from './generated/messages';
import { createMessageService, loadMessageCatalog } from './index';

// 「채널에 추가 요청」 카드 · 창 문장 칸(#7190): 카드 모형(#7183)과 요청 창(#7184)이 읽을 문장을
// 화면보다 먼저 사전에 둔다. 화면 칸은 사전을 고치지 않고 키만 읽으니, 키 · 인자 · 한국어 값을 못 박는다.
const statusKeys = {
  approved: 'hostedAgents.entry.statusApproved',
  declined: 'hostedAgents.entry.statusDeclined',
  withdrawn: 'hostedAgents.entry.statusWithdrawn',
  cancelled: 'hostedAgents.entry.statusCancelled',
} as const satisfies Record<string, MessageKey>;

const newKeys = [
  ...Object.values(statusKeys),
  'hostedAgents.entry.otherHead',
  'hostedAgents.entry.otherDecision',
  'hostedAgents.entry.agentLabel',
  'hostedAgents.entry.cardGuests',
  'hostedAgents.entry.sendUnavailable',
  'hostedAgents.entry.sendConflict',
  'hostedAgents.entry.noChannels',
  'hostedAgents.entry.channelGroup',
] as const satisfies readonly MessageKey[];

const draftLocales = ['ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const;

describe('seat request card and dialog copy (#7190, T-10 · E-1a4)', () => {
  it('pins the Korean card and dialog sentences', async () => {
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    // T-10e · e2 · 물음 E(가): 끝난 뒤 낱말은 「승인됨 · 거부됨」. 거둠 · 취소됨은 시안에 없어 초안.
    expect(ko.formatMessage(statusKeys.approved), 'T-10e').toBe('승인됨');
    expect(ko.formatMessage(statusKeys.declined), 'T-10e2').toBe('거부됨');
    expect(ko.formatMessage(statusKeys.withdrawn), 'draft').toBe('거둠');
    expect(ko.formatMessage(statusKeys.cancelled), 'draft').toBe('취소됨');
    expect(ko.formatMessage('hostedAgents.entry.otherDecision'), 'T-10a3').toBe('공간 관리자가 결정해요.');
    expect(ko.formatMessage('hostedAgents.entry.agentLabel'), 'T-10 rows').toBe('에이전트');
    expect(ko.formatMessage('hostedAgents.entry.cardGuests'), 'T-10 rows').toBe('게스트가 있는 채널이에요.');
    expect(ko.formatMessage('hostedAgents.entry.sendUnavailable'), '404').toBe('요청할 수 없어요.');
    expect(ko.formatMessage('hostedAgents.entry.sendConflict'), '409').toBe('지금은 보낼 수 없어요.');
    expect(ko.formatMessage('hostedAgents.entry.noChannels'), 'E-1a4 empty').toBe('요청할 수 있는 채널이 없어요.');
    expect(ko.formatMessage('hostedAgents.entry.channelGroup'), 'E-1a4').toBe('채널');
  });

  it('picks the object particle from the agent name, with and without a final consonant', async () => {
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    expect(ko.formatMessage('hostedAgents.entry.otherHead', { requester: '사용자', agent: '봇', agentJosa: 'final' }), 'T-10a3')
      .toBe('사용자 님이 봇을 이 채널에 추가하려고 해요');
    expect(ko.formatMessage('hostedAgents.entry.otherHead', { requester: '사용자', agent: '도우미', agentJosa: 'other' }))
      .toBe('사용자 님이 도우미를 이 채널에 추가하려고 해요');
    expect(argumentSpecs['hostedAgents.entry.otherHead']).toEqual({ agent: 'string', agentJosa: 'string', requester: 'string' });
    for (const key of newKeys.filter((k) => k !== 'hostedAgents.entry.otherHead')) {
      expect(argumentSpecs[key], key).toEqual({});
    }
  });

  it('keeps each sentence apart from the requester-only and dialog-only sentences', async () => {
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    // 그 밖의 사람에게 「내 요청은…」 꼬리를 보이지 않는다.
    expect(ko.formatMessage('hostedAgents.entry.otherDecision')).not.toContain('내 요청');
    expect(ko.formatMessage('hostedAgents.entry.otherDecision')).not.toBe(ko.formatMessage('hostedAgents.entry.decision'));
    // 카드 위 손님 줄은 요청 창의 「요청 카드에 그 사실이 보여요」와 다른 문맥이다.
    expect(ko.formatMessage('hostedAgents.entry.cardGuests')).not.toContain('요청 카드');
    expect(ko.formatMessage('hostedAgents.entry.cardGuests')).not.toBe(ko.formatMessage('hostedAgents.entry.guests'));
    // 404 · 409 · 네트워크 실패는 서로 다른 문장이고, 까닭을 짐작해 적지 않는다.
    const failures = ['hostedAgents.entry.sendUnavailable', 'hostedAgents.entry.sendConflict', 'hostedAgents.entry.sendFailed'] as const;
    expect(new Set(failures.map((key) => ko.formatMessage(key))).size).toBe(failures.length);
    // 상태 낱말 넷은 서로 다르고 「승인 기다리는 중」과도 다르다.
    const words = [...Object.values(statusKeys), 'hostedAgents.entry.waiting' as const].map((key) => ko.formatMessage(key));
    expect(new Set(words).size).toBe(words.length);
  });

  it('confirms English and keeps a draft in every other locale', async () => {
    const en = createMessageService({ messageLocale: 'en-US' });
    expect(Object.values(statusKeys).map((key) => en.formatMessage(key))).toEqual(['Approved', 'Declined', 'Withdrawn', 'Cancelled']);
    expect(en.formatMessage('hostedAgents.entry.otherHead', { requester: 'Alex', agent: 'Helper', agentJosa: 'other' }))
      .toBe('Alex wants to add Helper to this channel');
    expect(en.formatMessage('hostedAgents.entry.otherDecision')).toBe('A workspace admin decides.');
    expect(en.formatMessage('hostedAgents.entry.agentLabel')).toBe('Agent');
    expect(en.formatMessage('hostedAgents.entry.cardGuests')).toBe('This channel has guests.');
    expect(en.formatMessage('hostedAgents.entry.sendUnavailable')).toBe('You can’t make this request.');
    expect(en.formatMessage('hostedAgents.entry.sendConflict')).toBe('You can’t send this right now.');
    expect(en.formatMessage('hostedAgents.entry.noChannels')).toBe('There are no channels you can request.');
    expect(en.formatMessage('hostedAgents.entry.channelGroup')).toBe('Channel');
    for (const key of newKeys) expect(messageKeys).toContain(key);
    for (const locale of draftLocales) {
      const catalog = await loadMessageCatalog(locale);
      for (const key of newKeys) expect(Object.hasOwn(catalog, key), `${locale} ${key}`).toBe(true);
    }
  });
});
