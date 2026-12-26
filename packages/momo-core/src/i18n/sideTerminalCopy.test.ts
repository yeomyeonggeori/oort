import { describe, expect, it } from 'vitest';
import { argumentSpecs, messageKeys } from './generated/messages';
import type { MessageKey } from './generated/messages';
import { createMessageService, loadMessageCatalog } from './index';

// 대화 옆 터미널의 낱말(#8091, ADR-0190 증보 2026-12-25). 숨기기 · 끝내기 · 나누기에서 빼기는 서로 다른 일이다: 숨기거나 빼면 세션이
// 계속 돌고, 끝내면 멈춘다. 일곱 말 모두에서 세 낱말이 섞이지 않아야 한다.
const locales = ['ko-KR', 'en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const;
const keys = messageKeys.filter((key): key is MessageKey => key.startsWith('desktop.terminal.'));

async function service(messageLocale: (typeof locales)[number]) {
  return createMessageService({ messageLocale, catalog: await loadMessageCatalog(messageLocale) });
}

describe('side terminal copy (#8091)', () => {
  it('pins the Korean words', async () => {
    const ko = await service('ko-KR');
    const words = {
      'desktop.terminal.sessions': '세션',
      'desktop.terminal.hide': '숨기기',
      'desktop.terminal.end': '끝내기',
      'desktop.terminal.askTitle': '실행 중인 세션을 끝낼까요?',
      'desktop.terminal.takeOut': '나누기에서 빼기',
      'desktop.terminal.beside': '나란히 보기',
      'desktop.terminal.splitRow': '좌우로 나누기',
      'desktop.terminal.splitColumn': '위아래로 나누기',
      'desktop.terminal.moveBottom': '아래로 옮기기',
      'desktop.terminal.moveRight': '오른쪽으로 옮기기',
      'desktop.terminal.grow': '키우기',
      'desktop.terminal.shrink': '되돌리기',
      'desktop.terminal.open': '터미널 열기',
      'desktop.terminal.settings': '터미널 설정',
      'desktop.terminal.pill': '내 터미널',
      'desktop.terminal.stateWaiting': '응답 필요',
      'desktop.terminal.stateDone': '끝남',
      'desktop.terminal.startAt': '시작 위치',
      'desktop.terminal.startHome': '홈에서 시작',
      'desktop.terminal.startWorktree': '새 worktree에서 격리',
    } as const;
    for (const [key, value] of Object.entries(words)) expect(ko.formatMessage(key as keyof typeof words), key).toBe(value);
    expect(ko.formatMessage('desktop.terminal.askBody', { name: '셸' })).toBe('「셸」의 일이 멈추고, 이 화면도 지워져요.');
    expect(ko.formatMessage('desktop.terminal.moving', { name: '셸', count: 3 })).toBe('셸 외 3');
    expect(ko.formatMessage('desktop.terminal.reported', { name: 'Codex', josa: 'other' })).toBe('Codex가 알린 상태예요');
    expect(ko.formatMessage('desktop.terminal.reported', { name: 'Grok', josa: 'final' })).toBe('Grok이 알린 상태예요');
  });

  it('has its own words in every locale, with hide, end and remove kept apart', async () => {
    expect(keys.length).toBeGreaterThan(60);
    const english = await loadMessageCatalog('en-US');
    for (const locale of locales) {
      const catalog = (await loadMessageCatalog(locale)) as unknown as Record<string, unknown>;
      for (const key of keys) {
        expect(Object.hasOwn(catalog, key), `${locale} ${key}`).toBe(true);
        const text = JSON.stringify(catalog[key]);
        if (locale !== 'ko-KR') expect(text, `${locale} ${key}`).not.toMatch(/[가-힣]/);
      }
      if (locale !== 'en-US') {
        // 「Terminal」 · 「Sessions」 · 「Shell」처럼 우연히 같은 낱말 셋까지는 있을 수 있다.
        const same = keys.filter((key) => JSON.stringify(catalog[key]) === JSON.stringify((english as unknown as Record<string, unknown>)[key]));
        expect(same.length, `${locale} ${same.join(' ')}`).toBeLessThanOrEqual(3);
      }
      const { formatMessage } = await service(locale);
      const apart = (['hide', 'end', 'takeOut', 'closeTab', 'shrink'] as const).map((word) => formatMessage(`desktop.terminal.${word}`));
      expect(new Set(apart).size, `${locale} ${apart.join(' / ')}`).toBe(apart.length);
    }
  });

  it('keeps the names and counts as arguments', () => {
    for (const key of ['desktop.terminal.askBody', 'desktop.terminal.endNamed', 'desktop.terminal.closeNamed'] as const) {
      expect(argumentSpecs[key], key).toEqual({ name: 'string' });
    }
    expect(argumentSpecs['desktop.terminal.moving']).toEqual({ count: 'number', name: 'string' });
    expect(argumentSpecs['desktop.terminal.sessionLimit']).toEqual({ count: 'number' });
  });

  // 답할 것의 수는 인박스 한 곳에만 있다(ADR-0222 K8). 알약에서 수를 받는 말은 「실행 중」뿐이다.
  it('counts only the running ones in the pill', async () => {
    expect(argumentSpecs['desktop.terminal.stateWaiting']).toEqual({});
    expect(argumentSpecs['desktop.terminal.stateDone']).toEqual({});
    expect(argumentSpecs['desktop.terminal.pillRunning']).toEqual({ count: 'number' });
    for (const locale of locales) {
      const { formatMessage } = await service(locale);
      expect(formatMessage('desktop.terminal.pillRunning', { count: 2 }), locale).toContain('2');
      expect(formatMessage('desktop.terminal.stateWaiting'), locale).not.toMatch(/\d/);
    }
  });
});
