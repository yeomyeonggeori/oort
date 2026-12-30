#!/usr/bin/env node
// =============================================================================
// 웹 실제 엔진 게이트 · 브라우저 시험 통합 러너 (#6334).
//
// 저장소만으로 도는 (가) 갈래 게이트(39개)와 Playwright 브라우저 시험(53파일)을
// 한 번의 명령(`npm --prefix clients/web run gate:nightly`)으로 차례로 돌린다.
//   · 빌드 모드(`dist/`, `huddle-gate`, `my-sessions-gate`, `agent-hub-gate`)마다
//     한 번만 빌드해 불필요한 반복 빌드를 줄인다.
//   · 한 게이트가 실패해도 끝까지 돈 뒤 실패한 이름 전부를 요약에 남기고 1로 끝낸다.
//   · 게이트가 종료 코드 3으로 끝나면 「재지 않음」이다(부하가 높거나 장면을 못 만듦). 통과로도 실패로도 세지 않고 이름을 요약에 남긴다.
//   · `gates/quarantine.json`의 격리 항목(이름 + 까닭 한 줄)은 건너뛰고 수와 까닭을
//     요약에 적는다. 모르는 이름이 목록에 남아 있으면 실패로 막는다.
//   · Playwright 브라우저가 없거나 `CODEX_SANDBOX`로 차단된 환경에서는 조용히 건너뛰고
//     통과하지 않도록 시작 전에 닫혀서 실패한다.
// =============================================================================

import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crashNotes } from "../gates/browser-keeper.mjs";
import { lostToEngine } from "./engine-lost.mjs";
import { runCommand } from "./run-command.mjs";
import { browserShardOf, parseShard } from "./shard.mjs";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const QUARANTINE_PATH = resolve(WEB_ROOT, "gates/quarantine.json");
const DEFAULT_TIMEOUT_MS = Number(process.env.WEB_NIGHTLY_TIMEOUT_MS || 10 * 60 * 1000);
/** 브라우저 시험 한 묶음의 한도. 클라우드에서 보통 25~38분이고, 1.65배 느린 기계에서는 45분에 136파일 중 110까지만 돌았다(2026-12-28, 실행 52147872308). */
const BROWSER_TIMEOUT_MS = Math.max(DEFAULT_TIMEOUT_MS * 2, 70 * 60 * 1000);
/** 모두 합친 한도. 야간 잡(120분, 설치 5분)이 통째로 끊기면 요약도 없으므로, 그 전에 남은 것을 「돌지 못함」(실패)으로 적고 끝낸다. */
const BUDGET_MS = Number(process.env.WEB_NIGHTLY_BUDGET_MS || 112 * 60 * 1000);
const STARTED_AT = Date.now();
/** 게이트가 재지 못했다고 스스로 말하는 종료 코드(`gates/still-measure.mjs` 의 `finalVerdict`). 어느 게이트든 같다. */
const NOT_MEASURED_EXIT = 3;
const NODE_BIN = process.execPath;
const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm";
const NPX_BIN = process.platform === "win32" ? "npx.cmd" : "npx";
const require_ = createRequire(import.meta.url);

/**
 * PR CI(`node_web_test_1`·`_2`)에서 이미 도는 jsdom 전용 `.browser.test.tsx` (브라우저 탭 분기 시험)와
 * macOS 전용(AppKit/WKWebView `xcrun swiftc`) 시험은 (가) 묶음에서 뺀다.
 */
const EXCLUDED_BROWSER_TESTS = new Set([
  "src/features/notifications/DesktopNotifications.browser.test.tsx",
  "src/features/settings/DesktopNotificationGroup.browser.test.tsx",
  "src/features/attachments/composerPaste.browser.test.ts",
]);

/**
 * 파일명에 `.browser.test.` / `.chromium.test.`가 없지만 내부에 Playwright `skipIf` 블록이 있어
 * PR CI(`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`)에서 건너뛰는 시험 파일.
 */
const MIXED_PLAYWRIGHT_TESTS = [
  "src/design/motion.test.ts",
  "src/design/skel.test.ts",
  "src/design/ui/overlayMotion.test.ts",
  "src/design/ui/panelMotion.test.ts",
  "src/features/chat/composerExpressionSuggest.test.tsx",
  "src/features/welcome/WelcomeKickoff.product.test.tsx",
];

/** 배포 빌드를 실제로 열어 보는 짧은 확인(#8207). 웹 PR의 `test:browser`에도 늘 함께 돈다. */
const APP_OPENS_GATE = "gate:app-opens";

