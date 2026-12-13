import { describe, expect, it } from 'vitest';
import { argumentSpecs, messageKeys } from './generated/messages';
import type { MessageKey } from './generated/messages';
import { createMessageService, loadMessageCatalog } from './index';

// 레일 문구 칸(#7166): 타일 메뉴 · 확인 창 · 쉬는 타일의 낭독 이름을 화면보다 먼저 사전에 둔다.
// 화면 칸이 사전을 고치지 않고 키만 읽게 하는 약속이라, 키 · 인자 · 한국어 값을 글자 그대로 못 박는다.
const newKeys = [
  'workspace.rail.menuLabel',
  'workspace.rail.removeLocal',
  'workspace.rail.addressCopied',
  'workspace.rail.removeTitle',
  'workspace.rail.removeTitleUnnamed',
  'workspace.rail.removeBody',
  'workspace.rail.removeConfirm',
  'workspace.rail.removeBusy',
  'workspace.rail.removingLabel',
  'workspace.rail.leaveBody',
  'workspace.switch.retryLabel',
  'workspace.switch.reauthLabel',
  'workspace.switch.dismissLabel',
  'workspace.rail.idleUnknownLabel',
  'workspace.rail.idleLoadingLabel',
  'workspace.rail.idleMentionsLabel',
  'workspace.rail.idleUnreadLabel',
  'workspace.rail.idleClearLabel',
  'workspace.rail.idleErrorLabel',
] as const satisfies readonly MessageKey[];

