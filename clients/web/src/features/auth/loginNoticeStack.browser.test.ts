// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { SessionNotice } from "@/app/SessionNotice";
import { resetUpdateStoreForTest, seedUpdateStateForTest } from "@/features/updates/store";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { setServerBase } from "@/lib/serverBase";
import {
  clearSessionNotices,
  markBootUnreachableNotice,
  markServerSwitchSignedOutNotice,
  markSessionExpiredNotice,
} from "@/lib/sessionNotice";
import { koreanLocale } from "@/testing/koLocale";
import { ConnectPage } from "./ConnectPage";

// =============================================================================
// 좁은 창(폭 400)에서 로그인 열의 안내 세 줄과 입력 칸을 함께 잰다 (#7078, 위쪽 띠 시안 12-11 B-2 · C-1 ~ C-3 · D).
//
// jsdom 시험(ConnectPage.test.tsx 「로그인 열의 안내 줄 한 벌」)은 DOM 차례만 본다. 여기서는 실제 로그인 화면(`ConnectPage` +
// `SessionNotice` + 실제 업데이트 저장소)을 jsdom에서 그린 마크업을 `tokens.css` 컴파일 + 이 폴더의 규칙 파일과 함께 실제 엔진에
// 올려, 줄의 자리(서버 칩 아래 · 폼 위) · 겹친 면적 · 가로 넘침 · 줄 사이 간격(열 간격 토큰)을 잰다.
// 엔진이 없으면 경고를 남기고 건너뛴다(다른 브라우저 시험과 같은 규약). 건너뛴 칸은 통과가 아니다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
// 로그인 전 화면의 틀(#8155)도 같은 폴더의 규칙 파일이다: 없이 재면 아무 창에도 없는 배치를 재게 된다.
const NOTICE_CSS = ["loginNotice.css", "scene/entryScene.css"].map((file) => readFileSync(join(HERE, file), "utf8")).join("\n");
const VIEWPORT = { width: 400, height: 800 } as const;
const MOCK_GAP = 16; // 시안 C-3 「줄 사이 --spacing-4 16(열 간격 그대로)」
const SHORT = "https://team.oort.test";
// 끊을 자리(하이픈 · 빈칸)가 없는 긴 이름: 칩 이름은 줄바꿈 대신 말줄임으로 줄어야 한다.
const LONG = "https://oortstagingseoulregionteamworkspace0001.internal.oort.test";
const NOTICE_IDS = ["connect-update-notice", "connect-offline", "boot-unreachable-notice", "session-expired-notice", "server-switch-signed-out-notice"];

type Scene = { name: string; server: string; mark: () => void; online: boolean; thenOnline?: boolean; expected: string[]; expectedOnline?: string[] };
const STACK = (session: string) => ["connect-update-notice", "connect-offline", session];
const SCENES: Scene[] = [SHORT, LONG].flatMap((server) => [
  { name: (server === LONG ? "긴 이름 · " : "기본 이름 · ") + "만료", server, mark: markSessionExpiredNotice, online: false, expected: STACK("session-expired-notice") },
  {
    name: (server === LONG ? "긴 이름 · " : "기본 이름 · ") + "서버 변경",
    server,
    mark: () => markServerSwitchSignedOutNotice("https://old.oort.test"),
    online: false,
    expected: STACK("server-switch-signed-out-notice"),
  },
]);
const UNREACHABLE: Scene = {
  name: "서버 연결 실패 + 오프라인 → 온라인",
  server: SHORT,
  mark: markBootUnreachableNotice,
  online: false,
  thenOnline: true,
  expected: ["connect-update-notice", "connect-offline"],
  expectedOnline: ["connect-update-notice", "boot-unreachable-notice"],
};

let online = true;
const koLocale = await koreanLocale();

/** 실제 로그인 화면을 그린 마크업. `thenOnline`이면 온라인 이벤트 뒤의 마크업을 하나 더 돌려준다. */
async function renderScene(scene: Scene): Promise<string[]> {
  setServerBase(scene.server);
  clearSessionNotices();
  seedUpdateStateForTest({
    kind: "available",
    update: { version: "0.1.48", currentVersion: "0.1.47", notes: "", publishedAt: "2026-12-11T09:00:00Z" },
  });
  scene.mark();
  online = scene.online;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: createElement(ConnectPage, {
          onLoggedIn: () => undefined,
          sessionNotice: createElement(SessionNotice, { onRetryRestore: () => undefined }),
        }),
      })
    );
    await Promise.resolve();
  });
  const out = [host.innerHTML];
  if (scene.thenOnline) {
    await act(async () => {
      online = true;
      window.dispatchEvent(new Event("online"));
    });
    out.push(host.innerHTML);
  }
  act(() => root.unmount());
  host.remove();
  clearSessionNotices();
  resetUpdateStoreForTest();
  setServerBase(null);
  return out;
}

