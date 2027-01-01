#!/usr/bin/env node
// GATE: huddle surface — header button / chips, in-conversation record, sidebar glyph, shortcuts, full room (#2766).
//
// No backend, credentials, microphone or real audio (the LiveKit runtime is the compile-time fake of
// `--mode huddle-gate`). Locks what the ticket can prove in a real browser:
//   A  nobody is in a call      : one start button, no chip, no sidebar mark, no record card
//   B  someone else started     : "통화 중 N" chip + join, record CARD with join, sidebar glyph + count
//   C  I joined                 : "참가 중" chip only (no mic / leave in the header), same state in card + sidebar (ok-soft bowl)
//   D  shortcuts                : Ctrl+Shift+Space / Ctrl+Shift+H while the COMPOSER has focus never leak a character;
//                                 the composer text is untouched, mute and leave/join happen
//   E  command palette          : "허들 참가" / "허들 나가기" row follows the same state
//   F  ended record             : the same message renders one line "허들 · 32분 · 참가자 4", no "편집됨"
//   G  full room (15)           : chip stays "통화 중 15", join pill locked with "가득 찼어요", card locked, shortcut + palette no-ops, join route 0 calls
//   H  server refuses (409 huddle_full) after a click: same sentence
//   I  unknown payload          : falls back to the plain system line (server text)
//   J  server without huddles   : 0 buttons, 0 chips, 0 cards, shortcut no-op
//
// Red proofs are done by reverting product code (see the handoff), not by flags here.
//
// Env: OUT_DIR (screenshots), HUDDLE_SURFACE_PORT.

import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startGuardedPreview } from "./preview-guard.mjs";
import { advanceToAccount } from "../e2e/advanceOnboarding.mjs";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.HUDDLE_SURFACE_PORT || 5184);
const origin = "http://127.0.0.1:" + port;
const outDir = process.env.OUT_DIR ? resolve(process.env.OUT_DIR) : resolve(webRoot, "artifacts/huddle-surface");
const workspaceId = "00000000-0000-7000-8000-000000000001";
const channelId = "00000000-0000-7000-8000-000000000201";
const memberId = "019f94e3-7a10-79cd-9dee-208f47edd9a8";
const huddleId = "00000000-0000-7000-8000-000000000643";
const recordMessageId = "00000000-0000-7000-8000-0000000007a1";
const unknownMessageId = "00000000-0000-7000-8000-0000000007a2";
const peerIds = Array.from({ length: 15 }, (_, i) => "019f9a01-0000-7000-8000-0000000004" + String(i).padStart(2, "0"));
const startedAtMs = Date.now() - 125_000;
const startedAtIso = new Date(startedAtMs).toISOString();

const session = {
  accessToken: "gate-only-not-a-credential",
  refreshToken: "gate-only-not-a-credential",
  member: { id: memberId, workspaceId, kind: "human", displayName: "한지후", handle: "jihu" },
  realtimeWebSocketUrl: "ws://huddle-gate.invalid/connection/websocket",
};
const channel = { id: channelId, workspaceId, kind: "public", name: "제품-웹", muted: false };
const person = (id, name, handle) => ({
  id, workspaceId, kind: "human", status: "active", role: "member", displayName: name, handle,
  channelCount: 1, channelIds: [channelId], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});
const roster = [
  person(memberId, "한지후", "jihu"),
  ...peerIds.map((id, i) => person(id, i === 0 ? "Nadia Rahman" : "팀원 " + (i + 1), "peer" + i)),
];