const draftLocales = ['ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const;

describe('workspace rail copy (#7166, K1 ~ K3)', () => {
  it('pins the Korean tile menu, confirm and banner names', async () => {
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    const name = '디자인팀';
    expect(ko.formatMessage('workspace.rail.menuLabel', { name }), 'K1 menu').toBe('디자인팀 메뉴');
    expect(ko.formatMessage('workspace.serverAddress.copyName'), 'K2 item 1').toBe('서버 주소 복사');
    expect(ko.formatMessage('workspace.menu.settings'), 'K2 item 2').toBe('워크스페이스 설정');
    expect(ko.formatMessage('workspace.rail.removeLocal'), 'K2 item 3').toBe('이 기기에서 지우기');
    expect(ko.formatMessage('workspace.menu.leave'), 'K2 item 4').toBe('워크스페이스 나가기');
    expect(ko.formatMessage('workspace.switch.reauthAction'), 'K1 reauth').toBe('다시 로그인');
    expect(ko.formatMessage('workspace.rail.addressCopied', { name }), 'K2 copied').toBe('디자인팀의 서버 주소를 복사했어요');
    expect(ko.formatMessage('workspace.serverAddress.copyFailed'), 'K2 copy failed').toBe('복사하지 못했어요');
    expect(ko.formatMessage('workspace.rail.removeTitle', { name }), 'K2 remove').toBe('이 기기에서 디자인팀 워크스페이스를 지울까요?');
    expect(ko.formatMessage('workspace.rail.removeTitleUnnamed'), 'K2 remove').toBe('이 기기에서 이 워크스페이스를 지울까요?');
    expect(ko.formatMessage('workspace.rail.removeBody'), 'K2 remove')
      .toBe('이 기기에 넣어 둔 로그인과 받아 둔 대화, 쓰다 만 글을 지워요. 멤버 자격은 그대로라 다시 로그인하면 돌아올 수 있어요.');
    expect(ko.formatMessage('workspace.rail.removeConfirm'), 'K2 remove').toBe('지우기');
    expect(ko.formatMessage('workspace.rail.removeBusy'), 'K2 remove').toBe('지우는 중');
    expect(ko.formatMessage('workspace.rail.removingLabel', { name }), 'K1 removing').toBe('디자인팀, 이 기기에서 지우는 중');
    expect(ko.formatMessage('common.action.cancel'), 'K2 cancel').toBe('취소');
    expect(ko.formatMessage('workspace.leave.title', { name }), 'K2 leave').toBe('디자인팀에서 나갈까요?');
    expect(ko.formatMessage('workspace.rail.leaveBody'), 'K2 leave')
      .toBe('나가면 이 워크스페이스의 멤버가 아니게 되고, 이 기기에서도 빠져요. 보낸 메시지는 남아요. 다시 들어오려면 초대가 필요해요.');
    expect(ko.formatMessage('workspace.leave.confirm'), 'K2 leave').toBe('나가기');
    expect(ko.formatMessage('workspace.leave.lastOwner'), 'K2 last owner').toBe('마지막 소유자는 나갈 수 없어요. 먼저 다른 사람에게 소유자를 넘기세요.');
    expect(ko.formatMessage('workspace.switch.retryLabel', { name }), 'K1 banner').toBe('디자인팀 전환 다시 시도');
    expect(ko.formatMessage('workspace.switch.reauthLabel', { name }), 'K1 banner').toBe('디자인팀에 다시 로그인');
    expect(ko.formatMessage('workspace.switch.dismissLabel'), 'K1 banner').toBe('전환 실패 안내 닫기');
  });

  it('names each idle tile state in one sentence, with Korean and English counts', async () => {
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    const en = createMessageService({ messageLocale: 'en-US' });
    const name = '디자인팀';
    expect(ko.formatMessage('workspace.rail.idleUnknownLabel', { name }), 'K1 unknown').toBe('디자인팀, 안 읽은 글 확인 전');
    expect(ko.formatMessage('workspace.rail.idleLoadingLabel', { name }), 'K1 loading').toBe('디자인팀, 안 읽은 글 확인 중');
    expect(ko.formatMessage('workspace.rail.idleUnreadLabel', { name }), 'K1 dot').toBe('디자인팀, 안 읽은 글 있음');
    expect(ko.formatMessage('workspace.rail.idleClearLabel', { name }), 'K1 ready none').toBe('디자인팀, 안 읽은 글 없음');
    expect(ko.formatMessage('workspace.rail.idleErrorLabel', { name }), 'K1 error').toBe('디자인팀, 안 읽은 글을 확인하지 못함');
    for (const count of [1, 3, 1200]) {
      const number = count.toLocaleString('en-US');
      expect(ko.formatMessage('workspace.rail.idleMentionsLabel', { name, count }), 'K1 pill').toBe(`디자인팀, 나를 부른 글 ${number}개`);
      expect(en.formatMessage('workspace.rail.idleMentionsLabel', { name, count }))
        .toBe(`디자인팀, ${number} ${count === 1 ? 'mention' : 'mentions'}`);
    }
    // 확인하지 못한 상태(모름 · 오류)는 「없음」으로 읽히지 않는다(ADR-0227 I-13).
    for (const service of [ko, en]) {
      const clear = service.formatMessage('workspace.rail.idleClearLabel', { name });
      for (const key of ['workspace.rail.idleUnknownLabel', 'workspace.rail.idleLoadingLabel', 'workspace.rail.idleErrorLabel'] as const) {
        expect(service.formatMessage(key, { name })).not.toBe(clear);
      }
    }
    for (const key of ['workspace.rail.idleUnknownLabel', 'workspace.rail.idleLoadingLabel', 'workspace.rail.idleErrorLabel'] as const) {
      expect(en.formatMessage(key, { name })).not.toMatch(/\bno unread\b/i);
      expect(ko.formatMessage(key, { name })).not.toContain('없음');
    }
  });

  it('keeps one argument contract and a draft value in every locale', async () => {
    for (const key of newKeys) expect(messageKeys).toContain(key);
    expect(argumentSpecs['workspace.rail.idleMentionsLabel']).toEqual({ count: 'number', name: 'string' });
    for (const key of ['workspace.rail.menuLabel', 'workspace.rail.addressCopied', 'workspace.rail.removeTitle', 'workspace.rail.removingLabel', 'workspace.switch.retryLabel', 'workspace.switch.reauthLabel', 'workspace.rail.idleUnknownLabel', 'workspace.rail.idleLoadingLabel', 'workspace.rail.idleUnreadLabel', 'workspace.rail.idleClearLabel', 'workspace.rail.idleErrorLabel'] as const) {
      expect(argumentSpecs[key], key).toEqual({ name: 'string' });
    }
    for (const key of ['workspace.rail.removeLocal', 'workspace.rail.removeTitleUnnamed', 'workspace.rail.removeBody', 'workspace.rail.removeConfirm', 'workspace.rail.removeBusy', 'workspace.rail.leaveBody', 'workspace.switch.dismissLabel'] as const) {
      expect(argumentSpecs[key], key).toEqual({});
    }
    for (const locale of draftLocales) {
      const catalog = await loadMessageCatalog(locale);
      for (const key of newKeys) expect(Object.hasOwn(catalog, key), `${locale} ${key}`).toBe(true);
    }
  });
});
