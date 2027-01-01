import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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
const CATALOGS = "packages/momo-core/src/i18n/catalogs";
// 글자 하나가 통째로 도구 이름이면 표를 읽어야 한다(JSX 속성 · 템플릿 · 따옴표 키 꼴 모두).
const WHOLE_NAME = new Set(["Claude Code", "Codex CLI", "Grok Build", "Antigravity", "Codex", "Grok"]);
// 문장 속 짧은 이름. 「Grok Bot」은 그록봇(호스티드 에이전트)이라 표 밖이다.
const SHORT_NAME = /\bCodex\b(?! CLI)|\bGrok\b(?! Build| Bot)/;
// 표 밖(ADR-0228 A4 :408) — 파일마다 정확한 글자만 풀어 준다. 파일 통째 허용은 정본 하나뿐이다.
const LITERAL_ALLOWLIST: Record<string, readonly string[]> = {
  "clients/web/src/features/welcome/firstAgent.ts": ["Claude Code", "Codex"], // 팀 에이전트 멤버 이름
  "clients/web/src/features/welcome/connectToolName.ts": ["Codex"], // 온보딩 연결 장의 이름(시안 2026-12-30, #8091)
  "packages/momo-core/src/features/settings/cohostedModels.ts": ["OpenAI Codex", "Codex"], // 모델 제공자
  "packages/momo-core/src/features/settings/harnessProfiles.ts": ["Grok · 준비 중"], // otherScreensNoNewToolLogin 단정
  "packages/momo-core/src/features/hostedAgents/presets.ts": [
    "Grok이 이 인증 헤더를 실제로 보내는지는 아직 확인되지 않았어요. 접속이 되지 않으면 값이 아니라 이 방식이 원인일 수 있어요.",
    "말로 전하지 못하면 Grok의 Create Plugin으로 비공개 플러그인을 만들어요.",
  ], // 그록봇 안내
  "clients/web/src/features/hostedAgents/HostedAgentWizard.tsx": ["Grok 리서치"], // 그록봇 이름 예시
};
// 사전에서 표 밖인 키: 모델 이름 · 이미 나간 업데이트 소식 · 팀 에이전트 멤버 이름 ·
// 서버가 같은 글자를 보내는 작업 맡기기 라벨(서버 골든과 한 벌이라 서버 표와 함께 바꾼다).
const DICT_OUT_OF_TABLE = [
  /^common\.listboxGallery\./,
  /^releaseNotes\./,
  /^onboarding\.firstAgent\.(codexLabel|grokLabel|grokDetail)$/,
  /^timeline\.workRequest\.labelCodex$/,
];

/** 소스를 TS 구문 나무로 읽어 글자(문자열 · 템플릿 · JSX 글)와 import 밖 LOCAL_TOOL_NAME 사용 수를 센다. 주석은 나무에 없다. */
function scan(rel: string, source: string) {
  const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, false, kind);
  const texts: string[] = [];
  let tableReads = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    // 표 밖(ADR-0228 A4): 모델을 부르는 말 `HARNESS_BRAIN`.
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "HARNESS_BRAIN") return;
    if (ts.isIdentifier(node) && node.text === "LOCAL_TOOL_NAME") tableReads += 1;
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      texts.push(node.text);
    } else if (ts.isJsxText(node)) texts.push(node.text.trim());
    ts.forEachChild(node, visit);
  };
  visit(file);
  const allowed = LITERAL_ALLOWLIST[rel] ?? [];
  const violations = texts.filter((t) => (WHOLE_NAME.has(t) || SHORT_NAME.test(t)) && !allowed.includes(t));
  return { violations, tableReads };
}

/** 주석을 뺀 코드(구문 나무를 다시 찍어서 — 문자열 속 `//`는 그대로 둔다). */
const withoutComments = (source: string) =>
  ts.createPrinter({ removeComments: true }).printFile(ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX));

