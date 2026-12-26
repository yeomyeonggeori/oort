import { compileTokensCss } from "./appearance/compileTokensTestKit";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectLocalCssGraph,
  extractTsCssImports,
  parseCssImports,
  readComposedCss,
  readComposedTokensCss,
  readSharedTokensCss,
  SHARED_TOKENS_PATH,
  TOKENS_ENTRY_PATH,
  WEB_ROOT,
} from "../../scripts/lib/cssSource.mjs";

const REPO_ROOT = resolve(WEB_ROOT, "../..");
const MAIN_TSX_PATH = resolve(WEB_ROOT, "src/main.tsx");
const MEASURE_DIR = resolve(WEB_ROOT, "measure");
const FRAGMENT_GATE_SCRIPT = resolve(
  REPO_ROOT,
  "scripts/tests/test_design_preflight_css_fragments.sh"
);
const COMPILED_HARNESS_TESTS: Record<string, string> = {
  "overlayMotion.harness.tsx": resolve(WEB_ROOT, "src/design/ui/overlayMotion.test.ts"),
  "panelMotion.harness.tsx": resolve(WEB_ROOT, "src/design/ui/panelMotion.test.ts"),
  "skel.harness.tsx": resolve(WEB_ROOT, "src/design/skel.test.ts"),
};

function stripTsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(?<!:)\/\/.*$/gm, "");
}

