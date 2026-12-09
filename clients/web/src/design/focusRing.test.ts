import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";
import { contrast, parseLightDarkTokens } from "./tokens.contrast.test";

/**
 * 포커스 링은 '테두리 밖에 뜬 링'이 아니라 '엣지를 감싸는 링'이다 (검수 피드백 #1).
 *
 * 실체는 옛 집 패턴(2px accent 아웃라인을 양수 offset 으로 컨트롤 테두리 바깥에)이
 * 63파일 108곳에 복붙된 것이었고, 양수 offset 이 링을 컨트롤에서 떨어뜨려 띄웠다.
 * `tokens.css` 의 `@utility focus-ring` 이 그것을 인셋(offset 음수) accent 아웃라인
 * 하나로 모으고, 108곳 전부가 `focus-visible:focus-ring`(및 peer/within 변형)으로
 * 그 유틸을 가리킨다.
 *
 * 왜 outline 인가(border-color 가 아니라): border-color 는 hover 를 위해
 * transition-colors 에 남아 있어서 focus 에 걸면 다시 페이드하고(#1210 D3 이 잡은
 * 결함), 테두리 없는 컨트롤(ghost 버튼·행·메뉴 항목)에선 그릴 것이 없다. outline-color
 * 는 #1210 D3 이 transition-colors 에서 빼 두었으므로 즉시 서고, 테두리 유무와
 * 무관하게 그려지며, forced-colors 에서 UA 가 색을 강제해 접근성이 유지된다.
 *
 * 왜 grep 이 아니라 컴파일인가: 유틸이 실제로 무엇을 산출하는지(색·두께·인셋 방향)를
 * 재려면 소스 문자열이 아니라 **컴파일 산출물**을 봐야 한다. 유틸을 지우거나 offset
 * 부호를 뒤집으면(다시 바깥으로) 여기서 빨개진다(red proof).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);

/**
 * on-fill 스윕이 한 문자열에서 짝+채움을 못 읽는 자리. cva 는 base 에
 * `focus-visible:focus-ring`, 변형에 `bg-accent`/`bg-danger-fill` + on-fill.
 */
const ON_FILL_RESIDUE: readonly (readonly [string, string])[] = [
  [
    "design/ui/button.tsx",
    "cva base carries focus-visible:focus-ring; default/destructive variants carry bg-accent/bg-danger-fill + on-fill",
  ],
];

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss") {
    const path = require_.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") ? `${base}/${id.replace(/^\.\//, "")}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

async function buildCss(candidates: string[]): Promise<string> {
  const compiler = await compile(readFileSync(`${HERE}/tokens.css`, "utf8"), {
    base: HERE,
    loadStylesheet,
  });
  return compiler.build(candidates);
}

/** `focus-ring` 을 언급하는 규칙의 { 셀렉터, 선언본문 } 을 컴파일 산출물에서 뽑는다. */
function focusRingRule(css: string, candidate: string) {
  const rules = [...css.matchAll(/([^{}]*focus-ring[^{}]*)\{([^}]*)\}/g)].map(
    (m) => ({
      selector: m[1].trim(),
      body: m[2].replace(/\s+/g, " ").trim(),
    })
  );
  const escaped = candidate.replace(/[:]/g, "\\:");
  const rule = rules.find((r) => r.selector.includes(escaped));
  if (!rule)
    throw new Error(
      `${candidate} 에 대한 규칙이 컴파일 산출물에 없다 — @utility focus-ring 이 사라졌나?`
    );
  return rule;
}

/** outline-offset 값을 px 수로. 부호가 요점이라 부호째 읽는다(`var(--focus-ring-offset, -2px)` 폴백 포함). */
function outlineOffsetPx(body: string): number {
  const m = body.match(/outline-offset:\s*(?:var\(--focus-ring-offset,\s*)?(-?\d+(?:\.\d+)?)px\)?/);
  if (!m) throw new Error(`outline-offset 선언이 없다: ${body}`);
  return Number(m[1]);
}

