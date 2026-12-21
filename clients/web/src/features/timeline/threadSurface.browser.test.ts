// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message, RosterMember, ThreadRollup } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { ROW_SPACE } from "@momo/core/features/timeline/divider";
import { THREAD_FACE_OVERLAP, THREAD_FACE_SIZE } from "@momo/core/features/timeline/threadSummary";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { MessageRow } from "./MessageRow";
import { TOOLBAR_CLASS, toolbarItemClass } from "./MessageActions";
import type { BubbleView } from "./bubbleRows";
import { ThreadSummaryLine } from "./ThreadSummary";
import { THREAD_REPLIES_LEAD_CLASS } from "./spacing";

// =============================================================================
// 실제 마크업을 실제 엔진에 올려 잰 스레드 표면 (#4878, owner 10-31).
//
//   (1) 요약 줄의 겹친 얼굴: 한 변 20, 이웃과 −6 겹침(왼쪽 모서리 간격 14), 링은 레이아웃을 밀지 않는다.
//   (2) 스레드 패널의 루트→답글 띠: 뒤집힌 루트 호버 툴바(실제 클래스 `TOOLBAR_CLASS`·`toolbarItemClass`를 뒤집힌
//       위치 `hover-toolbar-straddle-below`에 둔다)가 첫 답글의 **머리 줄**(이름·시각 — 캡처 가드
//       `assertThreadRootHoverToolbar`의 「글자 교차 0」이 세는 `data-row-body` 안)을 가리지 않는다. 띠
//       (`THREAD_REPLIES_LEAD_CLASS`)를 줄이면 이 시험이 실제 엔진에서 붉어진다.
//   (3) 띠를 **더 줄일 수 없는** 이유도 같은 측정이다: 격자의 한 단계 아래(24)는 머리 줄에 닿는다.
//   (4) 말풍선 아래 요약 줄의 글이 잘리지 않는다(#8043): 내 글의 꼬리는 내용 폭으로 줄어드는 칸이다.
// 마크업은 jsdom에서 진짜 `MessageRow`·`ThreadSummaryLine`이 그린 것이다.
// =============================================================================

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const OTHER = "00000000-0000-7000-8000-000000000101";
const THIRD = "00000000-0000-7000-8000-000000000103";
const koLocale = await koreanLocale();
const enLocale = await createAppLocale(
  { readPreference: () => "en-US", writePreference: () => undefined, readDevice: () => ({ languages: ["en-US"], timeZone: "Asia/Seoul" }) },
  { applyLang: () => undefined }
);
const T0 = new Date("2026-10-27T03:00:00Z").getTime();

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() {
      return this.parentElement;
    },
  });
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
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
const directory = makeDirectory([member(ME, "정하윤"), member(OTHER, "김인턴"), member(THIRD, "박서연")]);

function message(id: string, seq: number, author: string, body: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    channelId: CH,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: author,
    type: "text",
    body,
    state: "sent",
    createdAtMs: T0 - 30 * 60_000 + seq,
    ...extra,
  };
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "정하윤", handle: "hayun" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

/** 진짜 컴포넌트를 한 번 그려 마크업을 얻는다. */
function html(node: ReactElement, locale: AppLocale = koLocale): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      createElement(
        LocaleProvider,
        {
          locale,
          children: createElement(
          SessionProvider,
          { value: sessionValue() },
          createElement(
            OpenMemberProfileContext.Provider,
            { value: () => undefined },
            createElement(QueryClientProvider, { client }, node)
          )
          ),
        }
      )
    )
  );
  const out = host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return out;
}