function engineEnv(engineVar, engines, { single = false } = {}) {
  if (!engines) return {};
  if (single) return { [engineVar]: engines[0] };
  return { [engineVar]: engines.join(",") };
}

/**
 * 저장소만으로 도는 (가) 갈래 게이트 목록(빌드 모드별로 묶음).
 * 각 항목의 `name`이 요약과 `quarantine.json`의 정본 키다.
 */
function buildGateCatalog(engines) {
  const dualDefault = engines ? engines.join(",") : null;
  const stillEngines = dualDefault ?? "webkit,chromium";
  return [
    // 1. 빌드 불필요 (esbuild 직접 번들)
    {
      name: "gate:hangul",
      phase: "no-build",
      script: "gates/gate-hangul-compose-filter.mjs",
      env: engineEnv("HANGUL_COMPOSE_ENGINES", engines),
    },
    // 2. 자체 exact-source 빌드(`npm run build`) 포함
    {
      name: "gate:shell",
      phase: "self-build",
      script: "gates/gate-shell-layout.mjs",
    },
    // 3. 표준 프로덕션 `dist/` 빌드 1회 공유
    { name: "gate:theme-bundle", phase: "prod-dist", script: "gates/gate-theme-bundle.mjs", needsBrowser: false },
    { name: "gate:ade", phase: "prod-dist", script: "gates/gate-ade.mjs" },
    { name: "gate:ailink", phase: "prod-dist", script: "gates/gate-ailink.mjs" },
    {
      name: "gate:answer-in-place",
      phase: "prod-dist",
      script: "gates/gate-answer-in-place.mjs",
      env: engineEnv("ANSWER_GATE_ENGINES", engines),
    },
    { name: APP_OPENS_GATE, phase: "prod-dist", script: "gates/gate-app-opens.mjs" },
    { name: "gate:approvals", phase: "prod-dist", script: "gates/gate-approvals.mjs" },
    { name: "gate:attachment", phase: "prod-dist", script: "gates/gate-attachment.mjs" },
    {
      name: "gate:background-resume",
      phase: "prod-dist",
      script: "gates/gate-background-resume.mjs",
      env: engineEnv("BACKGROUND_GATE_ENGINE", engines, { single: true }),
    },
    // 바로 앞에서 지은 `dist/` 를 그대로 쓴다(혼자 돌릴 때는 스스로 짓는다).
    { name: "gate:boot", phase: "prod-dist", script: "gates/gate-boot-budget.mjs", env: { BOOT_GATE_REUSE_DIST: "1" } },
    { name: "gate:channel-header", phase: "prod-dist", script: "gates/gate-channel-header.mjs" },
    { name: "gate:composer", phase: "prod-dist", script: "gates/gate-composer.mjs" },
    { name: "gate:connection", phase: "prod-dist", script: "gates/gate-connection.mjs" },
    { name: "gate:csp", phase: "prod-dist", script: "gates/gate-csp.mjs", env: engineEnv("CSP_GATE_ENGINES", engines) },
    { name: "gate:csp-deploy", phase: "prod-dist", script: "gates/gate-csp-deploy.mjs" },
    { name: "gate:display-control", phase: "prod-dist", script: "gates/gate-display-control.mjs" },
    {
      name: "gate:expression-jitter",
      phase: "prod-dist",
      script: "gates/gate-expression-jitter.mjs",
      env: engineEnv("EXPRESSION_JITTER_ENGINES", engines),
    },
    { name: "gate:fold", phase: "prod-dist", script: "gates/gate-fold-nav.mjs" },
    {
      name: "gate:image-card",
      phase: "prod-dist",
      script: "gates/gate-image-card.mjs",
      env: engineEnv("IMAGE_CARD_ENGINES", engines),
    },
    { name: "gate:pin", phase: "prod-dist", script: "gates/gate-pin.mjs" },
    { name: "gate:quote", phase: "prod-dist", script: "gates/gate-quote.mjs" },
    { name: "gate:refresh-tabs", phase: "prod-dist", script: "gates/gate-refresh-tabs.mjs" },
    {
      name: "gate:request-card",
      phase: "prod-dist",
      script: "gates/gate-request-card.mjs",
      env: engineEnv("REQUEST_CARD_GATE_ENGINES", engines),
    },
    { name: "gate:scroll", phase: "prod-dist", script: "gates/gate-scroll.mjs" },
    {
      name: "gate:send-follow",
      phase: "prod-dist",
      script: "gates/gate-send-follow.mjs",
      env: engineEnv("SEND_FOLLOW_ENGINES", engines),
    },
    {
      name: "gate:suggest-fold",
      phase: "prod-dist",
      script: "gates/gate-suggest-fold.mjs",
      env: engineEnv("SUGGEST_FOLD_ENGINES", engines),
      // 184줄, 클라우드에서 한 줄에 2.8초쯤이라 다 돌면 9분에 가깝다(밤에 끝까지 돈 적은 아직 없다).
      timeoutMs: 20 * 60 * 1000,
    },
    { name: "gate:theme", phase: "prod-dist", script: "gates/gate-theme.mjs" },
    {
      name: "gate:thread-hold",
      phase: "prod-dist",
      script: "gates/gate-thread-hold.mjs",
      env: engineEnv("THREAD_HOLD_ENGINES", engines),
    },
    { name: "gate:borders", phase: "prod-dist", script: "gates/gate-time-borders.mjs" },
    {
      name: "gate:timeline-still",
      phase: "prod-dist",
      script: "gates/gate-timeline-still.mjs",
      // typing / expression / send 는 위에서 개별 게이트로 이미 돌리므로 새 장면만 중복 없이 잰다.
      env: { TIMELINE_STILL_SETS: "new", TIMELINE_STILL_ENGINES: stillEngines },
    },
    { name: "gate:typing", phase: "prod-dist", script: "gates/gate-typing.mjs" },
    {
      name: "gate:typing-jitter",
      phase: "prod-dist",
      script: "gates/gate-typing-jitter.mjs",
      env: engineEnv("TYPING_JITTER_ENGINES", engines),
    },
    { name: "gate:webhook", phase: "prod-dist", script: "gates/gate-webhook-credential.mjs" },
    { name: "gate:wire", phase: "prod-dist", script: "gates/gate-wire.mjs" },
    { name: "gate:work-console", phase: "prod-dist", script: "gates/gate-work-console.mjs" },
    { name: "gate:work-panel", phase: "prod-dist", script: "gates/gate-work-panel.mjs" },
    // 4. 전용 Vite `--mode` 빌드
    { name: "gate:huddle", phase: "mode:huddle-gate", script: "gates/gate-huddle.mjs" },
    {
      name: "gate:channel-header-fit",
      phase: "mode:huddle-gate",
      script: "gates/gate-channel-header-fit.mjs",
      env: engineEnv("HEADER_FIT_ENGINES", engines),
    },
    { name: "gate:my-sessions", phase: "mode:my-sessions-gate", script: "gates/gate-my-sessions.mjs" },
    { name: "gate:agent-hub", phase: "mode:agent-hub-gate", script: "gates/gate-agent-hub.mjs" },
  ];
}

