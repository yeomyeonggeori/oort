// @vitest-environment jsdom
// #7458 (mcp-U8 · ADR-0216 D24 · W7/S11): 실제 브라우저(Chromium)에서 밝게·어둡게·400px 좁은 폭의
// 업무 상세 요청 칸(「명령줄에서 만듦」 1개 · 잘린 조작 0개 · 키보드 이동)을 검증하고 캡처한다.

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { RosterMember } from "@momo/core/lib/api";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { WorkItemDetail } from "./WorkItemDetail";
import { EMPTY_EXTRAS } from "./workItemDetailModel";

const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const T0 = Date.UTC(2026, 11, 15, 3, 0);

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;

function member(id: string, displayName: string): RosterMember {
  return {
    id,
    workspaceId: "w",
    kind: "human",
    status: "active",
    displayName,
    handle: displayName,
    role: "member",
    channelCount: 1,
    channelIds: ["ch-1"],
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function detailHtml(): string {
  const directory = makeDirectory([member(ME, "멤버 하나"), member(PEER, "멤버 둘")]);
  const item: WorkItem = {
    id: "wi-7458",
    number: 142,
    title: "명령줄에서 만든 업무 상세 요청 칸 확인",
    homeChannelId: "ch-1",
    status: "planned",
    assigneeMemberId: ME,
    doerMemberId: null,
    requestedByMemberId: PEER,
    onBehalfOfMemberId: PEER,
    createdAtMs: T0,
    closedAtMs: null,
    pendingHandoff: false,
    participants: [],
    dots: { inProgress: false, approvalRequested: false },
    createdVia: "dev",
  };

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const node = createElement(
    MemoryRouter,
    null,
    createElement(
      QueryClientProvider,
      { client },
      createElement(WorkItemDetail, {
        item,
        extras: EMPTY_EXTRAS,
        directory,
        selfMemberId: ME,
        channelName: "채널-하나",
        onClose: () => undefined,
      }),
    ),
  );
  act(() => root.render(createElement(LocaleProvider, { locale: koLocale, children: node })));
  const html = host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return html;
}

const classesOf = (html: string) =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

function pageHtml(css: string, width: number, theme: "light" | "dark", html: string): string {
  return `<!doctype html><html lang="ko" data-theme="${theme}"><head><style>${css}
html, body { margin: 0; }
#frame { width: ${width}px; min-height: 520px; display: flex; flex-direction: column; }
</style></head><body class="bg-pane text-ink"><div id="frame">${html}</div></body></html>`;
}

describe.skipIf(ENGINES.length === 0)("업무 상세 요청 칸 「명령줄에서 만듦」 브라우저 기하 (#7458)", () => {
  beforeAll(async () => {
    koLocale = await koreanLocale();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  it.each(ENGINES)("%s: 밝게·어둡게·400px 좁은 폭에서 요청 표식 1개, 잘린 조작 0개, 키보드 이동이 된다", async (engineName) => {
    const html = detailHtml();
    const css = await compileTokensCss(classesOf(html));
    const pw = await import("playwright");
    const browser = await pw[engineName].launch({ headless: true });
    const captureDir = process.env.CAPTURE_WORK_ITEM_VIA_DIR;
    if (captureDir) mkdirSync(captureDir, { recursive: true });

    try {
      const scenes: Array<{ name: string; width: number; theme: "light" | "dark" }> = [
        { name: "workitem-7458-light.png", width: 720, theme: "light" },
        { name: "workitem-7458-dark.png", width: 720, theme: "dark" },
        { name: "workitem-7458-narrow-400.png", width: 400, theme: "light" },
      ];

      for (const scene of scenes) {
        const ctx = await browser.newContext({
          viewport: { width: scene.width, height: 640 },
          colorScheme: scene.theme,
        });
        const p = await ctx.newPage();
        await p.setContent(pageHtml(css, scene.width, scene.theme, html), { waitUntil: "load" });

        // 키보드 Tab 이동으로 닫기 조작에 초점이 닿는지 확인한다.
        // WebKit(macOS)은 Tab이 버튼을 건너뛰므로 Alt+Tab으로 컨트롤을 돈다.
        await p.keyboard.press(engineName === "webkit" ? "Alt+Tab" : "Tab");

        const metrics = await p.evaluate(() => {
          const frame = document.getElementById("frame")!;
          const frameRect = frame.getBoundingClientRect();
          const req = document.querySelector<HTMLElement>('[data-testid="prop-request"]');
          const markers = [...document.querySelectorAll<HTMLElement>('[data-marker="cli"]')];
          const closeBtn = document.querySelector<HTMLElement>('[data-testid="work-item-close"]');
          const reqRect = req?.getBoundingClientRect();
          const closeRect = closeBtn?.getBoundingClientRect();
          return {
            markerCount: markers.length,
            textMatches: req?.textContent?.match(/명령줄에서 만듦/g)?.length ?? 0,
            horizontalOverflow: frame.scrollWidth > frame.clientWidth + 0.5,
            reqClipped: !reqRect || reqRect.right > frameRect.right + 0.5 || reqRect.width < 1,
            closeClipped: !closeRect || closeRect.right > frameRect.right + 0.5 || closeRect.left < frameRect.left - 0.5,
            closeFocused: document.activeElement === closeBtn,
          };
        });

        expect(metrics.markerCount, scene.name).toBe(1);
        expect(metrics.textMatches, scene.name).toBe(1);
        expect(metrics.horizontalOverflow, scene.name).toBe(false);
        expect(metrics.reqClipped, scene.name).toBe(false);
        expect(metrics.closeClipped, scene.name).toBe(false);
        expect(metrics.closeFocused, scene.name).toBe(true);

        if (captureDir && engineName === "chromium") {
          await p.locator("#frame").screenshot({ path: join(captureDir, scene.name) });
        }
        await ctx.close();
      }
    } finally {
      await browser.close();
    }
  }, 30_000);
});
