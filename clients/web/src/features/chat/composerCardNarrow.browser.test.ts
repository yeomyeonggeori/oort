import { createElement as h, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { ComposerCard, ComposerSend, ComposerTools } from "./ComposerCard";

// 대화 옆 스레드는 창이 900일 때 폭이 200까지 준다. 거기서도 보내기가 카드 안에 다 서야 한다 (#8126). 한 줄에 다 못 서면 멘션 단추가 먼저
// 접힌다: 글 칸에 @를 쳐도 같은 목록이 열린다. 시계는 다른 길이 없어 끝까지 남는다.
const noop = () => undefined;
const CARD = renderToStaticMarkup(
  h(ComposerCard, {
    testIdPrefix: "thread-composer",
    inputRef: createRef<HTMLTextAreaElement>(),
    tools: h(ComposerTools, { testIdPrefix: "thread-composer", onPickFiles: noop, onInsertMention: noop, onOpenEmoji: noop, format: { available: true, open: false, hasText: true, onPress: noop } }),
    send: h(ComposerSend, {
      testIdPrefix: "thread-composer", type: "button", disabled: false, label: "보내기", title: "보내기", showsSchedule: true,
      schedule: { gate: { entry: "shown", block: null, lines: null, limitReached: false, secretKey: false, routingNote: false }, busy: false, presets: [], zoneLine: "", onOpen: noop, onPickPreset: noop, onPickCustom: noop, onBlockedPress: noop, returnFocus: noop, blockedTitle: null, testIdPrefix: "thread-composer", surface: "thread" },
    }),
    children: h("p", null, "답글 쓰기"),
  })
);
// 판의 폭과, 거기서 서는 단추. 192는 판의 바닥(`--spacing-pane-sm`)이고 200은 창 900에서 실제로 서는 폭이다.
const PANES = { 320: ["attach", "mention", "emoji", "schedule", "send"], 292: ["attach", "mention", "emoji", "schedule", "send"], 272: ["attach", "emoji", "schedule", "send"], 200: ["attach", "emoji", "schedule", "send"], 192: ["attach", "emoji", "schedule", "send"] };
const BODY = Object.keys(PANES).map((width) => `<div data-pane="${width}" style="width:${width}px"><div class="p-3">${CARD}</div></div>`).join("");

describe.skipIf(ENGINES.length === 0)("좁은 스레드의 입력칸 (실제 엔진, #8126)", () => {
  it.each(ENGINES)("%s: 판이 가장 좁을 때도 시계와 보내기가 카드 안에 다 선다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
      const classes = [...BODY.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1]!.replaceAll("&amp;", "&").replaceAll("&gt;", ">").split(/\s+/));
      await page.setContent(`<!doctype html><html lang="ko"><head><style>${await compileTokensCss(classes)} body{margin:0}</style></head><body>${BODY}</body></html>`);
      const seen = await page.evaluate(() =>
        Object.fromEntries([...document.querySelectorAll<HTMLElement>("[data-pane]")].map((pane) => {
          const card = pane.querySelector("[data-composer-frame]")!.getBoundingClientRect();
          const buttons = [...pane.querySelectorAll('[data-testid="thread-composer-actions"] button')].filter((el) => el.getBoundingClientRect().width > 0);
          let end = card.left;
          return [pane.dataset.pane, buttons.map((el) => {
            const box = el.getBoundingClientRect();
            const fits = box.left >= end && box.right <= card.right && Math.round(box.width) === 34;
            end = box.right;
            return `${el.getAttribute("data-testid")!.replace(/^(thread-)?composer-|-trigger$/g, "")}${fits ? "" : " 삐져나옴"}`;
          })];
        }))
      );
      expect(seen).toEqual(PANES);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
