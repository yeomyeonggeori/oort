#!/usr/bin/env node
// =============================================================================
// GATE — 테마 번들 예산 (ADR-0189 증보 3 D1·D2, AP-1b #4188, AC 5).
//
// 카탈로그(57종 씨앗 표)와 파생 엔진은 **메인 번들에 들어가지 않는다**. 갤러리·강조색 칩·적용기가 지연 청크로 싣고,
// 메인 번들은 얇은 문(`applyDerived.ts`)과 카탈로그 색인(한 줄 문자열, 원문 약 0.6KB)만 든다. 이 게이트가 그 경계를
// 배포되는 `dist`에서 잰다. 단위 시험은 파일과 함수를 재지만, 누가 엔진을 정적으로 가져오는 한 줄은 어느 단위도
// 틀리지 않은 채 메인 번들만 키운다.
//
//   1. 구조(드리프트 없음). 표식 문자열 넷이 부트 그래프(진입 청크와 그것이 **정적으로** 가져오는 청크 전부)에 없고,
//      지연 청크 어딘가에는 모두 있다. 표식은 엔진·카탈로그·갤러리·칩 각각에만 있는 문자열 리터럴이다(압축해도
//      리터럴은 남는다). 지연 쪽에서 하나라도 못 찾으면 실패한다: 표식이 바뀌었는데 게이트가 헛도는 것을 막는다.
//   2. 크기. 테마 지연 청크(표식이 든 부트 밖 청크와 그것들을 정적으로 가져오는 지연 청크 전체)의 gzip 합 ≤ 40 KB.
//      원래 예산 25 KB는 AP-1b(#4188: 카탈로그 57종 · 파생 엔진 · 갤러리 · 강조색 칩 · 적용기, 약 15~17 KB) 기준이었다.
//      이후 같은 파생 엔진을 공유하는 기능 칸들이 차례로 더해졌다: #6186(내 테마 · 사이드바 색, 누적 약 24.3 KB),
//      #6243(이 세팅 내보내기 · 가져오기, 처음 25 KB 초과), #6244(세팅 공유 창 · 대화 안 세팅 카드, 누적 31.14 KB),
//      #6491(미리보기 사이드바 띠, 실측 31,935 B = 31.19 KiB). 파생 엔진에 본질적으로 정적 의존하는 코드만 합쳐도
//      약 26.4 KiB라 기능 · 화면 변경 없이 25 KB 안으로 내릴 수 없다.
//      화면이 처음 뜨는 데 미치는 영향(2026-12-07 실측): 부트 그래프(진입 청크 1개) 0 B, `index.html` modulepreload 0개,
//      `sw.js` SHELL_ASSETS 0개. 기본 제공 테마 첫 부팅 로드 0 B. 파생 테마 · 사이드바 띠 사용자는 `public/theme-boot.js`
//      부트 캐시가 첫 페인트를 맡고, 이후 비동기 로드되는 적용기 클로저(`derivedApplier` + `derived` + `userThemeDerive`)는
//      14,142 B(13.81 KiB)뿐이다. 실측 31.19 KiB에 최소 여유(+3.8 KiB, 약 12%)를 둔 35 KiB(35,840 B)로 다시 정했다(#6501).
//      #8207: 묶음이 돌지 않게 작은 조각 합치기를 껐다. 같은 코드가 9개에서 14개 파일로 나뉘어 따로 압축되느라 합이
//      35,725 B에서 38,068 B가 됐다. 기다리는 길은 오히려 줄었다: 파생 테마 부트 클로저 16,642 → 15,260 B, 설정 화면
//      100.4 → 95.4 KB. 그래서 40 KiB(40,960 B)로 다시 정한다.
//   3. 메인 증가. `BASE_DIST=<기준 dist>`를 주면 기준과 **같은 베이스**에서 빌드한 두 번들의 메인(진입) 청크 gzip
//      차이를 재서 ≤ 2 KB를 단정한다. 기준 없이 도는 실행은 증가를 단정하지 않고 절대 크기만 적는다: 고정 기준값은
//      무관한 PR이 메인 청크를 키울 때마다 거짓으로 빨개지므로 코드에 못 박지 않는다(PR 본문에 두 `npm run build`
//      원문과 이 게이트의 BASE_DIST 실행을 적는다).
//
// 사용(빌드 뒤):
//   npm run gate:theme-bundle                                  구조 + 크기
//   BASE_DIST=/path/to/base/clients/web/dist npm run gate:theme-bundle   + 메인 증가
//
// 압축은 Vite가 보고하는 크기와 같은 방식(Node `gzip` 기본)이다.
// =============================================================================

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(process.env.DIST || join(webRoot, "dist"));
const baseDist = process.env.BASE_DIST ? resolve(process.env.BASE_DIST) : null;

