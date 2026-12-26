import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 시험용: 대화 옆 터미널의 하네스(`LocalTerminalHarness`)를 한 쪽으로 묶어 진짜 엔진에 띄운다 (#8091). xterm · 크기 맞추기 · 탭 · 틀 · 글꼴이 모두
// 진짜이고 PTY만 흉내다. 글꼴은 배포본처럼 파일로 내어 따로 받게 한다: 언제 받는지와 늦게 오는 것을 시험할 수 있다.
// =============================================================================

const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const LOCAL = join(WEB_ROOT, "src/features/workbench/local");
const ORIGIN = "http://side-terminal.test/";
export const PROMPT = "~/momo $";

/** `chooseMono`는 설정에서 고정폭 글꼴을 고른 것과 같은 길이다. */
const ENTRY = `
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { applyUserFonts } from "@/design/userFont";
import { LocalTerminalHarness } from "./LocalTerminalHarness";
window.chooseMono = (name) => applyUserFonts({ fontMono: name });
createRoot(document.getElementById("root")!).render(
  <MemoryRouter initialEntries={["/" + window.location.search]}><LocalTerminalHarness /></MemoryRouter>
);
`;

export interface TerminalPage {
  html: string;
  /** 따로 받는 글꼴 파일. */
  fonts: Map<string, Buffer>;
}

/** 소스에 적힌 글자 가운데 클래스 이름일 수 있는 것. */
function classTokens(source: string): string[] {
  return [...source.matchAll(/"([^"\n]+)"/g)]
    .flatMap((match) => match[1]!.split(/\s+/))
    .filter((token) => /^[a-z0-9@[\]&*_:/.()=%>-]+$/i.test(token));
}

export async function buildTerminalPage(): Promise<TerminalPage> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: { contents: ENTRY, resolveDir: LOCAL, loader: "tsx", sourcefile: "side-terminal.harness.tsx" },
    bundle: true,
    write: false,
    outdir: "side-terminal",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": join(WEB_ROOT, "src"), "@momo/core": join(WEB_ROOT, "../../packages/momo-core/src") },
    banner: { js: "var __glob = () => ({});" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "design", SSR: false }),
      "import.meta.glob": "__glob",
      "process.env.NODE_ENV": '"production"',
    },
    loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".woff2": "file" },
    logLevel: "silent",
  });
  const part = (ext: string) => bundled.outputFiles.find((file) => file.path.endsWith(ext))?.text ?? "";
  const sources = [LOCAL, join(WEB_ROOT, "src/design/ui")].flatMap((dir) =>
    readdirSync(dir).filter((name) => name.endsWith(".tsx") && !name.includes(".test.")).map((name) => readFileSync(join(dir, name), "utf8"))
  );
  const css = await compileTokensCss(sources.flatMap(classTokens));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${css}</style><style>${part(".css")}</style>
<style>html, body, #root { margin: 0; height: 100%; }</style></head><body><div id="root"></div><script>${part(".js").replaceAll("</script", "<\\/script")}</script></body></html>`;
  const fonts = bundled.outputFiles.filter((file) => file.path.endsWith(".woff2")).map((file) => [basename(file.path), Buffer.from(file.contents)] as const);
  return { html, fonts: new Map(fonts) };
}

/** 하네스를 연다. `onFont`는 글꼴을 내주기 전에 불린다: 기다리게 하면 글꼴이 늦게 온다. */
export async function openTerminalPage(page: Page, built: TerminalPage, query: string, onFont: (name: string) => void | Promise<void> = () => undefined): Promise<void> {
  await page.route(ORIGIN + "**", async (route) => {
    const name = basename(new URL(route.request().url()).pathname);
    const font = built.fonts.get(name);
    if (font === undefined) return route.fulfill({ contentType: "text/html", body: built.html });
    await onFont(name);
    return route.fulfill({ contentType: "font/woff2", body: font });
  });
  await page.goto(ORIGIN + query);
}

/** 지금 칸에 프롬프트가 설 때까지 기다린다. */
export async function terminalReady(page: Page): Promise<void> {
  await page.waitForFunction((prompt) => document.querySelector("[data-pane-id][data-focused] .xterm-rows")?.textContent?.includes(prompt), PROMPT);
}