const classesOf = (markup: string) =>
  [...markup.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

function page(css: string, width: number, body: string): string {
  return `<!doctype html><html lang="ko"><head><style>${css}
html, body { margin: 0; }
#col { width: ${width}px; position: relative; }
</style></head><body class="bg-pane text-ink"><div id="col">${body}</div></body></html>`;
}

const rollup: ThreadRollup = {
  replyCount: 3,
  lastReplySeq: 10,
  lastReplyAtMs: T0 - 60_000,
  participantIds: [OTHER, THIRD, ME],
  participantCount: 3,
  unreadReplyCount: 2,
};

/** 스레드 패널의 스크롤 내용: 루트 행(+뒤집힌 호버 툴바) → 답글 목록 머리 → 첫 답글 행. */
function panelMarkup(leadClass: string): string {
  const root = html(
    createElement(MessageRow, {
      message: message("0199aaaa-0000-7000-8000-000000000001", 1, ME, "이번 주 회의록 정리해 줘요", { thread: { reply_count: 2, last_reply_seq: 3, last_reply_at: T0 } }),
      startsGroup: true,
      directory,
      showRollup: false,
    })
  );
  const reply = html(
    createElement(MessageRow, {
      message: message("0199aaaa-0000-7000-8000-000000000002", 2, OTHER, "네, 오늘 안에 올려 둘게요", { rootId: "0199aaaa-0000-7000-8000-000000000001" }),
      startsGroup: true,
      directory,
      showRollup: false,
    })
  );
  const items = ["👍", "✅", "🙏", "↩", "⋯"]
    .map((glyph) => `<button class="${toolbarItemClass}">${glyph}</button>`)
    .join("");
  const bar = `<div data-testid="message-hover-toolbar" class="hover-toolbar-straddle-below ${TOOLBAR_CLASS}">${items}</div>`;
  // 루트 행(<article class="… relative …">) 안에 뒤집힌 툴바를 둔다: 툴바는 행 기준 절대 배치다.
  const rootWithBar = root.replace(/^(<article[^>]*>)/, `$1${bar}`);
  return `<div data-message-scroll-container>${rootWithBar}<div class="${leadClass}" data-testid="thread-replies">${reply}</div></div>`;
}

type Rect = { top: number; bottom: number; left: number; right: number; width: number; height: number };

describe("겹친 얼굴의 기하 (실제 엔진)", () => {
  it.skipIf(ENGINES.length === 0)("한 변 20, 이웃과 −6 겹침(모서리 간격 14), 링은 자리를 밀지 않는다", async () => {
    const markup = html(createElement(ThreadSummaryLine, { rollup, directory, onOpen: () => undefined }));
    const css = await compileTokensCss(classesOf(markup));
    const playwright = await import("playwright");
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        const p = await (await browser.newContext({ viewport: { width: 800, height: 600 } })).newPage();
        await p.setContent(page(css, 360, markup));
        const m = await p.evaluate(() => {
          const rect = (el: Element): Rect => {
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
          };
          const faces = [...document.querySelectorAll<HTMLElement>('[data-testid="thread-face"]')];
          return {
            faces: faces.map((f) => ({ ...rect(f), shadow: getComputedStyle(f).boxShadow, radius: getComputedStyle(f).borderTopLeftRadius })),
            group: rect(document.querySelector('[data-testid="thread-faces"]')!),
            count: rect(document.querySelector('[data-testid="thread-count"]')!),
          };
        });
        const at = `${engine}`;
        expect(m.faces, at).toHaveLength(3);
        for (const f of m.faces) {
          expect(f.width, `${at} 얼굴 폭`).toBeCloseTo(THREAD_FACE_SIZE.web, 1);
          expect(f.height, `${at} 얼굴 높이`).toBeCloseTo(THREAD_FACE_SIZE.web, 1);
          expect(f.shadow, `${at} 링`).toContain("2px");
        }
        expect(m.faces[1].left - m.faces[0].left, `${at} 둘째 얼굴 간격`).toBeCloseTo(THREAD_FACE_SIZE.web - THREAD_FACE_OVERLAP, 1);
        expect(m.faces[2].left - m.faces[1].left, `${at} 셋째 얼굴 간격`).toBeCloseTo(THREAD_FACE_SIZE.web - THREAD_FACE_OVERLAP, 1);
        // 세 얼굴이 차지하는 폭 = 20·3 − 6·2. 링은 박스 그림자라 이 폭에 들지 않는다.
        expect(m.group.width, `${at} 얼굴 묶음 폭`).toBeCloseTo(THREAD_FACE_SIZE.web * 3 - THREAD_FACE_OVERLAP * 2, 1);
        expect(m.count.left, `${at} 글은 얼굴 묶음 오른쪽`).toBeGreaterThanOrEqual(m.group.right);
      } finally {
        await browser.close();
      }
    }
  });
});

