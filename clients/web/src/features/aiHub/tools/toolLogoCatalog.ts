import { LOCAL_TOOL_IDS, type LocalToolId } from "@momo/core/features/hostedAgents/detect";
import antigravityDark from "@/assets/tools/antigravity-dark.svg";
import antigravityLight from "@/assets/tools/antigravity-light.svg";
import claudeMarkClay from "@/assets/tools/claude-mark-clay.svg";
import codexDark from "@/assets/tools/codex-dark.png";
import codexLight from "@/assets/tools/codex-light.png";
import grokLight from "@/assets/tools/grok.svg";
import grokDark from "@/assets/tools/grok-mono-white.png";

// =============================================================================
// 코딩 도구 공식 표식 닫힌 표 (ADR-0193 온보딩 3판 D28, #7818, 2026-12-21 owner 결정).
// icon-system-exception(ADR-0172): Lucide에 없는 외부 코딩 도구 공식 표식 자산 7종
// (SVG 4 · PNG 3, `clients/web/src/assets/tools/`)을 묶어 내보낸다. Codex 두 장만 크기를 줄였고
// 나머지는 받은 바이트 그대로다.
// 기능 아이콘 자리에는 쓰지 않으며, 다시 그리기 · 자르기 · 색 바꾸기를 하지 않는다.
//
// 출처 · 판 · 받은 날 · 사용 조건 정본:
//   `legal/THIRD_PARTY_NOTICES.md` 「Coding tool marks (ADR-0193 D28, #7818)」
// - claude: `claude-mark-clay.svg` (Anthropic press-kit, 2026-12-21, 밝음 · 어두움 공용)
// - codex: 밝음 `codex-light.png` · 어두움 `codex-dark.png` (맥 앱 묶음, 2026-12-31, 256으로 줄임)
// - grok: 밝음 `grok.svg` · 어두움 `grok-mono-white.png` (grok.com, 2026-12-21)
// - antigravity: 밝음 `antigravity-dark.svg` · 어두움 `antigravity-light.svg`
//   (antigravity.google/press/, 2026-12-21)
// =============================================================================

export interface ToolLogoSource {
  readonly file: string;
  readonly origin: string;
  readonly version: string;
  readonly fetchedAt: string;
  readonly terms: string;
}

export interface ToolLogoAsset {
  /** 밝은 화면용 공식 파일 주소(받은 그대로 `<img>`로 표시). */
  readonly light: string;
  /** 어두운 화면용 공식 파일 주소(밝은 화면과 같은 파일이면 한 장만 표시). */
  readonly dark: string;
  /** 그림이 이미 둥근 판 위에 있다. 회색 칸 위에 다시 얹지 않는다. */
  readonly plated?: true;
  readonly source: {
    readonly light: ToolLogoSource;
    readonly dark: ToolLogoSource;
  };
}

export type ToolLogoRegistry = Readonly<Record<LocalToolId, ToolLogoAsset | null>>;

/** 네 도구 모두 로고(2026-12-10 owner 결정). 하나라도 비면 `toolLogoRegistryDrift`가 잡는다. */
export const EXPECTED_TOOL_LOGO_IDS: readonly LocalToolId[] = ["claude", "codex", "grok", "antigravity"];

const CLAUDE_MARK_SOURCE: ToolLogoSource = {
  file: "clients/web/src/assets/tools/claude-mark-clay.svg",
  origin:
    "https://www.anthropic.com/press-kit -> https://assets.claude.com/ae59ca4ca194dac9c9dc3bc78c5829468cb0e8af.zip (3 Claude Spark/SVG/Claude Spark - Clay.svg)",
  version:
    "sha256:6d53db4be375e899c937c26cf16684a80d6e869b1928d72b37748bef2560e219 (file 2025-10-07, zip ETag 4db2b7eab62bbb1112e5aade1e898a40)",
  fetchedAt: "2026-12-21",
  terms:
    "Anthropic Trademark Guidelines (Effective Aug 1, 2024, https://www.anthropic.com/legal/trademark-guidelines); no terms doc inside zip",
};

const CODEX_LIGHT_SOURCE: ToolLogoSource = {
  file: "clients/web/src/assets/tools/codex-light.png",
  origin: "ChatGPT for Mac app bundle, Contents/Resources/icon-codex-light.png (1024x1024, resized to 256x256)",
  version:
    "app 26.1218.102019 (49173), original sha256:de7d43f3386105ab20952958c2c25beb0d903e2aeb6e1aef57c49a648c0d1c07",
  fetchedAt: "2026-12-31",
  terms: "https://openai.com/brand/",
};

const CODEX_DARK_SOURCE: ToolLogoSource = {
  file: "clients/web/src/assets/tools/codex-dark.png",
  origin: "ChatGPT for Mac app bundle, Contents/Resources/icon-codex-dark-color.png (1024x1024, resized to 256x256)",
  version:
    "app 26.1218.102019 (49173), original sha256:69fb4384e161be8a20dcb94a9ac34aea4fbfaeb67514110a71e7b0732eccb0fc",
  fetchedAt: "2026-12-31",
  terms: "https://openai.com/brand/",
};

