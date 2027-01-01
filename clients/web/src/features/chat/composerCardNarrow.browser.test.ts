import { createElement as h, createRef, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { IconButton } from "@/design/ui/icon-button";
import { ComposerCard, ComposerSend, ComposerTools } from "./ComposerCard";

// 대화 옆 스레드는 창이 900일 때 폭이 200까지 준다. 거기서도 보내기가 카드 안에 다 서야 한다 (#8126). 한 줄에 다 못 서면 멘션 단추가 먼저
// 접힌다: 글 칸에 @를 쳐도 같은 목록이 열린다. 시계는 다른 길이 없어 끝까지 남는다.
const noop = () => undefined;
const card = (mic: boolean) => renderToStaticMarkup(
  h(ComposerCard, {
    testIdPrefix: "thread-composer",
    inputRef: createRef<HTMLTextAreaElement>(),
    tools: h(ComposerTools, { testIdPrefix: "thread-composer", onPickFiles: noop, onInsertMention: noop, onOpenEmoji: noop, mic, format: { available: true, open: false, hasText: true, onPress: noop } }),
    send: h(ComposerSend, {
      testIdPrefix: "thread-composer", type: "button", disabled: false, label: "보내기", title: "보내기", showsSchedule: true,
      schedule: { gate: { entry: "shown", block: null, lines: null, limitReached: false, secretKey: false }, busy: false, presets: [], zoneLine: "", onOpen: noop, onPickPreset: noop, onPickCustom: noop, onBlockedPress: noop, returnFocus: noop, blockedTitle: null, testIdPrefix: "thread-composer", surface: "thread" },
      // 맥 앱의 마이크(#8098). 자리는 `VoiceMicButton`이 쓰는 단추 그대로다.
      mic: mic ? h(IconButton, { type: "button", label: "말로 쓰기", "data-testid": "thread-composer-mic", children: h("i") } as ComponentProps<typeof IconButton>) : undefined,
    }),
    children: h("p", null, "답글 쓰기"),
  })
);
// 판의 폭과, 거기서 서는 단추. 192는 판의 바닥(`--spacing-pane-sm`)이고 200은 창 900에서 실제로 서는 폭이다.
const PANES = { 320: ["attach", "mention", "emoji", "schedule", "send"], 292: ["attach", "mention", "emoji", "schedule", "send"], 272: ["attach", "emoji", "schedule", "send"], 200: ["attach", "emoji", "schedule", "send"], 192: ["attach", "emoji", "schedule", "send"] };
// 마이크가 서면 한 단추만큼 더 좁다. 가장 좁은 데서는 이모지 단추가 자리를 내준다: 글 칸에 :를 쳐도 같은 것을 찾는다.
const MIC_PANES: typeof PANES = { 320: ["attach", "mention", "emoji", "mic", "schedule", "send"], 292: ["attach", "mention", "emoji", "mic", "schedule", "send"], 272: ["attach", "emoji", "mic", "schedule", "send"], 200: ["attach", "mic", "schedule", "send"], 192: ["attach", "mic", "schedule", "send"] };
const body = (mic: boolean) => Object.keys(PANES).map((width) => `<div data-pane="${width}" style="width:${width}px"><div class="p-3">${card(mic)}</div></div>`).join("");

describe.skipIf(ENGINES.length === 0)("좁은 스레드의 입력칸 (실제 엔진, #8126)", () => {
  it.each(ENGINES.flatMap((engine) => [{ engine, mic: false }, { engine, mic: true }]))("$engine: 판이 가장 좁을 때도 시계와 보내기가 카드 안에 다 선다(마이크 $mic)", async ({ engine, mic }) => {
    const BODY = body(mic);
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
      expect(seen).toEqual(mic ? MIC_PANES : PANES);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