function findCompileCalls(code: string): Array<{ inputExpr: string; optionsExpr: string }> {
  const calls: Array<{ inputExpr: string; optionsExpr: string }> = [];
  const pattern = /\bcompile\s*\(/g;
  for (const match of code.matchAll(pattern)) {
    const startIdx = (match.index ?? 0) + match[0].length;
    let depth = 1;
    let braceDepth = 0;
    let commaIdx = -1;
    let i = startIdx;
    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (ch === '"' || ch === "'" || ch === "`") {
        const q = ch;
        i += 1;
        while (i < code.length) {
          if (code[i] === "\\") {
            i += 2;
            continue;
          }
          if (code[i] === q) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      else if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth -= 1;
      else if (ch === "," && depth === 1 && braceDepth === 0 && commaIdx < 0) {
        commaIdx = i;
      }
      i += 1;
    }
    if (depth !== 0) {
      throw new Error("Unterminated compile(...) call");
    }
    const endIdx = i - 1;
    if (commaIdx < 0) {
      calls.push({
        inputExpr: code.slice(startIdx, endIdx).trim(),
        optionsExpr: "",
      });
    } else {
      calls.push({
        inputExpr: code.slice(startIdx, commaIdx).trim(),
        optionsExpr: code.slice(commaIdx + 1, endIdx).trim(),
      });
    }
  }
  return calls;
}

function resolveCssFileBindings(code: string, runnerDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const urlReadRe =
    /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*readFileSync\s*\(\s*new\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)\s*,\s*["']utf8["']\s*\)/g;
  for (const m of code.matchAll(urlReadRe)) {
    map.set(m[1], resolve(runnerDir, m[2]));
  }
  const directEntryRe =
    /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*readFileSync\s*\(\s*TOKENS_ENTRY_PATH\s*,\s*["']utf8["']\s*\)/g;
  for (const m of code.matchAll(directEntryRe)) {
    map.set(m[1], TOKENS_ENTRY_PATH);
  }
  return map;
}

function resolveDirBindings(code: string, runnerDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const selfDirRe =
    /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*dirname\(\s*fileURLToPath\(\s*import\.meta\.url\s*\)\s*\)/g;
  for (const m of code.matchAll(selfDirRe)) {
    map.set(m[1], runnerDir);
  }
  const relDirRe =
    /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*dirname\(\s*fileURLToPath\(\s*new\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)\s*\)\s*\)/g;
  for (const m of code.matchAll(relDirRe)) {
    map.set(m[1], dirname(resolve(runnerDir, m[2])));
  }
  return map;
}

function assertCompiledHarnessCssWiring(
  runnerSource: string,
  runnerPath: string,
  harnessName: string
): void {
  const code = stripTsComments(runnerSource);
  const runnerDir = dirname(runnerPath);
  const expectedDesignDir = dirname(TOKENS_ENTRY_PATH);

  // 1. 실행 파일이 해당 measure 하네스 파일을 실제로 번들 진입점으로 연결한다.
  expect(
    code,
    `${harnessName} runner must reference measure/${harnessName}`
  ).toMatch(new RegExp(`["']measure/${harnessName.replace(".", "\\.")}["']`));
  expect(
    code,
    `${harnessName} runner must bundle HARNESS via entryPoints`
  ).toMatch(/entryPoints:\s*\[\s*HARNESS\s*\]/);

  // 2. 모든 compile(...) 호출이 tokens.css 원문·design 기준 디렉터리·loadStylesheet를 직접 넘긴다.
  const cssBindings = resolveCssFileBindings(code, runnerDir);
  const dirBindings = resolveDirBindings(code, runnerDir);
  const compileCalls = findCompileCalls(code);
  expect(
    compileCalls.length,
    `${harnessName} runner must call compile(...)`
  ).toBeGreaterThan(0);

  for (const call of compileCalls) {
    const resolvedInput = cssBindings.get(call.inputExpr);
    expect(
      resolvedInput,
      `${harnessName} compile() input "${call.inputExpr}" must be read from ${TOKENS_ENTRY_PATH}`
    ).toBe(TOKENS_ENTRY_PATH);

    const baseMatch = call.optionsExpr.match(/\bbase\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/);
    expect(
      baseMatch,
      `${harnessName} compile() options must specify base directory: ${call.optionsExpr}`
    ).not.toBeNull();
    const resolvedBase = baseMatch ? dirBindings.get(baseMatch[1]) : undefined;
    expect(
      resolvedBase,
      `${harnessName} compile() base "${baseMatch?.[1]}" must resolve to ${expectedDesignDir}`
    ).toBe(expectedDesignDir);

    const loaderMatch = call.optionsExpr.match(
      /\bloadStylesheet\b(?:\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*))?/
    );
    expect(
      loaderMatch,
      `${harnessName} compile() options must pass loadStylesheet: ${call.optionsExpr}`
    ).not.toBeNull();
    const loaderFnName = loaderMatch?.[1] ?? "loadStylesheet";
    const loaderDeclRe = new RegExp(
      `\\bfunction\\s+${loaderFnName}\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n\\}`
    );
    const loaderBody = code.match(loaderDeclRe)?.[1] ?? "";
    expect(
      loaderBody,
      `${harnessName} ${loaderFnName} must resolve tailwindcss and relative local stylesheets`
    ).toContain("tailwindcss/index.css");
    expect(loaderBody, `${harnessName} ${loaderFnName} must read relative imports`).toContain(
      "readFileSync"
    );
  }

  // 3. buildCss 결과를 page.setContent의 <style>로 주입한다.
  expect(code, `${harnessName} runner must compile inside buildCss`).toMatch(
    /\bfunction\s+buildCss\b[\s\S]*?\bcompile\s*\(/
  );
  expect(code, `${harnessName} runner must assign css from buildCss(...)`).toMatch(
    /\bconst\s+css\s*=\s*await\s+buildCss\s*\(/
  );
  expect(code, `${harnessName} runner must inject compiled CSS into <style>`).toContain(
    "<style>${css}</style>"
  );
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "momo-css-source-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("제품과 측정 화면의 스타일 진입점 순서 (#7581)", () => {
  const mainImports = extractTsCssImports(readFileSync(MAIN_TSX_PATH, "utf8"));

  it("제품 진입점(src/main.tsx)이 tokens.css를 첫 스타일로 두고 표현 CSS를 그 뒤에 둔다", () => {
    expect(mainImports).toEqual([
      "@/design/tokens.css",
      "@/features/expressions/expressions.css",
      "@/features/expressions/expressionSet.css",
      "@/features/appIcon/appIconMake.css",
    ]);
  });

  it("모든 측정 화면이 제품과 같은 순서의 진입점을 사용하고 내부 조각을 우회해 가져오지 않는다", () => {
    const harnesses = readdirSync(MEASURE_DIR)
      .filter((name) => name.endsWith(".harness.tsx"))
      .sort();
    expect(harnesses.length).toBeGreaterThan(0);

    for (const name of harnesses) {
      const source = readFileSync(join(MEASURE_DIR, name), "utf8");
      const cssImports = extractTsCssImports(source);

      if (name in COMPILED_HARNESS_TESTS) {
        // esbuild 번들 하네스는 직접 CSS를 import하지 않고 시험이 tokens.css를 Tailwind로 컴파일한다.
        expect(cssImports, `${name} direct CSS imports`).toEqual([]);
        const runnerPath = COMPILED_HARNESS_TESTS[name];
        const runner = readFileSync(runnerPath, "utf8");
        assertCompiledHarnessCssWiring(runner, runnerPath, name);
        continue;
      }

      expect(cssImports[0], `${name} must import @/design/tokens.css first`).toBe(
        "@/design/tokens.css"
      );
      // 제품 진입점(main.tsx)과 같은 상대 순서를 유지한다.
      let lastIndex = -1;
      for (const spec of cssImports) {
        expect(
          spec,
          `${name} must not bypass tokens.css via internal design fragment (${spec})`
        ).not.toMatch(/\/design\/(motion|appearance|styles)\b/);
        const productIndex = mainImports.indexOf(spec);
        expect(
          productIndex,
          `${name} imports unexpected stylesheet outside main.tsx order: ${spec}`
        ).toBeGreaterThan(lastIndex);
        lastIndex = productIndex;
      }
    }
  });

  it("컴파일 하네스 연결 검사는 실제 컴파일 입력·base·loadStylesheet 변조를 놓치지 않는다", () => {
    const panelPath = COMPILED_HARNESS_TESTS["panelMotion.harness.tsx"];
    const panelSource = readFileSync(panelPath, "utf8");

    // 1. compile 입력을 MOTION_CSS로 바꾸면 경로 문자열과 함수 선언이 남아도 실패해야 한다.
    const wrongInput = panelSource.replace(
      "compile(TOKENS_CSS, { base: DESIGN, loadStylesheet })",
      "compile(MOTION_CSS, { base: DESIGN, loadStylesheet })"
    );
    expect(wrongInput).not.toBe(panelSource);
    expect(() =>
      assertCompiledHarnessCssWiring(wrongInput, panelPath, "panelMotion.harness.tsx")
    ).toThrow();

    // 2. compile 옵션에서 loadStylesheet를 빼면 함수 선언이 남아도 실패해야 한다.
    const missingLoader = panelSource.replace(
      "compile(TOKENS_CSS, { base: DESIGN, loadStylesheet })",
      "compile(TOKENS_CSS, { base: DESIGN })"
    );
    expect(() =>
      assertCompiledHarnessCssWiring(missingLoader, panelPath, "panelMotion.harness.tsx")
    ).toThrow();

    // 3. compile base 디렉터리가 design이 아닌 다른 경로로 바뀌면 실패해야 한다.
    const wrongBase = panelSource.replace(
      "compile(TOKENS_CSS, { base: DESIGN, loadStylesheet })",
      "compile(TOKENS_CSS, { base: SRC, loadStylesheet })"
    );
    expect(() =>
      assertCompiledHarnessCssWiring(wrongBase, panelPath, "panelMotion.harness.tsx")
    ).toThrow();

    // 4. TOKENS_CSS가 tokens.css가 아닌 다른 파일을 읽으면 실패해야 한다.
    const wrongRead = panelSource.replace(
      'const TOKENS_CSS = readFileSync(new URL("../tokens.css", import.meta.url), "utf8");',
      'const TOKENS_CSS = readFileSync(new URL("../motion.css", import.meta.url), "utf8");'
    );
    expect(wrongRead).not.toBe(panelSource);
    expect(() =>
      assertCompiledHarnessCssWiring(wrongRead, panelPath, "panelMotion.harness.tsx")
    ).toThrow();
  });

  it("주석·문자열 안의 import는 제외하고 공백 없는 유효한 CSS import도 순서대로 추출한다", () => {
    const sample = [
      '// import "@/design/styles/fake.css";',
      '/* import "@/design/motion.css"; */',
      'const ignored = \'import "@/design/styles/in-string.css";\';',
      'const ignoredTpl = `import "@/design/styles/in-template.css";`;',
      'import"@/design/tokens.css"; // no space after import',
      "import'@/features/expressions/expressions.css';import/* inline */\"@/features/expressions/expressionSet.css\";",
    ].join("\n");
    expect(extractTsCssImports(sample)).toEqual([
      "@/design/tokens.css",
      "@/features/expressions/expressions.css",
      "@/features/expressions/expressionSet.css",
    ]);
  });
});

describe("로컬 CSS @import 펼침과 누락·순환 검출 (#7581)", () => {
  it("말풍선과 알약은 줄 보기 칩 앞뒤에서 한 번씩만 펼쳐진다", async () => {
    const shared = readSharedTokensCss();
    expect(shared).not.toMatch(/\.(?:bubble-shape|reaction-pill)\s*\{/);
    expect(shared).toContain("--spacing-bubble-avatar: 36px;");
    expect(() => parseCssImports('.row {} @import "./other.css";', TOKENS_ENTRY_PATH))
      .toThrow(/CSS @import after rules/);

    for (const css of [readComposedTokensCss(), await compileTokensCss([])]) {
      const rules = [
        '[data-row-clock][data-row-clock-side="end"] {',
        ".bubble-row {",
        ".bubble-att-list {",
        ".bubble-rx {",
        ".reaction-chip {",
        ".reaction-pill {",
        '[data-send-layer="beside"] {',
      ];
      const lines = css.split("\n").map((line) => line.trim());
      let previous = -1;
      for (const rule of rules) {
        const index = lines.indexOf(rule);
        expect(index, rule).toBeGreaterThan(previous);
        expect(lines.lastIndexOf(rule), rule).toBe(index);
        previous = index;
      }
    }
  });

  it("첫 실행 레이아웃과 모양 선택은 공용 값을 유지한 채 기존 순서로 한 번씩만 펼쳐진다", async () => {
    const shared = readSharedTokensCss();
    expect(shared).not.toMatch(/\.(?:onboarding-flow|onboarding-look-card)\s*\{/);
    expect(shared).toContain("--spacing-onboarding-top: 56px;");
    expect(shared).toContain("--spacing-onboarding-col: 440px;");
    expect(shared).toContain("--spacing-objet-large: 96px;");
    expect(shared).toContain("--spacing-theme-tile-min: 160px;");

    for (const css of [readComposedTokensCss(), await compileTokensCss([])]) {
      const rules = [
        ".local-agent-empty-detail {",
        ".onboarding-flow {",
        ".onboarding-flow-foot {",
        ".onboarding-flow-keys {",
        ".onboarding-look-card {",
        ".onboarding-look-reel {",
        ".onboarding-flow .onboarding-transition-line[data-onboarding-effect] > .onboarding-transition-content {",
      ];
      const lines = css.split("\n").map((line) => line.trim());
      let previous = -1;
      for (const rule of rules) {
        const index = lines.indexOf(rule);
        expect(index, rule).toBeGreaterThan(previous);
        expect(lines.lastIndexOf(rule), rule).toBe(index);
        previous = index;
      }
    }
  });

  it("실제 tokens.css는 tailwindcss 뒤에 로컬 조각만 순서대로 두고 누락·순환이 없다", () => {
    const raw = readFileSync(TOKENS_ENTRY_PATH, "utf8");
    const parsed = parseCssImports(raw, TOKENS_ENTRY_PATH);
    const expectedLocalSpecifiers = [
      "./motion.css",
      "./appearance/density.css",
      "./appearance/typography-scale.css",
      "./appearance/prominent.css",
      "./appearance/thread-layout.css",
      "./appearance/glass.css",
      "./appearance/wallpaper.css",
      "./appearance/theme-gallery.css",
      "./styles/cometto.css",
      "./styles/work-parts.css",
      "./styles/work-projects.css",
      "./styles/hidden.css",
      "./styles/bubbles.css",
      "./styles/reaction-pills.css",
      "./styles/onboarding-flow.css",
    ];
    expect(
      parsed.map(({ specifier, kind, local }) => ({ specifier, kind, local }))
    ).toEqual([
      { specifier: "tailwindcss", kind: "package", local: false },
      ...expectedLocalSpecifiers.map((specifier) => ({
        specifier,
        kind: "local" as const,
        local: true,
      })),
    ]);

    const graph = collectLocalCssGraph(TOKENS_ENTRY_PATH);
    expect(graph.imports.map((edge) => edge.specifier)).toEqual(
      expectedLocalSpecifiers
    );
    expect(parsed.filter((imp) => imp.local).map((imp) => imp.specifier)).toEqual(
      graph.imports.map((edge) => edge.specifier)
    );
    // 패키지 import는 번들러 몫으로 남고, 로컬 import는 펼쳐진다.
    expect(graph.composedCss).toContain('@import "tailwindcss";');
    expect(graph.composedCss).not.toMatch(/^@import\s+"\.\/motion\.css";$/m);
    expect(graph.composedCss).toContain("--motion-fast:");
    expect(graph.composedCss).toContain(':root[data-density="compact"]');
  });

  it("패키지·외부 URL과 점 접두사 없는 상대 경로를 정확히 구별한다", () => {
    const parsed = parseCssImports(
      [
        '@import "tailwindcss";',
        '@import "tailwindcss/preflight.css";',
        '@import "https://example.com/a.css";',
        '@import url(https://example.com/b.css);',
        '@import "//assets.example.com/c.css";',
        '@import url(missing.css);',
        '@import "styles/bubbles.css";',
        "@import 'sibling.css';",
        '@import url("styles/nested.css");',
      ].join("\n"),
      "<inline>"
    );

    expect(
      parsed.map(({ specifier, kind, local }) => ({ specifier, kind, local }))
    ).toEqual([
      { specifier: "tailwindcss", kind: "package", local: false },
      { specifier: "tailwindcss/preflight.css", kind: "package", local: false },
      { specifier: "https://example.com/a.css", kind: "external", local: false },
      { specifier: "https://example.com/b.css", kind: "external", local: false },
      { specifier: "//assets.example.com/c.css", kind: "external", local: false },
      { specifier: "missing.css", kind: "local", local: true },
      { specifier: "styles/bubbles.css", kind: "local", local: true },
      { specifier: "sibling.css", kind: "local", local: true },
      { specifier: "styles/nested.css", kind: "local", local: true },
    ]);
  });

  it("점 접두사 없는 상대 경로의 정상 펼침·누락·순환·조건부를 모두 검출한다", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "styles/nested"), { recursive: true });
      writeFileSync(
        join(dir, "styles/nested/leaf.css"),
        ".order-marker { content: 'leaf'; }\n"
      );
      writeFileSync(
        join(dir, "styles/bubbles.css"),
        '@import "nested/leaf.css";\n.order-marker { content: \'bubbles\'; }\n'
      );
      writeFileSync(
        join(dir, "sibling.css"),
        ".order-marker { content: 'sibling'; }\n"
      );

      // 정상: 점 접두사 없는 문자열·url() 상대 경로를 깊이 우선 순서대로 펼친다.
      const entry = join(dir, "tokens.css");
      writeFileSync(
        entry,
        [
          '@import "tailwindcss";',
          '@import "styles/bubbles.css";',
          '@import url(sibling.css);',
          ".order-marker { content: 'entry'; }",
        ].join("\n")
      );
      const graph = collectLocalCssGraph(entry);
      expect(graph.imports.map((edge) => edge.specifier)).toEqual([
        "styles/bubbles.css",
        "nested/leaf.css",
        "sibling.css",
      ]);
      const idxLeaf = graph.composedCss.indexOf("content: 'leaf'");
      const idxBubbles = graph.composedCss.indexOf("content: 'bubbles'");
      const idxSibling = graph.composedCss.indexOf("content: 'sibling'");
      const idxEntry = graph.composedCss.indexOf("content: 'entry'");
      expect(idxLeaf).toBeGreaterThan(-1);
      expect(idxLeaf).toBeLessThan(idxBubbles);
      expect(idxBubbles).toBeLessThan(idxSibling);
      expect(idxSibling).toBeLessThan(idxEntry);

      // 누락: 문자열·url() 모두 Missing local CSS import로 실패한다.
      const missingStr = join(dir, "missing-str.css");
      writeFileSync(missingStr, '@import "styles/missing.css";\n');
      expect(() => readComposedCss(missingStr)).toThrow(
        /Missing local CSS import "styles\/missing\.css"/
      );

      const missingUrl = join(dir, "missing-url.css");
      writeFileSync(missingUrl, "@import url(missing.css);\n");
      expect(() => readComposedCss(missingUrl)).toThrow(
        /Missing local CSS import "missing\.css"/
      );

      // 순환: 점 접두사 없는 자기 순환과 다단계 순환을 모두 검출한다.
      const selfCycle = join(dir, "self-dotless.css");
      writeFileSync(selfCycle, '@import "self-dotless.css";\n');
      expect(() => readComposedCss(selfCycle)).toThrow(/Circular local CSS import/);

      const cycleA = join(dir, "cycle-a.css");
      const cycleB = join(dir, "styles/cycle-b.css");
      writeFileSync(cycleA, '@import "styles/cycle-b.css";\n');
      writeFileSync(cycleB, "@import url(../cycle-a.css);\n");
      expect(() => readComposedCss(cycleA)).toThrow(
        /Circular local CSS import:.*cycle-a\.css -> .*cycle-b\.css -> .*cycle-a\.css/
      );

      // 조건부 로컬: 점 접두사 없는 상대 경로도 조건부를 거부한다.
      const condDotless = join(dir, "cond-dotless.css");
      writeFileSync(condDotless, '@import "styles/bubbles.css" screen;\n');
      expect(() => readComposedCss(condDotless)).toThrow(
        /Unsupported conditional local CSS @import/
      );
    });
  });

  it("깊이 우선 순서대로 중첩 로컬 @import를 펼치고 주석 속 @import는 무시한다", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "styles"), { recursive: true });
      writeFileSync(
        join(dir, "styles/child.css"),
        ".order-marker { content: 'child'; }\n"
      );
      writeFileSync(
        join(dir, "styles/first.css"),
        `@import url("./child.css");\n.order-marker { content: 'first'; }\n`
      );
      writeFileSync(
        join(dir, "styles/second.css"),
        ".order-marker { content: 'second'; }\n"
      );
      const entry = join(dir, "tokens.css");
      writeFileSync(
        entry,
        [
          '@import "tailwindcss";',
          '/* @import "./does-not-exist.css"; */',
          `@import './styles/first.css';`,
          '@import url(./styles/second.css);',
          ".order-marker { content: 'entry'; }",
        ].join("\n")
      );

      const composed = readComposedCss(entry);
      expect(composed).toContain('@import "tailwindcss";');
      const idxChild = composed.indexOf("content: 'child'");
      const idxFirst = composed.indexOf("content: 'first'");
      const idxSecond = composed.indexOf("content: 'second'");
      const idxEntry = composed.indexOf("content: 'entry'");
      expect(idxChild).toBeGreaterThan(-1);
      expect(idxChild).toBeLessThan(idxFirst);
      expect(idxFirst).toBeLessThan(idxSecond);
      expect(idxSecond).toBeLessThan(idxEntry);
    });
  });

  it("누락된 로컬 @import를 검출한다", () => {
    withTempDir((dir) => {
      const entry = join(dir, "tokens.css");
      writeFileSync(entry, '@import "tailwindcss";\n@import "./styles/missing.css";\n');
      expect(() => readComposedCss(entry)).toThrow(/Missing local CSS import "\.\/styles\/missing\.css"/);
    });
  });

  it("자기 순환과 다단계 순환 @import를 검출한다", () => {
    withTempDir((dir) => {
      const self = join(dir, "self.css");
      writeFileSync(self, '@import "./self.css";\n');
      expect(() => readComposedCss(self)).toThrow(/Circular local CSS import/);

      const a = join(dir, "a.css");
      const b = join(dir, "b.css");
      const c = join(dir, "c.css");
      writeFileSync(a, '@import "./b.css";\n');
      writeFileSync(b, '@import "./c.css";\n');
      writeFileSync(c, '@import "./a.css";\n');
      expect(() => readComposedCss(a)).toThrow(/Circular local CSS import:.*a\.css -> .*b\.css -> .*c\.css -> .*a\.css/);
    });
  });

  it("규칙 뒤에 오는 @import와 조건부 로컬 @import를 거부하고 비순환 다이아몬드는 허용한다", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "leaf.css"), ".leaf { display: block; }\n");
      writeFileSync(join(dir, "left.css"), '@import "./leaf.css";\n.left { display: block; }\n');
      writeFileSync(join(dir, "right.css"), '@import "./leaf.css";\n.right { display: block; }\n');
      const diamond = join(dir, "diamond.css");
      writeFileSync(diamond, '@import "./left.css";\n@import "./right.css";\n');
      const diamondCss = readComposedCss(diamond);
      expect(diamondCss).toContain(".left { display: block; }");
      expect(diamondCss).toContain(".right { display: block; }");

      const late = join(dir, "late.css");
      writeFileSync(late, '.rule { display: block; }\n@import "./leaf.css";\n');
      expect(() => readComposedCss(late)).toThrow(/CSS @import after rules/);

      const conditional = join(dir, "conditional.css");
      writeFileSync(conditional, '@import "./leaf.css" screen;\n');
      expect(() => readComposedCss(conditional)).toThrow(/Unsupported conditional local CSS @import/);
    });
  });
});

