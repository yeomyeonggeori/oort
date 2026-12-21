import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';

// =============================================================================
// #7601: 폰 시험 파일에 로컬 `function deferred` · `Deferred` 타입을
// 다시 선언하지 못하게 막는다. 공용 `@momo/core/testkit`의 `createDeferred`를 쓴다.
// =============================================================================

const TESTS_ROOT = __dirname;
const CODE_FILE = /\.[cm]?[jt]sx?$/;

function scriptKindOf(fileName: string): ts.ScriptKind {
  if (fileName.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (fileName.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function findLocalDeferredDeclarations(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const hits: string[] = [];
  const lineOf = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'deferred') {
      hits.push(`${fileName}:${lineOf(node)} (function deferred)`);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'deferred' &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      hits.push(`${fileName}:${lineOf(node)} (const deferred = function)`);
    } else if (
      (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
      node.name.text === 'Deferred'
    ) {
      hits.push(`${fileName}:${lineOf(node)} (type Deferred)`);
    }
    ts.forEachChild(node, visit);
  };

  visit(source);
  return hits;
}

function scanDir(root: string, rel = '', state = {scanned: 0, hits: [] as string[]}): {
  scanned: number;
  hits: string[];
} {
  for (const entry of fs.readdirSync(path.join(root, rel), {withFileTypes: true})) {
    const fileRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      scanDir(root, fileRel, state);
      continue;
    }
    if (!CODE_FILE.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
    state.scanned += 1;
    const text = fs.readFileSync(path.join(root, fileRel), 'utf8');
    state.hits.push(...findLocalDeferredDeclarations(fileRel, text));
  }
  return state;
}

describe('공용 testkit createDeferred 강제 (#7601)', () => {
  it('로컬 function deferred · 함수 식 · Deferred 타입 선언을 AST로 잡아낸다', () => {
    const sample = [
      'interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; }',
      'function deferred<T>() { return {} as Deferred<T>; }',
      "describe('nested', () => {",
      '  function deferred() { return {promise: Promise.resolve()}; }',
      '  void deferred;',
      '});',
      'const deferred = function () { return {promise: Promise.resolve()}; };',
      'type Deferred = { promise: Promise<void> };',
    ].join('\n');

    expect(findLocalDeferredDeclarations('probe.test.ts', sample)).toEqual([
      'probe.test.ts:1 (type Deferred)',
      'probe.test.ts:2 (function deferred)',
      'probe.test.ts:4 (function deferred)',
      'probe.test.ts:7 (const deferred = function)',
      'probe.test.ts:8 (type Deferred)',
    ]);
  });

  it('createDeferred 가져오기 · 일반 데이터 변수 · 주석 · 문자열은 허용한다', () => {
    const sample = [
      "import {createDeferred} from '@momo/core/testkit';",
      '// function deferred() {}',
      "const note = 'function deferred() {} interface Deferred {}';",
      'const gate = createDeferred<void>();',
      'const deferred: {resolve?: () => void} = {};',
      'function deferredWork() { return gate; }',
      'void note; void deferred; void deferredWork;',
    ].join('\n');

    expect(findLocalDeferredDeclarations('clean.test.ts', sample)).toEqual([]);
  });

  it('폰 시험 파일에 로컬 deferred 재선언이 없다', () => {
    const result = scanDir(TESTS_ROOT);
    expect(result.scanned).toBeGreaterThan(0);
    expect(result.hits).toEqual([]);
  });
});
