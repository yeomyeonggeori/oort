// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { mkdirSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { BIG_EMOJI_ARRIVE_ANIMATION_NAME, BIG_EMOJI_ARRIVE_DELAY_MS, BIG_EMOJI_ARRIVE_FROM } from "@/design/motion";
import { MessageBody } from "./MessageBody";
import { MessageRow } from "./MessageRow";
import { PendingRow } from "./PendingRow";
import { grantBigEmojiPop, resetBigEmojiPopLedger } from "./bigEmojiPop";

// =============================================================================
// 큰 이모지(R-9, #6768) — 실제 Chromium 이 잰 크기 · 줄 높이 · 튐.
//
// 진짜 행(`MessageRow` · `PendingRow`)과 진짜 본문(`MessageBody`)을 jsdom 에서 그려 마크업을 얻고(시험이 따로 적은 사본이 아니다),
// 같은 CSS 로 Chromium 에 올려 잰다.
//   (1) 크기: 글 줄의 큰 이모지는 본문 글자의 두 배(기본 30px), 줄 높이 38px. 글자 크기 설정을 바꿔도 두 배다.
//       넷 · 글 줄이 아닌 자리는 본문 크기(15px).
//   (2) 높이: 보내는 중인 줄 = 확정된 줄. 튀는 동안 프레임마다 행 높이가 같다(변형만 움직인다).
//   (3) 튐: 허락받은 글에만 애니메이션 하나 — 80ms 늦게, 70%에서 출발해 104 ~ 106%를 찍고 100%로 선다. 허락 없는 글은 0개.
//   (4) 동작 줄이기: 같은 마크업이어도 애니메이션 0개(크게만 보인다).
// 번들 Chromium 헤드리스만 띄운다(WebKit 은 에이전트 격리 안에서 「예기치 않게 종료」 창을 낸다, #4861).
// 캡처: `CAP6768_DIR` 이 있으면 줄이 뜨는 도착 움직임과 겹친 튐을 라이트 · 다크로 몇 장면 쓴다(`CAP6768_TAG` 가 파일 이름 머리).
// =============================================================================

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const OTHER = "00000000-0000-7000-8000-0000000002ff";
const MSG = "0199eeee-0000-7000-8000-000000000701";
const T0 = new Date("2026-12-10T05:20:30Z").getTime();

let korean: AppLocale;
beforeAll(async () => {
  korean = await koreanLocaleForTest();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    };
  }
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function member(id: string, name: string): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: name,
    handle: name,
    role: "member",
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

const directory = makeDirectory([member(ME, "박서연"), member(OTHER, "한지후")]);

/** 튐을 허락받은 글만 `MSG` 다. 나머지는 다른 id 라 허락이 없다(대화를 열 때 · 교체 때와 같은 자리). */
function confirmed(body: string, author: string, id = "0199eeee-0000-7000-8000-000000000702"): Message {
  return { id, channelId: CH, seq: 11, hlcTs: 1, hlcCount: 0, authorMemberId: author, type: "text", body, state: "sent", createdAtMs: T0 };
}

function echo(body: string, createdAtMs: number): PendingMessage {
  return { clientMsgId: `k-6768-${createdAtMs}`, channelId: CH, authorMemberId: ME, body, createdAtMs, sinceSeq: 10, status: "sending" };
}

/** 진짜 행을 한 번 그려 마크업을 얻는다(CSSOM 으로 내린 늦춤도 style 속성으로 따라온다). */
function html(child: ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node = createElement(LocaleProvider, {
    locale: korean,
    children: createElement(
      SessionProvider,
      { value: sessionValue() },
      createElement(OpenMemberProfileContext.Provider, { value: () => undefined }, createElement(QueryClientProvider, { client }, child))
    ),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(node));
  const out = host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return out;
}

const classesOf = (markup: string) =>
  [...markup.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

function page(css: string, body = ""): string {
  return `<!doctype html><html lang="ko"><head><style>${css}
html, body { margin: 0; }
#col { width: 480px; }
</style></head><body class="bg-pane text-ink"><div id="col">${body}</div></body></html>`;
}

type Page = import("playwright").Page;

async function show(p: Page, markup: string): Promise<void> {
  await p.evaluate((value) => {
    document.getElementById("col")!.innerHTML = value;
  }, markup);
}

interface Look {
  fontSize: number;
  lineHeight: number;
  rowHeight: number;
  animations: { name: string; delay: number; duration: number }[];
}

async function look(p: Page): Promise<Look> {
  return p.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const col = document.getElementById("col")!;
    const big = col.querySelector<HTMLElement>('[data-testid="message-big-emoji"]');
    const text = big ?? col.querySelector<HTMLElement>("p")!;
    const glyph = big?.querySelector<HTMLElement>("span") ?? null;
    const row = col.firstElementChild as HTMLElement;
    return {
      fontSize: parseFloat(getComputedStyle(text).fontSize),
      lineHeight: parseFloat(getComputedStyle(text).lineHeight),
      rowHeight: row.getBoundingClientRect().height,
      animations: (glyph?.getAnimations() ?? []).map((animation) => ({
        name: (animation as CSSAnimation).animationName,
        delay: Number(animation.effect?.getTiming().delay ?? 0),
        duration: Number(animation.effect?.getComputedTiming().duration ?? 0),
      })),
    };
  });
}

