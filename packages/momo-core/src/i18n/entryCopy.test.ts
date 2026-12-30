import { describe, expect, it } from 'vitest';
import { messageKeys } from './generated/messages';
import { createMessageService, loadMessageCatalog } from './index';

describe('external agent entry and reaction copy (#6929)', () => {
  it('matches the Korean entry scenes with literal channel and agent values', async () => {
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    expect(ko.formatMessage('hostedAgents.entry.teamAi'), 'E-3a').toBe('팀 AI');
    const agent = '도우미';
    const agentJosa = 'other';
    expect(ko.formatMessage('hostedAgents.entry.requestLabel', { agent, agentJosa }), 'E-5a').toBe('도우미를 채널에 추가 요청');
    const channel = '공지사항';
    const handle = 'bot';
    const owner = '사용자';
    const member = '멤버';
    expect(ko.formatMessage('hostedAgents.entry.channelTitle'), 'E-1a/E-4/E-7').toBe('바깥 에이전트 연결');
    expect(ko.formatMessage('hostedAgents.entry.channelDetail'), 'E-1a/E-7a6').toBe('다른 곳에서 쓰고 있는 내 에이전트를 데려와요. 연결한 뒤 이 채널에 추가를 요청해요.');
    expect(ko.formatMessage('hostedAgents.entry.mine'), 'E-1a/E-2/E-3/E-5').toBe('바깥에서 도는 내 에이전트');
    expect(ko.formatMessage('hostedAgents.entry.request'), 'E-1a/E-5a').toBe('추가 요청');
    expect(ko.formatMessage('hostedAgents.entry.otherOwner', { owner }), 'E-1a/E-7a6').toBe('사용자 님의 개인 에이전트 · 에이전트 소유자만 요청할 수 있어요');
    expect(ko.formatMessage('hostedAgents.entry.channelLead', { channel }), 'E-1a2/E-2a3/E-4a3').toBe('끝나면 #공지사항에 추가 요청으로 이어져요.');
    expect(ko.formatMessage('hostedAgents.entry.connected', { agent, agentJosa, handle }), 'E-1a3/E-3a2/E-7a2').toBe('도우미(@bot)는 지금 나와의 1:1에서 부를 수 있어요. 채널에서는 추가가 승인된 뒤에 불러요.');
    expect(ko.formatMessage('hostedAgents.entry.channelNext', { channel }), 'E-1a3/E-7a2').toBe('#공지사항에 추가를 요청할까요?');
    expect(ko.formatMessage('hostedAgents.entry.channelApproval'), 'E-1a3/E-7a2').toBe('이 채널에 있는 공간 관리자가 승인하면 들어가요. 처음에는 나만 불러요.');
    expect(ko.formatMessage('hostedAgents.entry.channelAction', { channel }), 'E-1a3/E-7a2').toBe('#공지사항에 추가 요청');
    expect(ko.formatMessage('hostedAgents.entry.later'), 'E-1a3/E-7a2').toBe('「내 도구」의 카드에서 나중에 요청해도 돼요.');
    expect(ko.formatMessage('hostedAgents.entry.requestTitle', { agent, agentJosa }), 'E-1a4').toBe('도우미를 채널에 추가해 달라고 요청할까요?');
    expect(ko.formatMessage('hostedAgents.entry.requestDetail'), 'E-1a4').toBe('요청하면 그 채널에 카드 한 장이 올라가요. 그 채널에 있는 공간 관리자가 승인하면 들어가요.');
    expect(ko.formatMessage('hostedAgents.entry.current'), 'E-1a4').toBe('지금 보고 있던 채널이에요.');
    expect(ko.formatMessage('hostedAgents.entry.guests'), 'E-1a4').toBe('게스트가 있는 채널이에요. 요청 카드에 그 사실이 보여요.');
    expect(ko.formatMessage('hostedAgents.entry.notMember'), 'E-1a4').toBe('내가 들어가 있지 않은 채널이라 요청할 수 없어요.');
    expect(ko.formatMessage('hostedAgents.entry.scope'), 'E-1/E-5/E-7a4').toBe('읽는 범위');
    expect(ko.formatMessage('hostedAgents.entry.scopeDetail'), 'E-1/E-5/E-7a4').toBe('채널에 있어도 부를 때만 움직이고, 지난 글은 읽지 않아요.');
    expect(ko.formatMessage('hostedAgents.entry.callers'), 'E-1/E-5/E-7a4').toBe('부를 수 있는 사람');
    expect(ko.formatMessage('hostedAgents.entry.callersDetail'), 'E-1a4').toBe('처음에는 나만 불러요. 들어간 뒤에 채널마다 바꿀 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.selfApproval'), 'E-1a4').toBe('내 요청은 내가 승인할 수 없어요.');
    expect(ko.formatMessage('hostedAgents.entry.send'), 'E-1a4/E-5a3').toBe('요청 보내기');
    expect(ko.formatMessage('hostedAgents.entry.sent', { agent, agentJosa }), 'E-1a5/E-5a4/E-7a4').toBe('도우미를 이 채널에 추가해 달라고 요청했어요');
    expect(ko.formatMessage('hostedAgents.entry.waiting'), 'E-1a5/E-2a2/E-5a4/E-7a4').toBe('승인 기다리는 중');
    expect(ko.formatMessage('hostedAgents.entry.requester'), 'E-1a5/E-7a4').toBe('요청한 사람');
    expect(ko.formatMessage('hostedAgents.entry.personal', { owner }), 'E-1a5/E-7a4').toBe('사용자 님의 개인 에이전트예요. oort 밖의 서비스에서, 사용자 님의 구독으로 돌아요.');
    expect(ko.formatMessage('hostedAgents.entry.initialOwner', { owner }), 'E-1a5/E-7a4').toBe('처음에는 사용자 님만');
    expect(ko.formatMessage('hostedAgents.entry.changeOwner', { owner }), 'E-1a5/E-7a4').toBe('들어온 뒤에 사용자 님이 채널마다 바꿀 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.decision'), 'E-1a5/E-5a4/E-7a4').toBe('내 요청은 내가 승인할 수 없어요. 이 채널의 다른 공간 관리자가 결정해요.');
    expect(ko.formatMessage('hostedAgents.entry.empty'), 'E-1c').toBe('아직 에이전트가 없어요.');
    expect(ko.formatMessage('hostedAgents.entry.emptyDetail'), 'E-1c').toBe('다른 곳에서 쓰고 있는 내 에이전트를 데려와서 이 채널에 추가를 요청할 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.sendFailed'), 'E-1d/E-5d').toBe('요청을 보내지 못했어요. 네트워크를 확인하고 다시 시도하세요.');
    expect(ko.formatMessage('hostedAgents.entry.title'), 'E-2/E-3/E-5/E-7a3').toBe('내 에이전트 연결');
    expect(ko.formatMessage('hostedAgents.entry.detail'), 'E-2/E-3/E-5/E-7a3').toBe('다른 곳에서 쓰고 있는 에이전트를 데려와요.');
    expect(ko.formatMessage('hostedAgents.entry.absentGroup'), 'E-2a/E-5a/E-7a3').toBe('이 채널에 없는 내 에이전트');
    expect(ko.formatMessage('hostedAgents.entry.absent'), 'E-2a/E-7a3').toBe('바깥에서 도는 내 에이전트 · 이 채널에 없어요');
    expect(ko.formatMessage('hostedAgents.entry.addToChannel'), 'E-2a/E-7a3').toBe('채널에 추가 요청');
    expect(ko.formatMessage('hostedAgents.entry.owner', { owner }), 'E-2a').toBe('사용자 님의 개인 에이전트');
    expect(ko.formatMessage('hostedAgents.entry.ownerOnly', { owner }), 'E-2a').toBe('사용자 님만');
    expect(ko.formatMessage('hostedAgents.entry.notice', { agent, agentJosa }), 'E-2a2').toBe('도우미를 이 채널에 추가해 달라고 요청했어요. 승인되면 여기서 부를 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.none'), 'E-2c').toBe('이 채널에서 부를 수 있는 에이전트가 없어요.');
    expect(ko.formatMessage('hostedAgents.entry.loadFailed'), 'E-2d').toBe('내 에이전트를 불러오지 못했어요.');
    expect(ko.formatMessage('hostedAgents.entry.dmLead'), 'E-3 초안').toBe('끝나면 1:1 열기로 이어져요.');
    expect(ko.formatMessage('hostedAgents.entry.dmNext'), 'E-3a2').toBe('1:1에서 바로 써 보세요');
    expect(ko.formatMessage('hostedAgents.entry.dmDetail'), 'E-3a2').toBe('나와의 1:1은 승인 없이 열려요. 멘션 없이 써도 답해요.');
    expect(ko.formatMessage('hostedAgents.entry.dmAction', { agent, agentJosa }), 'E-3a2').toBe('도우미와 1:1 열기');
    expect(ko.formatMessage('hostedAgents.entry.dmHint'), 'E-3a2').toBe('채널에 들이려면 「내 도구」의 카드에서 추가를 요청해요.');
    expect(ko.formatMessage('hostedAgents.entry.palette'), 'E-3k').toBe('다른 곳에서 쓰고 있는 에이전트를 데려와요');
    expect(ko.formatMessage('hostedAgents.entry.slash'), 'E-3k').toBe('/에이전트');
    expect(ko.formatMessage('hostedAgents.entry.slashHint'), 'E-3k').toBe('내 에이전트 연결 · 메시지로 보내지 않아요');
    expect(ko.formatMessage('hostedAgents.entry.opening'), 'E-3b').toBe('여는 중');
    expect(ko.formatMessage('hostedAgents.entry.openFailed'), 'E-3d').toBe('1:1을 열지 못했어요. 연결은 끝났어요. 네트워크를 확인하고 다시 시도하세요.');
    expect(ko.formatMessage('hostedAgents.entry.cardDetail'), 'E-4a/E-5e/E-7a5').toBe('다른 곳에서 쓰고 있는 내 에이전트를 데려와요.');
    expect(ko.formatMessage('timeline.commandSuggest.settingsOpen'), 'E-4a/E-7a5').toBe('열기');
    expect(ko.formatMessage('timeline.commandSuggest.onlyMe'), 'E-4a/E-7a5').toBe('나에게만 조작돼요');
    expect(ko.formatMessage('hostedAgents.entry.otherSuggestion', { member }), 'E-4a2').toBe('멤버에게 「바깥 에이전트 연결」 카드를 제안했어요');
    expect(ko.formatMessage('hostedAgents.entry.desktop'), 'E-5a').toBe('데스크탑에서 해요');
    expect(ko.formatMessage('hostedAgents.entry.guideTitle'), 'E-5a2').toBe('연결은 데스크탑에서 해요');
    expect(ko.formatMessage('hostedAgents.entry.guideReason'), 'E-5a2').toBe('그쪽 서비스 설정에 주소를 붙여 넣고 승인하는 걸음이라, 폰에서는 시작하지 않아요.');
    expect(ko.formatMessage('hostedAgents.entry.guideChannel'), 'E-5a2').toBe('데스크탑 앱에서 이 채널을 열어요.');
    expect(ko.formatMessage('hostedAgents.entry.guideMention'), 'E-5a2').toBe('입력 칸에 @를 치고 맨 아래 「내 에이전트 연결」을 눌러요.');
    expect(ko.formatMessage('hostedAgents.entry.guideCard'), 'E-5a2').toBe('코메토에게 「내 에이전트 연결해 줘」라고 써 두면, 데스크탑에서 그 카드로 바로 시작할 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.phoneRequest', { agent, agentJosa, channel }), 'E-5a3').toBe('도우미를 #공지사항에 추가해 달라고 요청할까요?');
    expect(ko.formatMessage('hostedAgents.entry.initialMe'), 'E-5a3/E-5a4').toBe('처음에는 나만');
    expect(ko.formatMessage('hostedAgents.entry.phoneApproval'), 'E-5a3').toBe('이 채널에 있는 공간 관리자가 승인하면 들어가요. 내 요청은 내가 승인할 수 없어요.');
    expect(ko.formatMessage('hostedAgents.entry.phoneAgent', { agent, handle }), 'E-5a4').toBe('도우미 @bot · 내 개인 에이전트, oort 밖의 서비스에서 돌아요');
    expect(ko.formatMessage('hostedAgents.entry.phoneSuggested'), 'E-5e').toBe('코메토가 제안했어요');
    expect(ko.formatMessage('hostedAgents.entry.phoneCard'), 'E-5e').toBe('연결은 데스크탑에서 해요. 데스크탑에서 이 카드를 열면 바로 시작할 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.disabledMember'), 'E-6a').toBe('지금은 멤버가 개인용 외부 에이전트를 연결할 수 없어요. 워크스페이스 소유자나 관리자가 허용하면 연결할 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.disabledAdmin'), 'E-6a2').toBe('멤버의 개인용 외부 에이전트 연결이 꺼져 있어요. 켜면 나와 다른 멤버가 각자 에이전트를 연결할 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.settings'), 'E-6a2').toBe('연결 설정 열기');
    expect(ko.formatMessage('hostedAgents.entry.teamHint'), 'E-6a2').toBe('팀 모두가 부르는 연결은 지금처럼 AI 화면의 「외부 연결」에서 만들어요.');
    expect(ko.formatMessage('hostedAgents.entry.registration'), 'E-6 설정').toBe('멤버가 「나만」 쓰는 외부 에이전트를 연결하도록 허용');
    expect(ko.formatMessage('hostedAgents.entry.memberHint'), 'E-6d').toBe('채널에 멤버를 추가하는 것은 소유자·관리자가 해요. 내 에이전트는 추가를 요청할 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.lockedCard'), 'E-6e').toBe('소유자·관리자가 켜면 여기서 시작할 수 있어요.');
    expect(ko.formatMessage('hostedAgents.entry.offline'), 'E-6f').toBe('오프라인이라 지금은 연결을 시작할 수 없어요.');
    expect(ko.formatMessage('hostedAgents.entry.connected', { agent: '봇', agentJosa: 'final', handle })).toBe('봇(@bot)은 지금 나와의 1:1에서 부를 수 있어요. 채널에서는 추가가 승인된 뒤에 불러요.');
    expect(ko.formatMessage('hostedAgents.entry.requestLabel', { agent: '봇', agentJosa: 'final' })).toBe('봇을 채널에 추가 요청');
    expect(ko.formatMessage('hostedAgents.entry.dmAction', { agent: '봇', agentJosa: 'final' })).toBe('봇과 1:1 열기');
    expect(ko.formatMessage('hostedAgents.entry.sent', { agent: '봇', agentJosa: 'final' })).toBe('봇을 이 채널에 추가해 달라고 요청했어요');
    const en = createMessageService({ messageLocale: 'en-US' });
    expect(en.formatMessage('hostedAgents.entry.requestLabel', { agent, agentJosa })).toBe('Request to add 도우미 to the channel');
    expect(en.formatMessage('hostedAgents.entry.slash')).toBe('/agent');
    expect(en.formatMessage('hostedAgents.entry.phoneRequest', { agent, agentJosa, channel }))
      .toBe('Request to add 도우미 to #공지사항?');
  });

  it('uses the shared suggestion heading and leaves model replies out of the catalog', async () => {
    for (const key of ['reply', 'disabledReply', 'guestReply', 'suggested']) {
      expect(messageKeys).not.toContain(`hostedAgents.entry.${key}`);
    }
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    expect(ko.formatMessage('timeline.commandSuggest.head', { name: '도우미', josa: 'other' }), 'E-4a/E-7a5').toBe('도우미가 제안했어요');
    expect(ko.formatMessage('timeline.commandSuggest.head', { name: '봇', josa: 'final' })).toBe('봇이 제안했어요');
  });

  it('renders the R-7 count, singular and plural accessible names, and collapse action', async () => {
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    const en = createMessageService({ messageLocale: 'en-US' });
    for (const count of [1, 2, 1000]) {
      const number = count.toLocaleString('en-US');
      for (const service of [ko, en]) {
        expect(service.formatMessage('chat.row.reactionMore', { count })).toBe(`+${number}`);
      }
      expect(ko.formatMessage('chat.row.reactionMoreLabel', { count })).toBe(`반응 ${number}개 더 보기`);
      expect(en.formatMessage('chat.row.reactionMoreLabel', { count }))
        .toBe(`Show ${number} more ${count === 1 ? 'reaction' : 'reactions'}`);
    }
    expect(ko.formatMessage('chat.row.reactionCollapse')).toBe('접기');
    expect(ko.formatMessage('chat.row.reactionCollapseLabel')).toBe('반응 접기');
    expect(en.formatMessage('chat.row.reactionCollapse')).toBe('Collapse');
    expect(en.formatMessage('chat.row.reactionCollapseLabel')).toBe('Collapse reactions');
  });
});