function participants(n, includeSelf) {
  const list = peerIds.slice(0, includeSelf ? Math.max(0, n - 1) : n).map((id, i) => ({
    memberId: id, displayName: i === 0 ? "Nadia Rahman" : "팀원 " + (i + 1), joinedAtMs: startedAtMs + i * 1000,
  }));
  if (includeSelf) list.push({ memberId, displayName: "한지후", joinedAtMs: startedAtMs + 99_000 });
  return list;
}
function huddleBody(state) {
  return {
    id: huddleId, workspaceId, channelId, startedBy: peerIds[0], startedAtMs, endedAtMs: null,
    participants: participants(state.count, state.selfIn),
  };
}
function activeHuddleWire(state) {
  return {
    huddle_id: huddleId, started_at: startedAtIso,
    participant_count: state.count, member_ids: participants(state.count, state.selfIn).slice(0, 3).map((p) => p.memberId),
  };
}
function recordRow(state) {
  const ended = state.record === "ended";
  return {
    id: recordMessageId, channelId, seq: 5, hlcCount: 0, hlcTs: startedAtMs, createdAtMs: startedAtMs,
    type: "system", state: ended ? "edited" : "sent", authorMemberId: peerIds[0],
    body: ended ? "허들이 끝났어요 · 32분 · 4명" : "허들이 시작됐어요",
    props: {
      kind: "huddle", v: 1, huddle_id: huddleId, state: ended ? "ended" : "live", started_by: peerIds[0],
      started_at: startedAtIso, participant_ids: peerIds.slice(0, ended ? 4 : 1), participant_count: ended ? 4 : 1,
      ...(ended ? { duration_s: 32 * 60 } : {}),
    },
  };
}
const json = (route, body, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function installRealtimeSocket(page) {
  await page.addInitScript(() => {
    const sockets = new Set();
    let offset = 0;
    class GateWebSocket {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      constructor(url) {
        this.url = url; this.readyState = 0; this.subscriptions = new Set(); sockets.add(this);
        queueMicrotask(() => { this.readyState = 1; this.onopen?.(new Event("open")); });
      }
      send(data) {
        const replies = [];
        for (const line of String(data).trim().split("\n")) {
          const c = JSON.parse(line);
          if (c.connect) replies.push({ id: c.id, connect: { client: "gate", version: "6" } });
          else if (c.subscribe) {
            this.subscriptions.add(c.subscribe.channel);
            replies.push({ id: c.id, subscribe: { recoverable: true, positioned: true, recovered: false, epoch: "gate", offset } });
          } else if (c.unsubscribe) { this.subscriptions.delete(c.unsubscribe.channel); replies.push({ id: c.id, unsubscribe: {} }); }
          else replies.push({ id: c.id });
        }
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: replies.map((r) => JSON.stringify(r)).join("\n") })));
      }
      close() { this.readyState = 3; sockets.delete(this); this.onclose?.(new CloseEvent("close", { code: 1000 })); }
    }
    window.WebSocket = GateWebSocket;
    window.__huddleGatePublish = (frame) => {
      offset += 1;
      for (const s of sockets) for (const name of s.subscriptions) {
        s.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ push: { channel: name, pub: { data: frame, offset } } }) }));
      }
    };
  });
}

function installRoutes(context, state) {
  return context.route("**/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/v1/auth/login") return json(route, session);
    if (path === "/v1/auth/refresh") return json(route, { accessToken: session.accessToken, refreshToken: session.refreshToken });
    if (path === "/v1/auth/realtime-token") {
      return json(route, { token: "gate", tokenType: "Bearer", expiresAtMs: Date.now() + 60_000, ttlSeconds: 60, workspaceId, memberId });
    }
    if (path.endsWith("/channels")) {
      return json(route, { channels: [{ ...channel, ...(state.mode === "unconfigured" ? {} : { active_huddle: state.count > 0 ? activeHuddleWire(state) : null }) }] });
    }
    if (path.endsWith("/roster")) return json(route, { members: roster });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.includes("/messages")) {
      if (new URL(req.url()).searchParams.has("after")) return json(route, { messages: [] });
      const rows = [];
      if (state.record) rows.push(recordRow(state));
      if (state.unknownRecord) {
        rows.push({
          id: unknownMessageId, channelId, seq: 6, hlcCount: 0, hlcTs: startedAtMs + 1, createdAtMs: startedAtMs + 1,
          type: "system", state: "sent", authorMemberId: peerIds[0], body: "허들이 시작됐어요 (서버 평문)", props: { kind: "huddle", v: 99, huddle_id: huddleId },
        });
      }
      return json(route, { messages: rows });
    }
    if (path.endsWith("/huddles/active")) {
      if (state.mode === "unconfigured") return json(route, { error: { message: "허들 미구성" } }, 503);
      return json(route, { huddle: state.count > 0 ? huddleBody(state) : null });
    }
    if (req.method() === "POST" && path.endsWith(channelId + "/huddles")) {
      state.calls.start += 1; state.count = 1; state.selfIn = true;
      return json(route, { huddle: huddleBody(state) });
    }
    if (path.endsWith("/huddles/" + huddleId + "/join")) {
      state.calls.join += 1;
      if (state.joinFull) return json(route, { error: { code: "huddle_full", message: "full" } }, 409);
      if (!state.selfIn) {
        state.selfIn = true;
        state.count = Math.max(state.count, 0) + 1;
      }
      return json(route, { huddle: huddleBody(state), livekitUrl: "wss://livekit.gate.invalid", token: "gate", expiresAtMs: Date.now() + 60_000, ttlSeconds: 60 });
    }
    if (path.endsWith("/huddles/" + huddleId + "/leave")) {
      state.calls.leave += 1;
      if (state.selfIn) {
        state.selfIn = false;
        state.count = Math.max(0, state.count - 1);
      }
      return json(route, { huddle: huddleBody(state), ended: state.count === 0 });
    }
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    if (path.endsWith("/members/me/blocks")) return json(route, { blocks: [] });
    return json(route, {});
  });
}

