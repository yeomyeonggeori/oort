import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// =============================================================================
// 닫힌 크기 표 밖의 수치 클래스 0개 (#8057).
//
// `--spacing-*` 배수를 걷어 냈으므로 표에 없는 `size-7` · `max-h-60` · `gap-1.5` 는 CSS 가 아예 생기지 않는다. 틀린 크기로 서는
// 것이 아니라 **조용히 사라진다**: 상태 이모지 단추가 19×22 로 서 있었고, 기록 목록은 높이 상한 없이 길어졌다. 린트도 타입도
// 이것을 말하지 않으므로 소스의 수치 클래스를 표(`tokens.css`)와 대조한다.
// =============================================================================

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TOKENS = readFileSync(join(SRC, "design/tokens.css"), "utf8");
const STEPS = new Set([...TOKENS.matchAll(/--spacing-([\w-]+):/g)].map((match) => match[1]));
const NUMERIC =
  /(?<![\w.-])-?((?:min-|max-)?[hw]|size|basis|[pm][xytrblse]?|gap(?:-[xy])?|space-[xy]|inset(?:-[xy])?|top|right|bottom|left|start|end)-(\d+(?:\.\d+)?)(?![\w/.%-])/g;

// #8045 가 이 두 파일의 해당 줄을 지운다. 그것이 착륙하면 이 목록도 비운다.
const LEAVING = new Set(["features/hostedAgents/HostedAgentWizard.tsx", "features/hostedAgents/OneTimeSecretCard.tsx"]);

export function offScale(source: string): string[] {
  const hits: string[] = [];
  for (const [literal] of source.matchAll(/"[^"\n]*"|`[^`]*`/g)) {
    for (const match of literal.matchAll(NUMERIC)) if (!STEPS.has(match[2]!)) hits.push(match[0]);
  }
  return hits;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx$/.test(entry.name) && !entry.name.includes(".test.") ? [path] : [];
  });
}

describe("닫힌 크기 표", () => {
  it("화면 소스의 수치 클래스는 모두 표에 있다", () => {
    const stray = sources(SRC)
      .filter((path) => !LEAVING.has(relative(SRC, path)))
      .flatMap((path) => {
        // 주석 속의 「왜 안 쓰는가」는 클래스가 아니다.
        const code = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
        return offScale(code).map((name) => `${relative(SRC, path)}: ${name}`);
      });
    expect(stray).toEqual([]);
  });

  it("표에 없는 값은 잡고, 표에 있는 값 · 분수 · 이름은 지나간다", () => {
    expect(offScale('"flex size-7 gap-1.5 hover:max-h-60"')).toEqual(["size-7", "gap-1.5", "max-h-60"]);
    expect(offScale('"size-4 w-1/2 -mx-1 size-control-sm z-10 col-span-2"')).toEqual([]);
  });
});
