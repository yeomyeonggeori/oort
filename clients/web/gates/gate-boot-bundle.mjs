#!/usr/bin/env node
// =============================================================================
// GATE — 첫 묶음 예산 (#8029).
//
// v0.1.47 에서 4.2 MB 이던 첫 묶음이 한 달 만에 6.5 MB(gzip 1.74 MB)가 됐다. 화면을 더할 때마다 정적 가져오기 한 줄이
// 그 화면 전체를 로그인 화면에 실었고, 영어 사전은 한국어를 쓰는 사람에게도 함께 갔다. 어느 단위 시험도 틀리지 않은
// 채였다. 이 게이트가 배포되는 `dist`에서 두 길을 잰다.
//
//   첫 묶음      진입 청크와 그것이 **정적으로** 가져오는 청크 전부. 로그인 화면이 기다리는 것.
//   채널까지     첫 묶음 + 셸 · 채널 청크와 그것들이 정적으로 가져오는 청크 전부. 로그인한 사람이 기다리는 것.
//                (언어 사전 하나는 따로 받는다. 크기를 적기만 한다: 문구가 느는 것은 이 게이트가 막을 일이 아니다.)
//
//   1. 크기. gzip 합이 예산 안이다. 넘으면 새 화면 · 창을 `app/screens.tsx`나 `lazyScreen` · `lazyDialog`로 옮긴다.
//      정말 첫 화면에 필요한 것이라면 예산을 올리되, 실측과 까닭을 여기 적는다. `CEILING`은 이슈 #8029 가 정한 상한이라
//      예산을 그 위로 올릴 수 없다.
//   2. 구조. 표식 문자열이 있어야 할 묶음에 있다. 크기만 재면 큰 화면 하나가 들어오고 다른 것이 빠진 날을 놓친다.
//      표식을 어디서도 못 찾으면 실패한다: 이름이 바뀌었는데 게이트가 헛도는 것을 막는다.
//   3. 글꼴 (#8091). 앱이 담은 글꼴은 터미널의 셋(3.5 MB)이고 터미널을 처음 열 때만 받는다: 서비스 워커가 미리 받는 것(첫 묶음과 채널까지의 JS ·
//      CSS 전부)에 글꼴도, 글꼴을 부르는 CSS도 없다. `data:`로 CSS에 넣은 글꼴도 없다: 배포본의 CSP가 막는다. 라이선스 글이 함께 나간다.
//
// 사용(빌드 뒤): npm run gate:boot-bundle
// 압축은 Vite가 보고하는 크기와 같은 방식(Node `gzip` 기본)이고, KB 는 1000 바이트다.
// =============================================================================

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(process.env.DIST || join(webRoot, "dist"));

/** 이슈 #8029 의 상한(gzip). 가르기 전에는 한 덩어리 1,740 KB 였다. */
const CEILING = 1_200_000;
// 로그인 예산은 2026-12-28 실측 399.1 KB에 여유 3%를 둔 값을 유지한다.
const BOOT_BUDGET = 411_000;
// 2027-01-01 창 · 카드 · 사진 정리를 따로 받아 채널까지 1,056.3 KB → 984,246바이트. 실측에 3%를 더해 반올림했다.
const CHANNEL_BUDGET = 1_013_773;

/** 셸 · 채널 청크를 찾는 표식: 사이드바 목록 열의 id 와 타임라인 상자의 안쪽 여백. 타임라인의 시험 이름은 터미널 도크도 찾으므로 쓰지 않는다. */
const SHELL_MARKERS = ["sidebar-channel-pane", "timeline-inset"];

