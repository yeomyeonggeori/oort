// clients/web에서 DM_SHOTS를 지정하고 node gates/gate-agent-dm.mjs 로 실행한다.
// 서버와 계정은 쓰지 않는다. 앱의 격자, 실제 말풍선, 진행 읽기, 알약과 옆 자리를 함께 올린다.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright";
import { createServer } from "vite";

const fixture = String.raw`
import "@/lib/coreHost";
import "@/design/tokens.css";
import React, { useRef } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { SessionProvider } from "@/app/session";
import { AgentWorkingRail } from "@/features/agents/AgentWorkingRail";
import { AgentDm, useAgentDmSide } from "@/features/chat/AgentDm";
import { Composer } from "@/features/chat/Composer";
import { DayDivider, MessageRow } from "@/features/timeline/MessageRow";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";

const key = n => "00000000-0000-7000-8000-" + String(n).padStart(12, "0");
const workspaceId = key(1), channelId = key(2), now = Date.now();
const roster = ["나", "코메토"].map((displayName, i) => ({
  id: key(3 + i), workspaceId, displayName, kind: i ? "agent" : "human", status: "active",
  defaultIdentity: !!i, handle: i ? "cometto" : "me", channelCount: 1, channelIds: [channelId],
  capabilities: [], createdAtMs: now, updatedAtMs: now,
}));
const [me, peer] = roster, directory = makeDirectory(roster);
const session = { workspaceId, session: { member: me }, realtime: null, connStatus: "connected" };
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
client.setQueryData(["roster", workspaceId], roster);
const channel = { id: channelId, workspaceId, kind: "dm", muted: false, memberIds: [me.id, peer.id] };
client.setQueryData(["channels", workspaceId], [channel]);
const messages = ["이번 주 회의에서 어떤 이야기를 나눴어?", "대화 목록 정리와 새 알림 설정을 이야기했어요.",
  "결정한 게 있어?", "읽지 않은 대화를 위에 모아 보기로 했어요. 알림을 끈 대화는 원래 자리에 두고요.",
  "그럼 남은 일은?", "알림을 다시 켤 때의 순서를 정하면 돼요.", "남은 일을 회의록에 정리해 줘."].map((body, i) => ({
  id: key(10+i), channelId, seq: i+1, hlcTs: i+1, hlcCount: 0, authorMemberId: roster[i%2].id,
  type: "text", body, state: "sent", createdAtMs: now - (10-i)*60000,
}));
const run = { id: key(30), channelId, agentMemberId: peer.id, triggerMessageId: messages.at(-1).id, phase: "running",
  status: "running", leaseState: "live", stepCount: 1, ahead: [], createdAtMs: now-125000, startedAtMs: now-121000,
  updatedAtMs: now, lastEventAtMs: now, latestStage: "회의록 정리 중" };
const request = window.fetch.bind(window);
window.fetch = (url, options) => {
  const path = new URL(url.url || url, location.href).pathname;
  if (!path.startsWith("/v1/")) return request(url, options);
  return Promise.resolve(Response.json(path.includes("/agent-runs/progress") ? { runs: [run] } : { approvals: [], rows: [] }));
};
function Room() {
  const region = useRef(null);
  const side = useAgentDmSide(region, me.id, false);
  return <div className="app-shell">
    <div className="sidebar-drawer"><div className="p-6 font-semibold">코메토</div></div>
    <main className="app-pane flex min-h-0 min-w-0 flex-col">
      <div className="chat-region flex min-h-0 flex-1 flex-col" data-talk-lane="" data-agent-side={side.open ? "" : undefined} ref={region}>
        <header className="channel-head flex min-w-0 flex-wrap items-center gap-y-1 py-row-fixed">
          <div className="channel-head-main flex items-center gap-2"><div className="channel-head-body flex items-center gap-2">
            <AgentDm peer={peer} channelId={channelId} directory={directory} messages={messages} live side={side}
              name={peer.displayName} readingUp={false} profile={<h1 className="channel-head-title">{peer.displayName}</h1>} />
          </div></div>
        </header>
        <div className="timeline-scroller min-h-0 flex-1 overflow-y-auto">
          <div className="talk-head-space" />
          <DayDivider atMs={messages[0].createdAtMs} nowMs={now} withTime={side.open} />
          {messages.map((message,i) => <div className="bubble-lane" key={message.id}>
            <MessageRow message={message} directory={directory} startsGroup railSpeaks agentSide={side.open}
              bubble={{ side: i%2 ? "other" : "mine", shape: "single", joins: [], showTime: true, showName: false, avatarSize: i%2 ? 36 : 0, flush: false }} />
          </div>)}
        </div>
        <Composer workspaceId={workspaceId} channelId={channelId} directory={directory}
          channel={channel} channels={[channel]} channelLabel={peer.displayName} recipient="person"
          dmAgent={peer} answersInTalk agentCompanion quote={null} onCancelQuote={() => {}} onSend={() => {}} />
      </div>
    </main>
  </div>;
}
koreanLocale().then(locale => createRoot(document.getElementById("root")).render(
  <LocaleProvider locale={locale}><QueryClientProvider client={client}><MemoryRouter>
    <SessionProvider value={session}><OpenMemberProfileContext.Provider value={() => undefined}>
      <AgentWorkingRail /><Room />
    </OpenMemberProfileContext.Provider></SessionProvider>
  </MemoryRouter></QueryClientProvider></LocaleProvider>
));
`;