describe("스레드 패널의 루트→답글 띠 (실제 엔진)", () => {
  it.skipIf(ENGINES.length === 0)(
    "뒤집힌 루트 툴바가 첫 답글의 머리 줄(이름·시각)을 가리지 않고, 띠는 그 여유가 4~12인 가장 작은 격자 값이다",
    async () => {
      // 세 띠(실제 값 · 한 단계 아래 · 앞 판)를 한 번 컴파일한 CSS로, 엔진마다 브라우저 한 대로 잰다.
      // (띠마다 컴파일 · 브라우저 기동을 되풀이하면 부하가 높을 때 5초 상한을 넘는다.)
      const LEADS = [THREAD_REPLIES_LEAD_CLASS, "pt-6", "pt-row"];
      const markups = new Map(LEADS.map((lead) => [lead, panelMarkup(lead)]));
      const css = await compileTokensCss([...markups.values()].flatMap(classesOf));
      const playwright = await import("playwright");
      const measured = new Map<string, { engine: string; slack: number; lead: number; blank: number; barTopInRoot: boolean }[]>(LEADS.map((lead) => [lead, []]));
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const leadClass of LEADS) {
            const markup = markups.get(leadClass)!;
            const p = await (await browser.newContext({ viewport: { width: 800, height: 600 } })).newPage();
            await p.setContent(page(css, 320, markup));
            const m = await p.evaluate(() => {
              const rect = (el: Element): Rect => {
                const r = el.getBoundingClientRect();
                return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
              };
              const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="timeline-message"]')];
              const bodies = [...document.querySelectorAll<HTMLElement>("[data-row-body]")];
              // `data-row-body`의 첫 줄이 머리 줄(이름·시각)이다: 그 윗변이 첫 답글의 첫 글자 줄이다.
              return {
                rootRow: rect(rows[0]),
                replyRow: rect(rows[1]),
                rootBody: rect(bodies[0]),
                replyBody: rect(bodies[1]),
                bar: rect(document.querySelector('[data-testid="message-hover-toolbar"]')!),
              };
            });
            measured.get(leadClass)!.push({
              engine,
              // 툴바 아랫변과 첫 답글 머리 줄 윗변의 여유(px). 음수면 가린다.
              slack: m.replyBody.top - m.bar.bottom,
              lead: m.replyRow.top - m.rootRow.bottom,
              // 루트 글 끝에서 첫 답글 머리 줄까지의 빈 공간(= 루트 아래 패딩 + 띠 + 묶음 머리 패딩).
              blank: m.replyBody.top - m.rootBody.bottom,
              barTopInRoot: m.bar.top < m.rootRow.bottom,
            });
            await p.close();
          }
        } finally {
          await browser.close();
        }
      }
      const slack = (leadClass: string) => measured.get(leadClass)!;

      for (const r of slack(THREAD_REPLIES_LEAD_CLASS)) {
        expect(r.barTopInRoot, `${r.engine} 툴바 윗변이 루트 행 안(뒤집힘)`).toBe(true);
        expect(r.lead, `${r.engine} 띠 높이`).toBeCloseTo(32, 1);
        expect(r.slack, `${r.engine} 툴바가 첫 답글 머리 줄을 가린다`).toBeGreaterThanOrEqual(4);
        expect(r.slack, `${r.engine} 띠가 툴바보다 12 넘게 크다 — 더 줄일 수 있는 값이다`).toBeLessThanOrEqual(12);
        // 루트 글 끝 → 첫 답글 머리 줄: 6 + 32 + 12. 타임라인의 묶음 사이(18)에 툴바 띠(32)를 더한 값이다.
        expect(r.blank, `${r.engine} 빈 공간`).toBeCloseTo(ROW_SPACE.betweenGroups + 32, 1);
      }
      // 한 단계 아래(24)는 이 판정을 못 지난다: 가장 작은 값이라는 말의 증거다.
      for (const r of slack("pt-6")) {
        expect(r.slack, `${r.engine} pt-6은 여유 4를 못 만든다`).toBeLessThan(4);
      }
      // 앞 판처럼 띠를 6(`pt-row`)으로 줄이면 툴바가 머리 줄을 덮는다.
      for (const r of slack("pt-row")) {
        expect(r.slack, `${r.engine} pt-row는 첫 답글 머리를 덮는다`).toBeLessThan(0);
      }
    }
  );
});

