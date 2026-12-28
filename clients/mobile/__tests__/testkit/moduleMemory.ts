import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {dirname, join, relative} from 'node:path';
import * as ts from 'typescript';

// =============================================================================
// 모듈에 남는 메모리를 코드에서 찾는다 (#4289, ADR-0227 D5).
//
// 화면이 내려가도 모듈 맨 위의 값은 앱이 꺼질 때까지 산다. 계정이 둘이면 그것이 앞 계정의 것을 다음 계정의 화면으로 나르는 길이 된다. 여기서 세는 것:
//   · 맨 위의 `let` · `var` 가운데 값이 다시 정해지는 것
//   · 맨 위의 `const` 가운데 속이 바뀌는 것(`.set` · `.add` · `.push` · 칸에 적기 …), 속에 값을 드는 물건(`new 무엇()` · `create…Store()` · `create…Memory()`)
// 세지 않는 것: 부를 함수만 드는 목록(듣는 이는 화면이 내려가며 스스로 빠진다)과, 물건을 열쇠로 쓰는 약한 지도(물건과 함께 사라진다).
//
// 보는 곳은 폰의 `src` 와 `App.tsx`, 그리고 폰이 실제로 가져다 쓰는 코어다.
// =============================================================================

const APP = join(__dirname, '../..');
const CORE = join(APP, '../../packages/momo-core/src');
const SKIP = /(?:^|\/)(?:testing|testkit|__tests__|__fixtures__|generated)(?:\/|$)|\.(?:test|spec|stories|d)\.[cm]?[jt]sx?$/;
const CHANGES = new Set(['set', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill']);
/** 한 번 지으면 바뀌지 않거나, 바뀌면 위의 규칙에 걸리는 것들. */
const PLAIN = /^(?:Map|Set|Array|RegExp|Date|URL|Error|TextEncoder|TextDecoder|Uint8Array|Uint32Array|Promise|Intl\.\w+)$/;
const HOLDER = /^create\w*(?:Store|Memory|Cache|Bus)$/;

function sources(root: string, rel = ''): string[] {
  return readdirSync(join(root, rel), {withFileTypes: true}).flatMap(entry => {
    const path = join(rel, entry.name);
    if (SKIP.test(entry.isDirectory() ? `${path}/` : path)) return [];
    if (entry.isDirectory()) return sources(root, path);
    return /\.tsx?$/.test(path) ? [join(root, path)] : [];
  });
}

const parse = (path: string) => ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** 이 파일이 실행 중에 가져오는 코어 파일들. 꼴만 가져오는 것은 실행 때 없다. */
function coreImports(source: ts.SourceFile): string[] {
  const found: string[] = [];
  const add = (spec: string) => {
    const base = spec.startsWith('@momo/core/') ? join(CORE, spec.slice(11)) : spec.startsWith('.') ? join(dirname(source.fileName), spec) : null;
    const hit = base && ['.ts', '.tsx', '/index.ts', '/index.tsx'].map(end => base + end).find(path => existsSync(path));
    if (hit && hit.startsWith(CORE)) found.push(hit);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) add(node.moduleSpecifier.text);
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) add(node.moduleSpecifier.text);
    const [first] = ts.isCallExpression(node) ? node.arguments : [];
    if (ts.isCallExpression(node) && first && ts.isStringLiteral(first) && /^(?:import|require)$/.test(node.expression.getText(source))) add(first.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function bare(node: ts.Expression | undefined): ts.Expression | undefined {
  let at = node;
  while (at && (ts.isAsExpression(at) || ts.isParenthesizedExpression(at) || ts.isNonNullExpression(at) || ts.isSatisfiesExpression(at))) at = at.expression;
  return at;
}

/** `a.b[c].d` 의 `a`. */
function rootName(node: ts.Expression): string | null {
  let at = bare(node);
  while (at && (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at))) at = bare(at.expression);
  return at && ts.isIdentifier(at) ? at.text : null;
}

/** 이 파일에서 다시 정해지거나 속이 바뀌는 이름들. */
function changed(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const mark = (node: ts.Expression) => {
    const name = rootName(node);
    if (name !== null) names.add(name);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      // 부품의 이름표는 값이 아니다.
      if (!(ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'displayName')) mark(node.left);
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) mark(node.operand);
    if (ts.isDeleteExpression(node)) mark(node.expression);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && CHANGES.has(node.expression.name.text)) mark(node.expression.expression);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

/** 부를 함수만 드는 목록인가. */
const holdsCallbacks = (init: ts.NewExpression, source: ts.SourceFile): boolean =>
  (init.typeArguments ?? []).some(type => /(?:=>)|Listener\b/.test(type.getText(source)));

export function memoryIn(source: ts.SourceFile): string[] {
  const touched = changed(source);
  return source.statements.flatMap(statement => {
    if (!ts.isVariableStatement(statement)) return [];
    return statement.declarationList.declarations.flatMap(({name, initializer}) => {
      if (!ts.isIdentifier(name)) return [];
      const init = bare(initializer);
      const made = init && (ts.isNewExpression(init) || ts.isCallExpression(init)) ? init.expression.getText(source) : '';
      if (/^Weak(?:Map|Set)$/.test(made)) return [];
      if (init && ts.isNewExpression(init) && holdsCallbacks(init, source)) return [];
      const holder = init !== undefined && (ts.isNewExpression(init) ? !PLAIN.test(made) : HOLDER.test(made));
      return touched.has(name.text) || holder ? [name.text] : [];
    });
  });
}

export const memoryOf = (code: string): string[] => memoryIn(ts.createSourceFile('t.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));

/** 파일마다의 이름. 코어의 파일은 `core:` 로 시작한다. */
export function moduleMemory(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const seen = new Set<string>();
  const waiting = [join(APP, 'App.tsx'), ...sources(join(APP, 'src'))];
  for (let path = waiting.pop(); path !== undefined; path = waiting.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    const source = parse(path);
    waiting.push(...coreImports(source));
    const names = memoryIn(source);
    if (names.length > 0) out[path.startsWith(CORE) ? `core:${relative(CORE, path)}` : relative(join(APP, 'src'), path)] = names;
  }
  return out;
}
