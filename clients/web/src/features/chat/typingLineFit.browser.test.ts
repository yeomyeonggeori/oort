import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, serveStaticAssets } from "@/testing/browserRig";

// 실제 Virtuoso가 쓰는 칸과 그 앞 글의 좌표를 함께 잰다. 가짜 서버는 쓰지 않는다.
const harness = `
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SessionProvider } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { Timeline } from "@/features/timeline/Timeline";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { recordTyping, clearTyping } from "./typingStore";

const query = new URLSearchParams(location.search);
const id = n => "00000000-0000-7000-8000-" + String(n).padStart(12,"0");
const [ws, ch, me, a, b] = [1, 2, 3, 4, 5].map(id);
const people = [me, a, b].map((id, i) => ({
  id, workspaceId: ws, kind: "human", status: "active", role: "member", channelIds: [ch], capabilities: [],
  displayName: ["나", "윤서", "가람"][i], handle: String(i)
}));
const session = { workspaceId: ws, session: { member: people[0] }, realtime: null, connStatus: "connected" };
const directory = makeDirectory(people);
const now = Date.now();
const base = Math.floor(now / 60000) * 60000;
const phrases = ["배송표는 문 옆에 뒀어요", "열두 상자예요", "좋아요", "차는 세 시에 와요", "확인했어요"];
function post(seq, authorMemberId, createdAtMs) {
  return {id: id(100 + seq), channelId: ch, seq, hlcTs: seq, hlcCount: 0, type: "text",
    body: phrases[seq % phrases.length], state: "sent", authorMemberId, createdAtMs};
}
let messages = Array.from({length: 60}, (_, i) => post(i+1,
  i === 59 && query.has("group") ? a : i % 2 ? me : b,
  i < 56 ? base - 86400000 + i : base + i));
const actions = {myMemberId: me, onToggleReaction() {}, onTogglePin() {}, async onEditMessage(){}, async onDeleteMessage(){}};
const root = createRoot(document.getElementById("root"));
const client = new QueryClient();
koreanLocale().then(locale => {
  function draw() {
    root.render(<MemoryRouter><SessionProvider value={session}><QueryClientProvider client={client}>
      <OpenMemberProfileContext.Provider value={() => undefined}><LocaleProvider locale={locale}><Timeline messages={messages} actions={actions} directory={directory}
        channelKind="public" reachedStart status="ready" messageLayout={query.has("row") ? "row" : "bubble"} />
      </LocaleProvider></OpenMemberProfileContext.Provider></QueryClientProvider></SessionProvider></MemoryRouter>);
  }
  window.typeAt = n => recordTyping({type:"ephemeral.typing", v:1, ts:base+(messages.length-59)*100+n,
    payload:{workspace_id:ws,channel_id:ch,member_id:[a,b][n],expires_at:Date.now()+6000}});
  window.arrive = () => {
    const at = base+(messages.length-59)*100+50;
    clearTyping(ch,a,at);
    messages = [...messages, post(messages.length+1,a,at)];
    draw();
  };
  draw();
});
`;

declare global {
  interface Window { typeAt(n: number): void; arrive(): void }
}

let js: string;
let css: string;
const html = `<!doctype html><html lang="ko"><head><link rel="stylesheet" href="/app.css">
<style>html,body,#root{height:100%;margin:0}</style></head>
<body class="bg-pane text-ink"><div id="root"></div><script src="/app.js"></script></body></html>`;

beforeAll(async () => {
  const { build } = await import("esbuild");
  const result = await build({
    stdin: { contents: harness, loader: "tsx", resolveDir: resolve("src/features/chat") },
    alias: { "@": resolve("src"), "@momo/core": resolve("../../packages/momo-core/src") },
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
    // 이 시험은 기본 테마의 tokens.css를 직접 싣는다. Vite의 팔레트 탐색은 esbuild에 없다.
    banner: { js: "var __glob = () => ({});" },
    define: { "import.meta.glob": "__glob", "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/app.js") },
    write: false, bundle: true, minify: true, platform: "browser", jsx: "automatic", format: "iife",
  });
  js = result.outputFiles[0].text;
  const sources = ["Timeline.tsx", "FloatingDay.tsx", "MessageRow.tsx", "MessageBody.tsx", "TypingSlot.tsx", "UnreadPill.tsx",
    "spacing.ts", "../agents/RespondingIndicator.tsx"];
  css = await compileTokensCss(["bg-pane", "text-ink", "[&:not([data-placed])]:invisible",
    ...sources.flatMap(file => readFileSync(resolve("src/features/timeline", file), "utf8").split(/[^\w:/-]+/))]);
}, 60_000);

