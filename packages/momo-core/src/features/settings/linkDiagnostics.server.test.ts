import { describe, expect, it } from 'vitest';
import { PROVIDER_LINK_DIAGNOSTIC_KEYS } from './linkDiagnostics';

// 서버 문장 ↔ 표 (#7281 검수 r1): 표의 열쇠는 서버가 보내는 문장 그대로여야 한다. Rust 소스에서 문자열을 읽어
// 대조한다 — 표의 오타, 서버 문장 바뀜, 표에 없는 새 진단 문장이 모두 빨강이다.

// Read repository sources in Vitest only, as in channels/model.test.ts.
const nodeModule = (name: string) => import(/* @vite-ignore */ name) as Promise<{
  readFileSync(path: URL, encoding: 'utf8'): string;
}>;
const { readFileSync } = await nodeModule('node:fs');
// eslint-disable-next-line no-restricted-syntax
const root = new URL('../../../../../', (import.meta as unknown as { url: string }).url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

const PROVIDER_RS = 'server-rust/crates/momo-settings/src/provider.rs';
const PROVIDER_LINK_RS = 'server-rust/bins/momo-server/src/routes/provider_link.rs';

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', '"': '"', "'": "'" };

/** Rust 소스의 문자열 리터럴(주석 밖)을 값으로 푼다. `\` + 줄바꿈은 다음 줄 앞 빈칸까지 지운다(Rust 규칙). */
function rustStringLiterals(source: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 2;
    } else if (ch === 'r' && /^r#*"/.test(source.slice(i, i + 8)) && !/[A-Za-z0-9_]/.test(source[i - 1] ?? '')) {
      const hashes = /^r(#*)"/.exec(source.slice(i))?.[1] ?? '';
      const start = i + 2 + hashes.length;
      const end = source.indexOf('"' + hashes, start);
      out.push(source.slice(start, end));
      i = end + 1 + hashes.length;
    } else if (ch === '"') {
      let value = '';
      i += 1;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\') {
          const next = source[i + 1];
          if (next === '\n') {
            i += 2;
            while (/\s/.test(source[i] ?? '')) i += 1;
            continue;
          }
          value += ESCAPES[next] ?? next;
          i += 2;
          continue;
        }
        value += source[i];
        i += 1;
      }
      out.push(value);
      i += 1;
    } else if (ch === "'") {
      // 글자 리터럴('"' · '\\'') 안의 따옴표를 문자열 시작으로 읽지 않는다. 수명('a)은 그대로 지나간다.
      if (source[i + 1] === '\\') i = source.indexOf("'", i + 3) + 1;
      else if (source[i + 2] === "'") i += 3;
      else i += 1;
    } else {
      i += 1;
    }
  }
  return out;
}

/** `#[cfg(test)]` 앞(제품 코드)만. */
const productPart = (source: string) => source.split('#[cfg(test)]')[0] ?? source;

describe('서버 진단 문장 ↔ 표', () => {
  const providerRs = productPart(read(PROVIDER_RS));
  const providerLinkRs = productPart(read(PROVIDER_LINK_RS));
  const serverLiterals = new Set([...rustStringLiterals(providerRs), ...rustStringLiterals(providerLinkRs)]);
  // #7278(가린 상태 · 금고 닫힘 진단)이 이 트리에 들어오기 전에는 그 두 문장이 아직 서버에 없다. 들어온 뒤에는
  // 상수 이름이 보이므로 이 줄은 저절로 엄격해진다.
  const vaultSentencesLanded = providerLinkRs.includes('MODEL_VAULT_MASK_MISSING');
  const VAULT_SENTENCES = new Set(['model vault envelope unreadable', 'model vault masked state not recorded']);

  it('풀이기가 Rust 줄 이음을 서버와 같게 푼다', () => {
    expect(rustStringLiterals('x("a \\\n     b") // "not \\"this\\""\nlet c = \'"\';')).toEqual(['a b']);
  });

  it('표의 문장은 하나도 빠짐없이 서버 소스에 글자 그대로 있다(오타면 빨강)', () => {
    const missing = Object.keys(PROVIDER_LINK_DIAGNOSTIC_KEYS).filter(
      (sentence) => !serverLiterals.has(sentence) && (vaultSentencesLanded || !VAULT_SENTENCES.has(sentence))
    );
    expect(missing).toEqual([]);
  });

  it('provider.rs의 진단 문장(HERMES_ · AGENT_PROVIDER_로 시작하는 문장)은 모두 표에 있다', () => {
    const sentences = rustStringLiterals(providerRs).filter(
      (value) => /^(HERMES_|AGENT_PROVIDER_)[A-Z_]+ /.test(value)
    );
    // 지금 서버가 내는 아홉 문장(키 둘 · 주소 여섯 · 로컬 주소 목록 하나).
    expect(sentences.length).toBeGreaterThanOrEqual(9);
    expect(sentences.filter((sentence) => !Object.hasOwn(PROVIDER_LINK_DIAGNOSTIC_KEYS, sentence))).toEqual([]);
  });
});
