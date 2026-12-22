import { describe, expect, it } from 'vitest';
import { createMessageService, loadMessageCatalog, type MessageKey } from '../../i18n';

// 바깥 에이전트 연결 시안 12-11 2판 X-1 ~ X-7의 글자를 사전 값으로 못 박는다(#6872).
// 왼쪽은 장면, 가운데는 키, 오른쪽은 시안의 한국어 글자 그대로다. 시안 속 지어낸 이름 ·
// 주소 · 시각은 인자로 빠져 있고, 이 시험은 중립 값으로만 채운다.
const SCENES: ReadonlyArray<readonly [scene: string, key: MessageKey, ko: string]> = [
  ['X-0 가', 'hostedAgents.oauthSteps.method', '방법'],
  ['X-0 가', 'hostedAgents.oauthSteps.name', '이름'],
  ['X-0 가', 'hostedAgents.oauthSteps.address', '주소 붙여 넣기'],
  ['X-0 가', 'hostedAgents.oauthSteps.wait', '승인 기다리기'],
  ['X-0 가', 'hostedAgents.oauthSteps.connected', '연결됨'],
  ['X-1a', 'hostedAgents.oauthMethod.title', '어떻게 연결할까요?'],
  ['X-1a', 'hostedAgents.oauthMethod.lead', '다른 곳에서 이미 쓰고 있는 에이전트를 이 팀으로 데려와요. 그쪽 서비스가 받는 방법을 골라요.'],
  ['X-1a', 'hostedAgents.oauthMethod.addressTitle', '주소 한 줄로 연결'],
  ['X-1a', 'hostedAgents.oauthMethod.addressDetail', 'oort 주소를 그쪽 서비스에 붙여 넣고, 뜨는 화면에서 승인하면 끝나요. 옮길 비밀 값이 없어요.'],
  ['X-1a', 'hostedAgents.oauthMethod.recommended', '먼저 권해요'],
  ['X-1a', 'hostedAgents.oauthMethod.credentialTitle', '연결 값을 옮겨서 연결'],
  ['X-1a', 'hostedAgents.oauthMethod.credentialDetail', 'oort가 만든 값을 그쪽 설정에 직접 넣어요. 주소 연결을 받지 않는 서비스일 때 써요.'],
  ['X-1a', 'hostedAgents.oauthMethod.lockedNote', '방법은 연결을 만든 뒤에는 바꿀 수 없어요. 바꾸려면 새로 연결해요.'],
  ['X-1a', 'hostedAgents.oauthMethod.continue', '계속'],
  ['X-1d', 'hostedAgents.oauthMethod.checkFailed', '주소로 연결할 수 있는지 확인하지 못했어요. 연결 값으로는 지금 바로 연결할 수 있어요.'],
  ['X-1a2', 'hostedAgents.oauthName.title', '뭐라고 부를까요?'],
  ['X-1a2', 'hostedAgents.oauthName.lead', '팀원들이 목록과 대화에서 보고, 채널에서 부를 이름이에요.'],
  ['X-1a2', 'hostedAgents.oauthName.nameLabel', '이름'],
  ['X-1a2', 'hostedAgents.oauthName.handleLabel', '채널에서 부르는 이름'],
  ['X-1a2', 'hostedAgents.oauthName.handleHint', '영문 소문자, 숫자, 하이픈, 밑줄로 적어요.'],
  ['X-1a2', 'hostedAgents.oauthName.newAgentNote', '이 연결만 쓰는 새 에이전트가 만들어져요. 이미 있는 에이전트에 덧붙지 않아요.'],
  ['X-1a2', 'hostedAgents.oauthName.back', '이전'],
  ['X-1a2', 'hostedAgents.oauthName.submit', '주소 받기'],
  ['X-2b', 'hostedAgents.oauthName.submitting', '주소를 만드는 중'],
  ['X-2d', 'hostedAgents.oauthName.createFailed', '연결을 만들지 못했어요. 이 서버가 지금은 주소 연결을 받지 않아요. 연결 값으로 하려면 「이전」에서 방법을 다시 골라 주세요.'],
  ['X-2a', 'hostedAgents.oauthAddress.title', '주소를 복사해서 그쪽 서비스에 붙여 넣어요'],
  ['X-2a', 'hostedAgents.oauthAddress.lead', '옮길 것은 이 주소 한 줄뿐이에요.'],
  ['X-2a', 'hostedAgents.oauthAddress.copy', '주소 복사'],
  ['X-2a2', 'hostedAgents.oauthAddress.copied', '복사했어요'],
  ['X-2a', 'hostedAgents.oauthAddress.todoTitle', '그쪽 서비스에서 할 일'],
  ['X-2a', 'hostedAgents.oauthAddress.todoOpen', '설정에서 「커넥터(MCP 서버) 추가」를 열어요.'],
  ['X-2a', 'hostedAgents.oauthAddress.todoPaste', '주소 칸에 붙여 넣어요. 인증을 고르라고 하면 OAuth예요.'],
  ['X-2a', 'hostedAgents.oauthAddress.todoApprove', 'oort 화면이 뜨면 채널을 고르고 승인해요.'],
  ['X-2a', 'hostedAgents.oauthAddress.pasted', '붙여 넣었어요'],
  ['X-2c', 'hostedAgents.oauthAddress.serverUnknown', '이 기기가 연결된 서버 주소를 읽지 못해서 주소를 보여 줄 수 없어요. 설정에서 서버 주소를 확인한 뒤 이 창을 다시 열어 주세요.'],
  ['X-3a', 'hostedAgents.oauthWait.title', '그쪽에서 승인하기를 기다리고 있어요'],
  ['X-3a', 'hostedAgents.oauthWait.lead', '그쪽 서비스가 띄운 oort 화면에서 승인하면 연결돼요. 이 창은 열어 둔 채 다녀와도 돼요.'],
  ['X-3a', 'hostedAgents.oauthWait.timeLeftLabel', '남은 시간'],
  ['X-3a', 'hostedAgents.oauthWait.checkNow', '지금 확인'],
  // 시안은 「확인하는 중」이에요. 진행 낱말 규칙(#1501 · #1511, 코어 문구 게이트)이 「명사 + 중」이라 「확인 중」으로 넣었어요.
  ['X-3b', 'hostedAgents.oauthWait.checking', '확인 중'],
  ['X-3a', 'hostedAgents.oauthWait.copyAgain', '주소 다시 복사'],
  ['X-3a', 'hostedAgents.oauthWait.lockedNote', '승인 전에는 이 에이전트가 아무것도 읽지 못해요.'],
  ['X-3a', 'hostedAgents.oauthWait.closeNote', '닫아도 기다림은 이어져요. 연결 목록에서 다시 열 수 있어요.'],
  ['X-3e', 'hostedAgents.oauthWait.soonNote', '곧 끝나요. 그쪽 화면에서 승인을 마쳐 주세요.'],
  ['X-3d', 'hostedAgents.oauthWait.loadFailedTitle', '연결 상태를 불러오지 못했어요'],
  ['X-3d', 'hostedAgents.oauthWait.loadFailedDetail', '네트워크를 확인하고 다시 시도해 주세요.'],
  ['X-4a', 'hostedAgents.oauthConnected.title', '연결됐어요'],
  ['X-4a', 'hostedAgents.oauthConnected.disconnectNote', '끊고 싶을 때는 에이전트 상세의 「연결 해제」를 눌러요.'],
  ['X-4b', 'hostedAgents.oauthConnected.finishingTitle', '승인을 받았어요. 연결을 마무리하고 있어요'],
  ['X-4c', 'hostedAgents.oauthConnected.noChannelDetail', '승인한 채널이 아직 없어서 부를 곳이 없어요.'],
  ['X-4c', 'hostedAgents.oauthConnected.noChannelNote', '그쪽 승인 화면에서 채널을 고르지 않았어요. 채널을 승인하면 그 채널에서 부를 수 있어요.'],
  ['X-5a', 'hostedAgents.oauthExpired.title', '시간이 지나서 연결되지 않았어요'],
  ['X-5a', 'hostedAgents.oauthExpired.addressKept', '그쪽 서비스에 붙여 둔 주소는 그대로 쓸 수 있어요.'],
  ['X-5a', 'hostedAgents.oauthExpired.noReissue', '주소로 연결할 때는 다시 받을 값이 없어서 「다시 발급」이 없어요.'],
  ['X-5a', 'hostedAgents.oauthExpired.reconnect', '다시 연결하기'],
  ['X-5d', 'hostedAgents.oauthExpired.reissueRejected', '이 연결에는 다시 받을 값이 없어요. 새로 연결해 주세요.'],
  ['X-6c', 'hostedAgents.list.emptyTitle', '아직 연결이 없어요.'],
  ['X-6c', 'hostedAgents.list.emptyDetail', '다른 곳에서 도는 에이전트를 멤버로 들여요.'],
  ['X-6c', 'hostedAgents.list.create', '연결 만들기'],
  ['X-6d', 'hostedAgents.list.loadFailed', '연결 목록을 불러오지 못했어요. 네트워크를 확인하고 다시 시도하세요.'],
  ['X-6a · X-7a', 'hostedAgents.listChip.methodAddress', '주소 연결'],
  ['X-6a · X-7a', 'hostedAgents.listChip.methodCredential', '연결 값'],
  ['X-6a · X-7a', 'hostedAgents.listChip.statusActive', '활성'],
  // 「감지됨」은 안에서 쓰는 말이라 카드와 같은 「승인 필요」로 바꿨다(#8058).
  ['X-6a · X-7a', 'hostedAgents.listChip.statusDetected', '승인 필요'],
  ['X-6a · X-7a', 'hostedAgents.listChip.statusPending', '연결 대기'],
  ['X-6a', 'hostedAgents.listChip.statusExpired', '만료됨'],
  ['X-6a · X-7a', 'hostedAgents.listChip.methodUnknown', '모름'],
  ['X-6a · X-7a', 'hostedAgents.listChip.statusCleanupPending', '정리 중'],
  ['X-6a · X-7a', 'hostedAgents.listChip.statusDisconnected', '연결 해제됨'],
  ['X-6a', 'hostedAgents.listChip.pendingMeta', '승인을 기다리는 중'],
  ['X-6a', 'hostedAgents.listChip.expiredMeta', '새로 만들어야 해요'],
];

