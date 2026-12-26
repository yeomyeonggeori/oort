#!/usr/bin/env node
// =============================================================================
// 내려받기 페이지와 README 의 앱 화면 (#5562 · #8171): 지금의 웹 클라이언트를 가상 인물로 찍는다.
//
//   npm ci && npm --prefix clients/web ci && npm --prefix clients/web run build
//   CAPTURE_PORT=21401 node clients/site/scripts/capture-app.mjs
//   -> clients/site/assets/app-{ko,en}-{work,turn,done}-{light,dark}.webp + app-shots.json
//   WEB_DIST=<dir> 이면 그 빌드를 띄운다(기본 clients/web/dist).
//
// 장면은 하나: 채널에서 사람이 @nova 에게 일을 맡긴다. work 는 진행 중, turn 은 그다음, done 은 끝.
// 지금 되는 것만 그린다: nova 는 바깥에서 MCP 로 붙은 에이전트(Agent Port)다. 단계 · 계획은 그 에이전트가 보고하고(oort_run_event),
// 승인은 서버가 아는 행동만 올릴 수 있다(oort_action_propose 의 channel.create). 같은 서버의 Hermes 는 계획을 보고하는 길이 없다.
// 승인을 묻는 문장은 서버가 한국어로만 쓴다(approval_sentence.rs). 그래서 ko 의 turn 만 물음이고 en 의 turn 은 다음 단계다.
// 백엔드는 없다: `/v1/**` 는 이 파일 안의 고정 응답이고 소켓은 구독만 받는다. 시계도 고정이라 다시 찍어도 시각이 같다.
// 인물·회사·대화는 전부 가상이다(이도현·최민수·박서연, 「달무리 스튜디오」). 실제 이름·대화·서버 주소는 넣지 않는다.
// 부른 글 아래 카드가 서지 않거나 화면 오류가 있으면 실패한다(빈 그림을 남기지 않게).
// =============================================================================

import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = resolve(SITE, "../web");
const require = createRequire(resolve(WEB, "package.json"));
const { chromium } = require("playwright");
const { startGuardedPreview } = await import(resolve(WEB, "gates/preview-guard.mjs"));
const { advanceToAccount } = await import(resolve(WEB, "e2e/advanceOnboarding.mjs"));

const OUT = process.env.OUT_DIR ? resolve(process.env.OUT_DIR) : resolve(SITE, "assets");
const PORT = Number(process.env.CAPTURE_PORT || 21401);
const VIEW = { width: 1200, height: 760 };
const WIDTH = 2400; // 결과 그림의 가로(픽셀): 창이 1180 CSS px 까지라 레티나에서 한 픽셀이 한 픽셀이다.
const QUALITY = Number(process.env.WEBP_QUALITY || 0.82);
const MIN = 60_000;

const id = (n) => `00000000-0000-7000-8000-000000000${n}`;
const WS = id("001"), ME = id("101"), MINSU = id("102"), SEOYEON = id("103"), NOVA = id("401");
const CHANNELS = [id("201"), id("202"), id("203"), id("204")];
const REL = CHANNELS[0];
const RUN = "0199cccc-0000-7000-8000-000000000001";
const APPROVAL = "0199dddd-0000-7000-8000-000000000001";
const messageId = (i) => `0199eeee-0000-7000-8000-${String(i).padStart(12, "0")}`;
// 2026-12-22 14:58 KST 로 고정한 시계.
const SHIFT = Date.UTC(2026, 11, 22, 5, 58, 0) - Date.now();
const NOW = Date.now() + SHIFT;
const CALL = 2; // 에이전트를 부른 글의 자리

