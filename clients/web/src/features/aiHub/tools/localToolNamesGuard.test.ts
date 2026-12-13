import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCAL_TOOL_IDS, LOCAL_TOOL_NAME } from "@momo/core/features/hostedAgents/detect";
import { HARNESS_LABEL as AI_HUB_HARNESS_LABEL } from "@momo/core/features/ai/aiHubModel";
import { HARNESS_LABEL as ONBOARDING_HARNESS_LABEL } from "@momo/core/features/onboarding/aiConnect";
import { ADD_SUBSCRIPTION_CHIP, HARNESS_CLI_NAME } from "@momo/core/features/settings/harnessProfiles";
import { HARNESS_LABEL as TERMINAL_HARNESS_LABEL } from "@/features/workbench/local/LocalTerminalPane";
import { harnessName } from "@/features/work/personalAgentCalling";

// ADR-0228 증보 2026-12-10 A4 · A7 「이름 표」 (#7198): 도구 이름은 LOCAL_TOOL_NAME 한 표만 정본이다.
const ROOT = resolve(fileURLToPath(new URL("../../../../../..", import.meta.url)));
const SOURCE_OF_TRUTH = "packages/momo-core/src/features/hostedAgents/detect.ts";
const WIRED_FILES = [
  "packages/momo-core/src/features/onboarding/aiConnect.ts",
  "packages/momo-core/src/features/ai/aiHubModel.ts",
  "packages/momo-core/src/features/settings/harnessProfiles.ts",
  "clients/web/src/features/workbench/local/LocalTerminalPane.tsx",
  "clients/web/src/features/aiHub/tools/InstallOnlyToolCard.tsx",
  "clients/web/src/features/welcome/FirstAgentStage.tsx",
  "clients/web/src/features/work/personalAgentCalling.ts",
  "clients/web/src/features/chat/AiConnectCard.tsx",
  "clients/mobile/src/features/work/ask/model.ts",
] as const;
const LITERAL_ALLOWLIST = new Set([SOURCE_OF_TRUTH, "clients/web/src/features/welcome/firstAgent.ts"]);
const TOOL_NAME_LITERAL = /(["'])(Claude Code|Codex CLI|Grok Build|Antigravity|Gemini CLI)\1/;
const TOOL_TABLE_ENTRY =
  /\b(?:claude|claude_code|codex|grok|antigravity|gemini)\s*:\s*(["'])(Claude Code|Codex|Codex CLI|Grok|Grok Build|Antigravity|Gemini CLI)\1/;

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "generated" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !/Fixtures\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("도구 이름 한 표(LOCAL_TOOL_NAME) 가드 (#7198)", () => {
  it("코어 · 웹의 모든 도구 이름 표가 LOCAL_TOOL_NAME과 같은 글자를 돌려준다", () => {
    expect(LOCAL_TOOL_NAME.claude).toBe("Claude Code");
    expect(LOCAL_TOOL_NAME.codex).toBe("Codex CLI");
    expect(LOCAL_TOOL_NAME.grok).toBe("Grok Build");
    for (const id of LOCAL_TOOL_IDS) expect(LOCAL_TOOL_NAME[id].trim().length, id).toBeGreaterThan(0);
    expect(ONBOARDING_HARNESS_LABEL).toEqual({ claude: LOCAL_TOOL_NAME.claude, codex: LOCAL_TOOL_NAME.codex });
    expect(AI_HUB_HARNESS_LABEL).toEqual({ claude_code: LOCAL_TOOL_NAME.claude, codex: LOCAL_TOOL_NAME.codex });
    expect(HARNESS_CLI_NAME).toEqual({ claude: LOCAL_TOOL_NAME.claude, codex: LOCAL_TOOL_NAME.codex });
    expect(ADD_SUBSCRIPTION_CHIP.claude).toBe(LOCAL_TOOL_NAME.claude);
    expect(ADD_SUBSCRIPTION_CHIP.codex).toContain(LOCAL_TOOL_NAME.codex);
    expect(TERMINAL_HARNESS_LABEL).toEqual({
      claude: LOCAL_TOOL_NAME.claude,
      codex: LOCAL_TOOL_NAME.codex,
      grok: LOCAL_TOOL_NAME.grok,
    });
    expect(harnessName("claude")).toBe(LOCAL_TOOL_NAME.claude);
    expect(harnessName("claude_code")).toBe(LOCAL_TOOL_NAME.claude);
    expect(harnessName("codex")).toBe(LOCAL_TOOL_NAME.codex);
  });

  it("배선된 화면 · 모델 파일은 모두 LOCAL_TOOL_NAME을 읽고 도구 이름 글자를 손으로 적지 않는다", () => {
    for (const rel of WIRED_FILES) {
      const code = stripComments(readFileSync(join(ROOT, rel), "utf8"));
      expect(code, `${rel} must read LOCAL_TOOL_NAME`).toContain("LOCAL_TOOL_NAME");
      expect(TOOL_NAME_LITERAL.test(code), `${rel} has hardcoded tool name`).toBe(false);
    }
  });

  it("정본(detect.ts) 밖에 도구 이름을 손으로 적은 운영 파일이나 중복 표가 0건이다", () => {
    const literalViolations: string[] = [];
    const tableViolations: string[] = [];
    for (const base of ["packages/momo-core/src", "clients/web/src", "clients/mobile/src"]) {
      for (const file of walkTs(join(ROOT, base))) {
        const rel = relative(ROOT, file).replace(/\\/g, "/");
        const code = stripComments(readFileSync(file, "utf8"));
        if (!LITERAL_ALLOWLIST.has(rel) && TOOL_NAME_LITERAL.test(code)) literalViolations.push(rel);
        if (rel !== SOURCE_OF_TRUTH) {
          // 표 밖(ADR-0228 A4): 모델을 부르는 말 `HARNESS_BRAIN`만 제외한다.
          const withoutBrain = code.replace(/export const HARNESS_BRAIN[\s\S]*?\};/g, "");
          if (TOOL_TABLE_ENTRY.test(withoutBrain)) tableViolations.push(rel);
        }
      }
    }
    expect(literalViolations).toEqual([]);
    expect(tableViolations).toEqual([]);
  });

  it("내 도구 확인 상태 문구는 목록 길이(LOCAL_TOOL_IDS.length)를 넘긴다", () => {
    const pane = stripComments(readFileSync(join(ROOT, "clients/web/src/features/aiHub/tools/MyToolsPane.tsx"), "utf8"));
    expect(pane).toMatch(/myToolsScanStatusKey\([\s\S]*?\),\s*\{\s*count:\s*LOCAL_TOOL_IDS\.length\s*\}/);
  });
});
