import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createMessageService } from "@momo/core/i18n";
import { catalog as enUS } from "@momo/core/i18n/generated/en-US";
import { catalog as koKR } from "@momo/core/i18n/generated/ko-KR";
import { LOCAL_TOOL_IDS } from "@momo/core/features/hostedAgents/detect";
import {
  CODING_TOOL_TOKEN_ENV_VAR,
  ONBOARDING_CODING_TOOLS,
} from "@momo/core/features/onboarding/codingTools";

// =============================================================================
// 코어 코딩 도구 표 ↔ 사이트 코딩 도구 문서(`clients/site/docs/{ko,en}/coding-tools.md`)
// 글자 단위 대조 시험 (#7438). 한쪽만 고치면 즉시 빨강이 된다.
// =============================================================================

const REPO_ROOT = resolve(fileURLToPath(new URL("../../../../..", import.meta.url)));

function extractSection(doc: string, heading: string): string {
  const start = doc.indexOf(heading);
  if (start < 0) throw new Error(`Heading not found: ${heading}`);
  const after = doc.slice(start + heading.length);
  const next = after.search(/\n## /);
  return next < 0 ? after : after.slice(0, next);
}

function extractFencedBlocks(section: string, lang: string): string[] {
  const re = new RegExp("```" + lang + "\\n([\\s\\S]*?)\\n```", "g");
  return [...section.matchAll(re)].map((m) => m[1]!).filter((s) => s !== undefined);
}

const SECRET_LIKE_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "oort dev token prefix", re: /\boort_(?:dev|pat|tok|secret|key)_[A-Za-z0-9_-]+/i },
  { name: "api key prefix", re: /\b(?:sk|pk|xai|ghp|gho|pat)-[A-Za-z0-9_-]{8,}/ },
  { name: "inline bearer secret", re: /Bearer\s+(?!\$\{OORT_TOKEN\})[A-Za-z0-9._~+/-]{8,}/ },
  { name: "jwt shape", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { name: "cli header flag with secret", re: /(?:^|\s)(?:-H|--header)\s/ },
  { name: "password assignment", re: /(?:password|passwd|secret|token)\s*=\s*['"]?[A-Za-z0-9_-]{6,}/i },
];

describe("코딩 도구 명령 · 프롬프트 정본 ↔ 사이트 문서 글자 단위 대조 (#7438)", () => {
  it("한국어 · 영어 사이트 문서의 명령과 프롬프트 2가 코어 표와 한 글자도 다르지 않다", () => {
    const cases = [
      {
        locale: "ko" as const,
        svc: createMessageService({ messageLocale: "ko-KR", catalog: koKR }),
        withoutCliHeading: "### 명령줄 도구 없이 붙이기",
        prompt2Heading: "### 프롬프트 2: 명령줄 도구가 없을 때",
        notGuidedLabel: "아직 안내하지 않아요",
      },
      {
        locale: "en" as const,
        svc: createMessageService({ messageLocale: "en-US", catalog: enUS }),
        withoutCliHeading: "### Connecting without the CLI",
        prompt2Heading: "### Prompt 2: without the oort CLI",
        notGuidedLabel: "Not guided yet",
      },
    ];

    for (const c of cases) {
      const doc = readFileSync(
        resolve(REPO_ROOT, `clients/site/docs/${c.locale}/coding-tools.md`),
        "utf8"
      );
      const withoutCli = extractSection(doc, c.withoutCliHeading);
      const shBlocks = extractFencedBlocks(withoutCli, "sh");
      const claudeCmdInDoc = shBlocks.find((b) => b.startsWith("claude mcp add-json "));
      const codexCmdInDoc = shBlocks.find((b) => b.startsWith("codex mcp add "));

      expect(claudeCmdInDoc, `${c.locale} claude cmd in doc`).toBeDefined();
      expect(codexCmdInDoc, `${c.locale} codex cmd in doc`).toBeDefined();

      const claudeCopy = ONBOARDING_CODING_TOOLS.claude.copy!;
      const codexCopy = ONBOARDING_CODING_TOOLS.codex.copy!;

      expect(c.svc.formatMessage(claudeCopy.commandKey)).toBe(claudeCmdInDoc);
      expect(c.svc.formatMessage(codexCopy.commandKey)).toBe(codexCmdInDoc);

      const prompt2Section = extractSection(doc, c.prompt2Heading);
      const promptBlocks = extractFencedBlocks(prompt2Section, "text");
      expect(promptBlocks).toHaveLength(1);
      expect(
        c.svc.formatMessage(claudeCopy.promptKey, { envVar: CODING_TOOL_TOKEN_ENV_VAR })
      ).toBe(promptBlocks[0]);
      expect(
        c.svc.formatMessage(codexCopy.promptKey, { envVar: CODING_TOOL_TOKEN_ENV_VAR })
      ).toBe(promptBlocks[0]);

      // 미확인 도구(Grok Build · Antigravity)는 문서와 코어 표 모두 미안내 상태다.
      expect(doc).toContain(`| Grok Build | ${c.notGuidedLabel} |`);
      expect(doc).toContain(`| Antigravity | ${c.notGuidedLabel} |`);
      expect(ONBOARDING_CODING_TOOLS.grok.copy).toBeNull();
      expect(ONBOARDING_CODING_TOOLS.antigravity.copy).toBeNull();
    }
  });

  it("문서가 설정 파일 손상을 경고한 도구(Codex)에는 백업 경고가 서고, 문서와 같은 파일 · 같은 조치를 가리킨다", () => {
    const cases = [
      {
        locale: "ko" as const,
        svc: createMessageService({ messageLocale: "ko-KR", catalog: koKR }),
        docNote: /`~\/\.codex\/config\.toml`을 백업/,
        screenBackup: "백업",
      },
      {
        locale: "en" as const,
        svc: createMessageService({ messageLocale: "en-US", catalog: enUS }),
        docNote: /back up `~\/\.codex\/config\.toml`/,
        screenBackup: "back up",
      },
    ];
    // 경고 없이 복사를 건네는 길은 닫혀 있다: 명령을 복사하게 하는 도구 중 Codex에는 경고 키가 반드시 있다.
    expect(ONBOARDING_CODING_TOOLS.codex.copy).not.toBeNull();
    expect(ONBOARDING_CODING_TOOLS.codex.warningKey).not.toBeNull();
    expect(ONBOARDING_CODING_TOOLS.claude.warningKey).toBeNull();
    for (const c of cases) {
      const doc = readFileSync(
        resolve(REPO_ROOT, `clients/site/docs/${c.locale}/coding-tools.md`),
        "utf8"
      );
      expect(doc, `${c.locale} doc backup note`).toMatch(c.docNote);
      const warning = c.svc.formatMessage(ONBOARDING_CODING_TOOLS.codex.warningKey!);
      expect(warning).toContain("~/.codex/config.toml");
      expect(warning).toContain(c.screenBackup);
      expect(warning).toContain("codex mcp add");
    }
  });

  it("도구 넷 × 두 종류(명령 · 프롬프트) × 두 언어 모두 비밀 값 모양이 0건이다", () => {
    const services = [
      createMessageService({ messageLocale: "ko-KR", catalog: koKR }),
      createMessageService({ messageLocale: "en-US", catalog: enUS }),
    ];
    let scanned = 0;
    for (const id of LOCAL_TOOL_IDS) {
      const copy = ONBOARDING_CODING_TOOLS[id].copy;
      if (copy === null) continue;
      for (const svc of services) {
        const texts = [
          svc.formatMessage(copy.commandKey),
          svc.formatMessage(copy.promptKey, { envVar: CODING_TOOL_TOKEN_ENV_VAR }),
        ];
        for (const text of texts) {
          scanned += 1;
          for (const rule of SECRET_LIKE_PATTERNS) {
            expect(text, `${id} matched ${rule.name}`).not.toMatch(rule.re);
          }
        }
      }
    }
    expect(scanned).toBe(8);
  });
});