async function open(browser, state, { scheme = "light", width = 1280, height = 800 } = {}) {
  const context = await browser.newContext({ locale: "ko-KR", viewport: { width, height }, reducedMotion: "reduce", colorScheme: scheme });
  await installRoutes(context, state);
  const page = await context.newPage();
  await installRealtimeSocket(page);
  await page.goto(origin, { waitUntil: "networkidle" });
  await advanceToAccount(page);
  await page.getByTestId("login-email").fill("huddle@example.test");
  await page.getByTestId("login-password").fill("not-a-secret");
  await page.getByTestId("login-submit").click();
  await page.waitForSelector("nav[aria-label='워크스페이스 탐색']");
  await page.getByTestId("composer-input").waitFor();
  return { context, page };
}
const fresh = (over = {}) => ({
  mode: "ready", count: 0, selfIn: false, record: null, unknownRecord: false, joinFull: false,
  calls: { start: 0, join: 0, leave: 0 }, ...over,
});
const count = (page, id) => page.getByTestId(id).count();
function must(cond, message) { if (!cond) throw new Error(message); }
const text = async (page, id) => ((await page.getByTestId(id).first().textContent()) ?? "").replace(/\s+/g, " ").trim();
const shot = (page, name) => page.screenshot({ path: resolve(outDir, name + ".png"), fullPage: true });
const MOD = "Control";

async function sceneA(browser, scheme) {
  const state = fresh();
  const { context, page } = await open(browser, state, { scheme });
  await page.getByTestId("huddle-start").waitFor();
  must((await count(page, "huddle-live")) === 0, "A: 아무도 없는데 칩이 있다");
  must((await count(page, "sidebar-huddle")) === 0, "A: 사이드바 표지가 있다");
  must((await count(page, "huddle-record")) === 0, "A: 기록 카드가 있다");
  must((await count(page, "huddle-join")) === 0, "A: 참가 단추가 있다");
  await shot(page, "U1-A-none-" + scheme);
  console.log("ok  A(" + scheme + ") 시작 단추 1 · 칩 0 · 표지 0 · 카드 0");
  await context.close();
}

