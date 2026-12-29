import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser } from "@/testing/browserRig";
import { normalizeChannelName } from "@momo/core/features/channels/model";

// =============================================================================
// 채널 만들기 창의 이름 칸은 줄이 서고 걷혀도 창이 움직이지 않는다 (#5833, ADR-0225 D13)
//
// 진짜 `CreateChannelDialog`(진짜 토큰·진짜 사전)를 실제 엔진(설치된 Chromium·WebKit 전부)에 열고, 서버 응답은 경로 가로채기로 흉내 낸다.
// 한 장면 안에서 「한글 조합 → 확정 → 지움 → 영문 대문자·빈칸 → 거절 넷 → 아주 긴 이름 → 서버 409 → 400」을 지나며 **프레임마다**(requestAnimationFrame)
// 창 위치·창 높이·단추 줄 y·공개 범위 y·주제 y·이름 아래 줄 높이를 적고, 모든 프레임의 값이 같음(0px 차이)을 본다. 그 사이 칸 값은 치는 대로여야 하고,
// 값이 같다는 것이 「줄이 아예 안 섰다」는 뜻이 아니도록 장면마다 보인 문장도 같이 적어 기대한 문장이 모두 섰는지 본다.
// 부하에 흔들리지 않게: 시간(ms)이나 한 프레임 표본에 기대지 않는다. 상태가 선 것을 `waitForFunction`으로 기다린 뒤 「그 뒤 세 프레임」을 더 받아 적고, 좌표는 누르는 동안 모양이 바뀌는 단추가 아니라 단추 줄(그릇)에서 잰다.
// 사보타주(각각 이 시험이 붉어진다): 조합 종류가 아닌 input·blur·compositionend에서 녹이기 빼기 · 한글도 얼리기 · 조합 글자를 칸 값에서 찾아 빼는 짐작 되살리기 · 미리보기 문장 통째 말줄임으로 되돌리기 · 칸 값을 onChange에서 접기 · 자리 예약 층 빼기 · 보낼 때 접기 빼기 · 조합 가드 빼기 · 한글 갈래 빼기 · 예약 층의 `aria-hidden`/`invisible` 빼기.
// =============================================================================

type Rig = { engine: EngineName; browser: Browser; origin: string; contexts: Map<string, BrowserContext> };
const rigs: Rig[] = [];
let server: ViteDevServer | null = null;
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-create-channel-name-vite-"));
  server = await createServer({
    cacheDir,
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    plugins: [{ name: "create-channel-name-fixture", configureServer(vite) {
      // 읽기 전용 시험 동안 모듈·자산을 브라우저 캐시에 유지해 반복 열기 비용을 없앤다.
      vite.middlewares.use((req, res, next) => {
        if (req.url && !req.url.startsWith("/__create-channel")) {
          const origSetHeader = res.setHeader.bind(res);
          res.setHeader = ((name: string, value: number | string | readonly string[]) =>
            origSetHeader(name, name.toLowerCase() === "cache-control" ? "public, max-age=3600, immutable" : value)) as typeof res.setHeader;
        }
        next();
      });
      vite.middlewares.use("/__create-channel", async (_req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml("/__create-channel", `<!doctype html><html lang="ko"><head><style>html,body{margin:0;height:100%}</style></head><body class="bg-surface text-ink"><div id="root"></div><script type="module">import {mountCreateChannelHarness} from '/measure/createChannel.harness.tsx';mountCreateChannelHarness();</script></body></html>`));
      });
    } }],
  });
  await server.listen();
  console.info(`create channel name: real engines = ${ENGINES.join(", ")}`);
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("브라우저 시험 포트가 없어요");
  for (const engine of ENGINES) {
    rigs.push({ engine, browser: await acquireBrowser(engine), origin: `http://127.0.0.1:${address.port}`, contexts: new Map() });
  }
}, 300_000);

afterAll(async () => {
  for (const rig of rigs) {
    for (const context of rig.contexts.values()) await context.close();
    rig.contexts.clear();
    await rig.browser.close();
  }
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
}, 120_000); // 부하에서 브라우저를 닫는 데 기본 10초가 모자라 「Hook timed out」로 빨개진 적이 있다(5번 중 2번).

type Frame = { dlgTop: number; dlgH: number; btnY: number; kindY: number; topicY: number; slotH: number; text: string; busy: boolean };
type Opened = { page: Page; errors: string[]; posted: { name: string }[]; setMode: (mode: "409" | "400") => void; close: () => Promise<void> };

const INPUT = '[data-testid="create-channel-name"]';
const SLOT = '[data-testid="create-channel-name-status"]';

