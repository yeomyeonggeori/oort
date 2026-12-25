// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { catalog as english } from "@momo/core/i18n/generated/en-US";
import { catalog as korean } from "@momo/core/i18n/generated/ko-KR";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { availableLocales, createAppLocale, type AvailableLocale } from "@/i18n/localeStore";

// 「앱이 꺼진 횟수를 보내요」 카드의 모양과 움직임을 진짜 엔진으로 잰다 (#8174). 마크업은 부품을 그대로 그린 것이다. 언제 서는지는
// `AppRunsNotice.test.tsx` 가 잰다.

vi.mock("./useAppRuns", () => ({
  useAppRunsSwitch: () => ({ counts: true, on: true }),
  useAppRunsStep: () => ({ step: "tell", takes: true }),
}));
vi.mock("./appRuns", () => ({ markAppRunsTold: () => undefined, setAppRunsOn: async () => undefined }));

import { AppRunsNotice } from "./AppRunsNotice";

/** 판의 폭. 484에서는 글이 한 줄, 388에서는 두 줄이고, 768에서는 단추가 글 옆에 선다. */
const NARROW = 388;
const MIDDLE = 484;
const WIDE = 768;
/** 쪽을 여러 장 여는 시험이다. 바쁜 컴퓨터에서도 넘지 않게 한다. */
const LONG = 30_000;
// 앱의 길(`loadMessageCatalog`)에는 기다리는 시간의 끝이 있어, 늦으면 단추에도 「지금 볼 수 없어요」가 들어간다. 사전을 바로 준다.
const dictionaries = { "ko-KR": korean, "en-US": english };
const engines = new Map<EngineName, Browser>();
const cards = new Map<AvailableLocale, string>();
/** 「끄기」를 누른 뒤의 카드. */
let answered = "";
let css = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  for (const locale of availableLocales) {
    const app = await createAppLocale(
      { readPreference: () => locale, writePreference: () => undefined, readDevice: () => ({ languages: [locale], timeZone: "Asia/Seoul" }) },
      { loadCatalog: async () => dictionaries[locale], applyLang: () => undefined }
    );
    const card = createElement(AppRunsNotice, { workspaceId: "ws", ready: true, onAnswered: () => undefined });
    render(createElement(LocaleProvider, { locale: app, children: card }));
    await act(async () => {});
    cards.set(locale, screen.getByTestId("app-runs-notice").outerHTML);
    fireEvent.click(screen.getByTestId("app-runs-off"));
    answered = screen.getByTestId("app-runs-notice").outerHTML;
    cleanup();
  }
  const classes = [...cards.values(), answered].join(" ").match(/class="[^"]*"/g)!.flatMap((attribute) => attribute.slice(7, -1).split(/\s+/));
  css = await compileTokensCss([
    ...classes.map((name) => name.replaceAll("&amp;", "&").replaceAll("&gt;", ">")),
    "bg-pane", "text-ink", "channel-head", "head-control", "tooltip-surface", "layer-content-float", "absolute",
  ]);
  const playwright = await import("playwright");
  for (const name of ENGINES) engines.set(name, await playwright[name].launch());
}, 60_000);
afterAll(async () => {
  for (const browser of engines.values()) await browser.close();
});

async function open(engine: EngineName, width: number, { locale = "ko-KR" as AvailableLocale, reducedMotion = "no-preference" as "reduce" | "no-preference" } = {}) {
  const page = await engines.get(engine)!.newPage({ viewport: { width: 1100, height: 600 }, reducedMotion });
  await page.setContent(`<!doctype html><html lang="${locale}"><head><style>${css} body { margin: 0 }</style></head><body class="bg-pane text-ink">
    <div id="pane" style="width: ${width}px; height: 600px; display: flex; flex-direction: column">
      <header class="channel-head" style="flex: none"><div style="position: relative; margin-left: 40px"><button class="head-control">?</button>
        <span id="tip" class="tooltip-surface layer-content-float absolute" style="top: 100%; left: 0; pointer-events: auto">대화 안에서 찾기</span></div></header>
      ${cards.get(locale)}
      <div id="list" style="flex: 1; min-height: 0; overflow-y: auto; overflow-anchor: none"><div style="height: 2000px"></div></div>
      <textarea id="composer" style="flex: none; height: 60px"></textarea>
    </div></body></html>`);
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  return page;
}

