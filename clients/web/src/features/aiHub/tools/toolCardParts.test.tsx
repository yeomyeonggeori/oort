// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { contrast } from "@momo/core/design/color";
import { deriveCatalogMode } from "@momo/core/design/deriveCatalog";
import { THEME_CATALOG } from "@momo/core/design/themeCatalog.generated";
import { THEMES, type Mode } from "@momo/core/design/themes";
import { LOCAL_TOOL_IDS, LOCAL_TOOL_NAME } from "@momo/core/features/hostedAgents/detect";
import { AiLogo } from "@/features/settings/aiAccountsParts";
import { ToolMarkTile } from "./toolCardParts";
import {
  EXPECTED_TOOL_LOGO_IDS,
  VERIFIED_TOOL_LOGOS,
  resolveToolLogo,
  toolLogoRegistryDrift,
  type ToolLogoRegistry,
} from "./toolLogoCatalog";

const ROOT = resolve(__dirname, "../../../../../..");
const readRepo = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");
const sha256Repo = (rel: string) =>
  createHash("sha256").update(readFileSync(resolve(ROOT, rel))).digest("hex");

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(node: ReactElement) {
  if (root) act(() => root?.unmount());
  host?.remove();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(node));
  return host;
}

beforeAll(() => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe("ToolMarkTile · 코딩 도구 공식 표식과 글자 대체 (#7818, ADR-0193 D28)", () => {
  it("제품 표(VERIFIED_TOOL_LOGOS)는 닫힌 결정(네 도구 모두 화면별 공식 파일)과 정확히 일치한다", () => {
    expect(Object.keys(VERIFIED_TOOL_LOGOS)).toEqual([...LOCAL_TOOL_IDS]);
    expect(EXPECTED_TOOL_LOGO_IDS).toEqual(["claude", "codex", "grok", "antigravity"]);
    expect(toolLogoRegistryDrift(VERIFIED_TOOL_LOGOS)).toEqual({
      missing: [],
    });

    // 공식 파일 경로 · 화면별 매핑 · 원본 바이트(sha256) · 원래 viewBox/크기 고정.
    const claude = VERIFIED_TOOL_LOGOS.claude;
    expect(claude).not.toBeNull();
    expect(claude?.light).toBe(claude?.dark);
    expect(claude?.source.light.file).toBe("clients/web/src/assets/tools/claude-mark-clay.svg");
    expect(claude?.source.dark.file).toBe("clients/web/src/assets/tools/claude-mark-clay.svg");
    expect(sha256Repo("clients/web/src/assets/tools/claude-mark-clay.svg")).toBe(
      "6d53db4be375e899c937c26cf16684a80d6e869b1928d72b37748bef2560e219"
    );
    expect(readRepo("clients/web/src/assets/tools/claude-mark-clay.svg")).toContain('viewBox="0 0 94 94"');

    // Codex: 맥 앱 묶음의 두 장. 가로세로만 256으로 줄였다.
    const codex = VERIFIED_TOOL_LOGOS.codex;
    expect(codex?.plated).toBe(true);
    for (const [scheme, file, digest] of [
      ["light", "codex-light.png", "51ccb56e6dcd8c5fb048c087267206773b24794154d2592440c3909cda0cd2f9"],
      ["dark", "codex-dark.png", "051c1731e00275c8750fab436141b166c59cce519410681c34dfeca16fda1040"],
    ] as const) {
      const path = `clients/web/src/assets/tools/${file}`;
      expect(codex?.source[scheme].file).toBe(path);
      const bytes = readFileSync(resolve(ROOT, path));
      expect(createHash("sha256").update(bytes).digest("hex"), file).toBe(digest);
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], file).toEqual([256, 256]);
    }

    const grok = VERIFIED_TOOL_LOGOS.grok;
    expect(grok).not.toBeNull();
    expect(grok?.light).not.toBe(grok?.dark);
    expect(grok?.source.light.file).toBe("clients/web/src/assets/tools/grok.svg");
    expect(grok?.source.dark.file).toBe("clients/web/src/assets/tools/grok-mono-white.png");
    expect(sha256Repo("clients/web/src/assets/tools/grok.svg")).toBe(
      "c3db0dfaf760b702b8490c6cbefe07fd8bfe00db43cae6a0acccf768f44d6179"
    );
    expect(readRepo("clients/web/src/assets/tools/grok.svg")).toContain('viewBox="0 0 512 512"');
    const grokDarkBuf = readFileSync(resolve(ROOT, "clients/web/src/assets/tools/grok-mono-white.png"));
    expect(createHash("sha256").update(grokDarkBuf).digest("hex")).toBe(
      "668792727b6783736b6f1df463c47a25d8cc2fc63dcebf4f96395d638b39cd95"
    );
    expect(grokDarkBuf.readUInt32BE(16)).toBe(512);
    expect(grokDarkBuf.readUInt32BE(20)).toBe(512);

    const antigravity = VERIFIED_TOOL_LOGOS.antigravity;
    expect(antigravity).not.toBeNull();
    expect(antigravity?.light).not.toBe(antigravity?.dark);
    expect(antigravity?.source.light.file).toBe("clients/web/src/assets/tools/antigravity-dark.svg");
    expect(antigravity?.source.dark.file).toBe("clients/web/src/assets/tools/antigravity-light.svg");
    expect(sha256Repo("clients/web/src/assets/tools/antigravity-dark.svg")).toBe(
      "5b5d0cfd07cb79ba5d299d80b754e7c91d782dc1199811688dec67a0a11ba240"
    );
    expect(sha256Repo("clients/web/src/assets/tools/antigravity-light.svg")).toBe(
      "5b8121138dcb017642ccf15d9f5cda738e61d8d70a12277c9cf5aeec3e575e81"
    );
    expect(readRepo("clients/web/src/assets/tools/antigravity-dark.svg")).toContain('viewBox="0 0 180 180"');
    expect(readRepo("clients/web/src/assets/tools/antigravity-light.svg")).toContain('viewBox="0 0 180 180"');
  });

  it("닫힌 표 변조 검출: 네 도구 중 하나라도 빠지면 빨강이다", () => {
    for (const id of EXPECTED_TOOL_LOGO_IDS) {
      const dropped: ToolLogoRegistry = { ...VERIFIED_TOOL_LOGOS, [id]: null };
      expect(toolLogoRegistryDrift(dropped), `${id}:null`).toEqual({
        missing: [id],
      });
      expect(resolveToolLogo(id, dropped)).toBeNull();

      const emptyLight: ToolLogoRegistry = {
        ...VERIFIED_TOOL_LOGOS,
        [id]: { ...VERIFIED_TOOL_LOGOS[id]!, light: "" },
      };
      expect(toolLogoRegistryDrift(emptyLight), `${id}:empty-light`).toEqual({
        missing: [id],
      });

      const emptyDark: ToolLogoRegistry = {
        ...VERIFIED_TOOL_LOGOS,
        [id]: { ...VERIFIED_TOOL_LOGOS[id]!, dark: "   " },
      };
      expect(toolLogoRegistryDrift(emptyDark), `${id}:empty-dark`).toEqual({
        missing: [id],
      });
    }
  });

  it("공식 표식 세 도구는 받은 그대로 <img>(16px object-contain, 색 덮어쓰기 0 · 인라인 SVG 0)로 그리고 화면별 판을 나눈다", () => {
    // Claude Code: 두 화면에 claude-mark-clay.svg 한 장
    {
      const box = mount(<ToolMarkTile tool="claude" mark="C" />);
      const tile = box.querySelector('[data-tool-mark="claude"]');
      expect(tile?.getAttribute("data-tool-mark-kind")).toBe("logo");
      expect(tile?.getAttribute("aria-hidden")).toBe("true");
      expect(tile?.hasAttribute("tabindex")).toBe(false);
      expect(tile?.textContent).toBe("");
      expect(tile?.querySelector("svg")).toBeNull();
      const imgs = tile?.querySelectorAll<HTMLImageElement>('img[data-tool-logo="claude"]');
      expect(imgs?.length).toBe(1);
      const img = imgs?.[0];
      expect(img?.getAttribute("src")).toBe(VERIFIED_TOOL_LOGOS.claude?.light);
      expect(img?.getAttribute("data-tool-logo-scheme")).toBe("both");
      expect(img?.getAttribute("alt")).toBe("");
      expect(img?.getAttribute("aria-hidden")).toBe("true");
      expect(img?.getAttribute("class")).toContain("size-4");
      expect(img?.getAttribute("class")).toContain("object-contain");
      expect(img?.hasAttribute("style")).toBe(false);
    }

    // Grok Build · Antigravity: 밝음 · 어두움 두 판
    for (const id of ["grok", "antigravity"] as const) {
      const box = mount(<ToolMarkTile tool={id} mark="X" />);
      const tile = box.querySelector(`[data-tool-mark="${id}"]`);
      expect(tile?.getAttribute("data-tool-mark-kind"), id).toBe("logo");
      expect(tile?.getAttribute("aria-hidden"), id).toBe("true");
      expect(tile?.querySelector("svg"), id).toBeNull();
      const lightImg = tile?.querySelector<HTMLImageElement>(
        `img[data-tool-logo="${id}"][data-tool-logo-scheme="light"]`
      );
      const darkImg = tile?.querySelector<HTMLImageElement>(
        `img[data-tool-logo="${id}"][data-tool-logo-scheme="dark"]`
      );
      expect(lightImg?.getAttribute("src"), `${id}:light`).toBe(VERIFIED_TOOL_LOGOS[id]?.light);
      expect(darkImg?.getAttribute("src"), `${id}:dark`).toBe(VERIFIED_TOOL_LOGOS[id]?.dark);
      expect(lightImg?.getAttribute("class"), `${id}:light`).toContain("tool-mark-light");
      expect(darkImg?.getAttribute("class"), `${id}:dark`).toContain("tool-mark-dark");
      for (const img of [lightImg, darkImg]) {
        expect(img?.getAttribute("alt"), id).toBe("");
        expect(img?.getAttribute("aria-hidden"), id).toBe("true");
        expect(img?.getAttribute("class"), id).toContain("size-4");
        expect(img?.getAttribute("class"), id).toContain("object-contain");
        expect(img?.hasAttribute("style"), id).toBe(false);
      }
    }

    // tokens.css가 루트 스킴(data-theme · prefers-color-scheme)에 따라 밝음/어두움 판을 가른다.
    const tokens = readRepo("clients/web/src/design/tokens.css");
    expect(tokens).toContain(".tool-mark-light");
    expect(tokens).toContain(".tool-mark-dark");
    expect(tokens).toContain(':root[data-theme="dark"] .tool-mark-light');
    expect(tokens).toContain(':root[data-theme="dark"] .tool-mark-dark');
    expect(tokens).toContain(':root:not([data-theme="light"]) .tool-mark-light');
    expect(tokens).toContain(':root:not([data-theme="light"]) .tool-mark-dark');
  });

  it("단독 자리에서만 label로 한 번 낭독하고 내부 그림은 장식으로 감춘다", () => {
    const box = mount(<ToolMarkTile tool="claude" mark="C" label={LOCAL_TOOL_NAME.claude} />);
    const tile = box.querySelector('[data-tool-mark="claude"]');
    expect(tile?.getAttribute("role")).toBe("img");
    expect(tile?.getAttribute("aria-label")).toBe(LOCAL_TOOL_NAME.claude);
    expect(tile?.hasAttribute("aria-hidden")).toBe(false);
    expect(tile?.querySelector("img")?.getAttribute("aria-hidden")).toBe("true");
    expect(tile?.querySelector("img")?.getAttribute("alt")).toBe("");
  });

  it("이미 둥근 판을 가진 Codex는 회색 칸을 깔지 않고 같은 크기의 칸을 채운다", () => {
    const tile = mount(<ToolMarkTile tool="codex" mark="X" />).querySelector('[data-tool-mark="codex"]');
    expect(tile?.getAttribute("class")).toContain("size-admin-tile");
    expect(tile?.getAttribute("class")).not.toContain("bg-surface-muted");
    const imgs = [...(tile?.querySelectorAll("img") ?? [])];
    expect(imgs.map((img) => img.getAttribute("src"))).toEqual([
      VERIFIED_TOOL_LOGOS.codex?.light,
      VERIFIED_TOOL_LOGOS.codex?.dark,
    ]);
    for (const img of imgs) expect(img.getAttribute("class")).toContain("size-full");
  });

  it("모르는 도구 · 식별자 생략은 글자로 돌아가며 칸 규격이 같다(줄 높이 차 0px)", () => {
    const logoClass = mount(<ToolMarkTile tool="claude" mark="C" />)
      .querySelector("[data-tool-mark]")
      ?.getAttribute("class");
    for (const [label, node, expectedText] of [
      ["모르는 도구", <ToolMarkTile tool="unknown-tool" mark="U" />, "U"],
      ["식별자 생략", <ToolMarkTile mark="M" />, "M"],
    ] as const) {
      const tile = mount(node).querySelector("[data-tool-mark]");
      expect(tile?.getAttribute("data-tool-mark-kind"), label).toBe("text");
      expect(tile?.querySelector("img"), label).toBeNull();
      expect(tile?.querySelector("svg"), label).toBeNull();
      expect(tile?.textContent, label).toBe(expectedText);
      expect(tile?.getAttribute("class"), label).toBe(logoClass);
      expect(tile?.getAttribute("class"), label).toContain("size-admin-tile");
    }
    expect(readRepo("clients/web/src/design/tokens.css")).toContain("--spacing-admin-tile: 36px;");
  });

  it("밝게 · 어둡게 · 사용자 테마 전체에서 글자 표식(--ink)과 칸 바탕(--surface-muted) 대비가 3:1 이상이다", () => {
    let checked = 0;
    for (const [id, pair] of Object.entries(THEMES)) {
      for (const mode of ["light", "dark"] as const) {
        const ratio = contrast(pair[mode].color.ink, pair[mode].color["surface-muted"]);
        expect(ratio, `${id}:${mode} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(3);
        checked += 1;
      }
    }
    for (const entry of THEME_CATALOG) {
      for (const mode of ["light", "dark"] as Mode[]) {
        if (!entry[mode]) continue;
        const derived = deriveCatalogMode(entry.id, mode);
        expect(derived, `${entry.id}:${mode}`).not.toBeNull();
        const ratio = contrast(derived!.tokens.color.ink, derived!.tokens.color["surface-muted"]);
        expect(ratio, `${entry.id}:${mode} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(3);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(63);
  });

  it("D28 자리 경계: 내 도구 · 내 계정 · 연결 카드가 같은 표식 체계를 쓰고 쓰지 않는 자리 4곳은 0건, 고지 문서가 실제 출처를 적는다", () => {
    expect(readRepo("clients/web/src/features/aiHub/tools/HarnessCard.tsx")).toContain("<ToolMarkTile tool={harness}");
    expect(readRepo("clients/web/src/features/aiHub/tools/InstallOnlyToolCard.tsx")).toContain("<ToolMarkTile tool={tool}");
    expect(readRepo("clients/web/src/features/settings/AiMyAccountsSection.tsx")).toContain("<AiLogo tool={row.harness}");
    expect(readRepo("clients/web/src/features/chat/AiConnectCard.tsx")).toContain("tool={id}");
    expect(readRepo("clients/web/src/features/chat/AiConnectCard.tsx")).toContain('tool="grok"');

    // AiLogo도 코딩 도구 식별자가 오면 같은 공식 표식을, 일반 키는 글자를 그린다.
    {
      const claudeBox = mount(<AiLogo tool="claude" mark="C" />);
      expect(claudeBox.querySelector('[data-tool-mark="claude"]')?.getAttribute("data-tool-mark-kind")).toBe("logo");
      expect(claudeBox.querySelector('img[data-tool-logo="claude"]')).not.toBeNull();

      const codexBox = mount(<AiLogo tool="codex" mark="X" />);
      expect(codexBox.querySelector('[data-tool-mark="codex"]')?.getAttribute("data-tool-mark-kind")).toBe("logo");
      expect(codexBox.textContent).toBe("");

      const keyBox = mount(<AiLogo mark="K" />);
      expect(keyBox.querySelector("img")).toBeNull();
      expect(keyBox.textContent).toBe("K");
    }

    for (const rel of [
      "clients/web/src/features/welcome/harnessLogin/HarnessLoginDialog.tsx",
      "clients/web/src/features/settings/AddSubscriptionDialog.tsx",
      "clients/web/src/design/brand/OortMark.tsx",
      "clients/web/src/features/welcome/StartCards.tsx",
    ]) {
      expect(readRepo(rel), rel).not.toMatch(/ToolMarkTile|data-tool-mark|data-tool-logo/);
    }

    const notices = readRepo("legal/THIRD_PARTY_NOTICES.md");
    expect(notices).toContain("Coding tool marks (ADR-0193 D28, #7818)");
    expect(notices).toContain("상표는 각 회사의 것이며 이 증보 D28의 자리 · 꼴 조건으로만 쓴다");
    expect(notices).toContain("2026-12-21");
    expect(notices).toContain("claude-mark-clay.svg");
    expect(notices).toContain("codex-light.png");
    expect(notices).toContain("codex-dark.png");
    expect(notices).toContain("grok.svg");
    expect(notices).toContain("grok-mono-white.png");
    expect(notices).toContain("antigravity-dark.svg");
    expect(notices).toContain("antigravity-light.svg");
    expect(notices).not.toContain("오프라인 작업 환경");
    expect(notices).not.toContain("미탑재");
    for (const id of LOCAL_TOOL_IDS) expect(notices, id).toContain(`(\`${id}\`)`);
  });
});