async function open(rig: Rig, vp: { width: number; height: number; rootFontPx: number }, lang: "ko-KR" | "en-US", clipboard = false): Promise<Opened> {
  const key = `${lang}:${clipboard ? "clip" : "plain"}`;
  let context = rig.contexts.get(key);
  if (!context) {
    context = await rig.browser.newContext({ viewport: { width: vp.width, height: vp.height }, locale: lang, reducedMotion: "reduce", ...(clipboard ? { permissions: ["clipboard-read", "clipboard-write"] } : {}) });
    rig.contexts.set(key, context);
  }
  const page = await context.newPage();
  await page.setViewportSize({ width: vp.width, height: vp.height });
  page.setDefaultTimeout(60_000);
  const errors: string[] = [];
  const posted: { name: string }[] = [];
  let mode: "409" | "400" = "409";
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/v1/**", async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      posted.push(request.postDataJSON() as { name: string });
      // 즉시 응답하면 두 그림 사이에 진행 표시가 사라져 단추 줄이 바뀌는 순간을 놓친다 (#7571).
      await page.locator('[data-testid="create-channel-submit"][aria-busy="true"]').waitFor();
      await frames(page, 3);
      return route.fulfill({ status: mode === "409" ? 409 : 400, json: { error: { code: mode === "409" ? "conflict" : "invalid", message: "channel name must use letters" } } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(`${rig.origin}/__create-channel?lang=${lang}`);
  await page.locator('[data-testid="create-channel-dialog"]').waitFor();
  // 열림 움직임(확대)은 잰 값에 섞이지 않게 멈추고, 큰 글자는 뿌리 글자 크기로 만든다(200% = 32px).
  await page.addStyleTag({ content: `html{font-size:${vp.rootFontPx}px} *,*::before,*::after{animation:none!important;transition:none!important}` });
  await frames(page, 3);
  return { page, errors, posted, setMode: (next) => { mode = next; }, close: () => page.close() };
}

/** 지금부터 n프레임이 그려질 때까지 기다린다(시간이 아니라 프레임 수). */
async function frames(page: Page, count: number) {
  await page.evaluate((n) => new Promise<void>((resolve) => { let left = n; const tick = () => { left -= 1; if (left <= 0) resolve(); else requestAnimationFrame(tick); }; requestAnimationFrame(tick); }), count);
}

/** 이름 아래 줄에 보이는 문장이 `part`를 담을 때까지 기다린 뒤, 그 상태로 세 프레임을 더 받는다. */
async function waitSaid(page: Page, part: string) {
  await page.waitForFunction(([selector, wanted]) => (document.querySelector(selector!)!.children[1] as HTMLElement).innerText.replace(/\s+/g, " ").includes(wanted!), [SLOT, part] as const);
  await frames(page, 3);
}

/** 프레임마다 창 상자를 적기 시작한다. 읽을 때는 모아 둔 프레임을 가져온다. */
async function startRecording(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __frames: unknown[]; __stop: boolean };
    w.__frames = [];
    w.__stop = false;
    const y = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().top ?? -1;
    const loop = () => {
      const dialog = document.querySelector('[data-testid="create-channel-dialog"]')!.getBoundingClientRect();
      const slot = document.querySelector('[data-testid="create-channel-name-status"]')!;
      w.__frames.push({
        dlgTop: dialog.top,
        dlgH: dialog.height,
        // 단추 줄(그릇)의 위: 눌린 단추는 모양이 0.28px 줄어 값이 흔들리지만 그릇은 안 그렇다.
        btnY: document.querySelector('[data-testid="create-channel-cancel"]')!.parentElement!.getBoundingClientRect().top,
        busy: document.querySelector('[data-testid="create-channel-submit"]')!.getAttribute("aria-busy") === "true",
        kindY: y('[data-testid="create-channel-kind"]'),
        topicY: y('[data-testid="create-channel-topic"]'),
        slotH: slot.getBoundingClientRect().height,
        text: (slot.children[1] as HTMLElement).innerText,
      });
      if (!w.__stop) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
}
async function stopRecording(page: Page): Promise<Frame[]> {
  await frames(page, 2);
  return page.evaluate(() => {
    const w = window as unknown as { __frames: Frame[]; __stop: boolean };
    w.__stop = true;
    return w.__frames;
  });
}

const GEOMETRY: (keyof Frame)[] = ["dlgTop", "dlgH", "btnY", "kindY", "topicY", "slotH"];
function spread(frameList: Frame[]): Record<string, number> {
  return Object.fromEntries(GEOMETRY.map((key) => {
    const values = frameList.map((frame) => frame[key] as number);
    return [key, Math.round((Math.max(...values) - Math.min(...values)) * 100) / 100];
  }));
}

/**
 * 미리보기 이름이 예약된 줄 수 안에 들어가는가를 글꼴에 기대지 않고 잰다 (#7022). 이름 칸을 그 자리의 폭 그대로 복제해 말줄임 클래스만 걷고
 * 보이지 않게 붙여 「줄이지 않았다면 몇 줄인가」(`natural`)를 재고, 예약 층(서지 않은 문장들이 겹친 칸)의 높이로 예약된 줄 수(`reserved`)를 잰다.
 * 맥의 시스템 글꼴과 한글이 1em인 글꼴(리눅스 CI 러너의 대체 글꼴)은 같은 이름의 줄 수가 달라, 「이 이름은 들어간다 / 못 들어간다」를 시험이 미리 정해 두면
 * 한쪽 글꼴에서만 맞는 전제가 된다. 제품의 약속은 「들어가면 자르지 않고, 못 들어가면 이름만 예약된 줄에서 …로 줄인다」이다.
 */
async function nameLines(page: Page): Promise<{ natural: number; reserved: number }> {
  return page.evaluate(() => {
    const name = document.querySelector<HTMLElement>('[data-testid="create-channel-name-preview-name"]')!;
    const slot = document.querySelector<HTMLElement>('[data-testid="create-channel-name-status"]')!;
    const lineHeight = Number.parseFloat(getComputedStyle(name).lineHeight);
    const clone = name.cloneNode(true) as HTMLElement;
    for (const cls of [...clone.classList]) if (cls.startsWith("line-clamp-")) clone.classList.remove(cls);
    Object.assign(clone.style, { position: "absolute", visibility: "hidden", left: "0", top: "0", width: `${name.getBoundingClientRect().width}px` });
    name.parentElement!.append(clone);
    const natural = Math.round(clone.getBoundingClientRect().height / lineHeight);
    clone.remove();
    const reserved = Math.round((slot.children[0] as HTMLElement).getBoundingClientRect().height / lineHeight);
    return { natural, reserved };
  });
}

/** 칸 값이 `value`가 되고 아래 줄이 그 값에 맞는 문장을 말할 때까지 기다린다. */
async function expectField(page: Page, value: string, said: string | null, what: string) {
  await page.waitForFunction(([selector, wanted]) => (document.querySelector(selector!) as HTMLInputElement).value === wanted, [INPUT, value] as const);
  if (said !== null) await waitSaid(page, said);
  expect(await page.locator(INPUT).inputValue(), `${what}: 칸 값은 입력기가 넣은 그대로`).toBe(value);
}

/** 입력기가 조합 글자를 칸에 넣는 순서(compositionstart → input(isComposing) → compositionupdate(data) …)를 그대로 낸다. 실제 입력기는 Chromium CDP 시험이 따로 쓴다. */
async function composeStep(page: Page, value: string, composing: string, first: boolean) {
  await page.locator(INPUT).focus();
  if (first) await page.evaluate((selector) => document.querySelector(selector)!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })), INPUT);
  await page.evaluate(([selector, text, data]) => {
    const input = document.querySelector<HTMLInputElement>(selector!)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data }));
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", isComposing: true, data }));
  }, [INPUT, value, composing] as const);
}
async function composeEnd(page: Page, commit: string) {
  await page.evaluate(([selector, value]) => document.querySelector(selector!)!.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: value })), [INPUT, commit] as const);
}

async function fillThenWait(page: Page, value: string) {
  await page.locator(INPUT).fill(value);
  await page.waitForFunction(([selector, wanted]) => (document.querySelector(selector!) as HTMLInputElement).value === wanted, [INPUT, value] as const);
  await frames(page, 3);
  expect(await page.locator(INPUT).inputValue(), "칸 값은 친 그대로").toBe(value);
}