async function sceneBCD(browser, scheme) {
  const state = fresh({ count: 1, record: "live" });
  const { context, page } = await open(browser, state, { scheme });
  await page.getByTestId("huddle-join").waitFor();
  must((await text(page, "huddle-join")).includes("참가"), "B: 머리 참가 알약에 「참가」 글자가 없다: " + (await text(page, "huddle-join")));
  const chip = page.locator('[data-testid="huddle-live"][data-huddle-chip="live"]');
  await chip.waitFor();
  must((await text(page, "huddle-live")).includes("통화 중"), "B: 칩 낱말이 「통화 중」이 아니다: " + (await text(page, "huddle-live")));
  must((await text(page, "huddle-live")).includes("1"), "B: 칩에 인원수가 없다");
  must(!(await text(page, "huddle-live")).includes("Live"), "B: 옛 낱말 Live가 남았다");
  const card = page.locator('[data-testid="huddle-record"][data-huddle-state="live"]');
  await card.waitFor();
  must((await text(page, "huddle-record-title")).includes("Nadia Rahman"), "B: 카드가 시작한 사람을 말하지 않는다");
  must((await count(page, "huddle-record-join")) === 1, "B: 카드 참가 단추가 하나가 아니다");
  const recordJoin = page.getByTestId("huddle-record-join");
  must((await text(page, "huddle-record-join")).includes("참가"), "B: 카드 참가 알약에 「참가」 글자가 없다");
  must(await recordJoin.evaluate((el) => el.classList.contains("bg-ok") && el.querySelector("svg") !== null), "B: 카드 참가 알약이 초록 채움 + 헤드폰 아이콘이 아니다");
  must((await count(page, "huddle-record-faces")) === 1, "B: 카드에 얼굴이 없다");
  must(/\d+:\d{2}|\d+초|\d+분/.test(await text(page, "huddle-record-elapsed")), "B: 지난 시간이 없다");
  await page.getByTestId("sidebar-huddle").waitFor();
  must((await text(page, "sidebar-huddle-count")) === "1", "B: 사이드바 인원 수 != 1");
  must((await page.getByTestId("sidebar-huddle").getAttribute("data-joined")) === null, "B: 참가 전인데 ok-soft 그릇");
  await shot(page, "U2-B-other-started-" + scheme);
  console.log("ok  B(" + scheme + ") 칩 「통화 중 1」 · 카드 · 사이드바 1");

  // C: 머리의 단추로 참가
  await page.getByTestId("huddle-join").click();
  await page.locator('[data-testid="huddle-live"][data-huddle-chip="joined"]').waitFor();
  must((await text(page, "huddle-live")).includes("참가 중"), "C: 칩 낱말이 「참가 중」이 아니다");
  for (const gone of ["huddle-microphone", "huddle-leave", "huddle-mic-devices", "huddle-join", "huddle-start"]) {
    must((await count(page, gone)) === 0, "C: 머리에 " + gone + "이 남아 있다");
  }
  await page.getByTestId("huddle-bar").waitFor();
  must((await count(page, "huddle-bar-microphone")) === 1 && (await count(page, "huddle-bar-leave")) === 1, "C: 마이크 · 나가기가 줄에 한 벌이 아니다");
  must((await page.getByTestId("sidebar-huddle").getAttribute("data-joined")) === "true", "C: 사이드바에 내 참가 그릇이 없다");
  must((await text(page, "sidebar-huddle-count")) === "2", "C: 참가 뒤 사이드바 인원이 2로 늘지 않았다: " + (await text(page, "sidebar-huddle-count")));
  must((await text(page, "huddle-participant-count")) === "2", "C: 참가 뒤 머리 칩 인원이 2로 늘지 않았다: " + (await text(page, "huddle-participant-count")));
  await page.getByTestId("huddle-record-joined").waitFor();
  must((await count(page, "huddle-record-join")) === 0, "C: 카드에 참가 단추가 남았다");
  await shot(page, "U1-C-joined-" + scheme);
  console.log("ok  C(" + scheme + ") 머리=칩 하나 · 줄에 마이크 · 나가기 한 벌 · 카드 「참가 중」 · 사이드바 ok-soft");

  // D: 입력창에 초점이 있어도 글자로 새지 않는다
  const composer = page.getByTestId("composer-input");
  await composer.click();
  await page.keyboard.type("abc");
  const before = await composer.evaluate((n) => typeof n.value === "string" ? n.value : (n.textContent ?? ""));
  // 브라우저가 이 조합으로 글자를 넣는지는 엔진마다 다르다: 글자가 안 들어가도 기본 동작을 막았는지(defaultPrevented)를 함께 잰다.
  await page.evaluate(() => {
    window.__huddleKeys = [];
    document.addEventListener("keydown", (e) => {
      if (e.shiftKey && (e.ctrlKey || e.metaKey) && (e.code === "Space" || e.code === "KeyH")) {
        window.__huddleKeys.push({ code: e.code, prevented: e.defaultPrevented });
      }
    });
  });
  const mic = page.getByTestId("huddle-bar-microphone");
  const mutedBefore = await mic.getAttribute("aria-pressed");
  await page.keyboard.press(MOD + "+Shift+Space");
  await page.waitForFunction(
    ([prev]) => document.querySelector("[data-testid='huddle-bar-microphone']")?.getAttribute("aria-pressed") !== prev,
    [mutedBefore]
  );
  let after = await composer.evaluate((n) => typeof n.value === "string" ? n.value : (n.textContent ?? ""));
  must(after === before, "D: Space 단축키가 입력창에 글자를 남겼다: " + JSON.stringify(before) + " -> " + JSON.stringify(after));
  must(await composer.evaluate((n) => document.activeElement === n || n.contains(document.activeElement)), "D: 단축키가 입력창의 초점을 빼앗았다");
  await page.keyboard.press(MOD + "+Shift+H");
  await page.locator('[data-testid="huddle-live"][data-huddle-chip="live"]').waitFor();
  const keys = await page.evaluate(() => window.__huddleKeys);
  must(keys.length === 2 && keys.every((k) => k.prevented === true), "D: 단축키가 기본 동작을 막지 않았다(글자로 샐 수 있다): " + JSON.stringify(keys));
  must(state.calls.leave === 1, "D: 나가기 호출이 1이 아니다: " + state.calls.leave);
  await page.getByTestId("huddle-bar").waitFor({ state: "detached", timeout: 5000 }).catch(() => {
    throw new Error("D: 나간 뒤 줄이 남았다");
  });
  after = await composer.evaluate((n) => typeof n.value === "string" ? n.value : (n.textContent ?? ""));
  must(after === before, "D: H 단축키가 입력창에 글자를 남겼다");
  await page.keyboard.press(MOD + "+Shift+H");
  await page.locator('[data-testid="huddle-live"][data-huddle-chip="joined"]').waitFor();
  must(state.calls.join === 2, "D: 다시 참가가 호출되지 않았다: " + state.calls.join);
  console.log("ok  D(" + scheme + ") 입력창 초점에서 Ctrl+Shift+Space 마이크 · Ctrl+Shift+H 나가기/참가, 입력창 글자 \"" + before + "\" 그대로");

  // E: ⌘K 줄이 같은 상태를 따른다
  await page.keyboard.press("Escape");
  await page.keyboard.press(MOD + "+K");
  await page.keyboard.type("허들");
  const row = page.getByTestId("switcher-huddle-toggle");
  await row.waitFor();
  must(((await row.textContent()) ?? "").includes("허들 나가기"), "E: 통화 중인데 줄이 「허들 나가기」가 아니다: " + (await row.textContent()));
  await row.click();
  await page.locator('[data-testid="huddle-live"][data-huddle-chip="live"]').waitFor();
  await page.keyboard.press(MOD + "+K");
  await page.keyboard.type("허들");
  const row2 = page.getByTestId("switcher-huddle-toggle");
  await row2.waitFor();
  must(((await row2.textContent()) ?? "").includes("허들 참가"), "E: 서 있는 허들인데 줄이 「허들 참가」가 아니다");
  if (scheme === "light") await shot(page, "E-palette-" + scheme);
  await page.keyboard.press("Escape");
  console.log("ok  E(" + scheme + ") ⌘K 「허들 나가기」 ↔ 「허들 참가」가 상태를 따른다");

  // E2: 열린 채널의 허들이 끝나면 목록 재조회를 기다리지 않고(오래된 active_huddle이 남아도) 사이드바 표지가 0개가 된다
  await page.evaluate(({ id, ch }) => {
    window.__huddleGatePublish?.({
      type: "huddle_ended",
      v: 1,
      ts: Date.now(),
      payload: { huddle_id: id, channel_id: ch, participant_member_ids: [] },
    });
  }, { id: huddleId, ch: channelId });
  await page.getByTestId("huddle-live").waitFor({ state: "detached", timeout: 5000 });
  await page.getByTestId("sidebar-huddle").waitFor({ state: "detached", timeout: 5000 }).catch(() => {
    throw new Error("E2: 열린 채널 허들이 끝났는데 사이드바 표지가 남았다");
  });
  must((await count(page, "sidebar-huddle")) === 0, "E2: 종료 뒤 사이드바 표지가 0이 아니다");
  console.log("ok  E2(" + scheme + ") 종료 신호 뒤 사이드바 표지 0 (오래된 목록 캐시를 이김)");
  await context.close();
}

