import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// =============================================================================
// #7601: 코어 · 웹 시험 파일에 로컬 `function deferred` · `Deferred` 타입을
// 다시 선언하지 못하게 막는다. 공용 `@momo/core/testkit`의 `createDeferred`를 쓴다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(HERE, "..");
const CORE_SRC = join(HERE, "../../../../packages/momo-core/src");
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_DIR = /(?:^|\/)(?:testing|testkit|__tests__)(?:\/|$)/;
const CODE_FILE = /\.[cm]?[jt]sx?$/;

function scriptKindOf(fileName: string): ts.ScriptKind {
  if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (fileName.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function findLocalDeferredDeclarations(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const hits: string[] = [];
  const lineOf = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "deferred") {
      hits.push(`${fileName}:${lineOf(node)} (function deferred)`);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "deferred" &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      hits.push(`${fileName}:${lineOf(node)} (const deferred = function)`);
    } else if (
      (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
      node.name.text === "Deferred"
    ) {
      hits.push(`${fileName}:${lineOf(node)} (type Deferred)`);
    }
    ts.forEachChild(node, visit);
  };

  visit(source);
  return hits;
}

function scanTree(root: string, tag: string, rel = "", state = { scanned: 0, hits: [] as string[] }): {
  scanned: number;
  hits: string[];
} {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "generated") continue;
      scanTree(root, tag, path, state);
      continue;
    }
    if (!CODE_FILE.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
    if (!TEST_FILE.test(path) && !TEST_DIR.test(path)) continue;
    state.scanned += 1;
    const text = readFileSync(join(root, path), "utf8");
    state.hits.push(...findLocalDeferredDeclarations(`${tag}:${path}`, text));
  }
  return state;
}

describe("공용 testkit createDeferred 강제 (#7601)", () => {
  it("로컬 function deferred · 함수 식 · Deferred 타입 선언을 AST로 잡아낸다", () => {
    const sample = [
      "interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; }",
      "type DeferredAlias = { promise: Promise<void> };",
      "function deferred<T>() { return {} as Deferred<T>; }",
      "describe('nested', () => {",
      "  function deferred() { return { promise: Promise.resolve() }; }",
      "  const deferredArrow = () => null;",
      "  void deferred;",
      "  void deferredArrow;",
      "});",
      "const deferred = () => ({ promise: Promise.resolve() });",
      "type Deferred = { promise: Promise<void> };",
    ].join("\n");

    expect(findLocalDeferredDeclarations("probe.test.ts", sample)).toEqual([
      "probe.test.ts:1 (type Deferred)",
      "probe.test.ts:3 (function deferred)",
      "probe.test.ts:5 (function deferred)",
      "probe.test.ts:10 (const deferred = function)",
      "probe.test.ts:11 (type Deferred)",
    ]);
  });

  it("createDeferred 가져오기 · 일반 데이터 변수 · 주석 · 문자열은 허용한다", () => {
    const sample = [
      'import { createDeferred } from "@momo/core/testkit";',
      "// function deferred() {}",
      'const note = "function deferred() {} interface Deferred {}";',
      "const gate = createDeferred<void>();",
      "const deferred: { resolve?: () => void } = {};",
      "function deferredWork() { return gate; }",
      "void note; void deferred; void deferredWork;",
    ].join("\n");

    expect(findLocalDeferredDeclarations("clean.test.ts", sample)).toEqual([]);
  });

  it("코어와 웹 시험 파일에 로컬 deferred 재선언이 없다", () => {
    const core = scanTree(CORE_SRC, "core");
    const web = scanTree(WEB_SRC, "web");
    expect(core.scanned).toBeGreaterThan(0);
    expect(web.scanned).toBeGreaterThan(0);
    expect([...core.hits, ...web.hits]).toEqual([]);
  });
});