const COPY = {
  ko: {
    locale: "ko-KR",
    workspace: "달무리 스튜디오",
    names: { [ME]: "이도현", [MINSU]: "최민수", [SEOYEON]: "박서연", [NOVA]: "Nova" },
    channels: ["릴리스", "계획", "design", "general"],
    lines: [
      [SEOYEON, "결제 화면 수정은 확인 끝났어요."],
      [MINSU, "오늘 배포까지 남은 일이 뭐였죠?"],
      [ME, "@nova 남은 일 확인하고 배포 채널 열어 줄래요?"],
      [MINSU, "배포는 5시로 미뤄 둘게요."],
      [SEOYEON, "고마워요. 공지에 적어 둘게요."],
    ],
    task: "배포 채널 열기",
    stage: "이번 주 대화를 읽는 중",
    plan: [1, 2],
    ask: "채널을 만들어도 될까요? · 「배포-1222」", // 서버가 쓰는 문장 그대로
    done: "남은 일 네 가지를 확인했어요",
  },
  en: {
    locale: "en-US",
    workspace: "Dalmuri Studio",
    names: { [ME]: "Dohyun Lee", [MINSU]: "Minsu Choi", [SEOYEON]: "Seoyeon Park", [NOVA]: "Nova" },
    channels: ["release", "planning", "design", "general"],
    lines: [
      [SEOYEON, "The checkout fix is verified."],
      [MINSU, "What's left before today's release?"],
      [ME, "@nova can you gather what's left for the release?"],
      [MINSU, "I'll move the release to 5."],
      [SEOYEON, "Thanks. I'll put it in the notes."],
    ],
    task: "Gather what's left",
    stage: "Reading this week's messages",
    plan: [1, 3],
    next: "Sorting four open items",
    done: "Posted the list in the thread",
  },
};

function fixture(lang, state) {
  const c = COPY[lang];
  const person = (memberId, kind, handle, extra = {}) => ({
    id: memberId, workspaceId: WS, kind, status: "active", displayName: c.names[memberId], handle, role: "member",
    channelCount: 4, channelIds: CHANNELS, capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
  });
  const start = NOW - 22 * MIN;
  const run = {
    id: RUN, channelId: REL, agentMemberId: NOVA, triggerMessageId: messageId(CALL), triggerSummary: c.task,
    status: "running", phase: "running", leaseState: "live", stepCount: 3, latestStage: c.stage, ahead: [], planDone: c.plan[0], planTotal: c.plan[1],
    claimedAtMs: NOW - 12 * MIN, startedAtMs: NOW - 12 * MIN, createdAtMs: NOW - 13 * MIN, updatedAtMs: NOW, lastEventAtMs: NOW,
    ...(state === "turn" && c.ask ? {
      phase: "awaiting_approval", status: "awaiting_approval", planDone: 2, latestStage: c.done,
      bundle: { approvalId: APPROVAL, status: "pending", decisionMode: "inline", canDecide: true, actionType: "workspace_action", intent: c.ask, line: c.ask },
    } : {}),
    ...(state === "turn" && !c.ask ? { planDone: 2, stepCount: 4, latestStage: c.next } : {}),
    // 승인한 행동은 서버가 하고 run 이 거기서 끝난다. 그래서 채널 만들기는 에이전트의 계획에 없다.
    ...(state === "done" ? { phase: "succeeded", status: "succeeded", planDone: c.plan[1], latestStage: c.done, finishedAtMs: NOW } : {}),
  };
  return {
    run,
    channels: CHANNELS.map((channel, i) => ({ id: channel, workspaceId: WS, kind: "public", name: c.channels[i], muted: false })),
    roster: [
      person(ME, "human", "dohyun", { role: "owner" }),
      person(MINSU, "human", "minsu"),
      person(SEOYEON, "human", "seoyeon"),
      person(NOVA, "agent", "nova", { ownerMemberId: ME, capabilities: ["code"], executionPlace: "external_connection" }),
    ],
    messages: c.lines.map(([author, body], i) => ({
      id: messageId(i), channelId: REL, seq: i + 1, hlcTs: start + i * 2 * MIN, hlcCount: 0, authorMemberId: author,
      type: "text", body, state: "sent", createdAtMs: start + i * 2 * MIN,
      // 물음 카드와 에이전트의 답은 부른 글의 스레드에 선다.
      ...(i === CALL && (state === "done" || (state === "turn" && c.ask)) ? { thread: { reply_count: 1, last_reply_seq: 6, last_reply_at: NOW, participant_ids: [NOVA], participant_count: 1, unread_reply_count: 0 } } : {}),
    })),
    auth: {
      accessToken: "capture-only-not-a-credential", refreshToken: "capture-only-not-a-credential",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: c.names[ME], handle: "dohyun" },
      realtimeWebSocketUrl: "ws://capture-site.invalid/connection/websocket",
    },
    workspace: { id: WS, name: c.workspace, slug: "dalmuri", updatedAtMs: 0, roleLabels: {} },
  };
}