async function sceneStartFromEmpty(browser) {
  const state = fresh();
  const { context, page } = await open(browser, state);
  // 투영이 준비되기 전의 키는 무동작이다(머리에 단추가 없는 때와 같다): 단추가 선 뒤에 누른다.
  await page.getByTestId("huddle-start").waitFor();
  await page.getByTestId("composer-input").click();
  await page.keyboard.press(MOD + "+Shift+H");
  await page.locator('[data-testid="huddle-live"][data-huddle-chip="joined"]').waitFor();
  must(state.calls.start === 1, "시작 호출이 1이 아니다");
  console.log("ok  D2 허들이 없을 때 Ctrl+Shift+H는 시작한다(시작 호출 1)");
  await context.close();
}

async function sceneF(browser, scheme) {
  const state = fresh({ count: 0, record: "ended" });
  const { context, page } = await open(browser, state, { scheme });
  await page.getByTestId("huddle-start").waitFor();
  const row = page.locator('[data-testid="huddle-record"][data-huddle-state="ended"]');
  await row.waitFor();
  must((await count(page, "huddle-record")) === 1, "F: 기록 글이 하나가 아니다");
  must((await text(page, "huddle-record-line")) === "허들 · 32분 · 참가자 4", "F: 한 줄이 다르다: " + (await text(page, "huddle-record-line")));
  must(!((await row.textContent()) ?? "").includes("편집됨"), "F: 끝난 기록 글에 「편집됨」이 붙었다");
  must((await count(page, "timeline-message")) === 0, "F: 기록 글이 일반 메시지 행으로 그려졌다");
  must((await count(page, "huddle-record-join")) === 0, "F: 끝난 기록 글에 참가 단추가 있다");
  await shot(page, "U5-F-ended-" + scheme);
  console.log("ok  F(" + scheme + ") 끝난 기록 글 하나 · 「허들 · 32분 · 참가자 4」 · 편집됨 없음 · 참가 단추 0");
  await context.close();
}