const snapshots = new Map<string, string[]>();
let css = "";
const browsers = new Map<EngineName, Browser>();

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  for (const scene of [...SCENES, UNREACHABLE]) snapshots.set(scene.name, await renderScene(scene));
  if (ENGINES.length === 0) return;
  const classes = [...[...snapshots.values()].flat().join("").matchAll(/class="([^"]*)"/g)].flatMap((m) =>
    (m[1] ?? "").replaceAll("&amp;", "&").split(/\s+/)
  );
  css = `${await compileTokensCss(classes)}\n${NOTICE_CSS}`;
  const playwright = await import("playwright");
  for (const engine of ENGINES) browsers.set(engine, await playwright[engine].launch());
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const browser of browsers.values()) await browser.close();
});

type Box = { top: number; bottom: number; left: number; right: number };
type Row = { id: string; box: Box; overflowX: number; button: Box | null; texts: { box: Box; overflowX: number }[] };
type Measure = { running: number; vh: number; docOverflowX: number; gapToken: number; col: Box; chip: Box; chipHost: Box; chipHostClipped: number; chipChange: Box; form: Box; email: Box; submit: Box; rows: Row[] };

async function measure(engine: EngineName, body: string): Promise<Measure> {
  const context = await browsers.get(engine)!.newContext({ viewport: VIEWPORT, locale: "ko-KR", reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><html lang="ko" data-theme="light"><head><style>${css}\nhtml, body, #root { height: 100%; margin: 0; }</style></head><body><div id="root">${body}</div></body></html>`
    );
    await page.evaluate(() => document.fonts.ready);
    return await page.evaluate((ids) => {
      const box = (el: Element | null): Box => {
        if (!el) throw new Error("요소가 없어요");
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      };
      const q = (id: string) => document.querySelector(`[data-testid="${id}"]`);
      // 열 간격 토큰을 엔진이 계산한 값으로 읽는다(rem이면 뿌리 글자 크기로 px).
      const root = getComputedStyle(document.documentElement);
      const raw = root.getPropertyValue("--spacing-4").trim();
      const gapToken = Number.parseFloat(raw) * (raw.endsWith("rem") ? Number.parseFloat(root.fontSize) : 1);
      const rows = [...document.querySelectorAll<HTMLElement>("[data-testid]")]
        .filter((el) => ids.includes(el.dataset.testid ?? ""))
        .map((el) => ({
          id: el.dataset.testid!,
          box: box(el),
          overflowX: el.scrollWidth - el.clientWidth,
          button: el.querySelector("button") ? box(el.querySelector("button")) : null,
          texts: [...el.querySelectorAll("[data-inline-banner-message], [data-inline-banner-detail]")].map((t) => ({
            box: box(t),
            overflowX: t.scrollWidth - t.clientWidth,
          })),
        }));
      return {
        // 움직임 줄이기로 연 창이다: 장면이 하나라도 돌면 안 된다(눈 깜빡임이 우선순위로 살아남은 적이 있다, #8155).
        running: document.getAnimations().length,
        vh: window.innerHeight,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        gapToken,
        col: box(q("onboarding-sign-in")),
        chip: box(q("connect-server-chip")),
        chipHost: box(q("connect-server-chip-host")),
        chipHostClipped: q("connect-server-chip-host")!.scrollWidth - q("connect-server-chip-host")!.clientWidth,
        chipChange: box(q("connect-server-change")),
        form: box(q("login-email")!.closest("form")),
        email: box(q("login-email")),
        submit: box(q("login-submit")),
        rows,
      };
    }, NOTICE_IDS);
  } finally {
    await context.close();
  }
}

const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
const round = (b: Box) => [b.top, b.bottom, b.left, b.right].map((n) => Math.round(n * 10) / 10).join(" / ");

