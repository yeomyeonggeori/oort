import { describe, expect, it } from "vitest";
import { createLocaleService, resolveLocaleContext } from "../../i18n";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as esCatalog } from "../../i18n/generated/es-419";
import { catalog as frCatalog } from "../../i18n/generated/fr-FR";
import { catalog as jaCatalog } from "../../i18n/generated/ja-JP";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { catalog as zhHansCatalog } from "../../i18n/generated/zh-Hans";
import { catalog as zhHantCatalog } from "../../i18n/generated/zh-Hant";
import { normalizeDevServerOrigin, OORT_CLI_VERIFIED } from "./devAccessModel";
import {
  claudeEnvAddCommand,
  codexEnvAddCommand,
  codingToolsDocUrl,
  CONFIRMED_CLI_ADD_COMMANDS,
  CONFIRMED_ENV_CAVEAT_KEY,
  CONFIRMED_ENV_EXPORT_COMMAND,
  DEV_GUIDE_TOOLS,
  DEV_REVEAL_TOOLS,
  devGuideForTool,
  formatDevGuidePrompt,
  PROJECT_CLI_ADD_COMMANDS,
  type DevGuideTool,
} from "./devAccessGuide";

// 이 패키지의 `tsc`에는 Node의 타입이 없다(`linkDiagnostics.server.test.ts`와 같은 길).
const nodeModule = <T>(name: string) => import(/* @vite-ignore */ name) as Promise<T>;
const { readFileSync } = await nodeModule<{ readFileSync(path: URL, encoding: "utf8"): string }>("node:fs");
// eslint-disable-next-line no-restricted-syntax
const DOCS = new URL("../../../../../clients/site/docs/", (import.meta as unknown as { url: string }).url);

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
    expect(claude.envGuide?.warningKeys).toEqual(["auth.devAccessGuide.claudeEnvWarning"]);

    const codex = devGuideForTool("codex", ORIGIN);
    expect(codex.status).toBe("verified");
    expect(codex.envGuide).not.toBeNull();
    expect(codex.warningKey).toBe("auth.devAccessGuide.codexBackupWarning");
    expect(codex.envGuide?.warningKeys).toEqual([
      "auth.devAccessGuide.codexBackupWarning",
      CONFIRMED_ENV_CAVEAT_KEY,
    ]);

    const koService = createLocaleService({
      ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }),
      catalog: koCatalog,
    });
    for (const guide of [claude, codex]) {
      const warningText = guide.envGuide?.warningKeys
        .map((key) => koService.formatMessage(key))
        .join("\n");
      expect(warningText, guide.tool).toContain("환경 변수");
      expect(warningText, guide.tool).toContain("다른 프로그램");
      expect(warningText, guide.tool).toContain("터미널");
    }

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

  // ADR-0216 D35 (#8080): `oort mcp` alone opens the attached folder's connection only. A guide that forgets the flag would
  // leave the tool with nothing, and one that adds it to a project's connection would tell people to open more than they asked.
  it("names the tool in every entry, says --anywhere for the one login, and never for a project's connection", () => {
    expect(PROJECT_CLI_ADD_COMMANDS).toEqual({
      claude_code: "claude mcp add --scope user oort -- oort mcp --tool claude_code",
      codex: "codex mcp add oort -- oort mcp --tool codex",
      antigravity: "agy mcp add oort oort mcp --tool antigravity",
    });
    const ko = createLocaleService({ ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }), catalog: koCatalog });
    for (const tool of ["claude_code", "codex", "antigravity"] as const) {
      const words = (project: boolean) => {
        const cli = devGuideForTool(tool, ORIGIN, { cliVerified: true, project }).cliGuide!;
        return { ...cli, asked: ko.formatMessage(cli.prompt.key, cli.prompt.values as never) };
      };
      const wide = words(false);
      expect(wide.addCommand).toBe(`${PROJECT_CLI_ADD_COMMANDS[tool]} --anywhere`);
      expect(wide.loginCommand).toBe(`oort login --server ${ORIGIN}`);
      expect(wide.asked).toContain(wide.addCommand);
      const project = words(true);
      expect(project.addCommand).toBe(PROJECT_CLI_ADD_COMMANDS[tool]);
      expect(project.loginCommand).toBe(`read -rs OORT_TOKEN && printf '%s' "$OORT_TOKEN" | oort login --here --server ${ORIGIN} --with-token`);
      expect(project.loginLabelKey).toBe("auth.devAccessProject.login");
      expect(project.asked).toContain(`${project.addCommand}\n`);
      expect([project.addCommand, project.loginCommand, project.asked].join("\n")).not.toContain("--anywhere");
    }
  });

  it("says the same in the public guide, in both languages", () => {
    for (const [lang, server, catalog] of [["ko", "<서버 주소>", koCatalog], ["en", "<server-url>", enCatalog]] as const) {
      const doc = readFileSync(new URL(`${lang}/coding-tools.md`, DOCS), "utf8");
      const lines = doc.split("\n");
      for (const command of [...Object.values(CONFIRMED_CLI_ADD_COMMANDS), PROJECT_CLI_ADD_COMMANDS.claude_code, PROJECT_CLI_ADD_COMMANDS.codex]) expect(lines, lang).toContain(command);
      // An entry without its tool is what an `oort` of before did.
      expect(lines.filter((line) => /-- oort mcp$|oort oort mcp$/.test(line)), lang).toEqual([]);
      const service = createLocaleService({ ...resolveLocaleContext(lang === "ko" ? "ko-KR" : "en-US", { languages: [lang] }), catalog });
      for (const mode of ["with_cli", "without_cli"] as const) expect(doc, `${lang} ${mode}`).toContain(formatDevGuidePrompt(service.formatMessage, mode, server));
    }
  });

  it("rejects unsafe, relative, or non-loopback HTTP server origins (negative control)", () => {
    for (const badOrigin of [
      "",
      "/",
      "ftp://oort.example.com",
      "https://oort.example.com/$(id)",
      "https://oort.example.com/a b",
      'https://oort.example.com/"x',
      "https://user:pass@oort.example.com",
      "https://oort.example.com?x=1",
      "https://oort.example.com#frag",
      "http://oort.example.com",
      "http://192.168.1.10:28000",
      "http://10.0.0.5:8080",
      "http://172.16.0.1:8080",
      "http://mac-mini.local:28000",
      "http://127.0.0.1.evil.example",
      "http://localhost.evil.example",
      "http://0.0.0.0:3000",
      "http://[::]:3000",
      "http://[::ffff:127.0.0.1]:3000",
    ]) {
      expect(normalizeDevServerOrigin(badOrigin), badOrigin).toBeNull();
      for (const cliVerified of [false, true]) {
        for (const tool of DEV_GUIDE_TOOLS) {
          const guide = devGuideForTool(tool, badOrigin, { cliVerified });
          expect(guide.status, `${tool} ${badOrigin} cli=${cliVerified}`).toBe("invalid_origin");
          expect(guide.cliGuide).toBeNull();
          expect(guide.envGuide).toBeNull();
          expect(guide.warningKey).toBeNull();
        }
      }
    }
  });

  it("accepts HTTPS and local loopback HTTP server origins (positive control)", () => {
    const cases: Array<[string, string]> = [
      ["https://oort.example.com", "https://oort.example.com"],
      ["https://oort.example.com:8443/", "https://oort.example.com:8443"],
      ["https://oort.example.com/momo/", "https://oort.example.com/momo"],
      ["http://localhost:3000", "http://localhost:3000"],
      ["http://127.0.0.1:18000/", "http://127.0.0.1:18000"],
      ["http://127.0.0.2:8080", "http://127.0.0.2:8080"],
      ["http://[::1]:3000", "http://[::1]:3000"],
    ];
    for (const [raw, expected] of cases) {
      expect(normalizeDevServerOrigin(raw), raw).toBe(expected);
      for (const tool of ["claude_code", "codex"] as const) {
        const guide = devGuideForTool(tool, raw);
        expect(guide.status, `${tool} ${raw}`).toBe("verified");
        expect(guide.envGuide?.addCommand, `${tool} ${raw}`).toContain(`${expected}/v1/mcp/me`);
      }
      const antigravity = devGuideForTool("antigravity", raw, { cliVerified: true });
      expect(antigravity.status, `antigravity ${raw}`).toBe("verified");
      expect(antigravity.cliGuide?.loginCommand).toBe(`oort login --server ${expected}`);
      expect(antigravity.cliGuide?.addCommand).toBe(CONFIRMED_CLI_ADD_COMMANDS.antigravity);
      expect(antigravity.envGuide).toBeNull();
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
