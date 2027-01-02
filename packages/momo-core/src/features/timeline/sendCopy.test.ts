import { CONNECTION_KEYS } from '../connection/copyKeys';
import { describe, expect, it } from 'vitest';
import { createMessageService, loadMessageCatalog, type PlainMessageKey } from '../../i18n';

async function korean() {
  return createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
}

describe('보내기 3판 W-10 · P-1 ~ P-9 (#6883)', () => {
  it('대기와 실패 표시는 대화와 스레드에서 같은 이름을 쓴다', async () => {
    const ko = await korean();
    const labels: [PlainMessageKey, string][] = [
      ['timeline.send.sending', '전송 중'],
      ['chat.pending.sending', '전송 중'],
      ['timeline.send.retrying', '다시 보내는 중'],
      ['timeline.send.waitingOnline', '연결되면 보낼게요'],
      [CONNECTION_KEYS.sendFailed, '보내지 못했어요'],
      [CONNECTION_KEYS.resend, '다시 보내기'],
      ['timeline.send.discard', '지우기'],
      ['timeline.send.showReason', '이유 보기'],
      ['timeline.send.toComposer', '입력창으로'],
      ['timeline.send.toComposerBlocked', '입력창에 쓰던 글이 있어요'],
    ];
    for (const [key, text] of labels) expect(ko.formatMessage(key), key).toBe(text);
  });

  it('P-8의 묶음 줄은 실패한 글 수를 읽는다', async () => {
    const ko = await korean();
    expect(ko.formatMessage('timeline.send.failedCount', { count: 3 })).toBe('3개를 보내지 못했어요');
    expect(ko.formatMessage(CONNECTION_KEYS.resendAll, { count: 3 })).toBe('3개 모두 다시 보내기');
    expect(ko.formatMessage('timeline.send.discardAll')).toBe('모두 지우기');
  });

  it('대화 목록의 연필은 답글이 돌아갈 스레드를 말하고 원글이 없으면 이름을 생략한다', async () => {
    const ko = await korean();
    const en = createMessageService({ messageLocale: 'en-US' });
    expect(ko.formatMessage('timeline.send.toThreadComposerNamed', { name: '작성자' }))
      .toBe('답글을 작성자 님 스레드 입력창으로');
    expect(en.formatMessage('timeline.send.toThreadComposerNamed', { name: 'Author' }))
      .toBe('Return the reply to the composer in Author’s thread');
    expect(ko.formatMessage('timeline.send.toThreadComposer')).toBe('답글을 스레드 입력창으로');
    expect(en.formatMessage('timeline.send.toThreadComposer')).toBe('Return the reply to the thread composer');
  });
});