/** 채널까지 가는 길에 없어야 하는 것. 각 모듈에만 있는 문자열 리터럴이라 압축해도 남는다. */
const LAZY_MARKERS = [
  // 사전(어느 언어든)과 인자 명세 표에만 있는 열쇠. 갤러리 문구라 제품 코드는 부르지 않는다.
  ["사전 · 인자 명세", "common.galleryTabs.narrow580"],
  ["영어 사전", "Some screens are still in Korean."],
  ["설정", "settings-drag-region"],
  ["AI 화면", "ai-hub-title-row"],
  ["기억", "memory-browser-list-pane"],
  ["온보딩", "onboarding-flow"],
  ["로컬 터미널 도크", "local-terminal-start-label"],
  ["작업 세션 판", "work-panel-wide"],
  ["팀 보관함(이모티콘)", "team-expressions"],
  ["프로젝트 화면", "projects-route"],
  ["에이전트 연결 창", "hosted-agent-wizard"],
  ["멤버 추가 창", "add-channel-member-dialog"],
  ["에이전트 초대 창", "agent-invite-dialog"],
  // 0.3초를 넘겨 기다릴 때 받는다(#8097). 재생기가 실리면 그림의 주소도 함께 실린다.
  ["코메토의 그림 재생기", "data-cometto-sprite"],
  ["비서들의 그림 재생기(#8092)", "data-assistant-sheet"],
  ["QR 그리기", "data-qr-modules"],
  ["초대 카드 미리보기", "invite-card-preview"],
  ["앱 받기 창", "get-app-window"],
  // 채널 안에서 처음 누를 때 받는 판과 창(`app/pressedParts.ts`).
  ["스레드 판", "thread-landing-missing"],
  ["에이전트 작업 판", "agent-work-panel-ledger-error"],
  ["채널 터미널 도크", "terminal-dock-console"],
  ["사진 정리", "jpeg-app1-other"],
  ["사진 크게 보기", "image-lightbox-stage"],
  ["이모티콘 고르개", "picker-react"],
  ["예약 시각 창", "schedule-dialog-preview"],
  ["다시 알림 창", "remind-dialog-preview"],
  ["상태 메시지 창", "set-status-dialog"],
  ["방해 금지 창", "pause-until-dialog"],
  ["나가기 창", "workspace-leave-dialog"],
  ["내보내기 창", "agent-invite-evict-confirm"],
  ["결정 무대", "decision-stage-scrim"],
  ["에이전트 모델 창", "agent-profile-form"],
  ["워크스페이스 더하기 창", "add-workspace-join-form"],
  ["채널 멤버 창", "channel-member-now"],
  ["제안 카드", "appearance-suggest-proposed"],
  ["AI 연결 카드", "ai-connect-card-only-me"],
  ["업데이트 단추", "update-card-progress"],
  // 대화에 해당 내용이 있거나 창을 열 때만 필요한 부품 (#8029).
  ["고정 목록", "pin-list-excerpt"],
  ["채널 둘러보기 창", "channel-browse-dialog"],
  ["채널 만들기 창", "create-channel-dialog"],
  ["새 대화 창", "new-dm-dialog"],
  ["채널 이름 변경 창", "rename-channel-dialog"],
  ["채널 기억 창", "channel-memory-dialog"],
  ["채널 미리 보기", "channel-preview-locked"],
  ["에이전트 카드", "agent-payload-withheld"],
  ["작업 결과 비교", "artifact-diff-raw"],
  ["첨부 목록", "attachment-image-reserve"],
  ["링크 미리 보기", "unfurl-globe"],
  ["기억 참고 내역", "memory-receipt-digest"],
  ["기억 제안", "memory-proposal-kind"],
  ["놓친 대화 요약", "missed-summary-older"],
  ["시작 카드", "start-card-ai-action"],
  ["설정 선택 목록", "data-listbox-group-header"],
  ["사진 정리", "orientation-bake-failed"],
];

/** 로그인 화면의 길(첫 묶음)에 없어야 하는 것. 셸과 함께 오므로 채널까지에는 있다. */
const SIGNED_IN_MARKERS = [
  ["공간을 옮기는 화면", "workspace-switching-list-skeleton"],
  ["쓸 수 없는 화면의 안내", "surface-unavailable-route"],
];

/** 처음 누를 때 받지만 끊긴 뒤에도 열려야 하는 것: 서비스 워커가 셸과 함께 미리 받는다(vite.config.ts `momoServiceWorker`). */
const OFFLINE_MARKERS = [
  ["스레드 판", "thread-landing-missing"],
  ["이모티콘 고르개", "picker-react"],
  ["에이전트 카드", "agent-payload-withheld"],
  ["첨부 목록", "attachment-image-reserve"],
  ["사진 정리", "orientation-bake-failed"],
];