/** `디자인 리뷰`를 2벌식으로 치는 걸음: [칸 값, 조합 중인 글자(조합이 아닐 때 null)]. 마지막 음절 `뷰`는 확정되지 않은 채 멈춘다. */
const HANGUL_STEPS: [string, string | null][] = [
  ["ㄷ", "ㄷ"], ["디", "디"], ["딪", "딪"], ["디자", "자"], ["디잔", "잔"], ["디자니", "니"], ["디자인", "인"],
  ["디자인 ", null], ["디자인 ㄹ", "ㄹ"], ["디자인 리", "리"], ["디자인 립", "립"], ["디자인 리ㅂ", "ㅂ"], ["디자인 리뷰", "뷰"],
];
const lineFor = (value: string, lang: "ko-KR" | "en-US"): string | null => {
  const folded = normalizeChannelName(value);
  return folded !== value ? `${lang === "ko-KR" ? "" : "Will be created as "}#${folded}` : null;
};

const VIEWPORTS = [
  { name: "넓은 창 1280×800", width: 1280, height: 800, rootFontPx: 16, langs: ["ko-KR"] as const },
  { name: "폭 390", width: 390, height: 844, rootFontPx: 16, langs: ["ko-KR", "en-US"] as const },
  { name: "데스크탑 최소 창 720×480", width: 720, height: 480, rootFontPx: 16, langs: ["ko-KR"] as const },
  { name: "큰 글자 200%(뿌리 32px)", width: 1280, height: 800, rootFontPx: 32, langs: ["ko-KR", "en-US"] as const },
  { name: "폭 390 · 큰 글자 200%", width: 390, height: 844, rootFontPx: 32, langs: ["ko-KR"] as const },
];
const LONG_FOLDED = "디자인 ".repeat(20).trim(); // 79자, 저장될 이름은 -로 이어져 칸보다 길다.

