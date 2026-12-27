// Coding-tool connection guide, the single shared table for commands and paste-in prompts
// (ADR-0216 D10 · D26~D27 · Q24 · Q35~37, #7457).
//
// Invariants enforced here:
//   - Always-visible settings card shows exactly four coding tool tabs:
//     Claude Code, Codex CLI, Grok Build, Antigravity (`DEV_GUIDE_TOOLS`).
//     Direct command (`cli`) belongs only in the post-create one-time dialog (`DEV_REVEAL_TOOLS`).
//   - Every confirmed command and prompt matches `clients/site/docs/{ko,en}/coding-tools.md`
//     character for character (pinned by `devAccessGuide.test.ts`).
//   - No secret, token, password, `-H` or `--header` argument ever appears in any snippet or prompt;
//     this module never accepts a token or password parameter.
//   - Unverified methods never emit guessed commands or plugin install buttons: they return
//     `status: "unverified"` with the documentation link.
//   - Before `oort` CLI distribution (`OORT_CLI_VERIFIED === false`), `oort mcp` guidance is 0.
//     After distribution (`cliVerified: true`), `oort mcp` comes first where verified, while the
//     environment-variable method stays collapsible with backup/exposure warnings.
//   - `oort mcp` alone opens only the connection of the folder it was started in (ADR-0216 D35). A guide for the one login
//     says `--anywhere`, a guide for a connection narrowed to a project says `oort login --here`, and every add command
//     names its own tool with `--tool` (#8080).

import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import type { DevTool } from "./devAccess";
import {
  DEV_PROJECT_LOGIN_KEY,
  devProjectLoginCommand,
  normalizeDevServerOrigin,
  OORT_CLI_VERIFIED,
  type DevMessage,
} from "./devAccessModel";

/** The four coding-tool tabs shown in the always-visible settings guide card. */
export const DEV_GUIDE_TOOLS = [
  "claude_code",
  "codex",
  "grok_build",
  "antigravity",
] as const;
export type DevGuideTool = (typeof DEV_GUIDE_TOOLS)[number];

/** Tabs shown in the post-create one-time dialog: the four coding tools plus direct command (`cli`). */
export const DEV_REVEAL_TOOLS: readonly DevTool[] = [
  ...DEV_GUIDE_TOOLS,
  "cli",
];

/** Documentation base URL for coding tool setup guides (`clients/site/values.json` SITE_HOST). */
const CODING_TOOLS_DOCS_BASE = "https://app.oor7.com/docs";

/** Returns the coding-tools documentation URL for the active locale (ko or en). */
export function codingToolsDocUrl(locale: string): string {
  const lang = locale.toLowerCase().startsWith("ko") ? "ko" : "en";
  return `${CODING_TOOLS_DOCS_BASE}/${lang}/coding-tools/`;
}

const TOKEN_ENV = "OORT_TOKEN";
const TOKEN_ENV_REF = "${" + TOKEN_ENV + "}";
const MCP_PATH = "/v1/mcp/me";

/** Shared warning noting that exported env vars are inherited by other processes in the terminal. */
export const CONFIRMED_ENV_CAVEAT_KEY =
  "auth.devAccessCommand.environmentCaveat" satisfies PlainMessageKey;

/** Add commands for a connection attached to a folder (`coding-tools.md`). The first is the one the macOS app runs. */
export const PROJECT_CLI_ADD_COMMANDS = {
  claude_code: "claude mcp add --scope user oort -- oort mcp --tool claude_code",
  codex: "codex mcp add oort -- oort mcp --tool codex",
  antigravity: "agy mcp add oort oort mcp --tool antigravity",
} as const;

/** The same for the one login, which `oort mcp` uses only when it is told to (`coding-tools.md`). */
export const CONFIRMED_CLI_ADD_COMMANDS = {
  claude_code: `${PROJECT_CLI_ADD_COMMANDS.claude_code} --anywhere`,
  codex: `${PROJECT_CLI_ADD_COMMANDS.codex} --anywhere`,
  antigravity: `${PROJECT_CLI_ADD_COMMANDS.antigravity} --anywhere`,
} as const;

/** Confirmed `mcp list` commands per tool (`coding-tools.md`). */
export const CONFIRMED_MCP_LIST_COMMANDS = {
  claude_code: "claude mcp list",
  codex: "codex mcp list",
  antigravity: "agy mcp list",
} as const;