async function sceneG(browser, scheme) {
  const state = fresh({ count: 15, record: "live" });
  const { context, page } = await open(browser, state, { scheme });
  const chip = page.locator('[data-testid="huddle-live"][data-huddle-chip="live"]');
  await chip.waitFor();
  must((await text(page, "huddle-live")).includes("통화 중"), "G: 가득 참 칩은 「통화 중 15」를 유지해야 한다: " + (await text(page, "huddle-live")));
  must((await text(page, "huddle-participant-count")) === "15", "G: 가득 참 칩 인원이 15가 아니다");
  must(!(await text(page, "huddle-live")).includes("가득 찼어요"), "G: 칩 낱말이 「가득 찼어요」로 바뀌었다");
  const join = page.getByTestId("huddle-join");
  must((await join.getAttribute("aria-disabled")) === "true", "G: 머리 참가 알약이 잠기지 않았다(aria-disabled)");
  must((await text(page, "huddle-join")).includes("가득 찼어요"), "G: 잠긴 알약에 「가득 찼어요」 글자가 없다: " + (await text(page, "huddle-join")));
  await join.click({ force: true });
  const cardJoin = page.getByTestId("huddle-record-join");
  await cardJoin.waitFor();
  must((await text(page, "huddle-record-count")).includes("15명 · 가득 찼어요"), "G: 가득 찬 카드 작은 글이 「15명 · 가득 찼어요」 꼴이 아니다: " + (await text(page, "huddle-record-count")));
  must((await cardJoin.getAttribute("aria-disabled")) === "true", "G: 카드 참가 알약이 잠기지 않았다(aria-disabled)");
  must((await cardJoin.getAttribute("data-huddle-locked")) === "true", "G: 카드 참가 알약에 잠금 표지가 없다");
  must(((await cardJoin.textContent()) ?? "").includes("가득 찼어요"), "G: 카드 단추가 가득 참을 말하지 않는다");
  await cardJoin.click({ force: true });
  const cardGeom = await page.evaluate(() => {
    const title = document.querySelector('[data-testid="huddle-record-title"]');
    const footer = document.querySelector('[data-testid="huddle-record-footer"]');
    if (!title || !footer) return null;
    const t = title.getBoundingClientRect();
    const f = footer.getBoundingClientRect();
    return {
      stacked: t.bottom <= f.top + 1,
      clipped: title.scrollWidth > title.clientWidth + 1,
      titleText: title.textContent ?? "",
    };
  });
  must(cardGeom !== null && cardGeom.stacked, "G: 기록 글 카드가 세로 2줄로 쌓이지 않았다: " + JSON.stringify(cardGeom));
  must(!cardGeom.clipped, "G: 15명 카드에서 제목이 가로로 잘렸다: " + JSON.stringify(cardGeom));
  must((await text(page, "sidebar-huddle-count")) === "15", "G: 사이드바 15가 아니다");
  await page.getByTestId("composer-input").click();
  await page.keyboard.press(MOD + "+Shift+H");
  await page.keyboard.press(MOD + "+K");
  await page.keyboard.type("허들");
  await page.waitForTimeout(300);
  must((await count(page, "switcher-huddle-toggle")) === 0, "G: 가득 찼는데 ⌘K에 허들 줄이 선다");
  await page.keyboard.press("Escape");
  must(state.calls.join === 0 && state.calls.start === 0, "G: 가득 참인데 서버 호출이 났다 " + JSON.stringify(state.calls));
  await shot(page, "U8-G-full-" + scheme);
  console.log("ok  G(" + scheme + ") 가득 참: 칩 · 카드 · 머리 단추 잠금, 단축키 · ⌘K 무동작, 서버 호출 0");
  await context.close();
}