/**
 * `--focus-ring-offset` 값이 엄격한 음수 길이(`< 0`)인지 판정한다(#6468).
 * 양수 · 0 · 음수를 보장할 수 없는 식은 모두 `null`(음수 범위 이탈)로 돌려준다.
 */
function parseStrictNegativeOffset(rawValue: string): number | null {
  const cleaned = rawValue.replace(/\s*!important\s*$/i, "").trim();
  const match = cleaned.match(/^(-\d+(?:\.\d+)?)(?:px|rem|em)$/);
  if (!match) return null;
  const numeric = Number(match[1]);
  return Number.isFinite(numeric) && numeric < 0 ? numeric : null;
}

function stripCodeComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^\S\r\n])\/\/.*$/gm, "$1");
}

function scanFocusRingOffsetValues(source: string): { value: string; valid: boolean }[] {
  const code = stripCodeComments(source);
  const found: { value: string; valid: boolean }[] = [];
  // CSS 선언(`--focus-ring-offset: -4px;`) 및 Tailwind 임의 속성(`[--focus-ring-offset:2px]`).
  for (const match of code.matchAll(/(?<![A-Za-z0-9_'"-])--focus-ring-offset\s*:\s*([^;}\n\]"']+)/g)) {
    const value = match[1].trim();
    found.push({ value, valid: parseStrictNegativeOffset(value) !== null });
  }
  // JS/TS 인라인 스타일 객체(`"--focus-ring-offset": "2px"` · `"--focus-ring-offset": 2`).
  for (const match of code.matchAll(/["']--focus-ring-offset["']\s*:\s*(?:["']([^"'\n]+)["']|([^,}\s\n]+))/g)) {
    const value = (match[1] ?? match[2] ?? "").trim();
    found.push({ value, valid: parseStrictNegativeOffset(value) !== null });
  }
  // `var(--focus-ring-offset, <fallback>)`의 폴백 값.
  for (const match of code.matchAll(/var\(\s*--focus-ring-offset\s*,\s*([^)]+)\)/g)) {
    const value = match[1].trim();
    found.push({ value, valid: parseStrictNegativeOffset(value) !== null });
  }
  return found;
}

describe("검수 #1 — focus-ring 유틸", () => {
  it("focus-visible:focus-ring 은 accent 2px outline 을 상태에서만 세운다", async () => {
    const css = await buildCss(["focus-visible:focus-ring"]);
    const rule = focusRingRule(css, "focus-visible:focus-ring");

    // 상태에서만: 셀렉터가 :focus-visible 로 게이트된다.
    expect(rule.selector).toContain(":focus-visible");
    // 색은 --focus-ring-ink(채워진 컨트롤이 덮는 변수), 기본 폴백은 --accent.
    // 두께 2px · solid.
    expect(rule.body).toContain("var(--accent)");
    expect(rule.body).toMatch(
      /outline:\s*2px solid var\(--focus-ring-ink,\s*var\(--accent\)\)/
    );
  });

  it("링은 인셋이다 — 테두리 '바깥'이 아니라 엣지 위에 (피드백 #1 의 핵심)", async () => {
    const css = await buildCss(["focus-visible:focus-ring"]);
    const rule = focusRingRule(css, "focus-visible:focus-ring");
    // 음수(또는 0) 여야 한다. 양수면 옛 결함(테두리 밖 2px 에 뜬 링)으로 되돌아간 것.
    expect(outlineOffsetPx(rule.body)).toBeLessThan(0);
  });

  it("세 변형(focus-visible · focus-within · peer-focus-visible)이 모두 같은 링을 낸다", async () => {
    const candidates = [
      "focus-visible:focus-ring",
      "focus-within:focus-ring",
      "peer-focus-visible:focus-ring",
    ];
    const css = await buildCss(candidates);
    for (const candidate of candidates) {
      const rule = focusRingRule(css, candidate);
      expect(rule.body, candidate).toMatch(
        /outline:\s*2px solid var\(--focus-ring-ink,\s*var\(--accent\)\)/
      );
      expect(outlineOffsetPx(rule.body), candidate).toBeLessThan(0);
    }
  });

  it("focus-visible-within:focus-ring 은 Tab 모달리티 + 자식 :focus-visible 에서만 같은 링을 낸다", async () => {
    const css = await buildCss(["focus-visible-within:focus-ring"]);
    const rule = focusRingRule(css, "focus-visible-within:focus-ring");
    expect(rule.selector).toContain("data-focus-modality");
    expect(rule.selector).toContain("keyboard");
    expect(rule.selector).toContain(":focus-visible");
    expect(rule.selector).not.toContain(":focus-within");
    expect(rule.body).toMatch(
      /outline:\s*2px solid var\(--focus-ring-ink,\s*var\(--accent\)\)/
    );
    expect(outlineOffsetPx(rule.body)).toBeLessThan(0);
  });
});

describe("검수 #1 재검토 — 채워진 컨트롤 위 대비 (design-review High)", () => {
  /** tokens.css 에서 `--이름:` 의 값(우변)을 읽는다. */
  function tokenValue(name: string): string {
    const css = readFileSync(`${HERE}/tokens.css`, "utf8");
    const m = css.match(new RegExp(`\\s${name}:\\s*([^;]+);`));
    if (!m) throw new Error(`${name} 토큰이 tokens.css 에 없다`);
    return m[1].trim();
  }

  it("focus-ring-on-fill 은 링 색(--on-accent)과 안쪽 당김(--focus-ring-offset: -4px)을 세운다", async () => {
    const css = await buildCss(["focus-ring-on-fill"]);
    const rule = focusRingRule(css, "focus-ring-on-fill");
    // 변형 없이(bare) 붙는다: :focus-visible 로 게이트되지 않는다(변수만 세팅).
    expect(rule.selector).not.toContain(":focus");
    expect(rule.body).toMatch(/--focus-ring-ink:\s*var\(--on-accent\)/);
    // #6447: -2px는 바깥 면과 같은 색이 가장자리를 깎아 알약이 작아진 것처럼 보인다. -4px로 안쪽으로 더 당긴다.
    expect(rule.body).toMatch(/--focus-ring-offset:\s*-4px/);
  });

  it("링 색(--on-accent) ≠ 채움 색(--accent) — amber-on-amber 로 사라지지 않는다", () => {
    // red proof 의 핵심: 채워진 컨트롤에서 링 색과 fill 색이 같으면 안 된다.
    // DS2-1: --accent·--on-accent 는 --signal·--on-signal 의 별칭이라 값은 그 둘에서 읽는다.
    expect(tokenValue("--on-accent")).toBe("var(--on-signal)");
    expect(tokenValue("--accent")).toBe("var(--signal)");
    expect(tokenValue("--on-signal")).not.toEqual(tokenValue("--signal"));
    // --on-accent 는 --danger-fill 컨트롤도 덮는다(값이 --on-danger-fill 과 같다).
    expect(tokenValue("--on-signal")).toEqual(tokenValue("--on-danger-fill"));
  });

  it("focus-ring-on-primary 는 링 색(--on-primary)과 안쪽 당김(--focus-ring-offset: -4px)을 세운다 (DS2-1 · #6447)", async () => {
    const css = await buildCss(["focus-ring-on-primary"]);
    const rule = focusRingRule(css, "focus-ring-on-primary");
    expect(rule.selector).not.toContain(":focus");
    expect(rule.body).toMatch(/--focus-ring-ink:\s*var\(--on-primary\)/);
    expect(rule.body).toMatch(/--focus-ring-offset:\s*-4px/);
    expect(tokenValue("--on-primary")).not.toEqual(tokenValue("--primary"));
  });

  it("--focus-ring-offset 변수의 모든 선언과 폴백은 음수(< 0) 범위를 지켜야 한다 (#6468)", async () => {
    // 1. 컴파일된 채움 유틸리티가 세우는 --focus-ring-offset 값은 모두 엄격한 음수다.
    const compiled = await buildCss(["focus-ring-on-fill", "focus-ring-on-primary"]);
    for (const candidate of ["focus-ring-on-fill", "focus-ring-on-primary"]) {
      const rule = focusRingRule(compiled, candidate);
      const scanned = scanFocusRingOffsetValues(rule.body);
      expect(scanned.length, `${candidate}에 --focus-ring-offset 선언`).toBeGreaterThan(0);
      for (const entry of scanned) {
        expect(entry.valid, `${candidate}: ${entry.value}`).toBe(true);
        expect(parseStrictNegativeOffset(entry.value), `${candidate}: ${entry.value}`).toBeLessThan(0);
      }
    }

    // 2. 제품 소스 전체(.css · .ts · .tsx)에서 --focus-ring-offset을 양수 · 0 · 비음수 식으로 세우는 자리가 없다.
    const { globSync } = require_("node:fs") as typeof import("node:fs");
    const productFiles = (globSync("**/*.{css,ts,tsx}", { cwd: HERE + "/.." }) as string[]).filter(
      (file) => !/\.test\.tsx?$/.test(file)
    );
    let totalFound = 0;
    const violations: string[] = [];
    for (const file of productFiles) {
      const source = readFileSync(`${HERE}/../${file}`, "utf8");
      for (const entry of scanFocusRingOffsetValues(source)) {
        totalFound += 1;
        if (!entry.valid) violations.push(`${file}: --focus-ring-offset = ${entry.value}`);
      }
    }
    // tokens.css의 폴백(-2px)과 채움 유틸 둘(-4px)이 실제로 잡혀야 거짓 통과가 아니다.
    expect(totalFound).toBeGreaterThanOrEqual(3);
    expect(violations, "음수 범위를 벗어난 --focus-ring-offset 선언").toEqual([]);

    // 3. 가드 자체의 양성 · 음성 대조: 음수 길이는 통과하고 0 · 양수 · 비음수 식은 모두 잡는다.
    for (const validSample of [
      ".ok { --focus-ring-offset: -4px; }",
      ".ok { --focus-ring-offset: -0.25rem; }",
      '<button className="[--focus-ring-offset:-2px]" />',
      'style={{ "--focus-ring-offset": "-3px" }}',
      "outline-offset: var(--focus-ring-offset, -2px);",
    ]) {
      const entries = scanFocusRingOffsetValues(validSample);
      expect(entries.length, validSample).toBe(1);
      expect(entries[0]?.valid, validSample).toBe(true);
    }
    for (const invalidSample of [
      ".bad { --focus-ring-offset: 2px; }",
      ".bad { --focus-ring-offset: +4px; }",
      ".bad { --focus-ring-offset: 0px; }",
      ".bad { --focus-ring-offset: 0; }",
      ".bad { --focus-ring-offset: -0px; }",
      ".bad { --focus-ring-offset: calc(2px); }",
      '<button className="[--focus-ring-offset:2px]" />',
      'style={{ "--focus-ring-offset": "2px" }}',
      'style={{ "--focus-ring-offset": 0 }}',
      "outline-offset: var(--focus-ring-offset, 2px);",
    ]) {
      const entries = scanFocusRingOffsetValues(invalidSample);
      expect(entries.length, invalidSample).toBe(1);
      expect(entries[0]?.valid, invalidSample).toBe(false);
    }
  });

  it("ok 채움 위 인셋 링: 기본 --accent 는 대비가 안 되고, Button 기본 종류의 --on-primary 는 두 스킴에서 3:1 이상이다 (#2766 · #6447)", () => {
    // 허들 머리 · 카드 참가 알약은 공용 HuddleJoinPill(Button `variant="default"`, `focus-ring-on-primary` 포함) 위에 `bg-ok`만 얹는다.
    // 기본 `--accent`는 초록 채움 위에서 1.09 / 1.06 으로 묻히고, `--on-primary`는 두 스킴 모두 3:1 이상(5.58 / 8.11)으로 선다.
    const tokens = parseLightDarkTokens(readFileSync(`${HERE}/tokens.css`, "utf8"));
    for (const [scheme, index] of [["light", 0], ["dark", 1]] as const) {
      const ok = tokens.ok[index];
      expect(
        contrast(tokens.accent[index], ok),
        `--accent on --ok (${scheme}) — 기본 링만 쓰면 묻히는 반례`
      ).toBeLessThan(3);
      expect(
        contrast(tokens["on-primary"][index], ok),
        `--on-primary on --ok (${scheme})`
      ).toBeGreaterThanOrEqual(3);
    }
    const joinPill = readFileSync(
      `${HERE}/../features/huddles/HuddleJoinPill.tsx`,
      "utf8"
    );
    expect(joinPill).toMatch(/<Button[\s\S]*?variant="default"[\s\S]*?bg-ok/);
    const huddleHeader = readFileSync(
      `${HERE}/../features/huddles/HuddleHeaderControl.tsx`,
      "utf8"
    );
    const huddleRecord = readFileSync(
      `${HERE}/../features/huddles/HuddleRecordRow.tsx`,
      "utf8"
    );
    expect(huddleHeader).toMatch(/<HuddleJoinPill\b/);
    expect(huddleRecord).toMatch(/<HuddleJoinPill\b/);
  });

  it("accent/danger 채움 컨트롤은 focus-ring-on-fill 을 든다", () => {
    // button 의 두 채움 변형 — 채움과 focus-ring-on-fill 이 같은 변형 문자열에.
    const button = readFileSync(`${HERE}/ui/button.tsx`, "utf8");
    for (const [fill, line] of [
      ["bg-primary", /default:[^,]*bg-primary[^,]*focus-ring-on-primary/s],
      ["bg-danger-fill", /destructive:[^,]*bg-danger-fill[^,]*focus-ring-on-fill/s],
    ] as const) {
      expect(button, `button.tsx ${fill} 변형`).toMatch(line);
    }
    // 보내기 버튼은 손으로 그리지 않는다: 두 입력창이 같은 `ComposerSend`(= `Button size="icon"`, 위의 변형 문자열이 링을 진다)를 쓴다(#5324).
    // 예전에는 ThreadComposer 가 잉크 원형을 손으로 그려 이 시험이 그 한 줄을 지켰다 — 이제는 손으로 그린 채움이 다시 나타나면 빨개진다.
    const thread = readFileSync(
      `${HERE}/../features/timeline/ThreadComposer.tsx`,
      "utf8"
    );
    const card = readFileSync(`${HERE}/../features/chat/ComposerCard.tsx`, "utf8");
    for (const [name, source] of [
      ["ThreadComposer", thread],
      ["ComposerCard", card],
    ] as const) {
      const handDrawn = source
        .split("\n")
        .filter((line) => /\bbg-(?:accent|primary)\b/.test(line) && line.includes("focus-visible:focus-ring"));
      expect(handDrawn, `${name}: 손으로 그린 채움 보내기 버튼`).toEqual([]);
    }
    expect(thread, "ThreadComposer 는 공용 보내기 알약을 쓴다").toContain("<ComposerSend");
    expect(card, "공용 보내기 알약은 Button 이다").toMatch(/<Button\s+type=\{type\}\s+size="icon"/);
  });

  it("N-10: every focus-ring-on-fill is paired with a ring and an accent fill, or named in residue", () => {
    const { globSync } = require_("node:fs") as typeof import("node:fs");
    const files = (globSync("**/*.{ts,tsx}", { cwd: HERE + "/.." }) as string[])
      .filter((file) => !/\.test\.(ts|tsx)$/.test(file));
    const drawing =
      /focus-visible:focus-ring|has-\[:focus-visible\]:focus-ring/;
    const fill = /(?:^|\s)(?:bg-accent|bg-danger-fill)(?:\s|$)/;
    const residue = new Set(
      ON_FILL_RESIDUE.map(([rel]) => rel)
    );
    const hits: { rel: string; classList: string }[] = [];
    for (const file of files) {
      const src = readFileSync(`${HERE}/../${file}`, "utf8");
      for (const match of src.matchAll(/"([^"\n]*focus-ring-on-fill[^"\n]*)"/g)) {
        hits.push({ rel: file, classList: match[1] });
      }
    }
    expect(hits.length).toBeGreaterThan(0);
    const unswept: string[] = [];
    for (const hit of hits) {
      const stripped = hit.classList.replaceAll("focus-ring-on-fill", "");
      const ok = drawing.test(stripped) && fill.test(hit.classList);
      if (ok) continue;
      if (residue.has(hit.rel)) continue;
      unswept.push(`${hit.rel}: ${hit.classList}`);
    }
    expect(unswept, "on-fill without ring+accent fill, and not in residue").toEqual(
      []
    );
    for (const [rel] of ON_FILL_RESIDUE) {
      expect(
        hits.some((hit) => hit.rel === rel),
        `residue ${rel} no longer has on-fill`
      ).toBe(true);
    }
  });
});

describe("검수 #1 — 전면 치환", () => {
  const { globSync } = require_("node:fs") as typeof import("node:fs");
  const sources = globSync("**/*.{ts,tsx}", { cwd: HERE + "/.." }) as string[];

  /** 손으로 적힌 옛 포커스 링 문법(주석/테스트 프로즈 제외한 코드 라인). */
  function handWrittenOutlineFocus(): string[] {
    const hits: string[] = [];
    for (const file of sources) {
      // 테스트는 표면을 **인용**할 뿐 산출하지 않는다 — 프리플라이트가 *.test.ts 를
      // 통째로 빼는 것과 같은 이유(SKILL.md 10.1). 이 파일도 옛 문법을 문자열로 든다.
      if (/\.test\.tsx?$/.test(file)) continue;
      const source = readFileSync(`${HERE}/../${file}`, "utf8");
      source.split("\n").forEach((line, index) => {
        // 주석 프로즈(`* ` 블록 · `//` 줄)는 대상 아님. tokens.css 의 설명이 옛
        // 문법을 인용하고, 그것을 위반으로 세면 설명을 지워야 초록이 된다.
        const trimmed = line.trimStart();
        if (trimmed.startsWith("*") || trimmed.startsWith("//")) return;
        // 금지 토큰을 조각으로 짜서 이 소스 자체가 Tailwind 스캐너의 후보가 되지
        // 않게 한다(안 그러면 죽은 유틸 규칙이 dist 에 생긴다 — design-review Nitpick).
        const forbidden = new RegExp(
          `(focus-visible|focus-within|peer-focus-visible):outline-${"accent"}`
        );
        if (forbidden.test(line))
          hits.push(`${file}:${index + 1} ${line.trim()}`);
      });
    }
    return hits;
  }

  it("어떤 컴포넌트도 옛 outline 포커스 문법을 손으로 적지 않는다", () => {
    // 되돌아오면(누가 옛 아웃셋 아웃라인 포커스 문법을 다시 손으로 붙이면) 빨개진다.
    expect(handWrittenOutlineFocus()).toEqual([]);
  });

  it("누를 수 있는 프리미티브는 포커스를 focus-ring 으로 낸다", () => {
    for (const file of ["ui/button.tsx", "ui/input.tsx", "ui/select.tsx"]) {
      const source = readFileSync(`${HERE}/${file}`, "utf8");
      expect(source, file).toContain("focus-visible:focus-ring");
      expect(source, file).not.toMatch(/focus:border/);
    }
  });

  it("텍스트 입력 그릇은 포인터 :focus-within 링이 아니라 focus-visible-within 이다", () => {
    // 두 입력창의 그릇은 한 부품(`ComposerCard`)이고 링이 거기 산다(#5324) — 입력창 파일은 그 부품을 쓰면서 옛 문법을 적지 않는다.
    for (const file of [
      "../features/chat/ComposerCard.tsx",
      "../features/work/ObserverTerminal.tsx",
    ]) {
      const source = readFileSync(`${HERE}/${file}`, "utf8");
      expect(source, file).toContain("focus-visible-within:focus-ring");
      expect(source, file).not.toContain("focus-within:focus-ring");
      expect(source, file).not.toMatch(/focus:border/);
    }
    for (const file of [
      "../features/chat/Composer.tsx",
      "../features/timeline/ThreadComposer.tsx",
    ]) {
      const source = readFileSync(`${HERE}/${file}`, "utf8");
      expect(source, file).toContain("<ComposerCard");
      expect(source, file).not.toContain("focus-within:focus-ring");
      expect(source, file).not.toMatch(/focus:border/);
    }
  });
});

// =============================================================================
// #2938 ② 포인터로 움직일 때 링이 서지 않는다 (owner 0.1.12 실사용).
//
// 실측(scripts/capture-focus-ring.mjs, 제품 빌드 · WebKit·Chromium): 마우스로 쓰던
// 사람이 Esc로 설정을 닫으면 캐럿 복귀 대상(프로필 카드)에 링이 섰고, 마우스로 누른
// 버튼에 포커스가 있는 채로 ⌘·Shift를 누르면 그 버튼에 링이 섰다. 두 엔진 모두
// 포커스가 있는 채로 **아무 키**나 눌리면 그 요소를 :focus-visible로 친다. 그래서
// `:focus-visible` 하나로는 「키보드 탐색일 때만」을 가를 수 없다.
//
// 가르는 자리는 모달리티 스탬프다(focusModality.ts: 캐럿을 옮기는 키만 keyboard).
// 포인터 모달리티 동안 컨트롤의 링을 걷는 규칙은 **레이어 밖**이어야 한다: 링을
// 그리는 `focus-visible:focus-ring`은 utilities 레이어라, 레이어 안의 규칙은 소스
// 순서·특정도와 무관하게 그것을 이기지 못한다.
// =============================================================================

/** 규칙이 들어 있는 at-rule 머리들(바깥부터). 중괄호 깊이로 읽는다. */
function enclosingAtRules(css: string, index: number): string[] {
  const stack: string[] = [];
  let headerStart = 0;
  for (let i = 0; i < index; i += 1) {
    const ch = css[i];
    if (ch === "{") {
      stack.push(css.slice(headerStart, i).trim());
      headerStart = i + 1;
    } else if (ch === "}") {
      stack.pop();
      headerStart = i + 1;
    } else if (ch === ";") {
      headerStart = i + 1;
    }
  }
  return stack.filter((head) => head.startsWith("@"));
}

function rulesMatching(css: string, test: (selector: string) => boolean) {
  return [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)]
    .map((m) => ({
      selector: m[1].trim(),
      body: m[2].replace(/\s+/g, " ").trim(),
      at: enclosingAtRules(css, m.index ?? 0),
    }))
    .filter((rule) => test(rule.selector));
}

describe("#2938 ② 포인터 모달리티에서는 링이 서지 않는다", () => {
  it("포인터 모달리티의 :focus-visible 링을 걷는 규칙이 레이어 밖에 있다", async () => {
    const css = await buildCss(["focus-visible:focus-ring"]);
    const rules = rulesMatching(
      css,
      (selector) =>
        selector.includes('data-focus-modality="pointer"') && selector.includes(":focus-visible")
    );
    expect(rules.length, "포인터 모달리티 규칙").toBeGreaterThan(0);
    const rule = rules[0];
    expect(rule.body).toMatch(/outline(?:-style)?:\s*none/);
    // 레이어 안이면 utilities 의 focus-visible:focus-ring 을 이기지 못한다.
    expect(rule.at.filter((head) => head.startsWith("@layer")), rule.selector).toEqual([]);
  });

  it("글 입력 칸은 예외다: 클릭으로 들어가도 캐럿 자리를 링이 알린다", async () => {
    const css = await buildCss(["focus-visible:focus-ring"]);
    const rule = rulesMatching(
      css,
      (selector) =>
        selector.includes('data-focus-modality="pointer"') && selector.includes(":focus-visible")
    )[0];
    expect(rule?.selector).toContain("textarea");
    expect(rule?.selector).toContain("contenteditable");
    expect(rule?.selector).toMatch(/input/);
  });

  it("캐럿 착지점(tabindex=-1)의 UA 링은 base 레이어에서 걷는다 — 명시한 링 유틸은 그대로 이긴다", async () => {
    const css = await buildCss(["focus-visible:focus-ring"]);
    const rules = rulesMatching(
      css,
      (selector) => selector.includes('[tabindex="-1"]') && selector.includes(":focus")
    );
    expect(rules.length, "tabindex=-1 규칙").toBeGreaterThan(0);
    const rule = rules[0];
    expect(rule.body).toMatch(/outline(?:-style)?:\s*none/);
    expect(rule.at).toContain("@layer base");
  });

  it("자식·형제로 링을 그리는 그릇도 포인터 모달리티에서 걷힌다(레이어 밖)", async () => {
    const css = await buildCss(["has-[:focus-visible]:focus-ring", "peer-focus-visible:focus-ring"]);
    const rule = rulesMatching(
      css,
      (selector) =>
        selector.includes('data-focus-modality="pointer"') && selector.includes(":has(:focus-visible)")
    )[0];
    expect(rule, "그릇 규칙").toBeDefined();
    expect(rule?.selector).toContain(".peer:focus-visible ~ *");
    expect(rule?.body).toMatch(/outline(?:-style)?:\s*none/);
    expect(rule?.at.filter((head) => head.startsWith("@layer"))).toEqual([]);
  });

  it("「늘 보이는 링」 표면은 두 규칙 모두에서 빠진다 (원격 조작 화면)", async () => {
    const css = await buildCss(["focus-visible:focus-ring"]);
    const rules = rulesMatching(css, (selector) => selector.includes('data-focus-modality="pointer"'));
    expect(rules.length).toBeGreaterThanOrEqual(2);
    for (const rule of rules) expect(rule.selector).toContain('[data-focus-ring="always"]');
    const surface = readFileSync(`${HERE}/../features/work/DisplayController.tsx`, "utf8");
    expect(surface).toMatch(/data-testid="work-control-surface"\s+data-focus-ring="always"/);
  });
});

describe("목록 묶음 첫 줄·마지막 줄 초점 고리 모서리 (#6486, README §2.14 ②)", () => {
  it("pane(Card)과 sheet 그릇이 안쪽 반경을 변수로 내고, 첫 줄 위·마지막 줄 아래 단추 모서리가 따른다", async () => {
    const css = await buildCss(["focus-visible:focus-ring"]);
    const pane = rulesMatching(css, (s) => s.includes('[data-list-surface="pane"]'))[0];
    const sheet = rulesMatching(css, (s) => s.includes('[data-list-surface="sheet"]'))[0];
    const first = rulesMatching(
      css,
      (s) => s.includes("[data-list-surface]") && s.includes(":first-child")
    )[0];
    const last = rulesMatching(
      css,
      (s) => s.includes("[data-list-surface]") && s.includes(":last-child")
    )[0];

    expect(pane?.body).toMatch(/--list-surface-radius:\s*calc\(var\(--radius-2xl\)\s*-\s*1px\)/);
    expect(sheet?.body).toMatch(/--list-surface-radius:\s*var\(--radius-lg\)/);
    expect(first?.selector).toContain("li:first-child > button:first-child");
    expect(first?.body).toContain("border-top-left-radius: var(--list-surface-radius)");
    expect(first?.body).toContain("border-top-right-radius: var(--list-surface-radius)");
    // `after` 문장이 붙은 마지막 줄에서는 button 이 :last-child 가 아니라 아래 모서리를 둥글리지 않는다.
    expect(last?.selector).toContain("li:last-child > button:last-child");
    expect(last?.body).toContain("border-bottom-left-radius: var(--list-surface-radius)");
    expect(last?.body).toContain("border-bottom-right-radius: var(--list-surface-radius)");
  });
});