/** 앱이 담은 글꼴과, 글꼴을 나눠 줄 때 함께 주어야 하는 글. */
const FONTS = ["D2Coding-Regular", "D2Coding-Bold", "TermBox"];
const FONT_LICENSE = ["D2Coding-OFL.txt", "SIL OPEN FONT LICENSE Version 1.1"];

function fail(message) {
  throw new Error(message);
}

const kb = (bytes) => `${(bytes / 1000).toFixed(1)} KB`;

function readChunks() {
  const assets = join(dist, "assets");
  if (!existsSync(join(dist, "index.html")) || !existsSync(assets)) fail(`${dist}에 빌드 산출물이 없다. 먼저 npm run build.`);
  const entry = readFileSync(join(dist, "index.html"), "utf8").match(/<script[^>]*type="module"[^>]*src="\/assets\/([^"]+\.js)"/)?.[1];
  if (!entry) fail(`${dist}/index.html에서 진입 청크(<script type="module">)를 찾지 못했다`);
  const chunks = new Map();
  for (const name of readdirSync(assets)) {
    if (name.endsWith(".js")) chunks.set(name, readFileSync(join(assets, name), "utf8"));
  }
  if (!chunks.has(entry)) fail(`진입 청크 ${entry}이 assets에 없다`);
  return { entry, chunks };
}

/** 정적 가져오기만 따라간다: `import{a}from"./x.js"` · `import"./x.js"`. 동적 `import("./x.js")`는 걸리지 않는다. */
function closure(chunks, roots) {
  const seen = new Set();
  const stack = [...roots];
  while (stack.length > 0) {
    const name = stack.pop();
    if (seen.has(name) || !chunks.has(name)) continue;
    seen.add(name);
    for (const [, dep] of chunks.get(name).matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)) stack.push(dep);
  }
  return seen;
}

function precachedAssets() {
  const precached = readFileSync(join(dist, "sw.js"), "utf8").match(/SHELL_ASSETS = (\[[^\]]*\])/)?.[1];
  if (!precached) fail("sw.js에서 미리 받는 목록(SHELL_ASSETS)을 찾지 못했다");
  return JSON.parse(precached);
}

function checkFonts() {
  const assets = join(dist, "assets");
  const names = readdirSync(assets);
  const fonts = names.filter((name) => /\.(woff2?|ttf|otf)$/.test(name));
  if (fonts.length !== FONTS.length || !FONTS.every((font) => fonts.some((name) => name.startsWith(`${font}-`)))) {
    fail(`담은 글꼴이 터미널의 셋(${FONTS.join(", ")})이 아니다: ${fonts.join(", ") || "하나도 없다"}. 작은 글꼴이 \`data:\`로 들어갔으면 vite.config.ts의 assetsInlineLimit을 본다.`);
  }
  const inlined = names.filter((name) => /\.(css|js)$/.test(name) && /data:(font|application)\/[\w.+-]*(woff|ttf|otf|font)/.test(readFileSync(join(assets, name), "utf8")));
  if (inlined.length > 0) fail(`글꼴을 \`data:\`로 넣은 파일이 있다(${inlined.join(", ")}). 배포본의 CSP가 막는다: 글꼴은 파일로 낸다.`);
  const [license, title] = FONT_LICENSE;
  if (!names.includes(license) || !readFileSync(join(assets, license), "utf8").includes(title)) {
    fail(`글꼴의 라이선스 글(assets/${license})이 빌드에 없다. 글꼴과 함께 나가야 한다(OFL).`);
  }
  const early = precachedAssets().filter((path) => path.endsWith(".woff2") || (/\.(css|js)$/.test(path) && readFileSync(join(dist, path), "utf8").includes(".woff2")));
  if (early.length > 0) fail(`터미널을 열기 전에 글꼴을 받게 된다(${early.join(", ")}). 글꼴을 부르는 CSS는 터미널 묶음에만 둔다.`);
  return `글꼴: 터미널을 열 때 받음 (${fonts.length}개 파일, 라이선스 글 함께)`;
}

