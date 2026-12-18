import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const REPO = resolve(WEB, "../..");

function mergeChanges() {
  // PR checkout은 합성 병합 커밋이다. 첫 부모와 비교하고 이름 변경 전 경로도 보존한다.
  const git = (...args) => execFileSync("git", args, { cwd: REPO, encoding: "utf8" });
  git("rev-parse", "--verify", "HEAD^2");
  return git("diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--").split("\0").filter(Boolean);
}

function importsOf(file) {
  const text = readFileSync(resolve(WEB, file), "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  if (source.parseDiagnostics.length) throw new Error(`구문 오류 ${file}`);
  const imports = new Set();
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) imports.add(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      if (!ts.isStringLiteralLike(node.arguments[0])) throw new Error(`동적 경로 ${file}`);
      imports.add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);

  // 브라우저 시험은 HTML 안의 Vite 진입점과 esbuild에 넘기는 TSX 문자열에서도 화면을 가져온다.
  if (file.endsWith(".browser.test.ts")) {
    for (const [, path] of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']((?:@\/|\.\.?\/|\/measure\/)[\w./-]+)["']/g)) {
      imports.add(path);
    }
    for (const [, path] of text.matchAll(/["']\/?((?:src|measure)\/[\w./-]+\.tsx?)["']/g)) {
      imports.add(`/${path}`);
    }
  }

  const dependencies = [];
  for (const specifier of imports) {
    // 코어·패키지·스타일 변경은 그래프에 들어오기 전에 전체로 분류한다.
    if (!/^(?:@\/|\.\.?\/|\/)/.test(specifier)) continue;
    const path = specifier.startsWith("@/") ? resolve(WEB, "src", specifier.slice(2))
      : specifier.startsWith("/") ? resolve(WEB, specifier.slice(1))
      : resolve(WEB, dirname(file), specifier);
    if (/\.(?:css|json|svg|png|woff2?)(?:\?|$)/.test(path)) continue;
    const target = ts.resolveModuleName(path, resolve(WEB, file), {
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowJs: true,
    }, ts.sys).resolvedModule;
    if (!target) throw new Error(`경로 확인 실패 ${file} → ${specifier}`);
    const dependency = relative(WEB, target.resolvedFileName).replaceAll("\\", "/");
    if (dependency.startsWith("../")) throw new Error(`웹 밖 경로 ${specifier}`);
    dependencies.push(dependency);
  }
  return dependencies;
}

export function selectBrowserTests(tests, event, changedFiles = mergeChanges, log = console.log) {
  const full = (reason) => {
    log(`[browser] 전체 ${tests.length}파일 — ${reason}`);
    return tests;
  };
  if (event !== "pull_request") return full(event || "로컬 실행");

  try {
    const changed = new Set();
    for (const path of changedFiles()) {
      if (path.startsWith("docs/")) continue;
      if (!path.startsWith("clients/web/")) return full(`웹 밖 변경 ${JSON.stringify(path)}`);
      const file = path.slice("clients/web/".length);
      // 새 그래프로는 삭제·이동 전의 소비자를 복원할 수 없다.
      if (!existsSync(resolve(WEB, file))) return full(`이전 경로 ${JSON.stringify(path)}`);
      const screen = /^(?:src\/(?:features|app)|measure)\/.+\.tsx?$/.test(file);
      if (!tests.includes(file) && (!screen || file.startsWith("src/features/common/") || /testkit/i.test(file))) {
        return full(`공용 또는 범위 불명 ${JSON.stringify(path)}`);
      }
      changed.add(file);
    }
    if (!changed.size) return full("변경 경로 없음");

    const graph = new Map();
    const reasons = new Map();
    const testsOnly = [...changed].every((file) => tests.includes(file));
    for (const test of tests) {
      const reachable = new Set([test]);
      for (const file of reachable) {
        if (changed.has(file)) {
          reasons.set(test, file);
          break;
        }
        if (testsOnly) break;
        if (!graph.has(file)) graph.set(file, importsOf(file));
        for (const dependency of graph.get(file)) reachable.add(dependency);
      }
    }
    if (!reasons.size) return full("관련 시험 0개");
    for (const [test, file] of reasons) log(`[browser] ${JSON.stringify(test)} ← ${JSON.stringify(file)}`);
    return [...reasons.keys()];
  } catch (error) {
    return full(`선택 오류 ${JSON.stringify(error.message)}`);
  }
}