assert(!process.env.CODEX_SANDBOX, "브라우저는 격리 밖에서 실행해요.");
assert(process.env.DM_SHOTS, "DM_SHOTS에 캡처를 둘 폴더를 지정해요.");
const output = resolve(process.env.DM_SHOTS);
await mkdir(output, { recursive: true });
const modulePath = "/dm-scene.tsx";
const server = await createServer({
  server: { host: "127.0.0.1", port: 0, hmr: false, open: false },
  plugins: [{
    name: "agent-dm-scene", enforce: "pre",
    resolveId(id) { if (id === modulePath) return resolve("src/dm-scene.tsx"); },
    load(id) { if (id === resolve("src/dm-scene.tsx")) return fixture; },
  }],
});
const results = [];
try {
  await server.listen();
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ locale: "ko-KR", viewport: { width: 1440, height: 900 } });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || url.pathname.startsWith("/v1/")) return route.abort();
        if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body:
          '<!doctype html><html lang="ko"><body><div id="root"></div><script type="module" src="/dm-scene.tsx"></script></body></html>' });
        return route.continue();
      });
      await page.goto(origin);
      await page.waitForSelector('.dm-cometto[data-state="work"] [data-shown="true"] .cometto-sprite-sheet', { timeout: 60000 });
      for (const theme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate(t => document.documentElement.setAttribute("data-theme", t), theme);
        for (const width of [1440, 1280, 1220, 1219, 1200]) {
          await page.setViewportSize({ width, height: width === 1440 ? 900 : 800 });
          const open = width >= 1220;
          await page.waitForSelector(open ? ".dm-place[data-open] aside" : ".dm-pill");
          await page.waitForSelector('.dm-cometto [data-shown="true"] .cometto-sprite-sheet');
          await page.evaluate(async () => {
            await document.fonts.ready;
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            await Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {})));
          });
          const sample = await page.evaluate(() => {
            const box = s => document.querySelector(s).getBoundingClientRect();
            // 입력칸의 높이를 재는 보이지 않는 상자는 폭이 늦게 따라온다. 보이는 것만 넘침으로 센다.
            for (const el of document.querySelectorAll(".composer-dock textarea")) if (getComputedStyle(el).visibility === "hidden") el.style.inlineSize = "0";
            const els = document.querySelectorAll("html,body,.app-shell,main,.chat-region,.timeline-scroller,.bubble-lane,.dm-place,.dm-place aside,.dm-group,.dm-pill,.composer-dock");
            return { pane: box("main").width, left: box("main").left,
              side: document.querySelector(".dm-place[data-open]") ? box(".dm-place").width : 0,
              overflow: Math.max(...Array.from(els, el => el.scrollWidth - el.clientWidth)),
              spill: Array.from(els).filter(el => el.scrollWidth > el.clientWidth).map(el => el.className || el.tagName).join(" | "),
              vertical: document.documentElement.scrollHeight - document.documentElement.clientHeight,
              composerBottom: box(".composer-dock").bottom,
              figures: document.querySelectorAll(".dm-cometto").length };
          });
          const row = { engine: engine.name(), theme, width, ...sample };
          results.push(row);
          console.log(row);
          if ([1440, 1280, 1200].includes(width)) {
            await page.screenshot({ path: join(output, engine.name() + "-" + theme + "-" + width + ".png") });
          }
          assert.equal(sample.overflow, 0);
          assert.equal(sample.vertical, 0);
          assert(sample.composerBottom <= page.viewportSize().height);
          assert.equal(sample.left, 324);
          assert.equal(sample.side, open ? 288 : 0);
          assert.equal(sample.pane, width - sample.left - (open ? 288 : 8));
          assert.equal(sample.figures, 1);
          assert.deepEqual(errors, []);
        }
      }
    } finally { await browser.close(); }
  }
} finally {
  await server.close();
  await writeFile(join(output, "measurements.json"), JSON.stringify(results, null, 2));
}