/** 튐을 멈춰 세우고 그 자리의 크기(변형의 배율)와 행 높이를 잰다. `atMs` 는 시작(늦춤 앞)부터의 시간. */
async function scaleAt(p: Page, times: number[]): Promise<{ at: number; scale: number; rowHeight: number }[]> {
  return p.evaluate((list) => {
    const col = document.getElementById("col")!;
    const glyph = col.querySelector<HTMLElement>('[data-testid="message-big-emoji"] span')!;
    const row = col.firstElementChild as HTMLElement;
    const [animation] = glyph.getAnimations();
    animation.pause();
    return list.map((at) => {
      animation.currentTime = at;
      const transform = getComputedStyle(glyph).transform;
      const scale = transform === "none" ? 1 : new DOMMatrixReadOnly(transform).a;
      return { at, scale, rowHeight: row.getBoundingClientRect().height };
    });
  }, times);
}

const TOL = 0.5;
/** 값이 `want` 에서 벗어났는가. 잴 수 없는 값(NaN, 예: 줄 높이 `normal`)도 벗어난 것으로 본다. */
const off = (got: number, want: number, tolerance = TOL) => !(Math.abs(got - want) <= tolerance);

describe("큰 이모지(R-9, #6768) — 실제 Chromium", () => {
  it.skipIf(!ENGINES.includes("chromium"))(
    "두 배 크기 · 줄 높이 고정 · 허락받은 글에만 80ms 늦은 스프링 70% → 104 ~ 106% → 100% · 동작 줄이기 0",
    async () => {
      resetBigEmojiPopLedger();
      grantBigEmojiPop(MSG, T0);
      const markup = {
        // 남이 보낸 글이 방금 도착: 줄이 뜨는 도착 움직임 + 튐.
        arrived: html(createElement(MessageRow, { message: confirmed("🎉", OTHER, MSG), directory, startsGroup: true, playEntrance: true })),
        // 허락 없는 확정 줄(대화를 열 때 · 보내는 중인 줄이 확정될 때와 같은 자리).
        settled: html(createElement(MessageRow, { message: confirmed("🎉", ME), directory, startsGroup: true })),
        sending: html(createElement(PendingRow, { pending: echo("🎉", T0), directory, startsGroup: true })),
        // 튐 창(1초)은 지났고 시계(1.5초)는 아직 서지 않은 줄 — 시계 · 그 자리의 높이는 `PendingRow.sendMarks.browser.test.ts`가 잰다(#6852).
        sendingOld: html(createElement(PendingRow, { pending: echo("🎉", T0 - 1_200), directory, startsGroup: true })),
        three: html(createElement(MessageRow, { message: confirmed("👍 🎉 🇰🇷", ME), directory, startsGroup: true })),
        four: html(createElement(MessageRow, { message: confirmed("🎉🎉🎉🎉", ME), directory, startsGroup: true })),
        elsewhere: html(createElement(MessageBody, { body: "🎉" })),
      };
      const css = await compileTokensCss(Object.values(markup).flatMap(classesOf));
      const { chromium } = await import("playwright");
      const browser = await chromium.launch();
      const problems: string[] = [];
      try {
        const context = await browser.newContext({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
        const reducedContext = await browser.newContext({ viewport: { width: 800, height: 600 }, reducedMotion: "reduce" });
        try {
          const p = await context.newPage();
          await p.setContent(page(css));

          // (1) 크기
          await show(p, markup.settled);
          const settled = await look(p);
          if (off(settled.fontSize, 30)) problems.push(`큰 이모지 글자 ${settled.fontSize}px, 30px 이어야 한다`);
          if (off(settled.lineHeight, 38)) problems.push(`큰 이모지 줄 높이 ${settled.lineHeight}px, 38px 이어야 한다`);
          if (settled.animations.length !== 0) problems.push(`허락 없는 확정 줄에 애니메이션 ${settled.animations.length}개`);
          await show(p, markup.three);
          const three = await look(p);
          if (off(three.fontSize, 30)) problems.push(`셋은 크게: ${three.fontSize}px`);
          for (const key of ["four", "elsewhere"] as const) {
            await show(p, markup[key]);
            const normal = await look(p);
            if (off(normal.fontSize, 15)) problems.push(`${key}: 본문 크기(15px)여야 하는데 ${normal.fontSize}px`);
          }
          // 글자 크기 설정(--type-rem)을 바꿔도 본문 글자의 두 배다.
          await p.evaluate(() => document.documentElement.style.setProperty("--type-rem", "20px"));
          await show(p, markup.settled);
          const scaledBig = await look(p);
          await show(p, markup.elsewhere);
          const scaledBody = await look(p);
          if (off(scaledBig.fontSize, scaledBody.fontSize * 2)) {
            problems.push(`글자 크기 설정에서 큰 이모지 ${scaledBig.fontSize}px, 본문 ${scaledBody.fontSize}px 의 두 배가 아니다`);
          }
          await p.evaluate(() => document.documentElement.style.removeProperty("--type-rem"));

          // (2) 높이: 보내는 중인 줄(튐 있음 · 없음) = 확정된 줄
          await show(p, markup.sendingOld);
          const sendingOld = await look(p);
          if (sendingOld.animations.length !== 0) problems.push("오래전에 보낸 줄에 애니메이션이 있다");
          if (off(sendingOld.rowHeight, settled.rowHeight)) problems.push(`보내는 중 ${sendingOld.rowHeight}, 확정 ${settled.rowHeight}`);
          await show(p, markup.sending);
          const sending = await look(p);
          if (sending.animations.length !== 1) problems.push(`방금 보낸 줄의 애니메이션 ${sending.animations.length}개, 1개여야 한다`);
          const sendingFrames = await scaleAt(p, [0, 60, 120, 200, 260, 320, 400]);
          for (const frame of sendingFrames) {
            if (off(frame.rowHeight, settled.rowHeight)) problems.push(`튀는 동안(${frame.at}ms) 행 높이 ${frame.rowHeight}, 확정 ${settled.rowHeight}`);
          }

          // (3) 튐의 모양
          await show(p, markup.arrived);
          const arrived = await look(p);
          const [pop] = arrived.animations.filter((animation) => animation.name === BIG_EMOJI_ARRIVE_ANIMATION_NAME);
          if (arrived.animations.length !== 1 || pop === undefined) problems.push(`도착한 글의 튐 ${JSON.stringify(arrived.animations)}`);
          else {
            if (pop.delay !== BIG_EMOJI_ARRIVE_DELAY_MS) problems.push(`늦춤 ${pop.delay}ms, ${BIG_EMOJI_ARRIVE_DELAY_MS}ms 여야 한다`);
            if (pop.duration !== 240) problems.push(`길이 ${pop.duration}ms, 사다리 standard(240ms)여야 한다`);
          }
          const times = Array.from({ length: 65 }, (_, index) => index * 5);
          const shape = await scaleAt(p, times);
          const start = shape[0]!.scale;
          const peak = Math.max(...shape.map((frame) => frame.scale));
          const end = shape[shape.length - 1]!.scale;
          const beforeDelay = shape.filter((frame) => frame.at < BIG_EMOJI_ARRIVE_DELAY_MS);
          if (off(start, BIG_EMOJI_ARRIVE_FROM, 0.005)) problems.push(`출발 크기 ${start}, 0.7 이어야 한다`);
          if (beforeDelay.some((frame) => off(frame.scale, BIG_EMOJI_ARRIVE_FROM, 0.005))) problems.push("늦춤 동안 70%에 서 있지 않다");
          if (!(peak >= 1.04 && peak <= 1.06)) problems.push(`꼭대기 ${peak}, 1.04 ~ 1.06 이어야 한다`);
          if (off(end, 1, 0.001)) problems.push(`끝 크기 ${end}, 1 이어야 한다`);
          if (new Set(shape.map((frame) => Math.round(frame.rowHeight * 2))).size !== 1) problems.push("튀는 동안 도착한 줄의 높이가 바뀐다");

          // (4) 동작 줄이기
          const r = await reducedContext.newPage();
          await r.setContent(page(css));
          await show(r, markup.arrived);
          const reduced = await look(r);
          if (reduced.animations.length !== 0) problems.push(`동작 줄이기에서 튐 ${reduced.animations.length}개`);
          if (off(reduced.fontSize, 30)) problems.push(`동작 줄이기에서도 크게: ${reduced.fontSize}px`);

          // 캡처(선택): 줄이 뜨는 도착 움직임과 겹친 튐의 장면들.
          const capDir = process.env.CAP6768_DIR;
          if (capDir !== undefined && capDir !== "") {
            mkdirSync(capDir, { recursive: true });
            const tag = process.env.CAP6768_TAG ?? "run";
            const sheet = [markup.arrived, markup.three, markup.four, markup.elsewhere].join("");
            for (const scheme of ["light", "dark"] as const) {
              await p.emulateMedia({ colorScheme: scheme });
              for (const at of [0, 120, 200, 600]) {
                await p.setContent(page(css, sheet));
                await p.evaluate((ms) => {
                  for (const animation of document.getAnimations()) {
                    animation.pause();
                    animation.currentTime = ms;
                  }
                }, at);
                await p.locator("#col").screenshot({ path: `${capDir}/${tag}-${scheme}-${at}ms.png` });
              }
            }
            await p.emulateMedia({ colorScheme: null });
          }
        } finally {
          await context.close();
          await reducedContext.close();
        }
      } finally {
        await browser.close();
      }
      expect(problems).toEqual([]);
    },
    120_000
  );
});