/** Confirmed stdin token export command (`coding-tools.md`). */
export const CONFIRMED_ENV_EXPORT_COMMAND = `read -rs ${TOKEN_ENV} && export ${TOKEN_ENV}`;

export interface DevGuideCodeBlock {
  id: string;
  labelKey: PlainMessageKey;
  labelValues?: Record<string, string>;
  text: string;
  kind: "command" | "config" | "prompt";
}

export interface DevGuideCliMethod {
  id: "oort_mcp";
  listCommand: string;
  loginLabelKey: PlainMessageKey;
  loginCommand: string;
  addCommand: string;
  prompt: DevMessage;
  warningKey?: PlainMessageKey;
}

export interface DevGuideEnvMethod {
  id: "env";
  tokenEnvCommand: string;
  addCommand: string;
  configPath: string;
  configContent: string;
  prompt: DevMessage;
  warningKey: PlainMessageKey;
  /** All warnings to show for this env-var method (tool-specific + shared terminal env caveat). */
  warningKeys: readonly PlainMessageKey[];
}

export type DevToolGuide =
  | {
      status: "invalid_origin";
      tool: DevGuideTool;
      cliGuide: null;
      envGuide: null;
      warningKey: null;
    }
  | {
      status: "unverified";
      tool: DevGuideTool;
      reasonKey: PlainMessageKey;
      cliGuide: null;
      envGuide: null;
      warningKey: null;
    }
  | {
      status: "verified";
      tool: DevGuideTool;
      cliGuide: DevGuideCliMethod | null;
      envGuide: DevGuideEnvMethod | null;
      /** Backup or safety warning shown alongside the collapsed env section (and CLI when needed). */
      warningKey: PlainMessageKey;
    };

export interface DevGuideOptions {
  /** Overrides `OORT_CLI_VERIFIED` for post-release verification and tests. */
  cliVerified?: boolean;
  /** The connection is narrowed to one project: it is attached to a folder and never becomes the one login. */
  project?: boolean;
}

/** Confirmed HTTP env-var add command for Claude Code (`coding-tools.md`). */
export function claudeEnvAddCommand(serverOrigin: string): string {
  return `claude mcp add-json --scope project oort '{"type":"http","url":"${serverOrigin}${MCP_PATH}","headers":{"Authorization":"Bearer ${TOKEN_ENV_REF}"}}'`;
}

/** Confirmed HTTP env-var add command for Codex CLI (`coding-tools.md`). */
export function codexEnvAddCommand(serverOrigin: string): string {
  return `codex mcp add oort --url ${serverOrigin}${MCP_PATH} --bearer-token-env-var ${TOKEN_ENV}`;
}

function buildPromptWithCli(serverUrl: string): DevMessage {
  return {
    key: "auth.devAccessGuide.promptWithCli",
    values: {
      serverUrl,
      claudeAddCommand: CONFIRMED_CLI_ADD_COMMANDS.claude_code,
      codexAddCommand: CONFIRMED_CLI_ADD_COMMANDS.codex,
      antigravityAddCommand: CONFIRMED_CLI_ADD_COMMANDS.antigravity,
    },
  };
}

function buildPromptForProject(): DevMessage {
  return {
    key: "auth.devAccessProject.promptWithCli",
    values: {
      claudeAddCommand: PROJECT_CLI_ADD_COMMANDS.claude_code,
      codexAddCommand: PROJECT_CLI_ADD_COMMANDS.codex,
      antigravityAddCommand: PROJECT_CLI_ADD_COMMANDS.antigravity,
    },
  };
}

function buildPromptWithoutCli(serverUrl: string): DevMessage {
  return {
    key: "auth.devAccessGuide.promptWithoutCli",
    values: {
      tokenEnv: TOKEN_ENV,
      tokenEnvRef: TOKEN_ENV_REF,
      codexAddCommand: codexEnvAddCommand(serverUrl),
      claudeAddCommand: claudeEnvAddCommand(serverUrl),
    },
  };
}

/**
 * Formats the confirmed paste-in prompt for a given server URL (or placeholder such as `<서버 주소>`).
 * Keeps the exact wording shared with `clients/site/docs/{ko,en}/coding-tools.md`.
 */
export function formatDevGuidePrompt(
  formatMessage: LocaleService["formatMessage"],
  mode: "with_cli" | "without_cli",
  serverUrl: string
): string {
  const ref = mode === "with_cli" ? buildPromptWithCli(serverUrl) : buildPromptWithoutCli(serverUrl);
  return formatMessage(ref.key, ref.values as never);
}

