import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildExactSourceBeforePreview,
  evaluateGithubScopeConsentLayout,
  evaluatePluginScopeConsentLayout,
  isRectWithinBounds,
  isRectWithinViewport,
  matchesInsetFocusRing,
  parseInsetFocusRingContract,
} from "./gate-shell-layout-contract.mjs";
import {
  readComposedCss,
  readComposedTokensCss,
} from "../scripts/lib/cssSource.mjs";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(resolve(WEB_ROOT, "package.json"), "utf8"));
const tokensCss = readComposedTokensCss();

describe("shell layout gate contract", () => {
  it("keeps the named package entrypoint wired to the exact-source executable", () => {
    expect(packageJson.scripts["gate:shell"]).toBe(
      "node gates/gate-shell-layout.mjs"
    );
  });

  it("fails closed instead of consuming an existing stale dist", async () => {
    const fixtureRoot = mkdtempSync(resolve(tmpdir(), "momo-shell-gate-"));
    try {
      mkdirSync(resolve(fixtureRoot, "dist"));
      writeFileSync(resolve(fixtureRoot, "dist/index.html"), "stale fixture");

      await expect(
        buildExactSourceBeforePreview({
          webRoot: fixtureRoot,
          runBuild: async () => {
            throw new Error("fixture build failed");
          },
        })
      ).rejects.toThrow(/fixture build failed/);
      expect(readFileSync(resolve(fixtureRoot, "dist/index.html"), "utf8")).toBe(
        "stale fixture"
      );
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("the executable awaits its own build and stops before preview on failure", () => {
    if (process.platform === "win32") return;
    const fixtureBin = mkdtempSync(resolve(tmpdir(), "momo-shell-gate-bin-"));
    try {
      writeFileSync(resolve(fixtureBin, "npm"), "#!/bin/sh\nexit 23\n", {
        mode: 0o755,
      });
      const result = spawnSync(
        process.execPath,
        ["gates/gate-shell-layout.mjs"],
        {
          cwd: WEB_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${fixtureBin}${delimiter}${process.env.PATH ?? ""}`,
          },
        }
      );
      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toMatch(
        /exact-source build failed \(exit 23\)/
      );
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/preview server/);
    } finally {
      rmSync(fixtureBin, { recursive: true, force: true });
    }
  });

  it("rejects an outset offset and accepts the canonical inset ring", () => {
    const contract = parseInsetFocusRingContract(tokensCss);
    expect(contract).toEqual({ outlineWidth: "2px", outlineOffset: "-2px" });
    expect(
      matchesInsetFocusRing(
        { outlineWidth: "2px", outlineOffset: "2px" },
        contract
      )
    ).toBe(false);
    expect(
      matchesInsetFocusRing(
        { outlineWidth: "2px", outlineOffset: "-2px" },
        contract
      )
    ).toBe(true);

    const wrongOffsetFixture = tokensCss.replace(
      /(@utility\s+focus-ring\s*\{[\s\S]*?outline-offset:\s*(?:var\(--focus-ring-offset,\s*)?)-2px(\)?;)/,
      (_, head, tail) => `${head}2px${tail}`
    );
    expect(() => parseInsetFocusRingContract(wrongOffsetFixture)).toThrow(
      /must be inset by its width/
    );
  });

  it("reads @utility focus-ring even when split into a local @import fragment (#7581)", () => {
    const fixtureDir = mkdtempSync(resolve(tmpdir(), "momo-shell-css-split-"));
    try {
      mkdirSync(resolve(fixtureDir, "styles"), { recursive: true });
      writeFileSync(
        resolve(fixtureDir, "styles/focus.css"),
        [
          "@utility focus-ring {",
          "  &:focus-visible {",
          "    outline: 2px solid var(--accent);",
          "    outline-offset: -2px;",
          "  }",
          "}",
        ].join("\n")
      );
      const entry = resolve(fixtureDir, "tokens.css");
      writeFileSync(entry, '@import "tailwindcss";\n@import "./styles/focus.css";\n');
      expect(parseInsetFocusRingContract(readComposedCss(entry))).toEqual({
        outlineWidth: "2px",
        outlineOffset: "-2px",
      });
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it("measures plugin consent header icon, description, inner scrollport, and two-step Tab wrap (#7492)", () => {
    const gateSource = readFileSync(resolve(WEB_ROOT, "gates/gate-shell-layout.mjs"), "utf8");
    const start = gateSource.indexOf("async function assertPluginScopeConsent(");
    const end = gateSource.indexOf("async function pressOpenSettings(");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = gateSource.slice(start, end);

    expect(body).not.toContain("plugin-scope-momo-mark");
    expect(body).toContain("[data-dialog-header-tile]");
    expect(body).toContain('getAttribute("aria-describedby")');
    expect(body).toContain('[data-testid="plugin-scope-consent-body"] [data-dialog-scrollport]');
    expect(body).toContain("headerIconFits");
    expect(body).toContain("descriptionFits");
    expect(body).toContain("firstBadgesVisible");

    const tabMatches = [...body.matchAll(/page\.keyboard\.press\("Tab"\)/g)];
    expect(tabMatches).toHaveLength(2);
    const scrollportFocusIdx = body.indexOf("scrollportFocus");
    const firstTabIdx = tabMatches[0].index ?? -1;
    const secondTabIdx = tabMatches[1].index ?? -1;
    expect(scrollportFocusIdx).toBeGreaterThan(firstTabIdx);
    expect(secondTabIdx).toBeGreaterThan(scrollportFocusIdx);
  });

  it("rejects horizontal clipping in plugin consent viewport/panel/scrollport bounds (#7492)", () => {
    const viewport = { width: 760, height: 480 };
    const panelRect = { top: 32, bottom: 448, left: 100, right: 660, width: 560, height: 416 };
    const scrollportRect = { top: 140, bottom: 376, left: 101, right: 659, width: 558, height: 236 };
    const makeBaseRaw = () => ({
      viewport,
      panelRect,
      scrollportRect,
      titleRect: { top: 56, bottom: 80, left: 176, right: 500, width: 324, height: 24 },
      installationSignalRect: { top: 56, bottom: 78, left: 508, right: 620, width: 112, height: 22 },
      headerIconRect: { top: 56, bottom: 96, left: 124, right: 164, width: 40, height: 40 },
      headerIconChildRect: { top: 66, bottom: 86, left: 134, right: 154, width: 20, height: 20 },
      descriptionRect: { top: 84, bottom: 104, left: 176, right: 620, width: 444, height: 20 },
      badgeRect: { top: 180, bottom: 204, left: 136, right: 420, width: 284, height: 24 },
      buttonRects: [
        { top: 392, bottom: 424, left: 480, right: 548, width: 68, height: 32 },
        { top: 392, bottom: 424, left: 556, right: 636, width: 80, height: 32 },
      ],
      scrollportOverflowY: "auto",
      scrollportScrolls: true,
      scrollTop: 0,
      scrollportTabIndex: "0",
      scrollportRole: "region",
      installationSignalText: "워크스페이스 설치됨",
      headerIconText: "N",
      headerIconScrollWidth: 40,
      headerIconClientWidth: 40,
      headerIconScrollHeight: 40,
      headerIconClientHeight: 40,
      descriptionInHeader: true,
      descriptionText: "선택한 권한의 도구가 내 사용자 정책에 추가돼요.",
      descriptionScrollWidth: 444,
      descriptionClientWidth: 444,
      descriptionScrollHeight: 20,
      descriptionClientHeight: 20,
      descriptionTextOverflow: "clip",
      firstBadgeText: "승인: 자동 위험도: 낮음",
      contactCopyHonest: true,
    });

    // Sanity: valid fixture passes both axes.
    expect(isRectWithinViewport(panelRect, viewport)).toBe(true);
    expect(isRectWithinBounds(makeBaseRaw().headerIconRect, panelRect)).toBe(true);
    const valid = evaluatePluginScopeConsentLayout(makeBaseRaw());
    expect(valid.panelInViewport).toBe(true);
    expect(valid.headerIconFits).toBe(true);
    expect(valid.descriptionFits).toBe(true);
    expect(valid.firstBadgesVisible).toBe(true);
    expect(valid.buttonsInViewport).toBe(true);
    expect(valid.buttonsInPanel).toBe(true);

    // Icon has zero internal overflow and stays vertically inside, but is clipped on the left of the panel.
    const clippedIcon = makeBaseRaw();
    clippedIcon.headerIconRect = { top: 56, bottom: 96, left: 92, right: 132, width: 40, height: 40 };
    clippedIcon.headerIconChildRect = { top: 66, bottom: 86, left: 102, right: 122, width: 20, height: 20 };
    expect(evaluatePluginScopeConsentLayout(clippedIcon).headerIconFits).toBe(false);

    // Description has zero internal overflow and stays vertically inside, but overflows right of panel & viewport.
    const clippedDescPanel = makeBaseRaw();
    clippedDescPanel.descriptionRect = { top: 84, bottom: 104, left: 224, right: 668, width: 444, height: 20 };
    expect(evaluatePluginScopeConsentLayout(clippedDescPanel).descriptionFits).toBe(false);

    const clippedDescViewport = makeBaseRaw();
    clippedDescViewport.panelRect = { ...panelRect, right: 790, width: 690 };
    clippedDescViewport.descriptionRect = { top: 84, bottom: 104, left: 320, right: 764, width: 444, height: 20 };
    const viewportOverflowResult = evaluatePluginScopeConsentLayout(clippedDescViewport);
    expect(viewportOverflowResult.panelInViewport).toBe(false);
    expect(viewportOverflowResult.descriptionFits).toBe(false);

    // Badges overflow horizontally past scrollport, and confirm button overflows past panel right edge.
    const clippedBadgeAndButton = makeBaseRaw();
    clippedBadgeAndButton.badgeRect = { top: 180, bottom: 204, left: 380, right: 664, width: 284, height: 24 };
    clippedBadgeAndButton.buttonRects = [
      clippedBadgeAndButton.buttonRects[0],
      { top: 392, bottom: 424, left: 590, right: 670, width: 80, height: 32 },
    ];
    const badgeButtonResult = evaluatePluginScopeConsentLayout(clippedBadgeAndButton);
    expect(badgeButtonResult.firstBadgesVisible).toBe(false);
    expect(badgeButtonResult.buttonsInPanel).toBe(false);

    // GitHub 760x480 layout also checks horizontal bounds for title, confirm button, and badges.
    const baseGithub = {
      viewport,
      panelRect,
      scrollportRect,
      titleRect: { top: 56, bottom: 80, left: 176, right: 500, width: 324, height: 24 },
      confirmRect: { top: 392, bottom: 424, left: 556, right: 636, width: 80, height: 32 },
      badgeRect: { top: 180, bottom: 204, left: 136, right: 420, width: 284, height: 24 },
      toolsRect: { top: 210, bottom: 360, left: 136, right: 620, width: 484, height: 150 },
      title: "GitHub 앱에 권한을 허용할까요?",
      firstBadgeText: "승인: 자동 위험도: 낮음",
      toolNameCount: 26,
    };
    expect(evaluateGithubScopeConsentLayout(baseGithub)).toMatchObject({
      panelInViewport: true,
      titleVisible: true,
      confirmVisible: true,
      firstBadgesVisible: true,
      badgesBeforeTools: true,
    });
    expect(
      evaluateGithubScopeConsentLayout({
        ...baseGithub,
        confirmRect: { top: 392, bottom: 424, left: 600, right: 680, width: 80, height: 32 },
      }).confirmVisible
    ).toBe(false);
    expect(
      evaluateGithubScopeConsentLayout({
        ...baseGithub,
        badgeRect: { top: 180, bottom: 204, left: 95, right: 379, width: 284, height: 24 },
      }).firstBadgesVisible
    ).toBe(false);

    // Verify gate-shell-layout.mjs wires window.innerWidth and both evaluators in assertPluginScopeConsent.
    const gateSource = readFileSync(resolve(WEB_ROOT, "gates/gate-shell-layout.mjs"), "utf8");
    const start = gateSource.indexOf("async function assertPluginScopeConsent(");
    const end = gateSource.indexOf("async function pressOpenSettings(");
    const body = gateSource.slice(start, end);
    expect(body).toContain("window.innerWidth");
    expect(body).toContain("evaluatePluginScopeConsentLayout(");
    expect(body).toContain("evaluateGithubScopeConsentLayout(");
    expect(body).toContain("layout.panelInViewport === true");
    expect(body).toContain("githubLayout.panelInViewport === true");
  });
});