/**
 * `WEB_NIGHTLY_BROWSER_KIND=browser`면 브라우저 시험을 `src` 아래의 `*.browser.test.ts` 파일로만 좁힌다
 * (`.chromium.test.`·섞인 파일은 뺀다). PR CI의 `web_browser_*` 잡이 이 값으로 돈다(#7015).
 * 비어 있으면 야간 묶음 그대로다.
 */
function parseBrowserKindEnv() {
  const raw = (process.env.WEB_NIGHTLY_BROWSER_KIND || "").trim();
  if (!raw) return null;
  if (raw !== "browser") {
    throw new Error(`WEB_NIGHTLY_BROWSER_KIND 값이 올바르지 않아요: ${JSON.stringify(raw)} (browser만 허용)`);
  }
  return raw;
}

function discoverBrowserTests(kind) {
  const pattern = kind === "browser" ? /\.browser\.test\.ts$/ : /\.(browser|chromium)\.test\.tsx?$/;
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (pattern.test(entry.name)) {
        const rel = relative(WEB_ROOT, full).replaceAll("\\", "/");
        if (!EXCLUDED_BROWSER_TESTS.has(rel)) found.push(rel);
      }
    }
  };
  walk(resolve(WEB_ROOT, "src"));
  if (kind === "browser") return [...new Set(found)].sort();
  for (const rel of MIXED_PLAYWRIGHT_TESTS) {
    if (existsSync(resolve(WEB_ROOT, rel))) found.push(rel);
  }
  return [...new Set(found)].sort();
}

function parseEnginesEnv() {
  const raw = (process.env.WEB_NIGHTLY_ENGINES || "").trim();
  if (!raw) return null;
  const list = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const allowed = new Set(["chromium", "webkit"]);
  const invalid = list.filter((e) => !allowed.has(e));
  if (list.length === 0 || invalid.length > 0) {
    throw new Error(`WEB_NIGHTLY_ENGINES 값이 올바르지 않아요: ${JSON.stringify(raw)} (chromium, webkit만 허용)`);
  }
  return list;
}