function main() {
  const { entry, chunks } = readChunks();
  const holders = (marker) => [...chunks.keys()].filter((name) => chunks.get(name).includes(marker));
  const lines = [`dist: ${dist}`];

  // ---- 1. 구조 ---------------------------------------------------------------------------------
  const boot = closure(chunks, [entry]);
  const shellRoots = new Set();
  for (const marker of SHELL_MARKERS) {
    const found = holders(marker);
    if (found.length === 0) fail(`셸 표식 "${marker}"이 어느 청크에도 없다. 이름이 바뀌었으면 SHELL_MARKERS를 고친다.`);
    if (found.some((name) => boot.has(name))) {
      fail(`셸 표식 "${marker}"이 첫 묶음에 있다. 로그인 화면이 셸 전체를 기다린다: 셸 · 채널은 app/screens.tsx로만 가져온다.`);
    }
    for (const name of found) shellRoots.add(name);
  }
  const channel = closure(chunks, [entry, ...shellRoots]);
  for (const [what, marker] of LAZY_MARKERS) {
    const found = holders(marker);
    if (found.length === 0) fail(`${what} 표식 "${marker}"이 어느 청크에도 없다. 이름이 바뀌었으면 LAZY_MARKERS를 고친다.`);
    const leaked = found.filter((name) => channel.has(name));
    if (leaked.length > 0) {
      fail(
        `${what} 표식 "${marker}"이 ${boot.has(leaked[0]) ? "첫 묶음" : "채널까지 가는 길"}(${leaked.join(", ")})에 있다. ` +
          `누군가 정적으로 가져왔다: 화면은 app/screens.tsx, 창 · 판은 lazyDialog · lazyScreen, 문구는 useFormatMessage로 읽는다.`
      );
    }
    lines.push(`${what}: 따로 받음 (${found.length}개 청크)`);
  }
  for (const [what, marker] of SIGNED_IN_MARKERS) {
    const found = holders(marker);
    if (found.length === 0) fail(`${what} 표식 "${marker}"이 어느 청크에도 없다. 이름이 바뀌었으면 SIGNED_IN_MARKERS를 고친다.`);
    const leaked = found.filter((name) => boot.has(name));
    if (leaked.length > 0) {
      fail(`${what} 표식 "${marker}"이 로그인 화면이 기다리는 첫 묶음(${leaked.join(", ")})에 있다. 로그인한 뒤에만 쓰는 것은 셸과 함께 받는다.`);
    }
    lines.push(`${what}: 로그인한 뒤에 받음`);
  }

  const precached = new Set(precachedAssets());
  for (const [what, marker] of OFFLINE_MARKERS) {
    const missing = holders(marker).filter((name) => !precached.has(`/assets/${name}`));
    if (missing.length > 0) fail(`${what}(${missing.join(", ")})을 서비스 워커가 미리 받지 않는다. 처음 연 뒤 망이 끊기면 열리지 않는다: app/pressedParts.ts의 목록에 있어야 한다.`);
  }

  // ---- 2. 크기 ---------------------------------------------------------------------------------
  for (const [what, graph, budget] of [["첫 묶음(로그인)", boot, BOOT_BUDGET], ["채널까지", channel, CHANNEL_BUDGET]]) {
    if (budget > CEILING) fail(`${what} 예산 ${kb(budget)}이 상한 ${kb(CEILING)}(#8029)보다 크다`);
    const sizes = [...graph].map((name) => [name, gzipSync(chunks.get(name)).length]).sort((a, b) => b[1] - a[1]);
    const total = sizes.reduce((sum, [, size]) => sum + size, 0);
    const detail = sizes.map(([name, size]) => `${name} ${kb(size)}`).join(", ");
    if (total > budget) fail(`${what} gzip ${kb(total)}이 예산 ${kb(budget)}을 넘는다 (${detail})`);
    lines.push(`${what}: gzip ${kb(total)} / 예산 ${kb(budget)}, 청크 ${sizes.length}개 (${detail})`);
  }
  lines.push(checkFonts());
  for (const name of holders(LAZY_MARKERS[0][1]).sort()) lines.push(`  사전 ${name}  gzip ${kb(gzipSync(chunks.get(name)).length)}`);

  console.log(["GATE PASS: 첫 묶음 예산", ...lines.map((line) => `  ${line}`)].join("\n"));
}

try {
  main();
} catch (error) {
  console.error(`GATE FAIL: ${error.message ?? error}`);
  process.exit(1);
}