async function sceneH(browser) {
  const state = fresh({ count: 2, joinFull: true });
  const { context, page } = await open(browser, state);
  await page.getByTestId("huddle-join").click();
  await page.getByTestId("huddle-notice").waitFor();
  must((await text(page, "huddle-notice")).includes("가득 찼어요"), "H: 서버 거절 문장이 다르다: " + (await text(page, "huddle-notice")));
  await shot(page, "U8-H-refused-light");
  console.log("ok  H 서버 409 huddle_full 거절도 「가득 찼어요」");
  await context.close();
}

async function sceneI(browser) {
  const state = fresh({ unknownRecord: true });
  const { context, page } = await open(browser, state);
  await page.getByTestId("composer-input").waitFor();
  const line = page.locator('[data-testid="system-line"]');
  await line.first().waitFor({ timeout: 8000 }).catch(async () => {
    await shot(page, "debug-I");
    throw new Error("I: 시스템 줄이 없다. 타임라인 testid: " + JSON.stringify(await page.evaluate(() => [...document.querySelectorAll("[data-testid]")].map((n) => n.getAttribute("data-testid")).filter((t) => /timeline|system|record|message/.test(t)))));
  });
  must(((await line.first().textContent()) ?? "").includes("허들이 시작됐어요 (서버 평문)"), "I: 모르는 payload가 서버 평문 시스템 줄로 떨어지지 않았다");
  must((await count(page, "huddle-record")) === 0, "I: 모르는 payload가 카드로 그려졌다");
  console.log("ok  I 모르는 payload(v:99)는 기존 시스템 줄(서버 평문)");
  await context.close();
}

async function sceneJ(browser) {
  const state = fresh({ mode: "unconfigured", count: 0, record: "live" });
  const { context, page } = await open(browser, state);
  await page.getByTestId("composer-input").waitFor();
  await page.getByTestId("huddle-record").waitFor();
  for (const id of ["huddle-surface", "huddle-start", "huddle-join", "huddle-live", "huddle-record-join", "sidebar-huddle"]) {
    must((await count(page, id)) === 0, "J: 허들이 없는 서버에 " + id + "이 있다");
  }
  await page.getByTestId("composer-input").click();
  await page.keyboard.press(MOD + "+Shift+H");
  await page.keyboard.press(MOD + "+K");
  await page.keyboard.type("허들");
  await page.waitForTimeout(300);
  must((await count(page, "switcher-huddle-toggle")) === 0, "J: ⌘K에 허들 줄이 선다");
  await page.keyboard.press("Escape");
  must(state.calls.start === 0 && state.calls.join === 0, "J: 서버 호출이 났다");
  console.log("ok  J 허들이 꺼진 서버: 단추 · 칩 · 카드 참가 · 사이드바 · ⌘K 줄 0, 단축키 무동작");
  await context.close();
}

async function main() {
  if (!existsSync(resolve(webRoot, "dist/index.html"))) throw new Error("dist/ is missing. Run vite build --mode huddle-gate first.");
  mkdirSync(outDir, { recursive: true });
  const server = await startGuardedPreview({ webRoot, port, portEnvVar: "HUDDLE_SURFACE_PORT" });
  try {
    const browser = await chromium.launch();
    try {
      for (const scheme of ["light", "dark"]) {
        await sceneA(browser, scheme);
        await sceneBCD(browser, scheme);
        await sceneF(browser, scheme);
        await sceneG(browser, scheme);
      }
      await sceneStartFromEmpty(browser);
      await sceneH(browser);
      await sceneI(browser);
      await sceneJ(browser);
    } finally {
      await browser.close();
    }
  } finally {
    await server.stop();
  }
  console.log("GATE PASS: huddle surface (header · record · sidebar · shortcuts · palette · full · unconfigured).");
}

main().catch((error) => { console.error(error); process.exit(1); });