function parseOnlyEnv() {
  const raw = (process.env.WEB_NIGHTLY_ONLY || "").trim();
  if (!raw) return null;
  return new Set(
    raw
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
  );
}

function loadQuarantine(knownNames) {
  if (!existsSync(QUARANTINE_PATH)) return new Map();
  const parsed = JSON.parse(readFileSync(QUARANTINE_PATH, "utf8"));
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : null;
  if (!entries) {
    throw new Error(`${QUARANTINE_PATH}: "entries" 배열이 필요해요`);
  }
  const map = new Map();
  for (const item of entries) {
    if (!item || typeof item.name !== "string" || !item.name.trim()) {
      throw new Error(`${QUARANTINE_PATH}: 항목마다 비어 있지 않은 "name"이 필요해요`);
    }
    if (typeof item.reason !== "string" || !item.reason.trim()) {
      throw new Error(`${QUARANTINE_PATH}: "${item.name}"에 격리 까닭("reason") 한 줄이 필요해요`);
    }
    const name = item.name.trim();
    if (!knownNames.has(name)) {
      throw new Error(`${QUARANTINE_PATH}: 모르는 대상 "${name}"이 격리 목록에 남아 있어요`);
    }
    if (map.has(name)) {
      throw new Error(`${QUARANTINE_PATH}: "${name}"이 중복 등록돼 있어요`);
    }
    map.set(name, item.reason.trim());
  }
  return map;
}

function checkInstalledBrowsers(engines) {
  if (process.env.CODEX_SANDBOX) {
    throw new Error(`CODEX_SANDBOX=${process.env.CODEX_SANDBOX} 환경에서는 브라우저를 띄울 수 없어요`);
  }
  const required = engines ?? ["chromium", "webkit"];
  const playwright = require_("playwright");
  const missing = [];
  for (const name of required) {
    const exe = playwright[name]?.executablePath?.();
    if (!exe || !existsSync(exe)) missing.push(`${name} (${exe ?? "unknown"})`);
  }
  if (missing.length > 0) {
    throw new Error(
      `Playwright 브라우저가 없어요: ${missing.join(", ")}. 먼저 clients/web에서 \`npx playwright install --with-deps chromium webkit\`을 실행하세요.`
    );
  }
}

/** 남은 시간 안에서만 돌린다. */
const run = (cmd, args, { env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) =>
  runCommand(cmd, args, { cwd: WEB_ROOT, env, timeoutMs: Math.max(60_000, Math.min(timeoutMs, BUDGET_MS - (Date.now() - STARTED_AT))) });

function fmtSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
};

/** 공용 SPA 번들을 쓰는 브라우저 시험이 하나라도 있는지 확인한다. */
function needsAppDist(files, quarantine) {
  for (const file of files) {
    if (quarantine.has(file)) continue;
    const full = resolve(WEB_ROOT, file);
    if (existsSync(full) && readFileSync(full, "utf8").includes("acquireSpaOrigin")) return true;
  }
  return false;
}

/** 빌드된 `dist/`를 메모리에 올려 브라우저 시험에 정적 SPA로 제공한다. */
async function startDistServer(distDir) {
  const assets = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const pathname = `/${relative(distDir, full).replaceAll("\\", "/")}`;
        // 서비스 워커는 테스트 route 가로채기와 섞이지 않게 비운다(개발 서버와 같은 동작).
        if (pathname === "/sw.js") continue;
        const ext = extname(pathname).toLowerCase();
        assets.set(pathname, {
          body: readFileSync(full),
          contentType: MIME_TYPES[ext] ?? "application/octet-stream",
          cacheControl: pathname.startsWith("/assets/")
            ? "public, max-age=31536000, immutable"
            : pathname === "/index.html"
              ? "no-store"
              : "public, max-age=3600",
        });
      }
    }
  };
  walk(distDir);
  const indexAsset = assets.get("/index.html");
  if (!indexAsset) throw new Error(`${distDir}/index.html이 없어요`);

  const server = createHttpServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const direct = assets.get(pathname === "/" ? "/index.html" : pathname);
    if (direct) {
      res.writeHead(200, { "Content-Type": direct.contentType, "Cache-Control": direct.cacheControl });
      res.end(req.method === "HEAD" ? undefined : direct.body);
      return;
    }
    if (pathname.startsWith("/v1/") || pathname === "/health" || pathname.startsWith("/api/")) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : "{}");
      return;
    }
    if (pathname.includes(".")) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": indexAsset.contentType, "Cache-Control": indexAsset.cacheControl });
    res.end(req.method === "HEAD" ? undefined : indexAsset.body);
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("정적 dist 서버 포트가 없어요");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