const CLI_WARNINGS: Partial<Record<DevGuideTool, PlainMessageKey>> = {
  codex: "auth.devAccessGuide.codexBackupWarning",
  antigravity: "auth.devAccessGuide.antigravityOverwriteWarning",
};

function buildCliGuide(tool: DevGuideTool, origin: string, project: boolean): DevGuideCliMethod | null {
  if (tool === "grok_build") return null;
  const warningKey = CLI_WARNINGS[tool];
  return {
    id: "oort_mcp",
    listCommand: CONFIRMED_MCP_LIST_COMMANDS[tool],
    loginLabelKey: project ? DEV_PROJECT_LOGIN_KEY : "auth.devAccessGuide.cliLoginLabel",
    loginCommand: project ? devProjectLoginCommand(origin) : `oort login --server ${origin}`,
    addCommand: (project ? PROJECT_CLI_ADD_COMMANDS : CONFIRMED_CLI_ADD_COMMANDS)[tool],
    prompt: project ? buildPromptForProject() : buildPromptWithCli(origin),
    ...(warningKey === undefined ? {} : { warningKey }),
  };
}

function buildEnvGuide(tool: DevGuideTool, origin: string): DevGuideEnvMethod | null {
  const mcpUrl = `${origin}${MCP_PATH}`;
  if (tool === "claude_code") {
    const config = {
      mcpServers: {
        oort: {
          type: "http",
          url: mcpUrl,
          headers: { Authorization: `Bearer ${TOKEN_ENV_REF}` },
        },
      },
    };
    return {
      id: "env",
      tokenEnvCommand: CONFIRMED_ENV_EXPORT_COMMAND,
      addCommand: claudeEnvAddCommand(origin),
      configPath: ".mcp.json",
      configContent: JSON.stringify(config, null, 2),
      prompt: buildPromptWithoutCli(origin),
      warningKey: "auth.devAccessGuide.claudeEnvWarning",
      warningKeys: ["auth.devAccessGuide.claudeEnvWarning"],
    };
  }
  if (tool === "codex") {
    return {
      id: "env",
      tokenEnvCommand: CONFIRMED_ENV_EXPORT_COMMAND,
      addCommand: codexEnvAddCommand(origin),
      configPath: "~/.codex/config.toml",
      configContent: `[mcp_servers.oort]\nurl = "${mcpUrl}"\nbearer_token_env_var = "${TOKEN_ENV}"`,
      prompt: buildPromptWithoutCli(origin),
      warningKey: "auth.devAccessGuide.codexBackupWarning",
      warningKeys: [
        "auth.devAccessGuide.codexBackupWarning",
        CONFIRMED_ENV_CAVEAT_KEY,
      ],
    };
  }
  return null;
}

/**
 * Returns the verified guide for a coding tool, or `unverified` when no secret-free path is
 * confirmed for the current release stage. Never accepts or returns secrets.
 */
export function devGuideForTool(
  tool: DevGuideTool,
  serverOrigin: string,
  options?: DevGuideOptions
): DevToolGuide {
  const cliVerified = options?.cliVerified ?? OORT_CLI_VERIFIED;
  const origin = normalizeDevServerOrigin(serverOrigin);
  if (origin === null) {
    return {
      status: "invalid_origin",
      tool,
      cliGuide: null,
      envGuide: null,
      warningKey: null,
    };
  }

  const cliGuide = cliVerified ? buildCliGuide(tool, origin, options?.project === true) : null;
  const envGuide = buildEnvGuide(tool, origin);

  if (cliGuide === null && envGuide === null) {
    return {
      status: "unverified",
      tool,
      reasonKey:
        tool === "grok_build"
          ? "auth.devAccessGuide.unverifiedGrok"
          : "auth.devAccessGuide.unverifiedAntigravity",
      cliGuide: null,
      envGuide: null,
      warningKey: null,
    };
  }

  const warningKey: PlainMessageKey =
    envGuide?.warningKey ??
    cliGuide?.warningKey ??
    "auth.devAccessGuide.claudeEnvWarning";

  return {
    status: "verified",
    tool,
    cliGuide,
    envGuide,
    warningKey,
  };
}

/** Type guard for whether a `DevTool` is one of the four coding-tool guide tabs. */
export function isDevGuideTool(tool: DevTool): tool is DevGuideTool {
  return (DEV_GUIDE_TOOLS as readonly string[]).includes(tool);
}
