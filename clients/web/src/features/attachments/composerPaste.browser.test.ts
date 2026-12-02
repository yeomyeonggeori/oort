import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

const execFile = promisify(execFileCallback);
const ENTRY = fileURLToPath(new URL("./composerPasteHarness.ts", import.meta.url));
const NATIVE = fileURLToPath(new URL("./nativePasteHarness.swift", import.meta.url));
const SHIM = fileURLToPath(new URL("./pasteboardShim.m", import.meta.url));
const WEB_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const SCENARIOS = [
  "text-only",
  "system-screenshot-shape",
  "png-and-tiff",
  "png-only",
  "tiff-only",
  "capture-app-image-and-file-url",
  "image-and-html",
  "image-html-and-url",
  "finder-file-copy",
  "spreadsheet-text-html-and-image",
  "document-text-and-image",
  "two-files",
] as const;

interface PasteResult {
  scenario: string;
  attached: number;
  attachedTypes: string[];
  refused: number;
  defaultPrevented: boolean;
  text: string;
  error?: string;
}

interface EngineResult {
  generalBefore: number;
  generalAfter: number;
  results: PasteResult[];
}

async function bundleHarness(): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    root: WEB_ROOT,
    resolve: { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } },
    define: { "process.env.NODE_ENV": '"production"' },
    build: {
      write: false,
      minify: false,
      lib: { entry: ENTRY, formats: ["iife"], name: "ComposerPasteHarness" },
    },
  });
  const output = (Array.isArray(result) ? result[0] : result) as {
    output: { type: string; code?: string }[];
  };
  const chunk = output.output.find((item) => item.type === "chunk");
  if (!chunk?.code) throw new Error("paste harness bundle produced no chunk");
  return chunk.code;
}

async function command(file: string, args: string[]): Promise<string> {
  const { stdout } = await execFile(file, args, {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  return String(stdout).trim();
}

async function compileHarness(directory: string): Promise<{
  native: string;
  shim: string;
}> {
  const native = join(directory, "native-paste-harness");
  const shim = join(directory, "pasteboard-shim.dylib");
  await command("xcrun", [
    "swiftc",
    "-framework",
    "AppKit",
    "-framework",
    "WebKit",
    "-o",
    native,
    NATIVE,
  ]);
  await command("xcrun", [
    "clang",
    "-dynamiclib",
    "-framework",
    "AppKit",
    "-o",
    shim,
    SHIM,
  ]);
  return { native, shim };
}

async function runChromium(
  directory: string,
  html: string,
  native: string,
  shim: string
): Promise<EngineResult> {
  const { chromium } = await import("playwright");
  const generalBefore = Number(await command(native, ["count", directory]));
  const browser = await chromium.launch({
    headless: false,
    env: { ...process.env, DYLD_INSERT_LIBRARIES: shim },
  });
  const results: PasteResult[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 600, height: 300 } });
    await page.setContent(html);
    for (let index = 0; index < SCENARIOS.length; index += 1) {
      const scenario = (await command(native, ["set", directory, String(index)]));
      expect(scenario).toBe(SCENARIOS[index]);
      const focused = await page.evaluate(
        (name) => window.__pasteHarness?.prepare(name, true) ?? false,
        scenario
      );
      expect(focused).toBe(true);
      await page.keyboard.press("Meta+V");
      await page.waitForFunction(
        (name) => window.__pasteHarness?.last?.scenario === name,
        scenario,
        { timeout: 4_000 }
      );
      results.push(
        await page.evaluate(() => window.__pasteHarness?.last as PasteResult)
      );
    }

    const offlineName = `${await command(native, ["set", directory, "6"])}-offline`;
    const focused = await page.evaluate(
      (name) => window.__pasteHarness?.prepare(name, false) ?? false,
      offlineName
    );
    expect(focused).toBe(true);
    await page.keyboard.press("Meta+V");
    await page.waitForFunction(
      (name) => window.__pasteHarness?.last?.scenario === name,
      offlineName,
      { timeout: 4_000 }
    );
    results.push(await page.evaluate(() => window.__pasteHarness?.last as PasteResult));
  } finally {
    await browser.close();
  }
  const generalAfter = Number(await command(native, ["count", directory]));
  return { generalBefore, generalAfter, results };
}

function assertResults(engine: string, output: EngineResult) {
  expect(output.generalAfter, `${engine}: 일반 클립보드를 건드리지 않는다`).toBe(
    output.generalBefore
  );
  expect(output.results.map((result) => result.scenario)).toEqual([
    ...SCENARIOS,
    "image-and-html-offline",
  ]);

  for (const result of output.results) {
    expect(result.error, `${engine} ${result.scenario}`).toBeUndefined();
    if (
      result.scenario === "text-only" ||
      result.scenario === "spreadsheet-text-html-and-image" ||
      result.scenario === "document-text-and-image"
    ) {
      expect(result.attached, `${engine} ${result.scenario}`).toBe(0);
      expect(result.refused, `${engine} ${result.scenario}`).toBe(0);
      expect(result.defaultPrevented, `${engine} ${result.scenario}`).toBe(false);
      expect(result.text, `${engine} ${result.scenario}`).toContain("PASTE-TEXT");
      continue;
    }
    if (result.scenario === "image-and-html-offline") {
      expect(result.attached, `${engine} offline`).toBe(0);
      expect(result.refused, `${engine} offline`).toBe(1);
      expect(result.defaultPrevented, `${engine} offline`).toBe(true);
      expect(result.text, `${engine} offline`).toBe("");
      continue;
    }
    expect(result.attached, `${engine} ${result.scenario}`).toBe(
      result.scenario === "two-files" ? 2 : 1
    );
    expect(result.refused, `${engine} ${result.scenario}`).toBe(0);
    expect(result.defaultPrevented, `${engine} ${result.scenario}`).toBe(true);
    expect(result.text, `${engine} ${result.scenario}`).toBe("");
  }
}

declare global {
  interface Window {
    __pasteHarness?: {
      prepare: (scenario: string, enabled: boolean) => boolean;
      last: PasteResult | null;
    };
  }
}

let chromiumPath = "";
try {
  const { chromium } = await import("playwright");
  chromiumPath = chromium.executablePath();
} catch {
  chromiumPath = "";
}
const skip =
  process.platform !== "darwin" ||
  browserLaunchBlocked() !== null ||
  chromiumPath === "" ||
  !existsSync(chromiumPath);

describe("실제 엔진의 컴포저 붙여넣기", () => {
  it.skipIf(skip)(
    "WKWebView paste:와 Chromium ⌘V가 이름 붙인 시험 판의 열두 경우를 같은 규칙으로 처리한다",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "momo-paste-engine-"));
      try {
        const script = (await bundleHarness()).replaceAll("</script", "<\\/script");
        const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><script>${script}</script></body></html>`;
        await writeFile(join(directory, "index.html"), html, "utf8");
        const { native, shim } = await compileHarness(directory);
        expect(JSON.parse(await command(native, ["list", directory]))).toEqual(SCENARIOS);

        const webKit = JSON.parse(
          await command(native, ["wk", directory])
        ) as EngineResult;
        assertResults("WKWebView", webKit);

        const chromium = await runChromium(directory, html, native, shim);
        assertResults("Chromium", chromium);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    240_000
  );
});
