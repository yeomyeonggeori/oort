import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

const MAIN_TSX_PATH = resolve(WEB_ROOT, "src/main.tsx");
const MEASURE_DIR = resolve(WEB_ROOT, "measure");
const COMPILED_HARNESS_TESTS: Record<string, string> = {
  "overlayMotion.harness.tsx": resolve(WEB_ROOT, "src/design/ui/overlayMotion.test.ts"),
  "panelMotion.harness.tsx": resolve(WEB_ROOT, "src/design/ui/panelMotion.test.ts"),
  "skel.harness.tsx": resolve(WEB_ROOT, "src/design/skel.test.ts"),
};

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
        const runner = readFileSync(COMPILED_HARNESS_TESTS[name], "utf8");
        expect(runner, `${name} runner compiles tokens.css`).toContain("tokens.css");
        expect(runner, `${name} runner passes loadStylesheet`).toContain("loadStylesheet");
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

  it("주석 안의 import는 추출하지 않고 선언 순서를 그대로 유지한다", () => {
    const sample = [
      '// import "@/design/styles/fake.css";',
      '/* import "@/design/motion.css"; */',
      'import "@/design/tokens.css"; // entry',
      "import '@/features/expressions/expressions.css';",
    ].join("\n");
    expect(extractTsCssImports(sample)).toEqual([
      "@/design/tokens.css",
      "@/features/expressions/expressions.css",
    ]);
  });
});

describe("로컬 CSS @import 펼침과 누락·순환 검출 (#7581)", () => {
  it("실제 tokens.css는 tailwindcss 뒤에 로컬 조각을 순서대로 두고 누락·순환이 없다", () => {
    const raw = readFileSync(TOKENS_ENTRY_PATH, "utf8");
    const parsed = parseCssImports(raw, TOKENS_ENTRY_PATH);
    expect(parsed[0]).toMatchObject({ specifier: "tailwindcss", local: false });

    const graph = collectLocalCssGraph(TOKENS_ENTRY_PATH);
    expect(graph.imports.map((edge) => edge.specifier)).toEqual([
      "./motion.css",
      "./appearance/density.css",
      "./appearance/typography-scale.css",
      "./appearance/prominent.css",
      "./appearance/thread-layout.css",
      "./appearance/glass.css",
      "./appearance/wallpaper.css",
      "./appearance/theme-gallery.css",
    ]);
    // 패키지 import는 번들러 몫으로 남고, 로컬 import는 펼쳐진다.
    expect(graph.composedCss).toContain('@import "tailwindcss";');
    expect(graph.composedCss).not.toMatch(/^@import\s+"\.\/motion\.css";$/m);
    expect(graph.composedCss).toContain("--motion-fast:");
    expect(graph.composedCss).toContain(':root[data-density="compact"]');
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