describe("작성 중 다음 칸", () => {
  it("실제 목록과 글자·간격·동작 스타일을 같이 묶는다", () => {
    expect(js).toContain("typing-row");
    for (const name of ["typing-dots", "typing-grow", "bubble-shape", "leading-relaxed", "talk-fill"]) expect(css).toContain(name);
  });
  it.skipIf(!ENGINES.length)("점 셋에서 한 줄 글로 바뀌어도 같은 칸, 이전 글과 올려 읽던 위치 모두 0px", async () => {
    const server = await serveStaticAssets({
      "/": { body: html, contentType: "text/html; charset=utf-8" },
      "/app.js": { body: js, contentType: "text/javascript; charset=utf-8" },
      "/app.css": { body: css, contentType: "text/css; charset=utf-8" },
    });
    const shots = process.env.TYPING_SHOTS;
    if (shots) mkdirSync(shots, { recursive: true });
    try {
      for (const name of ENGINES) {
        const browser = await acquireBrowser(name);
        try {
          for (const width of [1280, 390]) for (const theme of ["light", "dark"] as const) {
            const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: theme,
              reducedMotion: theme === "dark" ? "reduce" : "no-preference" });
            const shot = async (scene: string) => {
              if (shots) await page.screenshot({ path: join(shots, [name, width, theme, scene].join("-") + ".png") });
            };
            for (const layout of ["bubble", "row"]) {
              await page.goto(server.origin + "/?" + layout + (width === 390 ? "&group" : ""));
              await page.waitForSelector('[data-testid="timeline-virtuoso"][data-placed]');
              if (theme === "dark") await page.addStyleTag({ content: "html { font-size: 125% }" });
              await page.waitForTimeout(400);
              if (layout === "bubble") await shot("date");
              await page.evaluate(() => window.typeAt(0));
              const dots = page.locator('[data-testid="typing-row"]');
              await dots.waitFor();
              await page.waitForTimeout(400);
              if (layout === "bubble") await shot("one");
              const slot = await dots.evaluateHandle(el => el.closest("[data-item-index]")!);
              const position = () => page.evaluate(() => ({
                top: document.querySelector('[data-seq="60"]')!.getBoundingClientRect().top,
                scroll: document.querySelector('[data-testid="timeline-virtuoso"]')!.scrollTop,
              }));
              const before = await position();
              const box = await dots.boundingBox();
              expect(box).not.toBeNull();
              await page.evaluate(() => window.arrive());
              const text = page.locator('[data-seq="61"]');
              await text.waitFor();
              await page.waitForTimeout(400);
              expect(await text.evaluate((el, previous) => el.closest("[data-item-index]") === previous, slot)).toBe(true);
              expect(await text.boundingBox()).toEqual(box);
              expect(await position()).toEqual(before);
              await page.evaluate(() => { window.typeAt(0); window.typeAt(1); });
              await page.waitForTimeout(450);
              expect(await dots.count()).toBe(2);
              if (layout === "bubble") await shot("two");
              await page.mouse.move(width / 2, 400);
              await page.mouse.wheel(0, -900);
              await page.waitForSelector('[data-testid="floating-day"]');
              await page.waitForSelector('[data-testid="jump-latest"] [data-testid="typing-faces"]');
              if (layout === "bubble") await shot("above");
              const anchor = await page.evaluate(() => {
                const row = Array.from(document.querySelectorAll<HTMLElement>("[data-seq]")).find(el => el.getBoundingClientRect().top >= 150)!;
                return { seq: row.dataset.seq, y: row.getBoundingClientRect().top };
              });
              await page.evaluate(() => window.arrive());
              await page.waitForTimeout(400);
              expect(await page.locator('[data-seq="' + anchor.seq + '"]').evaluate(el => el.getBoundingClientRect().top)).toBe(anchor.y);
            }
            await page.close();
          }
        } finally { await browser.close(); }
      }
    } finally { await server.close(); }
  }, 150_000);
});