describe("공용 값 검사와 구성 요소 검사 대상 구분 및 분리 조각 규칙 검증 (#7581)", () => {
  it("공용 값 읽기는 정의 파일만 읽고 구성 요소·밀도 조각을 섞지 않는다", () => {
    const shared = readSharedTokensCss();
    const composed = readComposedTokensCss();

    expect(SHARED_TOKENS_PATH).toBe(TOKENS_ENTRY_PATH);
    expect(shared).toContain("--spacing-3: 12px;");
    expect(shared).not.toContain(':root[data-density="compact"]');
    expect(composed).toContain(':root[data-density="compact"]');
  });

  it("분리된 styles 조각의 규칙은 조합 읽기에서 찾고 공용 값 대상과는 구분된다", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "styles"), { recursive: true });
      const basePath = join(dir, "styles/base.css");
      const bubblesPath = join(dir, "styles/bubbles.css");
      const tailPath = join(dir, "styles/tail.css");
      const entryPath = join(dir, "tokens.css");

      writeFileSync(
        basePath,
        [
          ":root {",
          "  --touch-target: 24px;",
          "}",
          "@theme {",
          "  --spacing-3: 12px;",
          "  --spacing-qr-module: 3.2px;",
          "}",
        ].join("\n")
      );
      writeFileSync(
        bubblesPath,
        [
          ".bubble-row {",
          "  padding: 16px 0 0;",
          "}",
          '.bubble-row:is([data-bubble-shape="middle"], [data-bubble-shape="last"]) {',
          "  padding-top: 2px;",
          "}",
          ":root[data-density='compact'] {",
          "  --spacing-row: 4px;",
          "}",
        ].join("\n")
      );
      writeFileSync(
        tailPath,
        [
          "@utility focus-ring {",
          "  &:focus-visible {",
          "    outline: 2px solid var(--accent);",
          "    outline-offset: -2px;",
          "  }",
          "}",
          ".local-agent-title {",
          "  font-size: var(--text-title);",
          "  font-weight: 600;",
          "}",
          ":root[data-window-fullscreen] {",
          "  --titlebar-inset: 0px;",
          "}",
        ].join("\n")
      );
      writeFileSync(
        entryPath,
        [
          '@import "tailwindcss";',
          '@import "./styles/base.css";',
          '@import "./styles/bubbles.css";',
          '@import "./styles/tail.css";',
        ].join("\n")
      );

      // 공용 값 대상은 base.css만 읽는다(구성 요소 규칙·밀도 덮어쓰기 미포함).
      const shared = readSharedTokensCss({ definitionPath: basePath });
      expect(shared).toContain("--touch-target: 24px;");
      expect(shared).toContain("--spacing-qr-module: 3.2px;");
      expect(shared).not.toContain(".bubble-row");
      expect(shared).not.toContain("--spacing-row: 4px;");

      // 조합 읽기는 분리된 말풍선·초점 고리·온보딩·전체 화면 규칙을 모두 찾는다.
      const composed = readComposedCss(entryPath);
      expect(composed).toMatch(/\.bubble-row \{[^}]*?padding: 16px/);
      expect(composed).toMatch(
        /\.bubble-row:is\(\[data-bubble-shape="middle"\], \[data-bubble-shape="last"\]\) \{\s*padding-top: 2px;/
      );
      expect(composed).toContain(".local-agent-title");
      expect(composed).toContain(":root[data-window-fullscreen] {");
      expect(composed).toMatch(/@utility focus-ring \{[\s\S]*?outline-offset:\s*-2px;/);
    });
  });

  it("앞선 조각에 같은 이름의 덮어쓰기가 있어도 공용 수치 기준은 공용 정의 값을 유지한다", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "styles"), { recursive: true });
      const overridePath = join(dir, "styles/override.css");
      const entryPath = join(dir, "tokens.css");

      writeFileSync(
        overridePath,
        [
          ".component-override {",
          "  --touch-target: 999px;",
          "  --spacing-tray-max: 999px;",
          "  --spacing-tray-card: 999px;",
          "  --spacing-1: 999px;",
          "  --spacing-3: 999px;",
          "  --spacing-qr-module: 999px;",
          "}",
        ].join("\n")
      );
      writeFileSync(
        entryPath,
        [
          '@import "tailwindcss";',
          '@import "./styles/override.css";',
          ":root {",
          "  --touch-target: 24px;",
          "}",
          "@theme {",
          "  --spacing-1: 4px;",
          "  --spacing-3: 12px;",
          "  --spacing-qr-module: 4px;",
          "  --spacing-tray-max: 240px;",
          "  --spacing-tray-card: 80px;",
          "}",
        ].join("\n")
      );

      // 합친 원문에서는 앞선 조각의 덮어쓰기가 먼저 나온다.
      const composed = readComposedCss(entryPath);
      expect(Number(composed.match(/--touch-target:\s*([\d.]+)px/)?.[1])).toBe(999);
      expect(Number(composed.match(/--spacing-tray-max:\s*([\d.]+)px/)?.[1])).toBe(999);
      expect(Number(composed.match(/--spacing-3:\s*([\d.]+)px/)?.[1])).toBe(999);

      // 공용 정의 읽기는 앞선 조각의 덮어쓰기에 가려지지 않는다.
      const shared = readSharedTokensCss({ definitionPath: entryPath });
      expect(Number(shared.match(/--touch-target:\s*([\d.]+)px/)?.[1])).toBe(24);
      expect(Number(shared.match(/--spacing-tray-max:\s*([\d.]+)px/)?.[1])).toBe(240);
      expect(Number(shared.match(/--spacing-tray-card:\s*([\d.]+)px/)?.[1])).toBe(80);
      expect(Number(shared.match(/^\s*--spacing-1:\s*([\d.]+)px;/m)?.[1])).toBe(4);
      expect(Number(shared.match(/^\s*--spacing-3:\s*([\d.]+)px;/m)?.[1])).toBe(12);
      expect(Number(shared.match(/--spacing-qr-module:\s*([\d.]+)px;/)?.[1])).toBe(4);
    });
  });

  it("gate-composer·gate-attachment·capture-screens는 공용 수치를 readSharedTokensCss에서 읽는다", () => {
    const sharedCss = readSharedTokensCss();
    const requiredNumericTokens = [
      "touch-target",
      "spacing-tray-max",
      "spacing-tray-card",
      "spacing-1",
      "spacing-2",
      "spacing-3",
      "spacing-qr-module",
      "spacing-control-sm",
      "spacing-menu-wide",
      "spacing-pane-md",
      "spacing-pane-picker",
      "spacing-pane-sm",
    ];
    for (const token of requiredNumericTokens) {
      expect(
        sharedCss,
        `shared tokens.css must directly define --${token}`
      ).toMatch(new RegExp(`^\\s*--${token}:\\s*[\\d.]+px;`, "m"));
    }

    const composerSrc = stripTsComments(
      readFileSync(resolve(WEB_ROOT, "gates/gate-composer.mjs"), "utf8")
    );
    expect(composerSrc).toMatch(/function\s+touchTargetPx\(\)\s*\{[\s\S]*?readSharedTokensCss\(\)/);
    expect(composerSrc).not.toMatch(/function\s+touchTargetPx\(\)\s*\{[\s\S]*?readComposedTokensCss\(/);

    const attachmentSrc = stripTsComments(
      readFileSync(resolve(WEB_ROOT, "gates/gate-attachment.mjs"), "utf8")
    );
    expect(attachmentSrc).toMatch(/function\s+trayMaxPx\(\)\s*\{[\s\S]*?readSharedTokensCss\(\)/);
    expect(attachmentSrc).toMatch(/function\s+trayCardPx\(\)\s*\{[\s\S]*?readSharedTokensCss\(\)/);
    expect(attachmentSrc).not.toMatch(/function\s+trayMaxPx\(\)\s*\{[\s\S]*?readComposedTokensCss\(/);
    expect(attachmentSrc).not.toMatch(/function\s+trayCardPx\(\)\s*\{[\s\S]*?readComposedTokensCss\(/);

    const captureSrc = stripTsComments(
      readFileSync(resolve(WEB_ROOT, "scripts/capture-screens.mjs"), "utf8")
    );
    expect(captureSrc).toMatch(/const\s+TOKENS_CSS\s*=\s*readSharedTokensCss\(\);/);
    expect(captureSrc).not.toMatch(/const\s+TOKENS_CSS\s*=\s*readComposedTokensCss\(/);
  });

  it("분리 조각 프리플라이트 셸 시험은 기존 파일을 지우거나 덮어쓰지 않고 실행마다 독점 임시 파일을 쓴다", () => {
    withTempDir((dir) => {
      const scriptsDir = join(dir, "scripts");
      const testsDir = join(scriptsDir, "tests");
      const stylesDir = join(dir, "clients/web/src/design/styles");
      const isoTmpDir = join(dir, "tmp");
      const seenLog = join(dir, "seen-probes.log");
      mkdirSync(testsDir, { recursive: true });
      mkdirSync(stylesDir, { recursive: true });
      mkdirSync(isoTmpDir, { recursive: true });

      const scriptCopy = join(testsDir, "test_design_preflight_css_fragments.sh");
      copyFileSync(FRAGMENT_GATE_SCRIPT, scriptCopy);
      chmodSync(scriptCopy, 0o755);

      const rawColorToken = `${"#"}ff0000`;
      const pureBlackToken = `${"#"}000000`;
      const fakePreflight = join(scriptsDir, "design_preflight_web.sh");
      writeFileSync(
        fakePreflight,
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          'STYLES="clients/web/src/design/styles"',
          'SEEN_LOG="$PWD/seen-probes.log"',
          "fail=0",
          'if [ -d "$STYLES" ]; then',
          '  for f in "$STYLES"/*.css; do',
          '    [ -e "$f" ] || continue',
          '    base="$(basename -- "$f")"',
          '    case "$base" in',
          '      __cssFragmentGateProbe.*.css) printf "%s\\n" "$base" >>"$SEEN_LOG" ;;',
          "    esac",
          `    if grep -q "${rawColorToken}" "$f"; then`,
          `      echo "FAIL  raw_color: $f:1:${rawColorToken}"`,
          "      fail=1",
          "    fi",
          `    if grep -q "${pureBlackToken}" "$f"; then`,
          `      echo "FAIL  pure_bw: $f:1:${pureBlackToken}"`,
          "      fail=1",
          "    fi",
          '    if grep -Eq "175ms|650ms" "$f"; then',
          '      echo "FAIL  raw_motion: $f:1:duration"',
          "      fail=1",
          "    fi",
          "  done",
          "fi",
          'exit "$fail"',
          "",
        ].join("\n")
      );
      chmodSync(fakePreflight, 0o755);

      // 1. 기존 고정 이름 파일(정상 내용)이 있어도 삭제·덮어쓰기 없이 통과하고 임시 파일만 남기지 않는다.
      const existingFile = join(stylesDir, "__cssFragmentGateProbe.css");
      const cleanSentinel = "/* keep-existing-clean */\n.keep { color: var(--ink); }\n";
      writeFileSync(existingFile, cleanSentinel);

      const run1 = spawnSync("bash", [scriptCopy], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: isoTmpDir },
      });
      expect(run1.status, `${run1.stdout}\n${run1.stderr}`).toBe(0);
      expect(existsSync(existingFile)).toBe(true);
      expect(readFileSync(existingFile, "utf8")).toBe(cleanSentinel);
      expect(readdirSync(stylesDir)).toEqual(["__cssFragmentGateProbe.css"]);
      expect(readdirSync(isoTmpDir)).toEqual([]);

      // 2. 두 번째 실행은 다른 독점 파일 이름을 생성한다.
      const seen1 = new Set(
        readFileSync(seenLog, "utf8").trim().split("\n").filter(Boolean)
      );
      expect(seen1.size).toBe(1);
      const [probe1] = [...seen1];
      expect(probe1).toMatch(/^__cssFragmentGateProbe\..+\.css$/);
      expect(probe1).not.toBe("__cssFragmentGateProbe.css");

      writeFileSync(seenLog, "");
      const run2 = spawnSync("bash", [scriptCopy], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: isoTmpDir },
      });
      expect(run2.status, `${run2.stdout}\n${run2.stderr}`).toBe(0);
      const seen2 = new Set(
        readFileSync(seenLog, "utf8").trim().split("\n").filter(Boolean)
      );
      expect(seen2.size).toBe(1);
      const [probe2] = [...seen2];
      expect(probe2).not.toBe(probe1);
      expect(readFileSync(existingFile, "utf8")).toBe(cleanSentinel);

      // 3. 기존 파일 때문에 기준선에서 중단돼도 기존 파일을 절대 지우지 않고 새 임시 파일도 만들지 않는다.
      const dirtySentinel = `/* keep-existing-dirty */\n.bad { color: ${rawColorToken}; }\n`;
      writeFileSync(existingFile, dirtySentinel);
      writeFileSync(seenLog, "");

      const run3 = spawnSync("bash", [scriptCopy], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: isoTmpDir },
      });
      expect(run3.status).not.toBe(0);
      expect(existsSync(existingFile)).toBe(true);
      expect(readFileSync(existingFile, "utf8")).toBe(dirtySentinel);
      expect(readdirSync(stylesDir)).toEqual(["__cssFragmentGateProbe.css"]);
      expect(readFileSync(seenLog, "utf8").trim()).toBe("");
      expect(readdirSync(isoTmpDir)).toEqual([]);
    });
  });

  it("분리된 조각에 사다리 밖 ms 리터럴이나 사칭 온보딩 주석이 있으면 동작 규칙 검사에서 검출된다", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "styles"), { recursive: true });
      const motionPath = join(dir, "motion.css");
      const badFragmentPath = join(dir, "styles/bubbles.css");
      const entryPath = join(dir, "tokens.css");

      writeFileSync(motionPath, ":root { --motion-fast: 180ms; }\n");
      writeFileSync(
        badFragmentPath,
        [
          "/* Onboarding S0 motion */",
          ".bubble-row { transition-duration: 175ms; animation-duration: 650ms; }",
        ].join("\n")
      );
      writeFileSync(
        entryPath,
        '@import "tailwindcss";\n@import "./motion.css";\n@import "./styles/bubbles.css";\n'
      );

      const graph = collectLocalCssGraph(entryPath);
      const motionCanonical = realpathSync(motionPath);
      const hits: string[] = [];
      for (const file of graph.files) {
        if (file.canonicalPath === motionCanonical) continue;
        const codeOnly = file.source.replace(/\/\*[\s\S]*?\*\//g, "");
        for (const match of codeOnly.matchAll(/(\d+)ms/g)) {
          hits.push(`${file.path}:${match[1]}ms`);
        }
      }
      expect(hits).toEqual([
        `${badFragmentPath}:175ms`,
        `${badFragmentPath}:650ms`,
      ]);
    });
  });
});
