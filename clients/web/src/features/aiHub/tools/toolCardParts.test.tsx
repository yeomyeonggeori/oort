// @vitest-environment jsdom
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
import { ToolMarkTile } from "./toolCardParts";
import {
  VERIFIED_TOOL_LOGOS,
  missingOfficialToolLogos,
  resolveToolLogo,
  type ToolLogoAsset,
  type ToolLogoRegistry,
} from "./toolLogoCatalog";

const ROOT = resolve(__dirname, "../../../../../..");
const readRepo = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

const SAMPLE_ASSET: ToolLogoAsset = {
  viewBox: "0 0 24 24",
  paths: ["M4 4h16v16H4z"],
  source: { origin: "fixture://official", version: "1.0.0", license: "MIT" },
};
const ALL_FOUR_SAMPLE: ToolLogoRegistry = {
  claude: SAMPLE_ASSET,
  codex: SAMPLE_ASSET,
  grok: SAMPLE_ASSET,
  antigravity: SAMPLE_ASSET,
};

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
  it("공식 표식 네 도구는 단색 currentColor SVG · 원래 viewBox · 여백으로 그리고 중복 낭독을 막는다", () => {
    for (const id of LOCAL_TOOL_IDS) {
      const box = mount(<ToolMarkTile tool={id} mark="X" logos={ALL_FOUR_SAMPLE} />);
      const tile = box.querySelector(`[data-tool-mark="${id}"]`);
      expect(tile?.getAttribute("data-tool-mark-kind"), id).toBe("logo");
      expect(tile?.getAttribute("aria-hidden"), id).toBe("true");
      expect(tile?.hasAttribute("tabindex"), id).toBe(false);
      expect(tile?.textContent, id).toBe("");
      const svg = tile?.querySelector(`svg[data-tool-logo="${id}"]`);
      expect(svg?.getAttribute("viewBox"), id).toBe(SAMPLE_ASSET.viewBox);
      expect(svg?.getAttribute("fill"), id).toBe("currentColor");
      expect(svg?.getAttribute("aria-hidden"), id).toBe("true");
      expect(svg?.getAttribute("focusable"), id).toBe("false");
      expect(svg?.getAttribute("class"), id).toContain("size-4");
      expect(svg?.hasAttribute("style"), id).toBe(false);
      expect(svg?.querySelector("linearGradient, radialGradient"), id).toBeNull();
    }
  });

  it("단독 자리에서만 label로 한 번 낭독하고 내부 SVG는 장식으로 감춘다", () => {
    const box = mount(<ToolMarkTile tool="claude" mark="C" label={LOCAL_TOOL_NAME.claude} logos={ALL_FOUR_SAMPLE} />);
    const tile = box.querySelector('[data-tool-mark="claude"]');
    expect(tile?.getAttribute("role")).toBe("img");
    expect(tile?.getAttribute("aria-label")).toBe(LOCAL_TOOL_NAME.claude);
    expect(tile?.hasAttribute("aria-hidden")).toBe(false);
    expect(tile?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("표식 없음 · 모르는 도구 · 식별자 생략은 글자로 돌아가며 칸 규격이 같다(줄 높이 차 0px)", () => {
    const logoClass = mount(<ToolMarkTile tool="claude" mark="C" logos={ALL_FOUR_SAMPLE} />)
      .querySelector("[data-tool-mark]")
      ?.getAttribute("class");
    for (const [label, node, expectedText] of [
      ["표식 없음(null)", <ToolMarkTile tool="claude" mark="C" />, "C"],
      ["모르는 도구", <ToolMarkTile tool="unknown-tool" mark="U" logos={ALL_FOUR_SAMPLE} />, "U"],
      ["식별자 생략", <ToolMarkTile mark="M" />, "M"],
    ] as const) {
      const tile = mount(node).querySelector("[data-tool-mark]");
      expect(tile?.getAttribute("data-tool-mark-kind"), label).toBe("text");
      expect(tile?.querySelector("svg"), label).toBeNull();
      expect(tile?.textContent, label).toBe(expectedText);
      expect(tile?.getAttribute("class"), label).toBe(logoClass);
      expect(tile?.getAttribute("class"), label).toContain("size-admin-tile");
    }
    expect(readRepo("clients/web/src/design/tokens.css")).toContain("--spacing-admin-tile: 36px;");
  });

  it("ADR-0193 수용 기준 17: 지원 대상 넷 중 하나라도 빠지면 대조 함수가 누락을 잡는다", () => {
    expect(missingOfficialToolLogos(ALL_FOUR_SAMPLE)).toEqual([]);
    for (const id of LOCAL_TOOL_IDS) {
      expect(missingOfficialToolLogos({ ...ALL_FOUR_SAMPLE, [id]: null }), id).toEqual([id]);
      expect(missingOfficialToolLogos({ ...ALL_FOUR_SAMPLE, [id]: { ...SAMPLE_ASSET, paths: [] } }), `${id}:empty`).toEqual([id]);
      expect(resolveToolLogo(id, { ...ALL_FOUR_SAMPLE, [id]: null })).toBeNull();
    }
    expect(Object.keys(VERIFIED_TOOL_LOGOS)).toEqual([...LOCAL_TOOL_IDS]);
    expect(missingOfficialToolLogos(VERIFIED_TOOL_LOGOS)).toEqual([...LOCAL_TOOL_IDS]);
  });

  it("밝게 · 어둡게 · 사용자 테마 전체에서 표식 색(--ink)과 칸 바탕(--surface-muted) 대비가 3:1 이상이다", () => {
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

  it("D28 자리 경계: 내 도구 두 카드는 식별자를 넘기고 쓰지 않는 자리 4곳은 0건, 고지 문서에 4종과 상표 문구가 있다", () => {
    expect(readRepo("clients/web/src/features/aiHub/tools/HarnessCard.tsx")).toContain("<ToolMarkTile tool={harness}");
    expect(readRepo("clients/web/src/features/aiHub/tools/InstallOnlyToolCard.tsx")).toContain("<ToolMarkTile tool={tool}");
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
    for (const id of LOCAL_TOOL_IDS) expect(notices, id).toContain(`(\`${id}\`)`);
  });
});