describe("말풍선 아래 요약 줄의 폭 (실제 엔진, #8043)", () => {
  const bubble = (side: BubbleView["side"]): BubbleView => ({
    side,
    shape: "single",
    joins: [],
    showTime: true,
    showName: false,
    avatarSize: side === "other" ? 28 : 0,
    flush: false,
  });
  const BODIES = { short: "네", long: "배포 노트 초안을 올려 뒀으니 오늘 안에 한 번씩 읽어 주세요. ".repeat(3) };
  // 사전에 아직 이 문구가 없는 다섯 언어(지금은 영어로 선다)의 길이 표본이다. 제품 문구가 아니다.
  const LENGTH_SAMPLES = [
    ["返信1,234件", "新しい返信120件"],
    ["1,234 条回复", "120 条新回复"],
    ["1,234 則回覆", "120 則新回覆"],
    ["1,234 respuestas", "120 respuestas nuevas"],
    ["1 234 réponses", "120 nouvelles réponses"],
  ];
  const rowMarkup = (side: BubbleView["side"], body: string, unread: number | undefined, locale: AppLocale) =>
    html(
      createElement(MessageRow, {
        message: message("0199aaaa-0000-7000-8000-000000000011", 1, side === "mine" ? ME : OTHER, body, {
          thread: {
            reply_count: 1234,
            last_reply_seq: 9,
            last_reply_at: T0,
            participant_ids: [OTHER, THIRD, ME],
            ...(unread === undefined ? {} : { unread_reply_count: unread }),
          },
        }),
        startsGroup: true,
        bubble: bubble(side),
        directory,
        onOpenThread: () => undefined,
      }),
      locale
    );

  it.skipIf(ENGINES.length === 0)(
    "짧은 · 긴 말풍선, 1280 · 390, 가장 긴 문구에서 「답글 N개」와 칩이 다 보이고, 줄의 시작 · 끝 자리는 그대로다",
    async () => {
      const rows: string[] = [];
      for (const side of ["mine", "other"] as const) {
        for (const [size, body] of Object.entries(BODIES)) {
          for (const unread of [undefined, 120]) {
            const at = `${side} ${size} ${unread === undefined ? "칩 없음" : "칩"}`;
            const en = rowMarkup(side, body, unread, enLocale);
            rows.push(`<div data-case="${at} ko">${rowMarkup(side, body, unread, koLocale)}</div>`, `<div data-case="${at} en">${en}</div>`);
            LENGTH_SAMPLES.forEach(([count, chip]) => rows.push(`<div data-case="${at} ${count}" data-count="${count}" data-chip="${chip}">${en}</div>`));
          }
        }
      }
      const markup = rows.join("");
      const css = await compileTokensCss(classesOf(markup));
      const playwright = await import("playwright");
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const width of [1280, 390]) {
            const p = await (await browser.newContext({ viewport: { width, height: 800 } })).newPage();
            await p.setContent(page(css, width, markup));
            const measured = await p.evaluate(() =>
              [...document.querySelectorAll<HTMLElement>("[data-case]")].map((box) => {
                const part = (id: string) => box.querySelector<HTMLElement>(`[data-testid="${id}"]`);
                const count = part("thread-count")!;
                const chip = part("thread-unread-chip");
                if (box.dataset.count !== undefined) count.textContent = box.dataset.count;
                if (box.dataset.chip !== undefined && chip !== null) chip.textContent = box.dataset.chip;
                // 줄이지 않은 제 폭: 같은 칸에 띄운 사본이 말한다.
                const missing = (el: HTMLElement) => {
                  const free = el.cloneNode(true) as HTMLElement;
                  free.style.cssText = "position:absolute;width:max-content;max-width:none;white-space:nowrap";
                  el.after(free);
                  const natural = free.getBoundingClientRect().width;
                  free.remove();
                  return Math.max(0, natural - el.getBoundingClientRect().width);
                };
                const row = box.querySelector(".bubble-row")!.getBoundingClientRect();
                const line = part("thread-anchor")!.getBoundingClientRect();
                return {
                  at: box.dataset.case!,
                  sample: box.dataset.count !== undefined,
                  button: part("thread-anchor")!.tagName,
                  missing: missing(count) + (chip === null ? 0 : missing(chip)),
                  start: line.left - row.left,
                  end: row.right - line.right,
                };
              })
            );
            expect(measured).toHaveLength(rows.length);
            for (const m of measured) {
              const at = `${engine} ${width} ${m.at}`;
              expect.soft(m.button, at).toBe("BUTTON");
              // 길이 표본은 글꼴이 넓은 기계에서 390 칸을 꽉 채울 수 있다: 그때(양쪽 여백 16에서 단추의 안 여백 4만큼 바깥)만 줄어도 된다.
              const full = m.sample && Math.abs(Math.min(m.start, m.end) - 12) < 0.1;
              if (!full) expect.soft(m.missing, `${at}: 잘린 폭`).toBeLessThan(0.1);
              // 글 시작 선 64 · 끝 선 28에서 단추의 안 여백 4만큼 바깥이다.
              if (m.at.startsWith("mine")) expect.soft(m.end, `${at}: 오른쪽 끝`).toBeCloseTo(24, 1);
              else expect.soft(m.start, `${at}: 왼쪽 시작`).toBeCloseTo(60, 1);
              expect.soft(Math.min(m.start, m.end), `${at}: 칸 안`).toBeGreaterThanOrEqual(0);
            }
          }
        } finally {
          await browser.close();
        }
      }
    },
    60_000
  );
});