describe("채널 만들기 창의 이름 아래 줄은 서고 걷혀도 창이 움직이지 않는다 (#5833)", () => {
  for (const vp of VIEWPORTS) {
    for (const lang of vp.langs) {
      it.skipIf(ENGINES.length === 0)(`${vp.name} · ${lang}: 한글 조합·미리보기·거절 넷·긴 이름·서버 409/400을 지나는 모든 프레임에서 창 위치·높이·단추 줄 y·아래 칸 y가 같다`, async () => {
        for (const rig of rigs) {
          const at = `[${rig.engine} ${vp.name} ${lang}]`;
          const { page, errors, posted, setMode, close } = await open(rig, vp, lang);
          const ko = lang === "ko-KR";
          try {
            await startRecording(page);
            let composing = false;
            for (const [value, text] of HANGUL_STEPS) {
              if (text === null) { await composeEnd(page, ""); composing = false; await page.locator(INPUT).fill(value); } else { await composeStep(page, value, text, !composing); composing = true; }
              // 걸음마다 아래 줄 = 그때 칸 값을 접은 이름(한 음절 뒤처지지 않는다). 접어도 같으면 안내 글.
              const line = lineFor(value, lang);
              await expectField(page, value, line ?? (ko ? "글자, 숫자, 하이픈(-)" : "Letters, numbers, hyphens"), `${at} 「${value}」`);
            }
            // 다 치고 멈춘 화면(마지막 음절 조합 중): 저장될 이름은 `#디자인-리뷰`.
            await waitSaid(page, `${ko ? "" : "Will be created as "}#디자인-리뷰`);
            await composeEnd(page, "뷰");
            await fillThenWait(page, "");
            await fillThenWait(page, "Design Review");
            await waitSaid(page, `${ko ? "" : "Will be created as "}#design-review`);
            await fillThenWait(page, "a.b");
            await waitSaid(page, ko ? "글자, 숫자, 하이픈(-), 밑줄(_)만 쓸 수 있어요." : "Use only letters, numbers, hyphens (-) and underscores (_).");
            await fillThenWait(page, "ab\u200bcd");
            await waitSaid(page, ko ? "보이지 않는 글자가 들어 있어요." : "The name contains invisible characters.");
            await fillThenWait(page, "-ab");
            await waitSaid(page, ko ? "처음과 끝은 글자나 숫자여야 해요." : "The name must start and end with a letter or number.");
            await fillThenWait(page, "a".repeat(81));
            await waitSaid(page, ko ? "채널 이름은 80자까지 쓸 수 있어요." : "Channel names can be up to 80 characters.");
            await fillThenWait(page, "Q".repeat(80));
            await waitSaid(page, "#qqqqqqqq");
            await fillThenWait(page, LONG_FOLDED);
            await waitSaid(page, "#디자인-디자인");
            await fillThenWait(page, "Ops Room");
            await page.locator('[data-testid="create-channel-submit"]').click();
            await page.locator('[data-testid="create-channel-name-error"]').waitFor();
            await waitSaid(page, ko ? "같은 이름의 채널이 이미 있어요." : "A channel with this name already exists.");
            setMode("400");
            await fillThenWait(page, "Ops Room 2");
            await page.locator('[data-testid="create-channel-submit"]').click();
            await waitSaid(page, ko ? "서버가 이 이름을 받지 않았어요." : "The server did not accept this name.");
            const frameList = await stopRecording(page);

            expect(frameList.length, `${at} 프레임이 쌓였다`).toBeGreaterThan(30);
            const changed = frameList.findIndex((frame, i) => i > 0 && GEOMETRY.some((key) => frame[key] !== frameList[i - 1][key]));
            const detail = changed < 0 ? "" : ` · ${changed}→${changed + 1}번째 프레임 ${JSON.stringify(frameList.slice(changed - 1, changed + 1))}`;
            expect(spread(frameList), `${at} 모든 프레임의 값 차이(px)${detail}`).toEqual({ dlgTop: 0, dlgH: 0, btnY: 0, kindY: 0, topicY: 0, slotH: 0 });
            expect(frameList.filter((frame, i) => frame.busy && !frameList[i - 1]?.busy), `${at} 409와 400 모두 진행 중인 프레임을 기록했다`).toHaveLength(2);
            // 보낼 때 접은 이름이 나간다(칸에는 친 그대로였다).
            expect(posted.map((body) => body.name), `${at} 보낸 이름`).toEqual(["ops-room", "ops-room-2"]);
            const overflow = await page.evaluate(() => ({ page: document.documentElement.scrollWidth - innerWidth, form: (() => { const form = document.getElementById("create-channel-form")!; return form.scrollWidth - form.clientWidth; })() }));
            expect(overflow, `${at} 가로 넘침`).toEqual({ page: 0, form: 0 });
            expect(errors, `${at} 페이지 오류`).toEqual([]);
          } finally { await close(); }
        }
      }, 300_000);
    }
  }

  it.skipIf(ENGINES.length === 0)("81번째 음절이 조합 중이어도 「80자까지」 거절이 서고, 병음·변환 전 가나 조합 중에는 거절·미리보기가 한 번도 안 선다", async () => {
    for (const rig of rigs) {
      const { page, close } = await open(rig, { width: 1280, height: 800, rootFontPx: 16 }, "ko-KR");
      try {
        await fillThenWait(page, "가".repeat(80));
        await composeStep(page, "가".repeat(80) + "ㄴ", "ㄴ", true);
        await waitSaid(page, "채널 이름은 80자까지 쓸 수 있어요.");
        expect(await page.locator(INPUT).getAttribute("aria-invalid"), `[${rig.engine}] 81번째 음절 조합 중 aria-invalid`).toBe("true");
        await composeEnd(page, "");
        await fillThenWait(page, "");
        await startRecording(page);
        await composeStep(page, "team n", "n", true);
        for (const [value, data] of [["team ni", "ni"], ["team ni'", "ni'"], ["team ni'h", "ni'h"], ["team でざ", "でざ"], ["team でざいん", "でざいん"]] as const) {
          await composeStep(page, value, data, false);
          await expectField(page, value, "글자, 숫자, 하이픈(-)", `[${rig.engine}] ${value}`);
        }
        const seen = (await stopRecording(page)).map((frame) => frame.text);
        await composeEnd(page, "");
        expect(seen.filter((text) => text.includes("쓸 수 있어요") || text.includes("이름으로 만들어져요")), `[${rig.engine}] 조합 중 거절·미리보기 프레임`).toEqual([]);
      } finally { await close(); }
    }
  }, 240_000);

  it.skipIf(ENGINES.length === 0)("큰 글자(390 · 200%)에서 미리보기는 예약된 줄 안에서 줄바꿈하고 이름이 잘리지 않으며, 아주 긴 이름은 …로 줄고 자리를 넘지 않는다", async () => {
    for (const rig of rigs) {
      const { page, close } = await open(rig, { width: 390, height: 844, rootFontPx: 32 }, "ko-KR");
      try {
        await fillThenWait(page, "디자인 리뷰 회의록");
        await waitSaid(page, "#디자인-리뷰-회의록");
        const probe = () => page.evaluate(() => {
          const preview = document.querySelector<HTMLElement>('[data-testid="create-channel-name-preview"]')!;
          const nameBox = document.querySelector<HTMLElement>('[data-testid="create-channel-name-preview-name"]')!;
          const slot = document.querySelector<HTMLElement>('[data-testid="create-channel-name-status"]')!;
          const lineHeight = Number.parseFloat(getComputedStyle(preview).lineHeight);
          return { previewH: preview.getBoundingClientRect().height, slotH: slot.getBoundingClientRect().height, lineHeight, clipped: nameBox.scrollHeight - nameBox.clientHeight, right: preview.getBoundingClientRect().right, slotRight: slot.getBoundingClientRect().right, nameRight: nameBox.getBoundingClientRect().right, text: preview.innerText.replace(/\s+/g, "") };
        });
        const normal = await probe();
        // 전제를 잰다(#7022): 이 이름은 줄바꿈해야 하고(두 줄 이상), 예약된 줄 수 안에 들어간다. 예전 이름(「…모음-정리-목록」)은 맥 글꼴에서 3줄 예약에
        // 꼭 3줄이었고, 한글이 1em인 글꼴에서는 4줄이라 제품이 약속대로 말줄임했다(전제만 틀림). 지금 이름은 두 글꼴 모두 2줄로, 예약 3줄에 한 줄 여유가 있다.
        const normalLines = await nameLines(page);
        expect(normalLines.natural, `[${rig.engine}] 이 이름은 줄바꿈한다(${JSON.stringify(normalLines)})`).toBeGreaterThanOrEqual(2);
        expect(normalLines.natural, `[${rig.engine}] 이 이름은 예약된 줄 안에 들어간다(${JSON.stringify(normalLines)})`).toBeLessThanOrEqual(normalLines.reserved);
        expect(normal.text, `[${rig.engine}] 이름이 전부 보인다`).toContain("#디자인-리뷰-회의록");
        expect(normal.clipped, `[${rig.engine}] 잘림 0`).toBeLessThanOrEqual(1);
        expect(normal.nameRight, `[${rig.engine}] 이름이 칸 오른쪽을 넘어 가려지지 않는다`).toBeLessThanOrEqual(normal.slotRight + 0.5);
        expect(normal.previewH, `[${rig.engine}] 줄바꿈해서 예약된 자리 안(${normal.slotH}px)`).toBeLessThanOrEqual(normal.slotH);
        // 예약된 줄을 꼭 채우는 이름(#7031, #7022 검수 M2): 줄이지 않은 줄 수 = 예약 줄 수인 이름은 잘리지 않아야 한다. 이 경계가 있어야
        // 「예약보다 한 줄 덜 주는」 회귀(말줄임 줄 수를 하나 적게 고름)가 빨개진다. 같은 이름의 줄 수는 글꼴마다 달라(맥 글꼴 · 한글이 1em인
        // 대체 글꼴) 이름을 미리 박지 않고, 낱말을 하나씩 늘리며 재어 줄 수가 예약과 같은 가장 긴 이름을 고른다.
        const words = ["디자인", "리뷰", "회의록", "모음", "정리", "목록", "보관", "자료", "묶음"];
        let full: { name: string; natural: number; reserved: number } | null = null;
        for (let n = 3; n <= words.length; n += 1) {
          const name = words.slice(0, n).join(" ");
          await fillThenWait(page, name);
          await waitSaid(page, `#${words.slice(0, n).join("-")}`);
          const lines = await nameLines(page);
          if (lines.natural > lines.reserved) break;
          if (lines.natural === lines.reserved) full = { name, ...lines };
        }
        console.info(`[#7031] ${rig.engine} 390 · 200%: 예약된 줄을 꼭 채우는 이름 ${JSON.stringify(full)}`);
        expect(full, `[${rig.engine}] 예약된 줄을 꼭 채우는 이름을 찾았다`).not.toBeNull();
        expect(full!.reserved, `[${rig.engine}] 예약이 여러 줄이다(${JSON.stringify(full)})`).toBeGreaterThanOrEqual(2);
        await fillThenWait(page, full!.name);
        const slug = `#${full!.name.replaceAll(" ", "-")}`;
        // 앞 걸음의 이름(낱말 하나 더)도 이 이름을 품으므로, 이름 칸의 글이 이 이름과 꼭 같아질 때까지 기다린다.
        await page.waitForFunction((wanted) => {
          const text = document.querySelector<HTMLElement>('[data-testid="create-channel-name-preview-name"]')?.textContent?.replace(/\s+/g, "") ?? "";
          return text === wanted || text === wanted.slice(1);
        }, slug);
        await frames(page, 3);
        const filled = await probe();
        expect(filled.text, `[${rig.engine}] 예약을 꼭 채운 이름이 전부 보인다(${JSON.stringify(full)})`).toContain(slug);
        expect(filled.clipped, `[${rig.engine}] 예약을 꼭 채운 이름도 잘림 0(${JSON.stringify(full)})`).toBeLessThanOrEqual(1);
        expect(filled.previewH, `[${rig.engine}] 예약을 꼭 채운 이름도 자리(${filled.slotH}px) 안`).toBeLessThanOrEqual(filled.slotH);
        await fillThenWait(page, LONG_FOLDED);
        await waitSaid(page, "#디자인-디자인");
        const long = await probe();
        expect(long.previewH, `[${rig.engine}] 긴 이름도 자리(${long.slotH}px) 안`).toBeLessThanOrEqual(long.slotH);
        expect(long.previewH, `[${rig.engine}] 여러 줄로 쓴다(한 줄 ${long.lineHeight}px)`).toBeGreaterThan(long.lineHeight * 1.5);
        expect(long.right, `[${rig.engine}] 오른쪽이 칸 안`).toBeLessThanOrEqual(long.slotRight + 0.01);
      } finally { await close(); }
    }
  }, 240_000);

  it.skipIf(ENGINES.length === 0)("겹쳐 둔 예약 문장은 낭독기에 읽히지 않는다: aria-hidden·계산된 visibility·접근성 스냅샷 모두", async () => {
    for (const rig of rigs) {
      const { page, close } = await open(rig, { width: 390, height: 844, rootFontPx: 16 }, "ko-KR");
      try {
        const reservedSentences = ["채널 이름을 입력해 주세요.", "보이지 않는 글자가 들어 있어요.", "서버가 이 이름을 받지 않았어요.", "같은 이름의 채널이 이미 있어요."];
        for (const value of ["", "Design Review", "a.b"]) {
          await fillThenWait(page, value);
          const layer = await page.evaluate((selector) => {
            const box = document.querySelector(selector)!.children[0] as HTMLElement;
            return { ariaHidden: box.getAttribute("aria-hidden"), visibility: getComputedStyle(box).visibility, count: box.children.length, paragraphs: [...box.querySelectorAll("p")].map((p) => getComputedStyle(p).visibility) };
          }, SLOT);
          const at = `[${rig.engine}] 「${value}」`;
          expect(layer.count, `${at} 예약 문장이 실제로 겹쳐 있다`).toBeGreaterThan(5);
          expect(layer.ariaHidden, `${at} aria-hidden`).toBe("true");
          expect(layer.visibility, `${at} 계산된 visibility`).toBe("hidden");
          expect(new Set(layer.paragraphs), `${at} 문장마다 hidden`).toEqual(new Set(["hidden"]));
          const tree = await page.locator(SLOT).ariaSnapshot();
          for (const sentence of reservedSentences) expect(tree, `${at} 접근성 스냅샷에 예약 문장이 없다`).not.toContain(sentence);
          if (value === "a.b") expect(tree, `${at} 서 있는 거절 문장은 읽힌다`).toContain("글자, 숫자, 하이픈(-), 밑줄(_)만 쓸 수 있어요.");
          if (value === "") expect(tree, `${at} 서 있는 안내 글은 읽힌다`).toContain("글자, 숫자, 하이픈(-)");
        }
      } finally { await close(); }
    }
  }, 240_000);

  it.skipIf(!ENGINES.includes("chromium"))("실제 입력기(Chromium CDP): 음절마다 조합하며 쳐도 걸음마다 아래 줄이 칸 값을 따라가고 멈춘 화면이 `#디자인-리뷰`이며, 병음 조합 글자는 거절하지 않는다", async () => {
    const rig = rigs.find((candidate) => candidate.engine === "chromium")!;
    const { page, errors, close } = await open(rig, { width: 1280, height: 800, rootFontPx: 16 }, "ko-KR");
    try {
      const cdp = await page.context().newCDPSession(page);
      await startRecording(page);
      await page.locator(INPUT).focus();
      for (const text of ["n", "ni", "ni'", "ni'h", "ni'ha"]) {
        await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
        await expectField(page, text, "글자, 숫자, 하이픈(-)", `병음 ${text}`);
      }
      await cdp.send("Input.insertText", { text: "你好" });
      await expectField(page, "你好", null, "병음 확정");
      await fillThenWait(page, "");
      // 음절마다 조합하고 확정한다. 마지막 음절 `뷰`는 확정하지 않은 채 멈춘다.
      const syllables: [string, string[]][] = [["디", ["ㄷ", "디"]], ["자", ["ㅈ", "자"]], ["인", ["ㅇ", "이", "인"]], [" ", []], ["리", ["ㄹ", "리"]], ["뷰", ["ㅂ", "뷰"]]];
      let committed = "";
      for (const [syllable, composingSteps] of syllables) {
        if (composingSteps.length === 0) { await cdp.send("Input.insertText", { text: syllable }); committed += syllable; await expectField(page, committed, null, "공백"); continue; }
        for (const text of composingSteps) {
          await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
          const value = committed + text;
          const line = lineFor(value, "ko-KR");
          await expectField(page, value, line ?? "글자, 숫자, 하이픈(-)", `한글 ${value}`);
        }
        if (syllable !== "뷰") { await cdp.send("Input.insertText", { text: syllable }); committed += syllable; }
      }
      await waitSaid(page, "#디자인-리뷰");
      expect(await page.locator(INPUT).inputValue()).toBe("디자인 리뷰");
      const frameList = await stopRecording(page);
      const texts = frameList.map((frame) => frame.text);
      expect(texts.filter((text) => text.includes("쓸 수 있어요")), "조합 중 거절 문장이 한 프레임도 서지 않았다").toEqual([]);
      expect(spread(frameList), "실제 입력기로 치는 내내 창이 움직이지 않았다").toEqual({ dlgTop: 0, dlgH: 0, btnY: 0, kindY: 0, topicY: 0, slotH: 0 });
      expect(errors).toEqual([]);
    } finally { await close(); }
  }, 240_000);
  // 미리보기 문장은 이름만 줄어든다 (검수 r2 M1): 뒷말(「이름으로 만들어져요」)·앞말(`Will be created as`)은 어떤 이름·크기에서도 서 있고 자리를 넘지 않는다.
  const LONG_NAMES: [string, string][] = [
    ["80자 한글(빈칸 있음)", "디자인 리뷰 회의 ".repeat(11).slice(0, 80)],
    ["80자 영문(빈칸 있음)", "Design Review Meeting ".repeat(4).slice(0, 80)],
    ["빈칸 없는 긴 낱말(대문자로 시작해 접힘)", "A" + "가나다라마바사".repeat(12).slice(0, 79)],
  ];
  for (const vp of VIEWPORTS) {
    for (const lang of vp.langs) {
      it.skipIf(ENGINES.length === 0)(`${vp.name} · ${lang}: 긴 이름이면 이름만 …로 줄고 앞말·뒷말은 늘 서 있으며 창·단추 줄은 안 움직인다`, async () => {
        for (const rig of rigs) {
          const { page, close } = await open(rig, vp, lang);
          const ko = lang === "ko-KR";
          const cut: boolean[] = [];
          try {
            await startRecording(page);
            for (const [label, value] of LONG_NAMES) {
              const at = `[${rig.engine} ${vp.name} ${lang} ${label}]`;
              await fillThenWait(page, value);
              await waitSaid(page, ko ? "이름으로 만들어져요" : "Will be created as");
              const probe = await page.evaluate(() => {
                const rect = (selector: string) => { const node = document.querySelector<HTMLElement>(selector); return node ? { top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom, left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right, text: node.textContent ?? "", overflowX: node.scrollWidth - node.clientWidth, overflowY: node.scrollHeight - node.clientHeight } : null; };
                const preview = document.querySelector<HTMLElement>('[data-testid="create-channel-name-preview"]')!;
                const name = document.querySelector<HTMLElement>('[data-testid="create-channel-name-preview-name"]')!;
                return {
                  slot: rect('[data-testid="create-channel-name-status"]')!,
                  preview: rect('[data-testid="create-channel-name-preview"]')!,
                  name: rect('[data-testid="create-channel-name-preview-name"]')!,
                  before: rect('[data-testid="create-channel-name-preview-before"]'),
                  after: rect('[data-testid="create-channel-name-preview-after"]'),
                  nameFull: name.textContent ?? "",
                  nameCut: name.scrollHeight > name.clientHeight + 1 || name.scrollWidth > name.clientWidth + 1,
                  lineHeight: Number.parseFloat(getComputedStyle(preview).lineHeight),
                };
              });
              const tail = ko ? probe.after : probe.before;
              expect(tail, `${at} ${ko ? "뒷말" : "앞말"}이 서 있다`).not.toBeNull();
              expect(tail!.text.trim(), `${at} 문장 부분 글자`).toBe(ko ? "이름으로 만들어져요" : "Will be created as");
              for (const [part, box] of [["앞말", probe.before], ["뒷말", probe.after]] as const) {
                if (box === null) continue;
                expect(box.overflowX, `${at} ${part}가 안 잘린다(가로)`).toBeLessThanOrEqual(1);
                expect(box.overflowY, `${at} ${part}가 안 잘린다(세로)`).toBeLessThanOrEqual(1);
                expect(box.right, `${at} ${part}가 칸 오른쪽 안`).toBeLessThanOrEqual(probe.slot.right + 0.5);
                expect(box.left, `${at} ${part}가 칸 왼쪽 안`).toBeGreaterThanOrEqual(probe.slot.left - 0.5);
                expect(box.bottom, `${at} ${part}가 예약된 자리 안(아래)`).toBeLessThanOrEqual(probe.slot.bottom + 0.5);
                expect(box.top, `${at} ${part}가 예약된 자리 안(위)`).toBeGreaterThanOrEqual(probe.slot.top - 0.5);
              }
              expect(probe.name.right, `${at} 이름이 칸 오른쪽 안`).toBeLessThanOrEqual(probe.slot.right + 0.5);
              expect(probe.preview.bottom, `${at} 문장이 예약된 자리 안`).toBeLessThanOrEqual(probe.slot.bottom + 0.5);
              // 낭독은 전체 이름: 보이는 것은 줄었어도 글자(접근 가능한 글)는 저장될 이름 전부다.
              expect(probe.nameFull, `${at} 접근 가능한 글은 이름 전부`).toBe(`#${normalizeChannelName(value)}`);
              // 줄어든다면 줄어든 것은 이름이다(뒷말·앞말은 위에서 안 잘렸음을 봤다). 이름이 자리에 다 들어가면 안 줄어도 된다.
              // 「들어가는가」는 잰다(#7022): 줄이지 않았을 때의 줄 수가 예약된 줄 수보다 많을 때, 그때만 이름이 …로 줄어야 한다(모든 창 · 두 언어).
              // 예전에는 「한국어 1280·720은 예약이 한 줄이라 80자 이름이 못 들어간다」를 전제로 박아 두었는데, 한글이 1em인 글꼴에서는 예약이
              // 두 줄이 되어 80자 영문 이름이 두 줄에 다 들어간다 — 그 글꼴에서 제품은 약속대로 자르지 않았고 전제만 틀렸다. 맥 글꼴(예약 한 줄)에서는
              // 이 단정이 예전 단정(세 이름 모두 줄어듦)과 같은 값을 요구한다.
              const lines = await nameLines(page);
              expect(probe.nameCut, `${at} 이름은 예약된 ${lines.reserved}줄보다 길 때만 …로 준다(줄이지 않으면 ${lines.natural}줄)`).toBe(lines.natural > lines.reserved);
              cut.push(probe.nameCut);
            }
            // 이 시험이 「…로 줄어드는 길」을 실제로 지나간다: 긴 이름 셋 가운데 적어도 하나는 예약된 줄을 넘어 줄었다(어느 글꼴에서든).
            expect(cut.some(Boolean), `[${rig.engine} ${vp.name} ${lang}] 긴 이름 셋 가운데 줄어든 이름이 있다`).toBe(true);
            const frameList = await stopRecording(page);
            expect(spread(frameList), `[${rig.engine} ${vp.name} ${lang}] 긴 이름들을 지나는 모든 프레임에서 창이 안 움직인다`).toEqual({ dlgTop: 0, dlgH: 0, btnY: 0, kindY: 0, topicY: 0, slotH: 0 });
          } finally { await close(); }
        }
      }, 300_000);
    }
  }

  // 조합 중 붙여 넣기·잘라 내기·글쇠 (검수 r2 H2 · r3 H1, 수리 3회차 규칙): 아래 줄은 「칸 값으로 계산한 줄」이거나 「얼려 둔 줄」이다.
  // 엔진은 붙여 넣은 뒤에도 조합을 열어 두거나, 조합 구간을 덮어쓴 붙여 넣기 뒤에 `compositionend` 없이 조합을 버린다 — 조합 종류가 아닌 input이 오면 곧바로 녹아 칸 값을 말한다.
  it.skipIf(!ENGINES.includes("chromium"))("실제 입력기(Chromium CDP): 조합 중 줄은 얼고 만들기는 잠기며, 붙여 넣기·잘라 내기·초점 이동 뒤에는 줄이 칸 값을 접은 이름이다", async () => {
    const rig = rigs.find((candidate) => candidate.engine === "chromium")!;
    const said = (page: Page) => page.evaluate((selector) => (document.querySelector(selector)!.children[1] as HTMLElement).innerText.replace(/\s+/g, " ").trim(), SLOT);
    const locked = (page: Page) => page.locator('[data-testid="create-channel-submit"]').isDisabled();
    /** 칸 값이 `value`가 될 때까지 기다린 뒤 줄을 바로 본다(줄은 같은 그리기에서 바뀐다 — 문장을 기다리지 않는다). */
    const expectLine = async (page: Page, value: string, line: string, what: string) => {
      await page.waitForFunction(([selector, wanted]) => (document.querySelector(selector!) as HTMLInputElement).value === wanted, [INPUT, value] as const);
      await frames(page, 3);
      expect(await said(page), `${what}: 칸 「${value}」의 줄`).toBe(line);
    };
    const scene = async (start: string, composing: string, check: (page: Page, cdp: import("playwright").CDPSession, posted: { name: string }[]) => Promise<void>) => {
      const { page, errors, posted, close } = await open(rig, { width: 1280, height: 800, rootFontPx: 16 }, "ko-KR", true);
      try {
        const cdp = await page.context().newCDPSession(page);
        await fillThenWait(page, start);
        const before = await said(page);
        await page.locator(INPUT).focus();
        await page.keyboard.press("End");
        await startRecording(page);
        await cdp.send("Input.imeSetComposition", { text: composing, selectionStart: composing.length, selectionEnd: composing.length });
        // 조합 중: 줄은 조합 전 줄에 얼고(바뀐 프레임 0, 거절 0), 만들기는 잠긴다.
        await expectLine(page, `${start}${composing}`, before, `조합 ${composing}`);
        expect(await locked(page), `${composing}: 조합 중 만들기 잠김`).toBe(true);
        const frozenFrames = (await stopRecording(page)).map((frame) => frame.text.replace(/\s+/g, " ").trim());
        expect(new Set(frozenFrames), `${composing}: 얼어 있는 동안 줄이 한 번도 안 바뀌었다`).toEqual(new Set([before]));
        await check(page, cdp, posted);
        expect(errors).toEqual([]);
      } finally { await close(); }
    };
    const paste = async (page: Page, text: string) => {
      await page.evaluate((value) => navigator.clipboard.writeText(value), text);
      await page.keyboard.press("ControlOrMeta+V");
    };
    // 확정: 입력기는 `insertCompositionText` 뒤 `compositionend`만 낸다 — 그 사건에서 곧바로 녹아 칸 값의 줄이 서고 만들기가 풀린다.
    await scene("Team ", "せっけい", async (page, cdp) => {
      await cdp.send("Input.insertText", { text: "設計" });
      await expectLine(page, "Team 設計", "#team-設計 이름으로 만들어져요", "확정");
      expect(await locked(page), "확정되면 만들기가 풀린다").toBe(false);
    });
    // r3 H1: 조합 구간을 포함해 전체 선택한 뒤, 조합 글자가 든 글을 붙여 넣는다. 엔진은 `compositionend`를 내지 않는다.
    await scene("Team ", "n", async (page) => {
      await page.keyboard.press("ControlOrMeta+A");
      await paste(page, "Design");
      await expectLine(page, "Design", "#design 이름으로 만들어져요", "전체 선택 뒤 Design 붙여 넣기");
      expect(await locked(page), "붙여 넣어 녹으면 만들기가 풀린다").toBe(false);
      await page.keyboard.press("Tab");
      await expectLine(page, "Design", "#design 이름으로 만들어져요", "초점이 나간 뒤");
    });
    await scene("Team ", "せ", async (page) => {
      await page.keyboard.press("ControlOrMeta+A");
      await paste(page, "せっけい Room");
      await expectLine(page, "せっけい Room", "#せっけい-room 이름으로 만들어져요", "가나: 전체 선택 뒤 붙여 넣기");
    });
    // 조합 뒤에 붙여 넣기: 칸에 조합 글자가 섞인 값 그대로 계산한다(병음의 `'`는 거절, 가나는 그대로 이름).
    await scene("Team ", "ni'h", async (page, cdp) => {
      await paste(page, "Ops Room");
      await expectLine(page, "Team ni'hOps Room", "글자, 숫자, 하이픈(-), 밑줄(_)만 쓸 수 있어요.", "병음 뒤에 붙여 넣기");
      // 녹은 뒤 이어지는 조합은 다음 compositionstart까지 칸 값을 따른다.
      await cdp.send("Input.imeSetComposition", { text: "hao", selectionStart: 3, selectionEnd: 3 });
      await expectLine(page, "Team haoOps Room", "#team-haoops-room 이름으로 만들어져요", "붙여 넣은 뒤 이어서 조합");
    });
    await scene("Team ", "せっけい", async (page) => {
      await paste(page, "Ops Room");
      await expectLine(page, "Team せっけいOps Room", "#team-せっけいops-room 이름으로 만들어져요", "가나 뒤에 붙여 넣기");
    });
    await scene("Team ", "ni'h", async (page) => {
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.press("ControlOrMeta+X");
      await expectLine(page, "", "글자, 숫자, 하이픈(-), 밑줄(_)로 80자까지. 빈칸은 -로 바뀌고 영문 대문자는 소문자로 저장돼요.", "전체 잘라 내기");
    });
    // 악센트 조합(#5912): dead key를 누른 채 멈춘 `´`는 얼리고, 뒤이어 완성된 `é`는 compositionend를 기다리지 않고 곧바로 녹아 만들기가 풀린다.
    await scene("Ros", "´", async (page, cdp) => {
      await cdp.send("Input.imeSetComposition", { text: "é", selectionStart: 1, selectionEnd: 1 });
      await expectLine(page, "Rosé", "#rosé 이름으로 만들어져요", "dead key 뒤 é(조합 중)");
      expect(await locked(page), "완성된 악센트 글자는 조합 중에도 만들기를 잠그지 않는다").toBe(false);
      await cdp.send("Input.insertText", { text: "é" });
      await expectLine(page, "Rosé", "#rosé 이름으로 만들어져요", "é 확정");
      expect(await locked(page), "확정 뒤에도 풀려 있다").toBe(false);
    });
    // 조합 중 Enter·⌘↵: 만들지 않는다(줄이 말하던 이름과 만들어질 이름이 다를 수 있다). ⌘↵는 제출이라 줄을 녹인다.
    await scene("Team ", "せっけい", async (page, _cdp, posted) => {
      await page.keyboard.press("Enter");
      await frames(page, 6);
      expect(posted, "조합 중 Enter로는 만들지 않는다").toEqual([]);
      await page.keyboard.press("ControlOrMeta+Enter");
      await frames(page, 6);
      expect(posted, "조합 중 ⌘↵로도 만들지 않는다").toEqual([]);
      expect(await said(page), "⌘↵가 줄을 녹인다").toBe("#team-せっけい 이름으로 만들어져요");
      expect(await locked(page), "녹으면 풀린다").toBe(false);
    });
  }, 300_000);

  it.skipIf(ENGINES.length === 0)("조합 이벤트 흉내(두 엔진): 조합 중 전체 선택 뒤 붙여 넣으면 줄이 칸 값을 접은 이름이고, blur 뒤에도 같다", async () => {
    for (const rig of rigs) {
      const { page, close } = await open(rig, { width: 1280, height: 800, rootFontPx: 16 }, "ko-KR");
      try {
        await fillThenWait(page, "Team ");
        await composeStep(page, "Team n", "n", true);
        await page.waitForFunction((selector) => (document.querySelector(selector) as HTMLInputElement).value === "Team n", INPUT);
        await frames(page, 3);
        const text = () => page.evaluate((selector) => (document.querySelector(selector)!.children[1] as HTMLElement).innerText.replace(/\s+/g, " ").trim(), SLOT);
        expect(await text(), `[${rig.engine}] 조합 중 얼린 줄`).toBe("#team 이름으로 만들어져요");
        await page.evaluate((selector) => {
          const input = document.querySelector<HTMLInputElement>(selector)!;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Design");
          input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: "Design" }));
        }, INPUT);
        await page.waitForFunction((selector) => (document.querySelector(selector) as HTMLInputElement).value === "Design", INPUT);
        await frames(page, 3);
        expect(await text(), `[${rig.engine}] 붙여 넣은 뒤`).toBe("#design 이름으로 만들어져요");
        await page.evaluate((selector) => document.querySelector<HTMLInputElement>(selector)!.blur(), INPUT);
        await frames(page, 3);
        expect(await text(), `[${rig.engine}] blur 뒤`).toBe("#design 이름으로 만들어져요");
        // 엔진이 `compositionend` 없이 초점을 잃어도 blur가 녹인다: 조합 글자가 섞인 칸 값 그대로(`Designn`).
        await composeStep(page, "Designn", "n", true);
        await page.waitForFunction((selector) => (document.querySelector(selector) as HTMLInputElement).value === "Designn", INPUT);
        await frames(page, 3);
        expect(await text(), `[${rig.engine}] 다시 조합 중 얼린 줄`).toBe("#design 이름으로 만들어져요");
        await page.evaluate((selector) => document.querySelector<HTMLInputElement>(selector)!.blur(), INPUT);
        await frames(page, 3);
        expect(await text(), `[${rig.engine}] compositionend 없이 blur`).toBe("#designn 이름으로 만들어져요");
      } finally { await close(); }
    }
  }, 240_000);

  it.skipIf(ENGINES.length === 0)("악센트 조합(두 엔진, 이벤트 흉내): 악센트 기호 하나는 얼고, 완성된 글자는 곧바로 녹으며, 병음 `nǐ`·전각 라틴은 얼어 만들기를 잠근다 (#5912)", async () => {
    for (const rig of rigs) {
      const { page, close } = await open(rig, { width: 1280, height: 800, rootFontPx: 16 }, "ko-KR");
      try {
        const text = () => page.evaluate((selector) => (document.querySelector(selector)!.children[1] as HTMLElement).innerText.replace(/\s+/g, " ").trim(), SLOT);
        const locked = () => page.locator('[data-testid="create-channel-submit"]').isDisabled();
        const at = `[${rig.engine}]`;
        const expectLine = async (value: string, line: string, what: string) => {
          await page.waitForFunction(([selector, wanted]) => (document.querySelector(selector!) as HTMLInputElement).value === wanted, [INPUT, value] as const);
          await frames(page, 3);
          expect(await text(), `${what}: 칸 「${value}」의 줄`).toBe(line);
        };
        await fillThenWait(page, "Ros");
        await composeStep(page, "Ros´", "´", true);
        await expectLine("Ros´", "#ros 이름으로 만들어져요", `${at} dead key 대기`);
        expect(await locked(), `${at} 악센트 기호 하나: 잠김`).toBe(true);
        await composeStep(page, "Rosé", "é", false);
        await expectLine("Rosé", "#rosé 이름으로 만들어져요", `${at} 완성된 é`);
        expect(await locked(), `${at} 완성된 é: 풀림`).toBe(false);
        await composeEnd(page, "é");
        await expectLine("Rosé", "#rosé 이름으로 만들어져요", `${at} 확정`);
        expect(await locked(), `${at} 확정 뒤: 풀림`).toBe(false);
        await fillThenWait(page, "Team ");
        await composeStep(page, "Team nǐ", "nǐ", true);
        await expectLine("Team nǐ", "#team 이름으로 만들어져요", `${at} 병음 성조`);
        expect(await locked(), `${at} 병음 nǐ: 잠김`).toBe(true);
        await composeEnd(page, "");
        await fillThenWait(page, "Team ");
        await composeStep(page, "Team ａｂ", "ａｂ", true);
        await expectLine("Team ａｂ", "#team 이름으로 만들어져요", `${at} 전각 라틴`);
        expect(await locked(), `${at} 전각 라틴: 잠김`).toBe(true);
      } finally { await close(); }
    }
  }, 240_000);
});