/** 시험 파일들을 한 번 돌리고 vitest JSON 보고(`suites`, 없으면 null)를 돌려준다. */
async function runVitest(files, env = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), "oort-web-nightly-vitest-"));
  const reportFile = join(tmpDir, "vitest-report.json");
  try {
    const res = await run(
      NPX_BIN,
      // 정리(`afterAll`)의 한도는 vitest 기본이 10초다. 느린 기계에서 브라우저 둘을 닫다가 넘겼다(#8126).
      ["vitest", "run", "--hookTimeout=60000", "--reporter=default", "--reporter=json", `--outputFile=${reportFile}`, ...files],
      { env, timeoutMs: BROWSER_TIMEOUT_MS }
    );
    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : null;
    return { res, suites: report && (Array.isArray(report.testResults) ? report.testResults : []) };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
const relName = (suite) => relative(WEB_ROOT, suite.name || "").replaceAll("\\", "/") || "browser-tests";

async function runBrowserTests(files, quarantine, results, { appOrigin = null, engines = null } = {}) {
  const active = [];
  for (const file of files) {
    if (quarantine.has(file)) {
      results.quarantined.push({ name: file, reason: quarantine.get(file) });
    } else {
      active.push(file);
    }
  }
  if (active.length === 0) return;

  const useSharedChromium = !engines || engines.includes("chromium");
  let chromiumServer = null;
  const startChromiumServer = async () => {
    if (!useSharedChromium) return null;
    const playwright = require_("playwright");
    return playwright.chromium.launchServer({ headless: true });
  };
  const vitestEnv = () => ({
    ...(appOrigin ? { MOMO_BROWSER_APP_ORIGIN: appOrigin } : {}),
    ...(chromiumServer ? { MOMO_PW_WS_CHROMIUM: chromiumServer.wsEndpoint() } : {}),
  });

  console.log(`\n=== [browser-tests] Vitest 브라우저 시험 ${active.length}파일 ===`);
  let res;
  let suites;
  try {
    chromiumServer = await startChromiumServer();
    ({ res, suites } = await runVitest(active, vitestEnv()));
    if (!suites) {
      results.failed.push({
        name: "browser-tests",
        durationMs: res.durationMs,
        detail: `vitest JSON 보고 없음 (${res.detail})`,
      });
      return;
    }

    // 브라우저가 저절로 꺼지거나 엔진 안에서 난 오류로만 떨어진 파일은 한 번 더 돌린다(#8126). 두 번째는 까닭과 상관없이 그대로 세고, 요약에 이름을 남긴다.
    const lost = lostToEngine(suites);
    if (lost.length > 0) {
      for (const { file, why } of lost) {
        results.retried.push({ name: relName({ name: file }), why });
        console.warn(`\n--- [ENGINE] ${relName({ name: file })}: ${why} — 한 번 더 돌린다 ---`);
      }
      console.warn(crashNotes());
      await chromiumServer?.close().catch(() => {});
      chromiumServer = await startChromiumServer();
      const second = await runVitest(lost.map(({ file }) => relName({ name: file })), vitestEnv());
      const again = new Set(lost.map(({ file }) => file));
      if (second.suites) ({ res, suites } = { res: second.res, suites: [...suites.filter((suite) => !again.has(suite.name)), ...second.suites] });
    }
  } finally {
    await chromiumServer?.close().catch(() => {});
  }

  let ranAny = false;
  const seen = new Set();

  for (const suite of suites) {
    const rel = relName(suite);
    seen.add(rel);
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
    const passedCount = assertions.filter((a) => a.status === "passed").length;
    const failedCount = assertions.filter((a) => a.status === "failed").length;
    const durationMs = Math.max(0, (suite.endTime ?? 0) - (suite.startTime ?? 0));
    if (passedCount > 0 || failedCount > 0) ranAny = true;

    if (suite.status === "passed" && failedCount === 0 && passedCount > 0) {
      results.passed.push({ name: rel, durationMs });
    } else if (suite.status === "passed" && passedCount === 0) {
      // 조용히 건너뛰어 0건 실행된 브라우저 시험은 통과로 치지 않는다.
      results.failed.push({ name: rel, durationMs, detail: "실행된 단정 0건(브라우저 건너뜀)" });
    } else {
      results.failed.push({
        name: rel,
        durationMs,
        detail: failedCount > 0 ? `${failedCount}건 실패` : `suite status=${suite.status ?? "failed"}`,
      });
    }
  }

  // 돌리라고 한 파일이 보고에 없으면(조용히 빠짐) 통과가 아니다.
  for (const file of active) {
    if (!seen.has(file)) results.failed.push({ name: file, durationMs: 0, detail: "보고에 없음(돌지 않음)" });
  }

  if (res.code !== 0 && results.failed.length === 0) {
    results.failed.push({ name: "browser-tests", durationMs: res.durationMs, detail: res.detail });
  } else if (!ranAny) {
    results.failed.push({ name: "browser-tests", durationMs: res.durationMs, detail: "실행된 브라우저 시험 0건" });
  }
}

function writeSummary(results, totalMs, engines) {
  const engineLabel = engines ? engines.join(",") : "default(chromium+webkit)";
  const lines = [
    "",
    "================================================================",
    `웹 실제 엔진 야간 러너 요약 (엔진: ${engineLabel} · 총 ${fmtSeconds(totalMs)})`,
    `통과: ${results.passed.length} · 실패: ${results.failed.length} · 재지 않음: ${results.unmeasured.length} · 격리: ${results.quarantined.length}`,
  ];
  if (results.failed.length > 0) {
    lines.push("실패한 항목:");
    for (const item of results.failed) {
      lines.push(`  - ${item.name} (${item.detail}, ${fmtSeconds(item.durationMs)})`);
    }
  }
  if (results.unmeasured.length > 0) {
    lines.push(`재지 않은 항목 (${results.unmeasured.length}건, 통과가 아니에요):`);
    for (const item of results.unmeasured) {
      lines.push(`  - ${item.name} (${fmtSeconds(item.durationMs)})`);
    }
  }
  if (results.retried.length > 0) {
    lines.push(`엔진 오류로 한 번 더 돌린 파일 (${results.retried.length}건):`);
    for (const item of results.retried) {
      lines.push(`  - ${item.name}: ${item.why}`);
    }
  }
  if (results.quarantined.length > 0) {
    lines.push(`격리한 항목 (${results.quarantined.length}건):`);
    for (const item of results.quarantined) {
      lines.push(`  - ${item.name}: ${item.reason}`);
    }
  }
  lines.push("================================================================");
  console.log(lines.join("\n"));

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const md = [
      "### 웹 실제 엔진 게이트 · 브라우저 시험 (야간)",
      "",
      `- 엔진: \`${engineLabel}\` · 총 소요: ${fmtSeconds(totalMs)}`,
      `- **통과**: ${results.passed.length} · **실패**: ${results.failed.length} · **재지 않음**: ${results.unmeasured.length} · **격리**: ${results.quarantined.length}`,
      "",
    ];
    if (results.failed.length > 0) {
      md.push("#### 실패한 항목", "");
      for (const item of results.failed) {
        md.push(`- \`${item.name}\` — ${item.detail} (${fmtSeconds(item.durationMs)})`);
      }
      md.push("");
    }
    if (results.unmeasured.length > 0) {
      md.push(`#### 재지 않은 항목 (${results.unmeasured.length}건, 통과가 아니에요)`, "");
      for (const item of results.unmeasured) {
        md.push(`- \`${item.name}\` (${fmtSeconds(item.durationMs)})`);
      }
      md.push("");
    }
    if (results.retried.length > 0) {
      md.push(`#### 엔진 오류로 한 번 더 돌린 파일 (${results.retried.length}건)`, "");
      for (const item of results.retried) {
        md.push(`- \`${item.name}\` — ${item.why}`);
      }
      md.push("");
    }
    if (results.quarantined.length > 0) {
      md.push(`#### 격리 목록 (${results.quarantined.length}건)`, "");
      for (const item of results.quarantined) {
        md.push(`- \`${item.name}\` — ${item.reason}`);
      }
      md.push("");
    }
    appendFileSync(summaryPath, `${md.join("\n")}\n`, "utf8");
  }
}