async function services() {
  const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
  const en = createMessageService({ messageLocale: 'en-US' });
  return { ko, en };
}

describe('바깥 에이전트 연결 2판 X-1 ~ X-7의 사전 키 (#6872)', () => {
  it('인자 없는 문장은 시안의 한국어 글자와 글자째 같다', async () => {
    const { ko } = await services();
    for (const [scene, key, text] of SCENES) {
      expect(ko.formatMessage(key as never), `${scene} ${key}`).toBe(text);
    }
  });

  it('기한은 끝나는 때로, 분 · 초는 끼워 넣는 수로 말한다', async () => {
    const { ko, en } = await services();
    expect(ko.formatMessage('hostedAgents.oauthAddress.due', { endsAt: '10:15', minutes: 15 }))
      .toBe('10:15까지 승인을 마쳐 주세요. 15분이 지나면 새로 연결해야 해요.');
    expect(ko.formatMessage('hostedAgents.oauthWait.until', { endsAt: '10:15' })).toBe('10:15까지');
    expect(ko.formatMessage('hostedAgents.oauthWait.remaining', { minutes: 12, seconds: 40 })).toBe('12분 40초 남았어요');
    expect(ko.formatMessage('hostedAgents.oauthWait.remaining', { minutes: 1, seconds: 12 })).toBe('1분 12초 남았어요');
    expect(ko.formatMessage('hostedAgents.oauthWait.remaining', { minutes: 0, seconds: 40 })).toBe('40초 남았어요');
    expect(en.formatMessage('hostedAgents.oauthWait.remaining', { minutes: 1, seconds: 1 })).toBe('1 minute 1 second left');
    expect(en.formatMessage('hostedAgents.oauthWait.remaining', { minutes: 0, seconds: 2 })).toBe('2 seconds left');
    expect(en.formatMessage('hostedAgents.oauthExpired.detail', { minutes: 1 }))
      .toBe('No approval came within 1 minute. Please connect again from the start.');
    expect(en.formatMessage('hostedAgents.oauthExpired.detail', { minutes: 15 }))
      .toBe('No approval came within 15 minutes. Please connect again from the start.');
  });

  it('정분에는 분만 남기고 0이면 기한이 지난 문장을 쓴다', async () => {
    const { ko, en } = await services();
    expect(ko.formatMessage('hostedAgents.oauthWait.remaining', { minutes: 15, seconds: 0 })).toBe('15분 남았어요');
    expect(en.formatMessage('hostedAgents.oauthWait.remaining', { minutes: 1, seconds: 0 })).toBe('1 minute left');
    for (const [locale, wholeMinute] of [
      ['ko-KR', '1분 남았어요'], ['en-US', '1 minute left'], ['ja-JP', '残り1分'],
      ['zh-Hans', '还剩 1 分'], ['zh-Hant', '還剩 1 分'], ['es-419', 'Queda 1 minuto'], ['fr-FR', 'Il reste 1 minute'],
    ] as const) {
      const copy = createMessageService({ messageLocale: locale, catalog: await loadMessageCatalog(locale) });
      expect(copy.formatMessage('hostedAgents.oauthWait.remaining', { minutes: 1, seconds: 0 })).toBe(wholeMinute);
      expect(copy.formatMessage('hostedAgents.oauthWait.remaining', { minutes: 0, seconds: 0 }))
        .toBe(copy.formatMessage('hostedAgents.oauthExpired.title'));
    }
  });

  it('정확한 남은 시간을 모를 때와 기한이 지났을 때의 문장', async () => {
    const { ko } = await services();
    expect(ko.formatMessage('hostedAgents.oauthWait.endsAround', { endsAt: '10:15' })).toBe('10:15쯤 끝나요');
    expect(ko.formatMessage('hostedAgents.oauthWait.estimateNote', { createdAt: '10:00', minutes: 15 }))
      .toBe('이 창을 다시 열어서 정확한 남은 시간은 알 수 없어요. 연결을 만든 때(10:00)에 15분을 더한 때예요.');
    expect(ko.formatMessage('hostedAgents.oauthExpired.detail', { minutes: 15 }))
      .toBe('15분 안에 승인이 오지 않았어요. 처음부터 다시 연결해 주세요.');
    expect(ko.formatMessage('hostedAgents.oauthConnected.finishingDetail', { minutes: 1 }))
      .toBe('그쪽 서비스가 연결을 마치면 바로 바뀌어요. 보통 1분 안에 끝나요.');
  });

  it('이름 · 채널 · 단계는 인자이고, 받침에 따라 조사가 바뀐다', async () => {
    const { ko } = await services();
    expect(ko.formatMessage('hostedAgents.oauthSteps.counter', { current: 3, total: 5, step: '주소 붙여 넣기' }))
      .toBe('3 / 5 · 주소 붙여 넣기');
    expect(ko.formatMessage('hostedAgents.oauthConnected.detail', {
      channels: '#일반, #공지', name: '도우미', handle: 'helper', nameJosa: 'other',
    })).toBe('승인한 채널 #일반, #공지에서 도우미(@helper)를 부를 수 있어요.');
    expect(ko.formatMessage('hostedAgents.oauthConnected.detail', {
      channels: '#일반', name: '봇', handle: 'bot', nameJosa: 'final',
    })).toBe('승인한 채널 #일반에서 봇(@bot)을 부를 수 있어요.');
    expect(ko.formatMessage('hostedAgents.oauthConnected.tryTitle', { channel: '#일반' })).toBe('#일반에서 한번 불러 보세요');
    expect(ko.formatMessage('hostedAgents.oauthConnected.tryAction', { channel: '#일반' })).toBe('#일반에서 불러 보기');
    expect(ko.formatMessage('hostedAgents.oauthConnected.tryDetail', { handle: 'helper', handleJosa: 'other' }))
      .toBe('@helper라고 부르면 그 자리에서 답해요.');
    expect(ko.formatMessage('hostedAgents.oauthConnected.tryDetail', { handle: 'bot', handleJosa: 'final' }))
      .toBe('@bot이라고 부르면 그 자리에서 답해요.');
    expect(ko.formatMessage('hostedAgents.oauthExpired.handleBound', { handle: 'helper', handleJosa: 'other' }))
      .toBe('@helper는 이 연결에 묶여 있어요. 새 연결에는 다른 @이름을 정해요.');
    expect(ko.formatMessage('hostedAgents.oauthExpired.handleBound', { handle: 'bot', handleJosa: 'final' }))
      .toBe('@bot은 이 연결에 묶여 있어요. 새 연결에는 다른 @이름을 정해요.');
  });
});