/** 세 단정 묶음: 차례 · 겹침 0 · 가로 넘침 0 · 칩 아래 · 폼 위 · 간격 = 열 간격 토큰. */
function expectStack(m: Measure, expected: string[], at: string) {
  console.info(`[#7078] ${at} 창 ${VIEWPORT.width}×${m.vh} (top / bottom / left / right) 칩 ${round(m.chip)}(이름 ${round(m.chipHost)} · 말줄임 ${m.chipHostClipped}px · 「바꾸기」 ${round(m.chipChange)}) · ${m.rows.map((r) => `${r.id} ${round(r.box)}`).join(" · ")} · 폼 ${round(m.form)} · 이메일 칸 ${round(m.email)} · 들어가기 ${round(m.submit)}`);
  expect(m.rows.map((r) => r.id), `${at}: 선 안내`).toEqual(expected);
  expect(m.docOverflowX, `${at}: 문서 가로 넘침`).toBeLessThanOrEqual(0);
  expect(m.running, `${at}: 움직임 줄이기에서 도는 움직임`).toBe(0);
  expect(m.col.left, `${at}: 열 왼쪽`).toBeGreaterThanOrEqual(0);
  expect(m.col.right, `${at}: 열 오른쪽`).toBeLessThanOrEqual(VIEWPORT.width);
  expect(m.gapToken, "열 간격 토큰이 시안 값").toBe(MOCK_GAP);
  for (const [i, row] of m.rows.entries()) {
    const label = `${at}: ${row.id}`;
    expect(row.box.left, `${label} 왼쪽`).toBeGreaterThanOrEqual(m.col.left - 0.5);
    expect(row.box.right, `${label} 오른쪽`).toBeLessThanOrEqual(m.col.right + 0.5);
    expect(row.overflowX, `${label} 안쪽 넘침`).toBeLessThanOrEqual(0);
    for (const text of row.texts) {
      expect(text.overflowX, `${label} 글 잘림`).toBeLessThanOrEqual(0);
      expect(text.box.right, `${label} 글 오른쪽`).toBeLessThanOrEqual(row.box.right + 0.5);
      if (row.button) expect(overlap(row.button, text.box), `${label} 단추와 글`).toBe(0);
    }
    if (i > 0) expect(row.box.top - m.rows[i - 1]!.box.bottom, `${label} 위 줄과의 간격`).toBeCloseTo(m.gapToken, 0);
  }
  const blocks = [m.chip, ...m.rows.map((r) => r.box), m.form];
  for (let i = 0; i < blocks.length; i += 1) {
    for (let j = i + 1; j < blocks.length; j += 1) expect(overlap(blocks[i]!, blocks[j]!), `${at}: 겹친 면적 ${i}·${j}`).toBe(0);
  }
  expect(m.rows[0]!.box.top, `${at}: 첫 줄이 서버 칩 아래`).toBeGreaterThanOrEqual(m.chip.bottom);
  expect(m.rows.at(-1)!.box.bottom, `${at}: 끝 줄이 폼 위`).toBeLessThanOrEqual(m.form.top);
  expect(m.form.top, `${at}: 폼이 첫 입력 칸을 품음`).toBeLessThanOrEqual(m.email.top);
  expect(overlap(m.chipHost, m.chipChange), `${at}: 칩 이름과 「바꾸기」`).toBe(0);
  expect(m.chipHost.right, `${at}: 칩 이름 오른쪽`).toBeLessThanOrEqual(m.col.right + 0.5);
  expect(m.chipChange.right, `${at}: 「바꾸기」 오른쪽`).toBeLessThanOrEqual(m.col.right + 0.5);
}

describe("좁은 창의 로그인 안내 세 줄과 입력 칸 (#7078)", () => {
  it("jsdom 마크업: 장면마다 안내가 기대한 차례로 그려졌다(엔진 단정의 전제)", () => {
    for (const scene of [...SCENES, UNREACHABLE]) {
      const [first, second] = snapshots.get(scene.name)!;
      const standing = (html: string) => NOTICE_IDS.filter((id) => html.includes(`data-testid="${id}"`)).sort((a, b) => html.indexOf(a) - html.indexOf(b));
      expect(standing(first!), scene.name).toEqual(scene.expected);
      if (scene.expectedOnline) expect(standing(second!), `${scene.name} 온라인`).toEqual(scene.expectedOnline);
    }
  });

  for (const engine of ["webkit", "chromium"] as const) {
    it.skipIf(!ENGINES.includes(engine))(`${engine}: 폭 400 · 만료 / 서버 변경 × 긴 이름 / 기본 이름: 세 줄 차례 · 겹침 0 · 넘침 0 · 칩 아래 폼 위`, async () => {
      for (const scene of SCENES) expectStack(await measure(engine, snapshots.get(scene.name)![0]!), scene.expected, `${engine} ${scene.name}`);
    }, 60_000);

    it.skipIf(!ENGINES.includes(engine))(`${engine}: 서버 연결 실패 + 오프라인이면 업데이트 · 오프라인만, 온라인이면 서버 안내 1개 · 간격 = 열 간격 토큰`, async () => {
      const [offline, back] = snapshots.get(UNREACHABLE.name)!;
      expectStack(await measure(engine, offline!), UNREACHABLE.expected, `${engine} 오프라인`);
      const m = await measure(engine, back!);
      expectStack(m, UNREACHABLE.expectedOnline!, `${engine} 온라인`);
      expect(m.rows.filter((r) => r.id === "boot-unreachable-notice")).toHaveLength(1);
    }, 60_000);
  }
});