async function main() {
  const startedAll = Date.now();
  const engines = parseEnginesEnv();
  const only = parseOnlyEnv();
  const skipBrowserTests = process.env.WEB_NIGHTLY_SKIP_BROWSER_TESTS === "1";

  const allGates = buildGateCatalog(engines);
  const allBrowserTests = discoverBrowserTests(null);
  const browserKind = parseBrowserKindEnv();
  const kindBrowserTests = browserKind ? discoverBrowserTests(browserKind) : allBrowserTests;
  const knownNames = new Set([
    "browser-tests",
    ...allGates.map((g) => g.name),
    ...allBrowserTests,
  ]);
  const quarantine = loadQuarantine(knownNames);

  if (only) {
    const unknown = [...only].filter((name) => !knownNames.has(name));
    if (unknown.length > 0) {
      throw new Error(`WEB_NIGHTLY_ONLY에 모르는 이름이 있어요: ${unknown.join(", ")}`);
    }
  }

  // 웹 PR 레인(`web_browser`)과 검증 줄이 부르는 `test:browser`는 시험을 고르더라도 이 확인은 빼지 않는다.
  if (only?.has("browser-tests") && browserKind === "browser") only.add(APP_OPENS_GATE);

  const selectedGates = allGates.filter((g) => !only || only.has(g.name));
  let selectedBrowserTests = skipBrowserTests
    ? []
    : only
      ? only.has("browser-tests")
        ? kindBrowserTests
        : kindBrowserTests.filter((f) => only.has(f))
      : kindBrowserTests;

  const event = process.env.WEB_BROWSER_EVENT;
  if (event && browserKind === "browser" && only?.has("browser-tests") && !skipBrowserTests) {
    // 선택기 자체를 읽지 못해도 기존 전체 목록과 엔진·단정 검사는 유지한다.
    try {
      const { selectBrowserTests } = await import("./select-browser-tests.mjs");
      const picked = selectBrowserTests(kindBrowserTests, event);
      if (picked.length && picked.every((file) => kindBrowserTests.includes(file))) {
        selectedBrowserTests = picked;
      } else {
        console.warn("[browser] 선택 목록이 비었거나 잘못되어 전체 실행");
      }
    } catch (error) {
      console.warn("[browser] 선택 실패로 전체 실행", error);
    }
  }

  // PR CI 의 `web_browser_*`(#8031): 고른 시험을 조각으로 나눈다. 네 잡이 같은 병합 결과에서 같은 목록을 고르므로 합치면 그 목록과
  // 같다. 고른 시험이 조각 수보다 적으면 빈 조각이 생기는데, 그때만 돌 것이 없음을 적고 초록으로 끝낸다.
  const shard = parseShard(process.env.WEB_BROWSER_SHARD);
  if (shard) {
    if (browserKind !== "browser") throw new Error("WEB_BROWSER_SHARD 는 WEB_NIGHTLY_BROWSER_KIND=browser 와만 써요");
    const total = selectedBrowserTests.length;
    selectedBrowserTests = browserShardOf(selectedBrowserTests, shard);
    console.log(`[browser] 조각 ${shard.index}/${shard.count}: ${selectedBrowserTests.length}/${total}파일`);
    if (total > 0 && selectedBrowserTests.length === 0) return;
  }

  const needsBrowser =
    selectedBrowserTests.length > 0 ||
    selectedGates.some((g) => g.needsBrowser !== false && !quarantine.has(g.name));
  if (needsBrowser) {
    checkInstalledBrowsers(engines);
  }

  const results = { passed: [], failed: [], unmeasured: [], retried: [], quarantined: [] };

  /** 게이트 하나를 돌려 결과에 적고 종료 코드를 돌려준다(격리면 null). */
  const runGate = async (gate) => {
    if (quarantine.has(gate.name)) {
      console.log(`\n=== [QUARANTINED] ${gate.name}: ${quarantine.get(gate.name)} ===`);
      results.quarantined.push({ name: gate.name, reason: quarantine.get(gate.name) });
      return null;
    }
    if (Date.now() - STARTED_AT >= BUDGET_MS) {
      console.error(`\n--- [FAIL] ${gate.name}: 시간이 모자라 돌지 못함 ---`);
      results.failed.push({ name: gate.name, durationMs: 0, detail: "시간이 모자라 돌지 못함" });
      return 1;
    }
    console.log(`\n=== [RUN] ${gate.name} (${gate.script}) ===`);
    const { code, durationMs, detail } = await run(NODE_BIN, [gate.script], { env: gate.env ?? {}, timeoutMs: gate.timeoutMs });
    if (code === 0) {
      console.log(`--- [PASS] ${gate.name} (${fmtSeconds(durationMs)}) ---`);
      results.passed.push({ name: gate.name, durationMs });
    } else if (code === NOT_MEASURED_EXIT) {
      console.warn(`--- [NOT-MEASURED] ${gate.name} (${detail}, ${fmtSeconds(durationMs)}) ---`);
      results.unmeasured.push({ name: gate.name, durationMs });
    } else {
      console.error(`--- [FAIL] ${gate.name} (${detail}, ${fmtSeconds(durationMs)}) ---`);
      results.failed.push({ name: gate.name, durationMs, detail });
    }
    return code;
  };
  const runGateList = async (list) => {
    for (const gate of list) await runGate(gate);
  };

  // Phase 0: 빌드 불필요 게이트
  await runGateList(selectedGates.filter((g) => g.phase === "no-build"));

  let prodDistReady = false;
  let prodDistBuildFailed = null;
  const buildProdDist = async () => {
    // PR 레인은 타입 검사를 `node_web` 잡이 이미 하므로 `tsc -b` 없이 묶기만 한다.
    const bundleOnly = browserKind === "browser";
    console.log(`\n=== [BUILD] ${bundleOnly ? "npx vite build" : "npm run build"} (표준 dist/) ===`);
    const buildRes = bundleOnly
      ? await run(NPX_BIN, ["vite", "build"])
      : await run(NPM_BIN, ["run", "build"]);
    const ok = buildRes.code === 0 && existsSync(resolve(WEB_ROOT, "dist/index.html"));
    if (ok) {
      prodDistReady = true;
      prodDistBuildFailed = null;
    } else {
      prodDistBuildFailed = buildRes.detail;
    }
    return ok;
  };

  // Phase 1: Vitest 브라우저 시험 (SPA 시험은 미리 지은 `dist/`를 한 서버로 나눠 쓴다)
  if (selectedBrowserTests.length > 0) {
    if (quarantine.has("browser-tests")) {
      results.quarantined.push({ name: "browser-tests", reason: quarantine.get("browser-tests") });
    } else {
      let distServer = null;
      try {
        if (needsAppDist(selectedBrowserTests, quarantine)) {
          if (await buildProdDist()) {
            distServer = await startDistServer(resolve(WEB_ROOT, "dist"));
          }
        }
        await runBrowserTests(selectedBrowserTests, quarantine, results, {
          appOrigin: distServer?.origin ?? null,
          engines,
        });
      } finally {
        await distServer?.close().catch(() => {});
      }
    }
  }

  // Phase 2: 자체 exact-source 빌드(`gate:shell`) → 통과하면 `dist/` 재사용
  const selfBuildGates = selectedGates.filter((g) => g.phase === "self-build");
  for (const gate of selfBuildGates) {
    if ((await runGate(gate)) === 0 && existsSync(resolve(WEB_ROOT, "dist/index.html"))) {
      prodDistReady = true;
      prodDistBuildFailed = null;
    }
  }

  // Phase 3: 표준 프로덕션 `dist/` 공유 게이트
  const prodGates = selectedGates.filter((g) => g.phase === "prod-dist");
  const activeProdGates = prodGates.filter((g) => !quarantine.has(g.name));
  if (prodGates.length > 0) {
    let buildOk = prodDistReady;
    if (activeProdGates.length > 0 && !buildOk && prodDistBuildFailed === null) {
      buildOk = await buildProdDist();
    }
    if (activeProdGates.length > 0 && !buildOk) {
      for (const gate of prodGates) {
        if (quarantine.has(gate.name)) {
          results.quarantined.push({ name: gate.name, reason: quarantine.get(gate.name) });
        } else {
          results.failed.push({ name: gate.name, durationMs: 0, detail: `표준 빌드 실패 (${prodDistBuildFailed})` });
        }
      }
    }
    if (buildOk || activeProdGates.length === 0) {
      await runGateList(prodGates);
    }
  }

  // Phase 4: 전용 `--mode` 빌드 게이트
  const modes = ["huddle-gate", "my-sessions-gate", "agent-hub-gate"];
  for (const mode of modes) {
    const modeGates = selectedGates.filter((g) => g.phase === `mode:${mode}`);
    if (modeGates.length === 0) continue;
    const activeModeGates = modeGates.filter((g) => !quarantine.has(g.name));
    if (activeModeGates.length === 0) {
      await runGateList(modeGates);
      continue;
    }
    console.log(`\n=== [BUILD] npx vite build --mode ${mode} ===`);
    const buildRes = await run(NPX_BIN, ["vite", "build", "--mode", mode]);
    if (buildRes.code !== 0) {
      for (const gate of modeGates) {
        if (quarantine.has(gate.name)) {
          results.quarantined.push({ name: gate.name, reason: quarantine.get(gate.name) });
        } else {
          results.failed.push({ name: gate.name, durationMs: 0, detail: `--mode ${mode} 빌드 실패 (${buildRes.detail})` });
        }
      }
      continue;
    }
    await runGateList(modeGates);
  }

  writeSummary(results, Date.now() - startedAll, engines);

  if (results.failed.length > 0) {
    process.exit(1);
  }
  if (results.passed.length === 0) {
    console.error("실행해 통과한 항목이 0건이라 실패로 끝내요.");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`gate:nightly 오류: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
