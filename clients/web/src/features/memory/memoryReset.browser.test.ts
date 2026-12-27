// @vitest-environment jsdom

import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { koreanLocale } from "@/testing/koLocale";
import { onEngine } from "@/testkit/markup.browser";
import { MemoryResetPanel } from "./MemoryResetPanel";
import { byTestId, click, flush, mount, unmount, WS } from "./memoryTestKit";

// 「기억 초기화」를 되묻는 자리의 단추 (#8126 29번). 다른 확인 창과 같다: 「취소」는 테두리가 있는 보조 단추이고, 둘은 오른쪽 끝에 서고, 지우는 단추가 맨 끝이다.
vi.mock("@momo/core/features/memory/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@momo/core/features/memory/api")>()), resetWorkspaceMemory: vi.fn() }));
afterEach(unmount);

describe.skipIf(ENGINES.length === 0)("기억 초기화의 확인 단추 (#8126)", () => {
  it.each(ENGINES)("%s: 「취소」에 테두리가 있고 단추 둘이 오른쪽 끝에 선다", async (engine) => {
    const { host } = mount(createElement(MemoryResetPanel, { workspaceId: WS, canReset: true, offline: false, epoch: 2 }), { role: "owner", locale: await koreanLocale() });
    click(byTestId(host, "memory-reset-open"));
    await flush();
    await onEngine(engine, `<div style="padding:16px">${host.innerHTML}</div>`, async (page) => {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        const seen = await page.evaluate(() => {
          const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
          const form = at("memory-reset-confirm").getBoundingClientRect();
          const cancel = at("memory-reset-cancel");
          const submit = at("memory-reset-submit").getBoundingClientRect();
          return {
            // 보조 단추의 테두리는 안쪽 그림자로 그린다(`control-edge`). 조용한 단추에는 없다.
            border: /inset/.test(getComputedStyle(cancel).boxShadow),
            end: Math.abs(form.right - submit.right) < 1,
            order: cancel.getBoundingClientRect().right <= submit.left,
          };
        });
        expect({ width, ...seen }).toEqual({ width, border: true, end: true, order: true });
      }
    });
  }, 60_000);
});
