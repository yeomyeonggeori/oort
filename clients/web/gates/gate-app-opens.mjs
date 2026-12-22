#!/usr/bin/env node
// =============================================================================
// GATE — 배포용으로 빌드한 앱이 열린다 (#8207).
//
// 나눠 받는 묶음끼리 서로를 먼저 기다리면 배포 빌드만 하얀 화면이 된다. 개발 서버 · 단위 시험 · 타입 검사에는 묶음이 없어서
// 모두 초록이었다. 이 게이트는 `dist`를 그대로 열어 첫 화면이 뜨는지와 콘솔 오류가 0인지만 본다. 크기는 `gate:boot-bundle`,
// 도는 묶음은 빌드(`vite.config.ts` refuseCircularChunks)가 본다.
//
// 서버는 없다: `/v1` · `/health`는 빈 답으로 채워, 남는 콘솔 오류는 전부 번들의 것이다.
//
// 사용: npm run gate:app-opens (빌드 포함) · DIST=<폴더> node gates/gate-app-opens.mjs (이미 빌드한 것)
// =============================================================================

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startGuardedPreview } from "./preview-guard.mjs";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(process.env.DIST || join(webRoot, "dist"));
const port = Number(process.env.APP_OPENS_GATE_PORT || 5196);
const FIRST_SCREEN = '[data-testid="onboarding-welcome"]';

async function main() {
  if (!existsSync(join(dist, "index.html"))) throw new Error(`${dist}에 빌드 산출물이 없다. 먼저 npm run build.`);
  const preview = await startGuardedPreview({
    webRoot,
    port,
    portEnvVar: "APP_OPENS_GATE_PORT",
    extraArgs: ["--outDir", dist],
  });
  let browser;
  try {
    browser = await chromium.launch();
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.route(/\/(v1\/|health$)/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: "{}" })
    );
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(`던져진 오류: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(`콘솔: ${message.text()} (${message.location().url})`);
    });
    await page.goto(preview.origin, { waitUntil: "load" });
    const opened = await page
      .locator(FIRST_SCREEN)
      .waitFor({ state: "visible", timeout: 20_000 })
      .then(() => true, () => false);
    // 첫 화면 뒤에 도는 것(미리 받기 · 표정 그림)의 오류도 센다.
    if (opened) await page.waitForLoadState("networkidle");
    if (!opened) errors.unshift(`첫 화면(${FIRST_SCREEN})이 20초 안에 뜨지 않았다: 하얀 화면`);
    if (errors.length > 0) throw new Error(`${dist}\n  ${errors.join("\n  ")}`);
    console.log("GATE PASS: 배포 빌드가 열린다 (첫 화면 보임, 콘솔 오류 0)");
  } finally {
    await browser?.close();
    await preview.stop();
  }
}

main().catch((error) => {
  console.error(`GATE FAIL: 배포 빌드가 열리지 않는다. ${error.message ?? error}`);
  process.exit(1);
});