const measure = (page: Page) =>
  page.evaluate(() => {
    const box = (element: Element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    const card = document.querySelector("[data-testid=app-runs-notice]")!;
    const [title, text] = [...card.querySelectorAll("p")];
    return {
      card: box(card),
      title: box(title!),
      text: box(text!),
      off: box(card.querySelector("[data-testid=app-runs-off]")!),
      ok: box(card.querySelector("[data-testid=app-runs-ok]")!),
      cut: [...card.querySelectorAll("p, button")].filter((element) => element.scrollWidth > element.clientWidth + 1).map((element) => element.textContent),
    };
  });

describe.skipIf(ENGINES.length === 0)("앱이 꺼진 횟수 카드의 모양 (시안 crash-notice A)", () => {
  it.each(ENGINES)("%s: 넓으면 단추가 글 오른쪽, 좁으면 글 아래에 서고, 끝 단추는 판의 오른쪽 끝 16에 맞는다", async (engine) => {
    for (const width of [WIDE, NARROW]) {
      const page = await open(engine, width);
      const at = await measure(page);
      expect([at.title.left, at.text.left, width - at.ok.right]).toEqual([24, 24, 16]);
      expect(at.ok.left).toBeGreaterThan(at.off.right);
      if (width === WIDE) expect([at.off.top < at.text.bottom, at.off.left >= at.text.right + 24]).toEqual([true, true]);
      else expect(at.off.top).toBeGreaterThanOrEqual(at.text.bottom + 12);
      await page.close();
    }
  }, LONG);

  it.each(ENGINES)("%s: 켜진 언어 모두 좁은 판에서 글도 단추도 잘리지 않는다", async (engine) => {
    for (const locale of availableLocales) {
      const page = await open(engine, NARROW, { locale });
      const at = await measure(page);
      expect(at.cut, locale).toEqual([]);
      expect(at.off.left, locale).toBeGreaterThanOrEqual(24);
      expect(at.ok.bottom, locale).toBeLessThanOrEqual(at.card.bottom - 12);
      await page.close();
    }
  }, LONG);

  it.each(ENGINES)("%s: 머리 단추의 툴팁은 카드 위로 내려온다", async (engine) => {
    const page = await open(engine, WIDE);
    const covered = await page.evaluate(() => {
      const tip = document.getElementById("tip")!.getBoundingClientRect();
      const card = document.querySelector("[data-testid=app-runs-notice]")!.getBoundingClientRect();
      const y = tip.bottom - 4;
      return { overlaps: y > card.top, on: document.elementFromPoint(tip.left + 20, y)?.id };
    });
    expect(covered).toEqual({ overlaps: true, on: "tip" });
    await page.close();
  }, LONG);

  // 창이나 옆 판의 폭은 카드가 서 있는 동안에도 바뀐다. 칸을 `1fr` 로 두거나 `flex-wrap` 으로 짜면 WebKit이 카드 높이를 다시 재지 않아 단추가
  // 잘렸다.
  it.each(ENGINES)("%s: 서 있는 동안 폭이 바뀌어도 처음부터 그 폭이었던 것과 같다", async (engine) => {
    const fresh = new Map<number, Awaited<ReturnType<typeof measure>>>();
    for (const width of [WIDE, MIDDLE, NARROW]) {
      const page = await open(engine, width);
      fresh.set(width, await measure(page));
      await page.close();
    }
    const page = await open(engine, WIDE);
    for (const width of [NARROW, MIDDLE, NARROW, WIDE, MIDDLE]) {
      await page.addStyleTag({ content: `#pane { width: ${width}px !important }` });
      expect(await measure(page), String(width)).toEqual(fresh.get(width));
    }
    await page.close();
  }, LONG);

  it.each(ENGINES)("%s: 속이 「보내지 않을게요」로 바뀌어도 맨 아래를 보던 대화가 밀리지 않는다", async (engine) => {
    for (const width of [WIDE, NARROW]) {
      const page = await open(engine, width);
      const at = await page.evaluate(async (after) => {
        const list = document.getElementById("list")!;
        const gap = () => list.scrollHeight - list.scrollTop - list.clientHeight;
        const next = document.createElement("template");
        next.innerHTML = after;
        list.scrollTop = list.scrollHeight;
        const before = gap();
        const clip = document.querySelector(".head-notice-clip")!;
        const wanted = [...next.content.querySelector(".head-notice-clip")!.children];
        // 앱에서처럼 초점을 입력창으로 옮긴 직후에 속을 바꾼다. 리액트가 하는 대로 있던 것은 두고, 없어진 것을 뺀 뒤 새것을 넣는다. 그 사이에
        // 치수를 읽지 않는다.
        document.getElementById("composer")!.focus();
        for (const old of [...clip.children]) if (!wanted.some((one) => one.tagName === old.tagName)) old.remove();
        for (const [index, one] of wanted.entries()) {
          const kept = [...clip.children].find((old) => old.tagName === one.tagName);
          if (kept === undefined) clip.insertBefore(one, clip.children[index] ?? null);
          else for (const { name, value } of one.attributes) kept.setAttribute(name, value);
        }
        await new Promise((painted) => requestAnimationFrame(() => setTimeout(painted)));
        const done = clip.querySelector("[data-testid=app-runs-off-done]")!.getBoundingClientRect();
        return { gaps: [before, gap()], receipt: done.height, card: clip.getBoundingClientRect().height };
      }, answered);
      expect(at, String(width)).toEqual({ gaps: [0, 0], receipt: 56, card: 56 });
      await page.close();
    }
  }, LONG);

  // 카드는 접힌 뒤의 `animationend` 로 DOM에서 빠진다. 오지 않으면 빈 띠가 남아 대화가 머리 뒤로 지나가지 못한다.
  it.each(ENGINES)("%s: 접히면 높이가 0이 되고 끝을 알린다. 줄임 모션에서도 그렇다", async (engine) => {
    for (const reducedMotion of ["no-preference", "reduce"] as const) {
      const page = await open(engine, NARROW, { reducedMotion });
      const closed = await page.evaluate(() => {
        const card = document.querySelector("[data-testid=app-runs-notice]")!;
        const before = card.getBoundingClientRect().height;
        return new Promise<[boolean, number | null]>((done) => {
          card.addEventListener("animationend", (event) => {
            if (event.target === card) done([before > 100, card.getBoundingClientRect().height]);
          });
          setTimeout(() => done([before > 100, null]), 3_000);
          card.setAttribute("data-closing", "");
        });
      });
      expect(closed, reducedMotion).toEqual([true, 0]);
      await page.close();
    }
  }, LONG);
});