const LAZY_BUDGET = 40 * 1024; // 테마 지연 청크의 gzip 합 (실측 37.18 KiB + 최소 여유, #8207)
const MAIN_BUDGET = 2 * 1024; // 메인 청크 gzip 증가

/**
 * 표식: 각 모듈에만 있는 문자열 리터럴.
 *   DeriveError                       파생 엔진(`derive.ts`)의 오류 이름
 *   Catppuccin Macchiato              카탈로그 씨앗 표의 테마 라벨(`themeCatalog.generated.ts`). 갤러리가 그리는 글자라
 *                                     압축·트리 셰이킹을 지나도 남는다(출처 표기 상수는 쓰이지 않아 셰이킹에 사라진다).
 *   theme-tile-paint                  갤러리 타일의 감싸개 클래스(`ThemeTile.tsx`). 「theme-tile」만으로는 기존 간격 토큰
 *                                     이름 `theme-tile-min`(`cn.ts`)에 걸려 메인에서 거짓 양성이 된다
 *   appearance-accent-unavailable     강조색 칩 묶음(`AccentGroup.tsx`)
 */
const MARKERS = ["DeriveError", "Catppuccin Macchiato", "theme-tile-paint", "appearance-accent-unavailable"];

function fail(message) {
  throw new Error(message);
}

const kb = (bytes) => `${(bytes / 1024).toFixed(2)} KB`;
const gz = (text) => gzipSync(Buffer.from(text, "utf8")).length;

function readChunks(dir) {
  const assets = join(dir, "assets");
  if (!existsSync(join(dir, "index.html")) || !existsSync(assets)) {
    fail(`${dir}에 빌드 산출물이 없다. 먼저 npm run build.`);
  }
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const entryMatch = html.match(/<script[^>]*type="module"[^>]*src="\/assets\/([^"]+\.js)"/);
  if (!entryMatch) fail(`${dir}/index.html에서 진입 청크(<script type="module">)를 찾지 못했다`);
  const chunks = new Map();
  for (const name of readdirSync(assets)) {
    if (name.endsWith(".js")) chunks.set(name, readFileSync(join(assets, name), "utf8"));
  }
  if (!chunks.has(entryMatch[1])) fail(`진입 청크 ${entryMatch[1]}이 assets에 없다`);
  return { entry: entryMatch[1], chunks };
}

/** 정적 가져오기만 따라가 부트 때 실리는 청크 전부를 모은다(동적 `import()`와 preload 목록은 따라가지 않는다). */
function bootGraph({ entry, chunks }) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length > 0) {
    const name = stack.pop();
    if (seen.has(name) || !chunks.has(name)) continue;
    seen.add(name);
    const code = chunks.get(name);
    // `import{a}from"./x.js"` · `import"./x.js"` · `export*from"./x.js"`. 동적은 `import("./x.js")`라 걸리지 않는다.
    for (const dep of staticImports(code)) stack.push(dep);
  }
  return seen;
}

/** 한 청크가 정적으로 가져오는 청크 이름들(`import{a}from"./x.js"` · `import"./x.js"`). 동적 `import()`는 걸리지 않는다. */
function staticImports(code) {
  return [...code.matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)].map((m) => m[1]);
}

/**
 * 테마 지연 청크: 부트 밖 청크 가운데 표식이 든 것과, 그런 청크를 **정적으로 가져오는** 지연 청크(적용기는 엔진 청크를
 * 가져올 뿐 표식이 없다). 고정점까지 넓힌다.
 */
function themeLazyChunks({ chunks }, boot) {
  const theme = new Set(
    [...chunks.keys()].filter((name) => !boot.has(name) && MARKERS.some((marker) => chunks.get(name).includes(marker)))
  );
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, code] of chunks) {
      if (boot.has(name) || theme.has(name)) continue;
      if (staticImports(code).some((dep) => theme.has(dep))) {
        theme.add(name);
        grew = true;
      }
    }
  }
  return [...theme].sort();
}

/** 한 지연 청크가 정적으로 끌어오는 부트 밖 청크 전부를 모은다(파생 적용기 비동기 부트 경로 크기 확인용). */
function lazyClosure({ chunks }, boot, root) {
  const seen = new Set();
  const stack = [root];
  while (stack.length > 0) {
    const name = stack.pop();
    if (seen.has(name) || boot.has(name) || !chunks.has(name)) continue;
    seen.add(name);
    for (const dep of staticImports(chunks.get(name))) stack.push(dep);
  }
  return [...seen].sort();
}