function answer(path, f) {
  if (path === "/v1/auth/login") return f.auth;
  if (path === "/v1/auth/refresh") return { accessToken: f.auth.accessToken, refreshToken: f.auth.refreshToken };
  if (path.endsWith("/realtime-token")) return { token: "c", tokenType: "Bearer", expiresAtMs: NOW + 600_000, ttlSeconds: 60, workspaceId: WS, memberId: ME };
  if (path.endsWith("/read-state")) return { read_states: CHANNELS.map((channel, i) => ({ channel_id: channel, last_read_seq: i === 1 ? 3 : 5, latest_seq: 5, unread_count: i === 1 ? 2 : 0, mention_count: 0, marked_unread_before_seq: null })) };
  if (path.endsWith("/sidebar-prefs")) return { prefs: { version: 1, sections: [], starredChannelIds: [] } };
  if (path.endsWith("/channels")) return { channels: f.channels };
  if (path.endsWith("/roster")) return { members: f.roster };
  if (path.endsWith("/huddles/active")) return { huddle: null, participants: [] };
  if (path.endsWith("/agent-runs/progress")) return { runs: path.includes(REL) ? [f.run] : [] };
  if (/agent-runs\/[^/]+\/events$/.test(path)) return { runId: RUN, events: [] };
  if (path.endsWith("/agent-runs")) return { runs: [] };
  if (path.endsWith("/approvals")) {
    return { approvals: f.run.bundle ? [{ id: APPROVAL, workspaceId: WS, runId: RUN, channelId: REL, requestedBy: NOVA, actionType: "workspace_action", workspaceActionId: "channel.create", payload: {}, status: "pending", createdAtMs: f.run.createdAtMs, decisionMode: "inline", isDirect: false, requestMessageId: f.run.triggerMessageId }] : [] };
  }
  if (path.endsWith("/reminders")) return { reminders: [] };
  if (path.endsWith("/moderation/reports/mine")) return { reports: [] };
  if (path.endsWith("/moderation/cases")) return { openCount: 0, cases: [] };
  if (path.endsWith(`/workspaces/${WS}`)) return { workspace: f.workspace };
  if (path.includes(`/channels/${REL}/messages`)) return { messages: f.messages };
  if (path.includes("/messages")) return { messages: [] };
  if (/\/inbox(\/|$)/.test(path)) return null; // 옛 서버처럼 404
  return {};
}

/** 구독만 받는 소켓: 연결됨으로 보이되 아무 소식도 오지 않는다. */
function fakeSocket() {
  class CaptureSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(new Event("open")); });
    }
    send(data) {
      const replies = String(data).trim().split("\n").map((line) => {
        const c = JSON.parse(line);
        if (c.connect) return { id: c.id, connect: { client: "capture-site", version: "6" } };
        if (c.subscribe) return { id: c.id, subscribe: { recoverable: true, positioned: true, recovered: false, epoch: "cap", offset: 0 } };
        return { id: c.id };
      });
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: replies.map((r) => JSON.stringify(r)).join("\n") })));
    }
    close() { this.readyState = 3; this.onclose?.(new CloseEvent("close", { code: 1000 })); }
  }
  window.WebSocket = CaptureSocket;
}

