// @vitest-environment jsdom

import { createElement, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { koreanLocale } from "@/testing/koLocale";
import { onEngine } from "@/testkit/markup.browser";
import { MemoryResetPanel } from "./MemoryResetPanel";
import { MemorySettingsSection } from "./MemorySettingsSection";
import { byTestId, click, flush, mount, settings, unmount, WS } from "./memoryTestKit";

// 기억 설정에서 되묻는 두 자리의 단추 (#8126 29번 · 39번). 다른 확인 창과 같다: 「취소」는 테두리가 있는 보조 단추이고, 둘은 오른쪽 끝에 서고, 하려는 일의 단추가 맨 끝이다.
vi.mock("@momo/core/features/memory/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/memory/api")>()),
  resetWorkspaceMemory: vi.fn(),
  getMemorySettings: vi.fn(async () => settings({ workspace: { enabled: false, paused: false, resetEpoch: 0 } })),
  getMemoryNotice: vi.fn(async () => ({
    enabled: false, paused: false, sending: true, resetEpoch: 0,
    summary: { configured: true, provider: { name: "OpenAI", host: "api.openai.com" }, modelId: null },
    embeddings: { model: "multilingual-e5-small", location: "local", sentToProvider: false },
    sends: ["channel_message_text"], neverSends: ["attachments"],
  })),
}));
afterEach(unmount);

const ASKS: [string, () => ReactElement, { open: string; box: string; cancel: string; submit: string }][] = [
  ["기억 초기화", () => createElement(MemoryResetPanel, { workspaceId: WS, canReset: true, offline: false, epoch: 2 }),
    { open: "memory-reset-open", box: "memory-reset-confirm", cancel: "memory-reset-cancel", submit: "memory-reset-submit" }],
  ["기억 켜기", () => createElement(MemorySettingsSection, { workspaceId: WS, offline: false }),
    { open: "memory-workspace-enabled", box: "memory-enable-ask", cancel: "memory-enable-cancel", submit: "memory-enable-confirm" }],
];

describe.skipIf(ENGINES.length === 0)("기억 설정의 확인 단추 (#8126)", () => {
  it.each(ENGINES.flatMap((engine) => ASKS.map(([name, view, ids]) => [engine, name, view, ids] as const)))("%s · %s: 「취소」에 테두리가 있고 단추 둘이 오른쪽 끝에 선다", async (engine, _name, view, ids) => {
    const { host } = mount(view(), { role: "owner", locale: await koreanLocale() });
    for (let i = 0; i < 6; i += 1) await flush();
    click(byTestId(host, ids.open));
    await flush();
    await onEngine(engine, `<div style="padding:16px">${host.innerHTML}</div>`, async (page) => {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        const seen = await page.evaluate((ids) => {
          const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
          const box = at(ids.box);
          const cancel = at(ids.cancel);
          const submit = at(ids.submit).getBoundingClientRect();
          return {
            // 보조 단추의 테두리는 안쪽 그림자로 그린다(`control-edge`). 조용한 단추에는 없다.
            border: /inset/.test(getComputedStyle(cancel).boxShadow),
            end: Math.abs(box.getBoundingClientRect().right - parseFloat(getComputedStyle(box).paddingRight) - submit.right) < 1,
            order: cancel.getBoundingClientRect().right <= submit.left,
          };
        }, ids);
        expect({ width, ...seen }).toEqual({ width, border: true, end: true, order: true });
      }
    });
  }, 60_000);
});