const GROK_LIGHT_SOURCE: ToolLogoSource = {
  file: "clients/web/src/assets/tools/grok.svg",
  origin:
    "https://grok.com/images/favicon.svg (same sha256 as https://docs.grok.com/_next/static/media/icon.0u--xrw2p_982.svg?dpl=93ab8b6b4a0603a0fce3672a1da994bbd3afd181)",
  version:
    'sha256:c3db0dfaf760b702b8490c6cbefe07fd8bfe00db43cae6a0acccf768f44d6179 (Last-Modified 2026-12-20, ETag W/"261e-1a291b59430")',
  fetchedAt: "2026-12-21",
  terms: "unverified (6 x.ai URLs returned HTTP 403)",
};

const GROK_DARK_SOURCE: ToolLogoSource = {
  file: "clients/web/src/assets/tools/grok-mono-white.png",
  origin:
    "https://grok.com/images/android-chrome-monochrome-512x512.png (via https://grok.com/manifest.webmanifest)",
  version:
    'sha256:668792727b6783736b6f1df463c47a25d8cc2fc63dcebf4f96395d638b39cd95 (Last-Modified 2026-12-20, ETag W/"1f43-1a291b59430")',
  fetchedAt: "2026-12-21",
  terms: "unverified (6 x.ai URLs returned HTTP 403)",
};

const ANTIGRAVITY_LIGHT_SOURCE: ToolLogoSource = {
  file: "clients/web/src/assets/tools/antigravity-dark.svg",
  origin:
    "https://antigravity.google/assets/image/brand/antigravity-icon__one-color.svg (via https://antigravity.google/press/)",
  version:
    "sha256:5b5d0cfd07cb79ba5d299d80b754e7c91d782dc1199811688dec67a0a11ba240 (press kit file 2026-10-02, ETag 6b28700a-1b3)",
  fetchedAt: "2026-12-21",
  terms:
    "no terms on press page; Google Terms of Service (Effective July 30, 2026, https://policies.google.com/terms)",
};

const ANTIGRAVITY_DARK_SOURCE: ToolLogoSource = {
  file: "clients/web/src/assets/tools/antigravity-light.svg",
  origin:
    "https://antigravity.google/assets/image/brand/antigravity-icon__white.svg (via https://antigravity.google/press/)",
  version:
    "sha256:5b8121138dcb017642ccf15d9f5cda738e61d8d70a12277c9cf5aeec3e575e81 (ETag 6b28700a-1b1)",
  fetchedAt: "2026-12-21",
  terms:
    "no terms on press page; Google Terms of Service (Effective July 30, 2026, https://policies.google.com/terms)",
};

export const VERIFIED_TOOL_LOGOS: ToolLogoRegistry = {
  claude: {
    light: claudeMarkClay,
    dark: claudeMarkClay,
    source: { light: CLAUDE_MARK_SOURCE, dark: CLAUDE_MARK_SOURCE },
  },
  codex: {
    light: codexLight,
    dark: codexDark,
    plated: true,
    source: { light: CODEX_LIGHT_SOURCE, dark: CODEX_DARK_SOURCE },
  },
  grok: {
    light: grokLight,
    dark: grokDark,
    source: { light: GROK_LIGHT_SOURCE, dark: GROK_DARK_SOURCE },
  },
  antigravity: {
    light: antigravityDark,
    dark: antigravityLight,
    source: { light: ANTIGRAVITY_LIGHT_SOURCE, dark: ANTIGRAVITY_DARK_SOURCE },
  },
};

export function isLocalToolId(value: string | undefined): value is LocalToolId {
  return typeof value === "string" && (LOCAL_TOOL_IDS as readonly string[]).includes(value);
}

export function resolveToolLogo(
  tool: string | undefined,
  registry: ToolLogoRegistry = VERIFIED_TOOL_LOGOS
): ToolLogoAsset | null {
  if (!isLocalToolId(tool)) return null;
  const asset = registry[tool];
  if (!asset || asset.light.trim() === "" || asset.dark.trim() === "") return null;
  return asset;
}

export interface ToolLogoRegistryDrift {
  readonly missing: LocalToolId[];
}

/**
 * 닫힌 표 대조(ADR-0193 수용 기준 17): 네 도구 가운데 하나라도 로고가 아니면 `missing`에 잡힌다.
 */
export function toolLogoRegistryDrift(
  registry: ToolLogoRegistry = VERIFIED_TOOL_LOGOS
): ToolLogoRegistryDrift {
  return { missing: EXPECTED_TOOL_LOGO_IDS.filter((id) => resolveToolLogo(id, registry) === null) };
}
