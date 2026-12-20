import { describe, expect, it } from 'vitest';
import { createMessageService, loadMessageCatalog } from '../../i18n';
import {
  PROVIDER_LINK_DIAGNOSTIC_KEYS,
  PROVIDER_LINK_DIAGNOSTIC_UNKNOWN_KEY,
  providerLinkDiagnosticKeys,
  providerLinkDiagnosticLines,
} from './linkDiagnostics';

// 팀 AI 키의 진단 줄(#7281): 서버의 영어 운영 문장은 화면에 나가지 않는다. 아는 문장은 사전 문장,
// 모르는 것은 몇 개가 와도 일반 문장 한 줄.

const MASK_MISSING = 'model vault masked state not recorded';
const LOCALES = ['ko-KR', 'en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const;

describe('providerLinkDiagnosticKeys', () => {
  it('아는 서버 문장은 저마다 제 열쇠로 옮긴다(일반 문장으로 떨어지지 않는다)', () => {
    const sentences = Object.keys(PROVIDER_LINK_DIAGNOSTIC_KEYS);
    expect(sentences).toHaveLength(11);
    const keys = providerLinkDiagnosticKeys(sentences);
    expect(keys).toEqual(sentences.map((line) => PROVIDER_LINK_DIAGNOSTIC_KEYS[line]));
    expect(new Set(keys).size).toBe(11);
    expect(keys).not.toContain(PROVIDER_LINK_DIAGNOSTIC_UNKNOWN_KEY);
  });

  it('모르는 문장 · 문자열 아닌 값은 몇 개가 와도 일반 문장 한 줄이다', () => {
    expect(providerLinkDiagnosticKeys(['provider exploded', 'another new server sentence', 42, null, ''])).toEqual([
      PROVIDER_LINK_DIAGNOSTIC_UNKNOWN_KEY,
    ]);
    // 아는 문장과 섞이면 서버 차례를 지키고, 같은 열쇠는 한 번만.
    expect(providerLinkDiagnosticKeys(['provider exploded', MASK_MISSING, MASK_MISSING, 'x'])).toEqual([
      PROVIDER_LINK_DIAGNOSTIC_UNKNOWN_KEY,
      'aiHub.linkDiagnostic.maskMissing',
    ]);
    // 객체 원형의 이름은 아는 문장이 아니다.
    expect(providerLinkDiagnosticKeys(['toString', 'constructor'])).toEqual([PROVIDER_LINK_DIAGNOSTIC_UNKNOWN_KEY]);
  });

  it('배열이 아니면 아무 줄도 없다', () => {
    for (const value of [undefined, null, 'HERMES_API_KEY is missing', {}]) {
      expect(providerLinkDiagnosticKeys(value)).toEqual([]);
    }
  });
});

describe('providerLinkDiagnosticLines', () => {
  it('한국어: 가린 상태 없는 키 · 모르는 진단이 사전 문장으로 서고 서버 문장은 없다', async () => {
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    const lines = providerLinkDiagnosticLines(ko.formatMessage, [MASK_MISSING, 'provider exploded', 'HERMES_API_KEY is missing']);
    expect(lines.map((line) => line.text)).toEqual([
      '이 키의 상태를 아직 확인하지 못했어요. 잠시 뒤 다시 보거나 키를 다시 저장하면 보여요.',
      '이 연결에 확인할 것이 있어요. 서버 기록을 확인해 주세요.',
      'API 키가 없어요.',
    ]);
  });

  it('일곱 언어 모두: 어느 줄에도 서버의 영어 문장이 그대로 나오지 않는다', async () => {
    const sentences = [...Object.keys(PROVIDER_LINK_DIAGNOSTIC_KEYS), 'provider exploded'];
    for (const locale of LOCALES) {
      const service = createMessageService({ messageLocale: locale, catalog: await loadMessageCatalog(locale) });
      const lines = providerLinkDiagnosticLines(service.formatMessage, sentences);
      expect(lines, locale).toHaveLength(12);
      for (const line of lines) {
        expect(line.text, `${locale} ${line.key}`).not.toBe('');
        for (const sentence of sentences) expect(line.text, `${locale} ${line.key}`).not.toContain(sentence);
        expect(line.text, `${locale} ${line.key}`).not.toMatch(/HERMES_|AGENT_PROVIDER_|model vault/);
      }
    }
  });
});