async function toWebp(page, png) {
  const data = await page.evaluate(async ([src, width, quality]) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = Math.round((img.naturalHeight * width) / img.naturalWidth);
    const g = canvas.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/webp", quality);
  }, [`data:image/png;base64,${png.toString("base64")}`, WIDTH, QUALITY]);
  if (!data.startsWith("data:image/webp")) throw new Error("이 브라우저가 WebP 로 쓰지 못해요");
  return Buffer.from(data.split(",")[1], "base64");
}

mkdirSync(OUT, { recursive: true });
const extraArgs = process.env.WEB_DIST ? ["--outDir", resolve(process.env.WEB_DIST)] : [];
const preview = await startGuardedPreview({ webRoot: WEB, port: PORT, extraArgs });
const browser = await chromium.launch();
const marks = {};
try {
  const blank = await (await browser.newContext()).newPage();
  for (const lang of Object.keys(COPY)) for (const scheme of ["light", "dark"]) for (const state of ["work", "turn", "done"]) {
    const name = `app-${lang}-${state}-${scheme}`;
    const f = fixture(lang, state);
    const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: WIDTH / VIEW.width, colorScheme: scheme, locale: COPY[lang].locale, timezoneId: "Asia/Seoul", serviceWorkers: "block", reducedMotion: "reduce" });
    await ctx.route("**/v1/**", (route) => {
      const body = answer(new URL(route.request().url()).pathname, f);
      return route.fulfill({ status: body ? 200 : 404, contentType: "application/json", body: JSON.stringify(body ?? { error: { code: "not_found", message: "x" } }) });
    });
    await ctx.addInitScript((shift) => {
      const Real = Date;
      const now = Real.now.bind(Real);
      globalThis.Date = class extends Real {
        constructor(...a) { if (a.length) super(...a); else super(now() + shift); }
        static now() { return now() + shift; }
      };
    }, SHIFT);
    await ctx.addInitScript(fakeSocket);
    await ctx.addInitScript(([origin, locale]) => {
      localStorage.setItem("momo.web.server.v1", origin);
      localStorage.setItem("oort.locale.preference", locale);
    }, [preview.origin, COPY[lang].locale]);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(preview.origin);
    await advanceToAccount(page);
    await page.getByTestId("login-email").fill("dohyun@dalmuri.example");
    await page.getByTestId("login-password").fill("capture-only-not-a-credential");
    await page.getByTestId("login-submit").click();
    await page.getByTestId("channel-item").first().waitFor({ state: "attached" });
    await page.evaluate((hash) => { location.hash = hash; }, `/c/${REL}`);
    await page.getByTestId("composer-input").waitFor();
    await page.getByTestId("request-card").waitFor({ timeout: 15_000 });
    const approve = page.getByTestId("request-card-approval-approve");
    if (state === "turn" && COPY[lang].ask) await approve.waitFor({ timeout: 15_000 });
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.mouse.move(VIEW.width - 3, 3);
    await page.waitForTimeout(1500);
    if (errors.length) throw new Error(`${name}: ${errors[0]}`);
    // README 의 움직이는 화면이 다가갈 자리(카드)와 누를 자리(승인 단추)
    const box = async (locator) => { const b = await locator.boundingBox(); return b && Object.fromEntries(Object.entries(b).map(([k, v]) => [k, Math.round(v)])); };
    if (state === "turn" && scheme === "light") marks[lang] = { card: await box(page.getByTestId("request-card").first()), ...(COPY[lang].ask ? { approve: await box(approve.first()) } : {}) };
    const webp = await toWebp(blank, await page.screenshot());
    writeFileSync(resolve(OUT, `${name}.webp`), webp);
    console.log(`${name}.webp ${webp.length} B`);
    await ctx.close();
  }
  writeFileSync(resolve(OUT, "app-shots.json"), `${JSON.stringify({ width: WIDTH, height: Math.round((VIEW.height * WIDTH) / VIEW.width), view: VIEW, marks }, null, 2)}\n`);
} finally {
  await browser.close();
  await preview.stop();
}