function main() {
  const built = readChunks(dist);
  const boot = bootGraph(built);
  const entryGz = gz(built.chunks.get(built.entry));
  const lines = [`dist: ${dist}`, `진입(메인) 청크: ${built.entry}  gzip ${entryGz} B (${kb(entryGz)})`, `부트 때 실리는 청크 ${boot.size}개: ${[...boot].join(", ")}`];

  // ---- 1. 구조 ---------------------------------------------------------------------------------
  for (const marker of MARKERS) {
    const leaked = [...boot].filter((name) => built.chunks.get(name).includes(marker));
    if (leaked.length > 0) {
      fail(
        `표식 "${marker}"이 부트 그래프(${leaked.join(", ")})에 있다. 카탈로그·파생 엔진·갤러리는 지연 청크여야 한다: ` +
          `누군가 메인에서 정적으로 가져왔다(applyDerived.ts의 동적 import()·ThemeStyleRow의 React.lazy를 확인한다).`
      );
    }
    const lazyHolders = [...built.chunks.keys()].filter((name) => !boot.has(name) && built.chunks.get(name).includes(marker));
    if (lazyHolders.length === 0) {
      fail(
        `표식 "${marker}"이 어느 지연 청크에도 없다. 코드가 바뀌어 표식이 사라졌다면 이 게이트의 MARKERS를 고친다: ` +
          `표식을 못 찾는 게이트는 아무것도 지키지 못한다.`
      );
    }
    lines.push(`표식 "${marker}": 부트 그래프에 없음, 지연 청크 ${lazyHolders.join(", ")}`);
  }

  // ---- 2. 크기: 테마 지연 청크 ---------------------------------------------------------------------
  const themeChunks = themeLazyChunks(built, boot);
  const lazyGz = themeChunks.map((name) => [name, gz(built.chunks.get(name))]);
  const lazyTotal = lazyGz.reduce((sum, [, size]) => sum + size, 0);
  for (const [name, size] of lazyGz) lines.push(`  지연 ${name}  gzip ${size} B`);
  const applierEntry = themeChunks.find((name) => /^derivedApplier[-.]/.test(name));
  if (applierEntry) {
    const applierClosure = lazyClosure(built, boot, applierEntry);
    const applierGz = applierClosure.reduce((sum, name) => sum + gz(built.chunks.get(name)), 0);
    lines.push(
      `파생 테마 부트 비동기 클로저(${applierClosure.join(", ")}): ${applierGz} B (${kb(applierGz)})`
    );
  }
  lines.push(`테마 지연 청크 gzip 합: ${lazyTotal} B (${kb(lazyTotal)}), 예산 ${LAZY_BUDGET} B (${kb(LAZY_BUDGET)})`);
  if (lazyTotal > LAZY_BUDGET) {
    fail(`테마 지연 청크 gzip 합 ${lazyTotal} B가 예산 ${LAZY_BUDGET} B를 넘는다(${themeChunks.map((name) => basename(name)).join(", ")})`);
  }

  // ---- 3. 메인 증가(기준 번들이 있을 때) ------------------------------------------------------------
  if (baseDist) {
    const base = readChunks(baseDist);
    const baseBoot = bootGraph(base);
    const baseGz = gz(base.chunks.get(base.entry));
    const baseThemeLazy = themeLazyChunks(base, baseBoot);
    if (baseThemeLazy.length > 0) {
      fail(`기준 번들(${baseDist})에 이미 테마 지연 청크(${baseThemeLazy.join(", ")})가 있다. AP-1b 전의 번들이어야 한다.`);
    }
    const delta = entryGz - baseGz;
    lines.push(`기준 메인 청크 ${base.entry}  gzip ${baseGz} B`, `메인 청크 gzip 증가: ${delta} B (${kb(delta)}), 예산 ${MAIN_BUDGET} B (${kb(MAIN_BUDGET)})`);
    if (delta > MAIN_BUDGET) {
      fail(`메인 청크 gzip 증가 ${delta} B가 예산 ${MAIN_BUDGET} B를 넘는다. 메인에 들어온 테마 코드를 지연 청크로 옮긴다.`);
    }
  } else {
    lines.push("메인 증가: BASE_DIST가 없어 단정하지 않았다(절대 크기만 적었다).");
  }

  console.log(["GATE PASS: 테마 번들 예산", ...lines.map((line) => `  ${line}`)].join("\n"));
}

try {
  main();
} catch (error) {
  const message = String(error.message ?? error);
  console.error(message.startsWith("GATE FAIL:") ? message : `GATE FAIL: ${message}`);
  process.exit(1);
}
