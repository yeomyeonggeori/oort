import { describe, expect, it } from "vitest";
import { createLocaleService, resolveLocaleContext } from "../../i18n";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as esCatalog } from "../../i18n/generated/es-419";
import { catalog as frCatalog } from "../../i18n/generated/fr-FR";
import { catalog as jaCatalog } from "../../i18n/generated/ja-JP";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { catalog as zhHansCatalog } from "../../i18n/generated/zh-Hans";
import { catalog as zhHantCatalog } from "../../i18n/generated/zh-Hant";
import { OORT_CLI_VERIFIED } from "./devAccessModel";
import {
  claudeEnvAddCommand,
  codexEnvAddCommand,
  codingToolsDocUrl,
  CONFIRMED_CLI_ADD_COMMANDS,
  CONFIRMED_ENV_EXPORT_COMMAND,
  DEV_GUIDE_TOOLS,
  DEV_REVEAL_TOOLS,
  devGuideForTool,
  formatDevGuidePrompt,
  type DevGuideTool,
} from "./devAccessGuide";

const ORIGIN = "https://oort.example.com";

const SECRET_PATTERNS = [
  /momo_dev_v1\./,
  /momo_devr_v1\./,
  /--header/,
  /(^|\s)-H\s/,
];

describe("coding-tool connection guide (#7457)", () => {
  it("exposes exactly four coding-tool tabs in the always-visible card and keeps cli only in reveal", () => {
    expect(DEV_GUIDE_TOOLS).toEqual([
      "claude_code",
      "codex",
      "grok_build",
      "antigravity",
    ]);
    expect(DEV_GUIDE_TOOLS).not.toContain("cli");
    expect(DEV_REVEAL_TOOLS.filter((t) => t === "cli")).toHaveLength(1);
    expect(DEV_REVEAL_TOOLS).toEqual([
      "claude_code",
      "codex",
      "grok_build",
      "antigravity",
      "cli",
    ]);
  });

  it("formats confirmed commands and prompts consistently with placeholders", () => {
    const koService = createLocaleService({
      ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }),
      catalog: koCatalog,
    });
    const enService = createLocaleService({
      ...resolveLocaleContext("en-US", { languages: ["en-US"] }),
      catalog: enCatalog,
    });

    expect(CONFIRMED_ENV_EXPORT_COMMAND).toBe("read -rs OORT_TOKEN && export OORT_TOKEN");
    expect(claudeEnvAddCommand("<서버 주소>")).toBe(
      `claude mcp add-json --scope project oort '{"type":"http","url":"<서버 주소>/v1/mcp/me","headers":{"Authorization":"Bearer \${OORT_TOKEN}"}}'`
    );
    expect(codexEnvAddCommand("<서버 주소>")).toBe(
      "codex mcp add oort --url <서버 주소>/v1/mcp/me --bearer-token-env-var OORT_TOKEN"
    );

    const koPromptCli = formatDevGuidePrompt(koService.formatMessage, "with_cli", "<서버 주소>");
    const koPromptEnv = formatDevGuidePrompt(koService.formatMessage, "without_cli", "<서버 주소>");
    expect(koPromptCli).toContain("oort login --server <서버 주소>");
    expect(koPromptCli).toContain(CONFIRMED_CLI_ADD_COMMANDS.claude_code);
    expect(koPromptCli).toContain(CONFIRMED_CLI_ADD_COMMANDS.codex);
    expect(koPromptCli).toContain(CONFIRMED_CLI_ADD_COMMANDS.antigravity);
    expect(koPromptEnv).toContain(claudeEnvAddCommand("<서버 주소>"));
    expect(koPromptEnv).toContain(codexEnvAddCommand("<서버 주소>"));

    const enPromptCli = formatDevGuidePrompt(enService.formatMessage, "with_cli", "<server-url>");
    const enPromptEnv = formatDevGuidePrompt(enService.formatMessage, "without_cli", "<server-url>");
    expect(enPromptCli).toContain("oort login --server <server-url>");
    expect(enPromptEnv).toContain(claudeEnvAddCommand("<server-url>"));
    expect(enPromptEnv).toContain(codexEnvAddCommand("<server-url>"));
  });

  it("shows 0 oort mcp entries before CLI distribution and marks Grok Build and Antigravity unverified", () => {
    expect(OORT_CLI_VERIFIED).toBe(false);

    for (const tool of DEV_GUIDE_TOOLS) {
      const guide = devGuideForTool(tool, ORIGIN);
      expect(guide.cliGuide, tool).toBeNull();
    }

    const claude = devGuideForTool("claude_code", ORIGIN);
    expect(claude.status).toBe("verified");
    expect(claude.envGuide).not.toBeNull();
    expect(claude.warningKey).toBe("auth.devAccessGuide.claudeEnvWarning");

    const codex = devGuideForTool("codex", ORIGIN);
    expect(codex.status).toBe("verified");
    expect(codex.envGuide).not.toBeNull();
    expect(codex.warningKey).toBe("auth.devAccessGuide.codexBackupWarning");

    const grok = devGuideForTool("grok_build", ORIGIN);
    expect(grok.status).toBe("unverified");
    expect(grok.envGuide).toBeNull();

    const antigravity = devGuideForTool("antigravity", ORIGIN);
    expect(antigravity.status).toBe("unverified");
    expect(antigravity.envGuide).toBeNull();
  });

  it("puts oort mcp first where verified after CLI distribution while keeping Grok Build unverified", () => {
    for (const tool of ["claude_code", "codex", "antigravity"] as const) {
      const guide = devGuideForTool(tool, ORIGIN, { cliVerified: true });
      expect(guide.status, tool).toBe("verified");
      expect(guide.cliGuide, tool).not.toBeNull();
      expect(guide.cliGuide?.addCommand).toBe(CONFIRMED_CLI_ADD_COMMANDS[tool]);
    }

    const antigravity = devGuideForTool("antigravity", ORIGIN, { cliVerified: true });
    expect(antigravity.envGuide).toBeNull();
    expect(antigravity.cliGuide?.warningKey).toBe("auth.devAccessGuide.antigravityOverwriteWarning");

    const grok = devGuideForTool("grok_build", ORIGIN, { cliVerified: true });
    expect(grok.status).toBe("unverified");
    expect(grok.cliGuide).toBeNull();
    expect(grok.envGuide).toBeNull();
  });

  it("rejects unsafe or relative server origins (negative control)", () => {
    for (const badOrigin of [
      "",
      "/",
      "ftp://oort.example.com",
      "https://oort.example.com/$(id)",
      "https://oort.example.com/a b",
      'https://oort.example.com/"x',
    ]) {
      for (const tool of DEV_GUIDE_TOOLS) {
        const guide = devGuideForTool(tool, badOrigin, { cliVerified: true });
        expect(guide.status, `${tool} ${badOrigin}`).toBe("invalid_origin");
        expect(guide.cliGuide).toBeNull();
        expect(guide.envGuide).toBeNull();
      }
    }
  });

  it("never embeds secrets, tokens, passwords or header flags in any generated snippet or prompt", () => {
    const koService = createLocaleService({
      ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }),
      catalog: koCatalog,
    });
    const enService = createLocaleService({
      ...resolveLocaleContext("en-US", { languages: ["en-US"] }),
      catalog: enCatalog,
    });

    const texts: string[] = [];
    for (const cliVerified of [false, true]) {
      for (const tool of DEV_GUIDE_TOOLS as readonly DevGuideTool[]) {
        const guide = devGuideForTool(tool, ORIGIN, { cliVerified });
        if (guide.status !== "verified") continue;
        if (guide.cliGuide) {
          texts.push(
            guide.cliGuide.listCommand,
            guide.cliGuide.loginCommand,
            guide.cliGuide.addCommand,
            koService.formatMessage(guide.cliGuide.prompt.key, guide.cliGuide.prompt.values as never),
            enService.formatMessage(guide.cliGuide.prompt.key, guide.cliGuide.prompt.values as never)
          );
        }
        if (guide.envGuide) {
          texts.push(
            guide.envGuide.tokenEnvCommand,
            guide.envGuide.addCommand,
            guide.envGuide.configContent,
            koService.formatMessage(guide.envGuide.prompt.key, guide.envGuide.prompt.values as never),
            enService.formatMessage(guide.envGuide.prompt.key, guide.envGuide.prompt.values as never)
          );
        }
      }
    }

    expect(texts.length).toBeGreaterThan(20);
    for (const text of texts) {
      for (const pattern of SECRET_PATTERNS) {
        expect(text).not.toMatch(pattern);
      }
    }
  });

  it("resolves locale-appropriate documentation URLs and carries all guide keys across 7 locales", () => {
    expect(codingToolsDocUrl("ko-KR")).toBe("https://app.oor7.com/docs/ko/coding-tools/");
    expect(codingToolsDocUrl("en-US")).toBe("https://app.oor7.com/docs/en/coding-tools/");
    expect(codingToolsDocUrl("ja-JP")).toBe("https://app.oor7.com/docs/en/coding-tools/");

    const allCatalogs = [
      ["ko-KR", koCatalog],
      ["en-US", enCatalog],
      ["ja-JP", jaCatalog],
      ["zh-Hans", zhHansCatalog],
      ["zh-Hant", zhHantCatalog],
      ["es-419", esCatalog],
      ["fr-FR", frCatalog],
    ] as const;

    const guideKeys = Object.keys(koCatalog).filter(
      (k) => k.startsWith("auth.devAccessGuide.") || k.startsWith("settings.devAccess.guide")
    );
    expect(guideKeys.length).toBe(22);

    const hangul = /[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/;
    const emdash = /[\u2013\u2014]/;

    const sampleValues: Record<string, string> = {
      listCommand: "claude mcp list",
      path: ".mcp.json",
      serverUrl: ORIGIN,
      tokenEnv: "OORT_TOKEN",
      tokenEnvRef: "${OORT_TOKEN}",
      claudeAddCommand: CONFIRMED_CLI_ADD_COMMANDS.claude_code,
      codexAddCommand: CONFIRMED_CLI_ADD_COMMANDS.codex,
      antigravityAddCommand: CONFIRMED_CLI_ADD_COMMANDS.antigravity,
    };

    for (const [locale, catalog] of allCatalogs) {
      const svc = createLocaleService({
        ...resolveLocaleContext(locale, { languages: [locale] }),
        catalog,
      });
      for (const key of guideKeys) {
        const value = svc.formatMessage(key as never, sampleValues as never);
        expect(typeof value, `${locale} ${key}`).toBe("string");
        expect(value.trim().length, `${locale} ${key}`).toBeGreaterThan(0);
        expect(value, `${locale} ${key} emdash`).not.toMatch(emdash);
        if (locale !== "ko-KR") {
          expect(value, `${locale} ${key} hangul`).not.toMatch(hangul);
        }
      }
    }
  });
});
