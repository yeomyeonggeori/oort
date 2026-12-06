import {readdirSync, readFileSync, statSync} from 'fs';
import path from 'path';

import {productionHuddleRuntime} from '../src/features/huddle/productionRuntime';

// 1단계의 약속(#2768): 가짜 통화 런타임은 시험과 측정 표면만 쓰고, 제품 번들(`src/`)에는 통화 부품도 가짜도 들어가지 않는다.
// 실제 앱의 런타임은 `null`(「아직 연결되지 않음」)이라 허들 단추 · 띠 · 참가 단추가 하나도 서지 않는다.

const SRC = path.resolve(__dirname, '../src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe('폰 허들 1단계의 제품 번들', () => {
  it('실제 런타임은 없다(null)', () => {
    expect(productionHuddleRuntime()).toBeNull();
  });

  it('src 어디도 가짜 런타임이나 measure/를 가져오지 않는다', () => {
    const offenders = sourceFiles(SRC).filter(file => {
      const text = readFileSync(file, 'utf8');
      // 주석에서 이름을 말하는 것은 괜찮다 — import · require 줄만 본다.
      return text
        .split('\n')
        .some(row => /^\s*(?:import|export)\b.*from\s+['"].*(?:huddleFakeRuntime|\/measure\/)/.test(row) || /require\(['"].*(?:huddleFakeRuntime|\/measure\/)/.test(row));
    });
    expect(offenders).toEqual([]);
  });

  it('src 어디도 통화 부품(@livekit/*)을 가져오지 않는다 — 네이티브 의존은 2단계 몫이다', () => {
    const offenders = sourceFiles(SRC).filter(file =>
      /from '@livekit\/|from 'livekit-client'|require\('@livekit\//.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it('package.json에 통화 부품이 없다(설치하지 않았다)', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies).filter(name => /livekit/.test(name))).toEqual([]);
  });
});
