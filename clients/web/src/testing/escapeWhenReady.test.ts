import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// =============================================================================
// 브라우저 시험의 「층이 보이자마자 Esc」 장부 (#7057).
//
// Radix 층은 보인 뒤 effect에서 Esc 처리를 건다. 그래서 *.browser.test.ts 는 Esc를 `pressEscapeWhenReady(page)`로만 누른다.
// 층을 닫는 Esc가 아닌 자리(조합 중 Esc가 닫지 않는지 보기 · 툴팁 정리)만 같은 줄에 `// raw-escape: <까닭>`을 단다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

const RAW_ESCAPE = /\.press\(\s*["'`]Escape["'`]\s*\)/;
const EXEMPT = /\/\/ raw-escape: \S/;

function rawEscapeLines(text: string): number[] {
  return text
    .split("\n")
    .flatMap((line, index) => (RAW_ESCAPE.test(line) && !EXEMPT.test(line) ? [index + 1] : []));
}

function browserTests(): string[] {
  return (readdirSync(SRC, { recursive: true }) as string[])
    .filter((path) => path.endsWith(".browser.test.ts"))
    .sort();
}

describe("브라우저 시험의 Esc는 층이 준비된 뒤에 누른다 (#7057)", () => {
  it("찾는 식이 맨 Esc 누름을 잡고, 까닭을 단 줄 · 도우미 부름은 넘긴다", () => {
    expect(rawEscapeLines('await page.keyboard.press("Escape");')).toEqual([1]);
    expect(rawEscapeLines("await p.keyboard.press('Escape');")).toEqual([1]);
    expect(rawEscapeLines('await page.locator("x").press("Escape");')).toEqual([1]);
    expect(rawEscapeLines('await page.keyboard.press("Escape"); // raw-escape:')).toEqual([1]);
    expect(rawEscapeLines('await page.keyboard.press("Escape"); // raw-escape: 툴팁 정리')).toEqual([]);
    expect(rawEscapeLines("await pressEscapeWhenReady(page);")).toEqual([]);
    expect(rawEscapeLines('new KeyboardEvent("keydown", { key: "Escape" })')).toEqual([]);
  });

  it("모든 *.browser.test.ts 에 맨 press(\"Escape\")가 없다", () => {
    const files = browserTests();
    expect(files.length).toBeGreaterThanOrEqual(40);
    const offenders = files.flatMap((path) =>
      rawEscapeLines(readFileSync(join(SRC, path), "utf8")).map((line) => `src/${path}:${line}`)
    );
    expect(offenders).toEqual([]);
    const users = files.filter((path) => readFileSync(join(SRC, path), "utf8").includes("pressEscapeWhenReady("));
    expect(users.length).toBeGreaterThan(0);
  });
});
