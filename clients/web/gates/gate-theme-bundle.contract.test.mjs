import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(resolve(WEB_ROOT, "package.json"), "utf8"));
const quarantineJson = JSON.parse(readFileSync(resolve(WEB_ROOT, "gates/quarantine.json"), "utf8"));

const MARKERS = [
  "DeriveError",
  "Catppuccin Macchiato",
  "theme-tile-paint",
  "appearance-accent-unavailable",
];

/** 결정론적 고엔트로피 문자열(gzip으로도 거의 줄지 않아 정확한 크기 초과 대조에 쓴다). */
function incompressibleText(approxBytes) {
  let out = "";
  let i = 0;
  while (out.length < approxBytes) {
    out += createHash("sha256").update(`oort-theme-bundle-fixture-${i++}`).digest("base64");
  }
  return out;
}

function runGateOnFixture(chunks, entryName = "index-main.js") {
  const dir = mkdtempSync(resolve(tmpdir(), "momo-theme-bundle-gate-"));
  try {
    mkdirSync(resolve(dir, "assets"), { recursive: true });
    writeFileSync(
      resolve(dir, "index.html"),
      `<!doctype html><html><head><script type="module" src="/assets/${entryName}"></script></head><body></body></html>`
    );
    for (const [name, content] of Object.entries(chunks)) {
      writeFileSync(resolve(dir, "assets", name), content);
    }
    return spawnSync(process.execPath, ["gates/gate-theme-bundle.mjs"], {
      cwd: WEB_ROOT,
      encoding: "utf8",
      env: { ...process.env, DIST: dir },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("theme bundle gate contract", () => {
  it("keeps gate:theme-bundle wired in package.json and unquarantined", () => {
    expect(packageJson.scripts["gate:theme-bundle"]).toBe(
      "npm run build && node gates/gate-theme-bundle.mjs"
    );
    const quarantinedNames = quarantineJson.entries.map((entry) => entry.name);
    expect(quarantinedNames).not.toContain("gate:theme-bundle");
  });

  it("passes when all four markers live only in lazy chunks within the 35 KiB gzip budget", () => {
    const res = runGateOnFixture({
      "index-main.js": `export const boot = () => import("./derivedApplier-1.js");`,
      "userThemeDerive-1.js": `export const engine = "${MARKERS[0]} ${MARKERS[1]}";`,
      "derived-1.js": `import { engine } from "./userThemeDerive-1.js"; export const d = engine;`,
      "derivedApplier-1.js": `import { d } from "./derived-1.js"; export const apply = () => d;`,
      "ThemeTile-1.js": `import { d } from "./derived-1.js"; export const tile = "${MARKERS[2]}" + d;`,
      "AccentGroup-1.js": `import { d } from "./derived-1.js"; export const accent = "${MARKERS[3]}" + d;`,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("GATE PASS: 테마 번들 예산");
    expect(res.stdout).toContain("예산 35840 B (35.00 KB)");
    expect(res.stdout).toContain("파생 테마 부트 비동기 클로저(derived-1.js, derivedApplier-1.js, userThemeDerive-1.js)");
  });

  it("fails when theme lazy chunks exceed the 35 KiB gzip budget", () => {
    const filler = incompressibleText(48_000);
    const res = runGateOnFixture({
      "index-main.js": `export const boot = () => import("./derivedApplier-1.js");`,
      "userThemeDerive-1.js": `export const engine = "${MARKERS[0]} ${MARKERS[1]} ${filler}";`,
      "derivedApplier-1.js": `import { engine } from "./userThemeDerive-1.js"; export const apply = () => engine;`,
      "ThemeTile-1.js": `import { engine } from "./userThemeDerive-1.js"; export const tile = "${MARKERS[2]}" + engine;`,
      "AccentGroup-1.js": `import { engine } from "./userThemeDerive-1.js"; export const accent = "${MARKERS[3]}" + engine;`,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("예산 35840 B를 넘는다");
  });

  it("fails when any theme marker leaks into the boot graph", () => {
    const res = runGateOnFixture({
      "index-main.js": `export const leaked = "${MARKERS[0]}";`,
      "lazy-1.js": `export const rest = "${MARKERS[1]} ${MARKERS[2]} ${MARKERS[3]}";`,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`표식 "${MARKERS[0]}"이 부트 그래프(index-main.js)에 있다`);
  });

  it("fails when a required marker disappears from all lazy chunks", () => {
    const res = runGateOnFixture({
      "index-main.js": `export const boot = 1;`,
      "lazy-1.js": `export const partial = "${MARKERS[0]} ${MARKERS[1]} ${MARKERS[2]}";`,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`표식 "${MARKERS[3]}"이 어느 지연 청크에도 없다`);
  });
});