function dictViolations(entries: Record<string, unknown>): string[] {
  return Object.entries(entries)
    .filter(([, value]) => typeof value === "string" && SHORT_NAME.test(value))
    .filter(([key]) => !DICT_OUT_OF_TABLE.some((re) => re.test(key)))
    .map(([key]) => key);
}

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
      const { violations, tableReads } = scan(rel, readFileSync(join(ROOT, rel), "utf8"));
      expect(tableReads, `${rel} must read LOCAL_TOOL_NAME outside imports`).toBeGreaterThan(0);
      expect(violations, `${rel} has hardcoded tool name`).toEqual([]);
    }
  });

  it("정본(detect.ts) 밖에 도구 이름을 손으로 적은 운영 파일이나 중복 표가 0건이다", () => {
    const violations: string[] = [];
    for (const base of ["packages/momo-core/src", "clients/web/src", "clients/mobile/src"]) {
      for (const file of walkTs(join(ROOT, base))) {
        const rel = relative(ROOT, file).replace(/\\/g, "/");
        if (rel === SOURCE_OF_TRUTH) continue;
        for (const text of scan(rel, readFileSync(file, "utf8")).violations) violations.push(`${rel}: ${text}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("가드는 JSX 속성 · 템플릿 · 따옴표 키 · 문장 · 주소 뒤 · JSX 글 꼴을 잡고, 표 읽기 · 주석 · 허용 글자는 놓아 준다", () => {
    const caught = (src: string, rel = "clients/web/src/x.tsx") => scan(rel, src).violations;
    expect(caught('const a = <Row name="Grok" />;')).toEqual(["Grok"]);
    expect(caught("const b = `Codex CLI`;")).toEqual(["Codex CLI"]);
    expect(caught('const c = { "codex": "Codex" };')).toEqual(["Codex"]);
    expect(caught('const d = "Codex 로그인";')).toEqual(["Codex 로그인"]);
    expect(caught('const e = ["https://x.test", "Grok Build"];')).toEqual(["Grok Build"]);
    expect(caught("const f = <span>Grok</span>;")).toEqual(["Grok"]);
    expect(caught("const g = `${x} 쓰는 Codex`;")).toEqual([" 쓰는 Codex"]);
    expect(caught('const h = <Row name={LOCAL_TOOL_NAME.grok} />; // Codex 메모\nconst i = "Grok Bot · Codex CLI 로그인";')).toEqual([]);
    expect(scan("x.ts", 'import { LOCAL_TOOL_NAME } from "y";').tableReads).toBe(0);
    // 허용은 파일 + 정확한 글자 단위다: firstAgent.ts도 멤버 이름 밖의 도구 이름은 잡힌다.
    const firstAgent = "clients/web/src/features/welcome/firstAgent.ts";
    expect(caught('const n = ["Claude Code", "Codex"];', firstAgent)).toEqual([]);
    expect(caught('const n = "Grok Build";', firstAgent)).toEqual(["Grok Build"]);
  });

  it("사전 문장 속 도구 이름도 표 글자와 같다(일곱 언어, 표 밖 키 제외)", () => {
    expect(dictViolations({ "myTools.header.cardMeaning": "Claude Code·Codex 구독" })).toEqual(["myTools.header.cardMeaning"]);
    expect(dictViolations({ "x.grok": "Grok을 찾았어요", "x.ok": "Codex CLI · Grok Build · Grok Bot" })).toEqual(["x.grok"]);
    expect(dictViolations({ "releaseNotes.v1.a": "Codex", "common.listboxGallery.groupTwo": "OpenAI Codex" })).toEqual([]);
    const violations: string[] = [];
    for (const lang of readdirSync(join(ROOT, CATALOGS))) {
      for (const name of readdirSync(join(ROOT, CATALOGS, lang)).filter((n) => n.endsWith(".json"))) {
        const entries = JSON.parse(readFileSync(join(ROOT, CATALOGS, lang, name), "utf8")) as Record<string, unknown>;
        for (const key of dictViolations(entries)) violations.push(`${lang}/${name}: ${key}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("내 도구 확인 상태 문구는 목록 길이(LOCAL_TOOL_IDS.length)를 넘긴다", () => {
    const pane = withoutComments(readFileSync(join(ROOT, "clients/web/src/features/aiHub/tools/MyToolsPane.tsx"), "utf8"));
    expect(pane).toMatch(/myToolsScanStatusKey\([\s\S]*?\),\s*\{\s*count:\s*LOCAL_TOOL_IDS\.length\s*\}/);
  });
});
