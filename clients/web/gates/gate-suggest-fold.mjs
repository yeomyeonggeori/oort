#!/usr/bin/env node
// GATE: #8095 — 꾸미기 제안 카드가 적용 뒤 한 줄로 접히고 되돌리면 펴질 때(0.24초) 읽던 글이 움직이지 않는다.
//
// 실제 번들의 진짜 가상 목록을 **WebKit** 과 Chromium 에서, 그리기 직전의 모든 프레임으로 잰다(`still-measure` 와 같은 때).
//   B 맨 아래에 붙어 있음 → 모든 프레임에서 바닥 거리 ≤ 2px (위의 글이 내려오고 올라간다)
//   F 맨 아래에서 글자 크기와 밀도를 바꾸는 카드(접힘과 함께 모든 줄의 높이가 바뀐다) → B 와 같다
//   R 위를 읽는 중, 카드가 화면 안에 다 보임 → 카드의 위 끝과 그 위의 글 ≤ 2px
//   N 카드 아래 글 여섯, 접히면 바닥 여유(64px) 안에 들지만 바닥에 닿지는 않는 자리 → R 과 같다. 그 뒤 새 글이 오면 바닥으로 따라간다
//   P 세 문단 + 카드, 글의 위만 24px 잘리고 카드는 다 보임 → 그 글의 문단 · 카드의 위 끝 · 그 위의 글 ≤ 2px. 반응이 달려도 같다
//   C 위를 읽는 중, 카드의 위가 잘려 있음 → 카드 아래의 글 ≤ 2px · 중간 높이 없이 한 번에 바뀐다
//   T 카드 둘: 화면 위 밖의 「성운」(쓰는 값이라 접힘)과 누르는 「감람」이 서로 바뀐다(전체 높이는 그대로) → R 과 같다
//   접힘은 0.24초 동안 이어진다(`grid-template-rows` 전환이 서는지로 본다. 그려진 중간 높이의 수는 기계의 빠르기를 따라가서 적기만 한다).
//   모두 적용 · 되돌리기 두 번, 보통 움직임과 줄인 움직임(전환도 중간 높이도 없음)으로 돈다. 폭 1440 · 390. 되돌린 뒤에는 누르기 전 자리다(≤ 2px).
//   이 카드를 누르는 동안 서버로 나가는 쓰기는 0건이다(ADR-0186 C10-3).
//
// 사용: npm run build && node gates/gate-suggest-fold.mjs
//   SUGGEST_FOLD_ENGINES=webkit,chromium (기본 둘 다) · SUGGEST_FOLD_PORT(기본 5296) · SUGGEST_FOLD_DIST=<폴더>(수리 전 번들로 RED 를 보일 때)

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";
import { advanceToAccount } from "../e2e/advanceOnboarding.mjs";
import { keepBrowser, outcome } from "./browser-keeper.mjs";
import { startGuardedPreview } from "./preview-guard.mjs";
import { watchStall } from "./diag-stall.mjs";
import { generalId, installBackend, json, meId, peerId, scrollerSelector, wait, workspaceId } from "./timeline-fake-backend.mjs";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.SUGGEST_FOLD_PORT || 5296);
const ENGINES = { webkit, chromium };
const engineNames = (process.env.SUGGEST_FOLD_ENGINES || "webkit,chromium").split(",").map((name) => name.trim());
for (const name of engineNames) if (!(name in ENGINES)) throw new Error(`SUGGEST_FOLD_ENGINES: 모르는 엔진 ${JSON.stringify(name)}`);
/** 스크롤 위치는 정수, 상자 가장자리는 소수라 1px 안팎이 남는다(`still-measure` 의 LIMITS 와 같은 까닭). */
const LIMIT_PX = 2;
const agentId = "00000000-0000-7000-8000-000000000401";

const member = (over) => ({ workspaceId, status: "active", role: "member", channelCount: 1, channelIds: [generalId], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over });
const roster = [
  member({ id: meId, kind: "human", role: "owner", displayName: "한울", handle: "haneul" }),
  member({ id: peerId, kind: "human", displayName: "다온", handle: "daon" }),
  member({ id: agentId, kind: "agent", displayName: "도담", handle: "dodam" }),
];
const START = new Date(2026, 11, 23, 9, 0, 0).getTime();
const row = (seq, authorMemberId, body, over = {}) => ({
  id: `0199eeee-0000-7000-8000-${String(seq).padStart(12, "0")}`,
  channelId: generalId, seq, hlcTs: START + seq * 60_000, hlcCount: 0, authorMemberId, type: "text", body, state: "sent", createdAtMs: START + seq * 60_000, ...over,
});
const said = (seq) => row(seq, seq % 3 === 0 ? meId : peerId, seq % 4 === 0 ? `${seq}번째 이야기예요. 창고 문이 늦게 열려서 다음 주부터는 미리 연락하기로 했어요.` : `${seq}번째 이야기예요.`);
const suggested = (seq, accent, body = "이 색은 어때요?") =>
  row(seq, agentId, body, { props: { "momo.command_suggest": { v: 1, command_id: "appearance.accent", args: { accent }, for_member_id: meId, label: "강조색" } } });
const resized = (seq) =>
  row(seq, agentId, "글자를 키워 볼까요?", { props: { "momo.command_suggest": { v: 1, command_id: "appearance.display", args: { fontSize: "larger", density: "compact" }, for_member_id: meId, label: "글자 크기" } } });
const PARAGRAPHS = Array(3).fill("창고 문이 늦게 열려서 다음 주부터는 미리 연락하기로 했고, 새벽 배송 앱의 색도 같이 맞추면 좋겠어요.").join("\n\n");
/** 누르는 카드는 늘 41번째 글이다. `above` 는 그보다 앞 글을 바꾸는 표, `after` 는 그 아래 글의 수. */
const PRESSED = 41;
const talk = (after, pressed, above = {}) => [
  ...Array.from({ length: PRESSED - 1 }, (_, i) => above[i + 1] ?? said(i + 1)),
  pressed,
  ...Array.from({ length: after }, (_, i) => said(i + PRESSED + 1)),
];
/**
 * `place`: 누르기 전 자리. `keep`: 움직이면 안 되는 것(`bottom` 바닥 거리 · `above` 카드의 위 끝과 그 위 · `below` 카드 아래).
 * `underCard` 는 바닥까지의 거리를 그때 카드 높이보다 그만큼 짧게 둔다: 접힌 뒤 남는 거리가 접힌 줄의 높이(51 · 63)에서 20 뺀 값이다. 160으로 못 박았더니
 * 글이 넓은 리눅스의 390에서 카드가 한 줄 더 높아(192 → 232) 접힌 만큼 내려올 자리가 9px 모자랐다(#8126).
 */
const SCENES = {
  B: { rows: talk(0, suggested(PRESSED, "seongun")), keep: "bottom" },
  F: { rows: talk(0, resized(PRESSED)), keep: "bottom", ms: 1500 },
  R: { rows: talk(30, suggested(PRESSED, "seongun")), place: { what: "card", top: 200 }, keep: "above" },
  N: { rows: talk(6, suggested(PRESSED, "seongun")), place: { underCard: 20 }, keep: "above", then: "message" },
  P: { rows: talk(30, suggested(PRESSED, "seongun", PARAGRAPHS)), place: { what: "row", top: -24 }, keep: "above", then: "reaction" },
  C: { rows: talk(30, suggested(PRESSED, "seongun")), place: { what: "card", top: -90 }, keep: "below" },
  T: {
    rows: talk(30, suggested(PRESSED, "gamram"), { [PRESSED - 8]: suggested(PRESSED - 8, "seongun") }),
    look: { v: 2, theme: "dawnsky", scheme: "light", signal: { preset: "seongun" }, density: "comfortable" },
    place: { what: "card", top: 200 },
    keep: "above",
  },
};

async function openChannel(browser, origin, { scene: { rows, look }, width, reduced }) {
  const context = await browser.newContext({ viewport: { width, height: 820 }, reducedMotion: reduced ? "reduce" : "no-preference", locale: "ko-KR", timezoneId: "Asia/Seoul" });
  if (look) await context.addInitScript((look) => localStorage.getItem("momo.web.appearance.v2") ?? localStorage.setItem("momo.web.appearance.v2", look), JSON.stringify(look));
  const backend = await installBackend(context, { port, rows: [] });
  const writes = [];
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET") writes.push(`${request.method()} ${url.pathname}`);
    else if (url.pathname.endsWith("/roster")) return json(route, { members: roster });
    else if (url.pathname.endsWith("/channels")) return json(route, { channels: [{ id: generalId, workspaceId, kind: "public", name: "배송", muted: false }] });
    else if (url.pathname.endsWith("/messages")) return json(route, { messages: url.searchParams.has("after") || url.searchParams.has("before") ? [] : rows });
    return route.fallback();
  });
  const page = await context.newPage();
  await watchStall(page, `fold ${width}${reduced ? " 줄임" : ""}`);
  if (process.env.N3_CSS) await page.addInitScript((css) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }, process.env.N3_CSS);
  await page.goto(origin, { waitUntil: "networkidle" });
  await advanceToAccount(page);
  await page.getByTestId("login-email").fill("haneul@example.test");
  await page.getByTestId("login-password").fill("gate-only");
  await page.getByTestId("login-submit").click();
  await page.locator(`[data-testid="channel-item"][data-channel-id="${generalId}"]`).waitFor({ state: "attached" });
  await page.evaluate((id) => (location.hash = `#/c/${id}`), generalId);
  await page.waitForFunction((selector) => (document.querySelector(selector)?.scrollHeight ?? 0) > 1200, scrollerSelector);
  for (let i = 0; i < 3; i += 1) {
    await page.evaluate((selector) => document.querySelector(selector).scrollTo(0, 1e6), scrollerSelector);
    await wait(300);
  }
  return { context, page, writes, backend };
}

/** 다른 사람의 새 글이 실시간으로 온다. */
const newMessage = ({ id, seq, body, authorMemberId }) => ({
  type: "message.new", v: 1, ts: Date.now(), seq,
  payload: { id, channel_id: generalId, seq, type: "text", body, author_member_id: authorMemberId, hlc_ts: START + seq * 60_000, hlc_count: 0, created_at_ms: START + seq * 60_000 },
});

/** 누를 카드(41번째 글)를 `place` 에 둔다. */
async function placeCard(page, place) {
  for (let i = 0; i < 40; i += 1) {
    const off = await page.evaluate(
      ({ selector, place, pressed }) => {
        const box = document.querySelector(selector);
        const row = box.querySelector(`[data-seq="${pressed}"]`);
        const card = row?.querySelector('[data-testid="appearance-suggest"]');
        const target = place.what === "card" ? card : row;
        const by =
          place.underCard !== undefined
            ? box.scrollHeight - box.clientHeight - box.scrollTop - ((card?.getBoundingClientRect().height ?? 0) - place.underCard)
            : target
              ? target.getBoundingClientRect().top - box.getBoundingClientRect().top - place.top
              : -300;
        box.scrollTop += by;
        return Math.abs(by);
      },
      { selector: scrollerSelector, place, pressed: PRESSED }
    );
    await wait(100);
    if (off < 1) break;
  }
  await wait(400);
}

/**
 * `act` 를 하고 `ms` 동안 그려지는 모든 프레임을 적는다. `act` 가 단추 이름이면 누를 카드의 그 단추를 누른다.
 * 돌려준 배열의 `slideMs` 는 그동안 그 카드에서 시작한 접힘 전환의 길이다(없으면 0).
 * 느린 기계(리눅스의 WebKit)는 그 시간에 한 장만 그리기도 해서(#8126) 한 때부터 시간을 세고, 그 뒤로 열 장이 찰 때까지, 늦어도 30초까지 본다.
 */
async function record(page, act, ms = 700) {
  await page.evaluate(
    ({ selector, button, pressed, ms }) => {
      const box = document.querySelector(selector);
      const probe = document.documentElement.appendChild(document.createElement("i"));
      const frames = [];
      let slideMs = 0;
      const onRun = ({ propertyName, target }) => {
        if (propertyName !== "grid-template-rows" || target.closest("[data-seq]")?.dataset.seq !== String(pressed)) return;
        for (const each of target.getAnimations()) if (each.transitionProperty === propertyName) slideMs = each.effect.getComputedTiming().duration;
      };
      box.addEventListener("transitionrun", onRun);
      let acted = null;
      window.__suggestFoldActed = () => (acted ??= { at: performance.now(), frames: frames.length });
      const read = () => {
        const edge = box.getBoundingClientRect().top;
        const tops = {};
        const shown = {};
        for (const row of box.querySelectorAll("[data-seq]")) {
          const { top, bottom } = row.getBoundingClientRect();
          tops[row.dataset.seq] = top;
          if (bottom > edge) shown[row.dataset.seq] = top;
        }
        const row = box.querySelector(`[data-seq="${pressed}"]`);
        const card = row.querySelector('[data-testid="appearance-suggest"]').getBoundingClientRect();
        // 카드의 위 끝은 그 글(`pressed`)과 다음 글 사이의 값으로 적는다.
        tops[pressed + 0.5] = shown[pressed + 0.5] = card.top;
        frames.push({ tops, shown, height: card.height, gap: box.scrollHeight - box.scrollTop - box.clientHeight, top: box.scrollTop, sh: box.scrollHeight });
      };
      window.__suggestFold = new Promise((done) => {
        let latest = null;
        const tick = () => {
          latest ??= performance.now() + 30_000;
          const observer = new ResizeObserver(() => {
            observer.disconnect();
            read();
            if (frames.length === 2 && button !== null)
              setTimeout(() => {
                window.__suggestFoldActed();
                box.querySelector(`[data-seq="${pressed}"] [data-testid="appearance-suggest-${button}"]`).click();
              }, 0);
          });
          observer.observe(probe);
          const now = performance.now();
          const seen = acted !== null && now - acted.at >= ms && frames.length >= acted.frames + 10;
          if (!seen && now < latest) requestAnimationFrame(tick);
          else {
            probe.remove();
            box.removeEventListener("transitionrun", onRun);
            done({ frames, slideMs });
          }
        };
        requestAnimationFrame(tick);
      });
    },
    { selector: scrollerSelector, button: typeof act === "string" ? act : null, pressed: PRESSED, ms }
  );
  if (typeof act === "function") {
    await wait(60);
    if (act() === 0) throw new Error("실시간 소식을 받을 창이 없다");
    await page.evaluate(() => window.__suggestFoldActed());
  }
  const { frames, slideMs } = await page.evaluate(() => window.__suggestFold);
  return Object.assign(frames, { slideMs });
}

const KEEP = { above: (seq) => seq < PRESSED + 1, below: (seq) => seq > PRESSED + 0.5 };
/** `from` 때 보이던 줄들이 `frames` 에서 가장 멀리 움직인 값(px). `keep` 이 `bottom` 이면 바닥에서 가장 멀어진 값. */
const farthest = (keep, from, frames) =>
  keep === "bottom"
    ? Math.max(...frames.map((frame) => Math.abs(frame.gap)))
    : Math.max(0, ...frames.flatMap((frame) => Object.entries(from.shown).flatMap(([seq, top]) => (KEEP[keep](Number(seq)) && seq in frame.tops ? [Math.abs(frame.tops[seq] - top)] : []))));

function judge(scene, frames, reduced) {
  const first = frames[0];
  const last = frames.at(-1);
  const moved = farthest(scene.keep, first, frames);
  const between = new Set(frames.map((frame) => frame.height).filter((height) => height !== first.height && height !== last.height)).size;
  const atOnce = reduced || scene.keep === "below";
  const problems = [];
  if (first.height === last.height) problems.push("카드 높이가 바뀌지 않았다");
  if (moved > LIMIT_PX) problems.push(`읽던 자리가 ${moved.toFixed(1)}px 움직였다`);
  if (atOnce && between > 0) problems.push(`한 번에 바뀌지 않았다(중간 높이 ${between}개)`);
  if (atOnce ? frames.slideMs > 0 : frames.slideMs < 150) problems.push(`접힘 전환이 ${frames.slideMs}ms 다`);
  return { text: `이동 ${moved.toFixed(2)}px · 높이 ${first.height} → ${last.height} · 전환 ${frames.slideMs}ms · 중간 높이 ${between} · 프레임 ${frames.length}`, problems };
}

/** 장면 하나를 처음부터 끝까지 돌려 `[이름, 글, 문제들]` 을 돌려준다. */
async function runScene(browser, origin, label, scene, { width, reduced }) {
  const results = [];
  const report = (part, { text, problems }) => results.push({ label: `${label} ${part}`, text, problems });
  const { context, page, writes, backend } = await openChannel(browser, origin, { scene, width, reduced });
  if (process.env.N3_OPEN_ONLY === "1") {
    await wait(300);
    await context.close();
    return [{ label, text: "열었다", problems: [] }];
  }
  if (scene.place) await placeCard(page, scene.place);
  const sent = writes.length;
  const spill = (part, frames) => {
    const far = frames.map((frame, i) => [i, Math.round(frame.gap * 10) / 10, Math.round(frame.height)]).filter(([, gap]) => Math.abs(gap) > 2);
    if (scene.keep === "bottom" && far.length > 0) console.log(`[n3 spill] ${label} ${part} · 전체 ${frames.length}장 · [몇 번째, 바닥 거리, 카드 높이] ${JSON.stringify(far.slice(0, 12))} · 앞뒤 ${JSON.stringify(frames.slice(Math.max(0, far[0][0] - 2), far.at(-1)[0] + 3).map((frame) => [Math.round(frame.gap * 10) / 10, Math.round(frame.height), frame.top, frame.sh]))}`);
  };
  const applied = await record(page, "apply", scene.ms);
  spill("apply", applied);
  report("apply", judge(scene, applied, reduced));
  await wait(300);
  const undone = await record(page, "undo", scene.ms);
  spill("undo", undone);
  report("undo", judge(scene, undone, reduced));
  const back = farthest(scene.keep, applied[0], undone.slice(-1));
  report("처음 자리", { text: `${back.toFixed(2)}px`, problems: back > LIMIT_PX ? [`되돌린 뒤 ${back.toFixed(1)}px 어긋났다`] : [] });
  await wait(300);
  const during = writes.slice(sent).filter((write) => !/\/(read-state|viewing|unarchive|presence\/activity)$/.test(write));
  if (during.length > 0) report("쓰기", { text: `${during.length}건`, problems: [`서버 쓰기 ${during.join(", ")}`] });
  if (scene.then === "reaction") {
    const frames = await record(page, () => backend.reaction("added", scene.rows[PRESSED - 1], "👍"));
    const moved = farthest("above", { shown: { [PRESSED]: frames[0].tops[PRESSED] } }, frames);
    const grown = frames.at(-1).tops[PRESSED + 1] - frames[0].tops[PRESSED + 1];
    report("반응", {
      text: `본문 이동 ${moved.toFixed(2)}px · 아랫글 ${grown.toFixed(1)}px`,
      problems: [...(moved > LIMIT_PX ? [`읽던 본문이 ${moved.toFixed(1)}px 움직였다`] : []), ...(Math.abs(grown) < 1 ? ["반응이 그려지지 않았다"] : [])],
    });
  }
  if (scene.then === "message") {
    await record(page, "apply");
    await wait(300);
    const next = said(PRESSED + 7);
    const frames = await record(page, () => backend.publish("ch:", newMessage(next)));
    const { gap, tops } = frames.at(-1);
    report("새 글", {
      text: `바닥 거리 ${gap.toFixed(2)}px`,
      problems: [...(gap > LIMIT_PX ? [`접힌 뒤 바닥에 있는데 새 글을 따라가지 않았다(${gap.toFixed(1)}px)`] : []), ...(String(next.seq) in tops ? [] : ["새 글이 그려지지 않았다"])],
    });
  }
  await context.close();
  return results;
}

const failures = [];
const unmeasured = [];
const server = await startGuardedPreview({ webRoot, port, extraArgs: process.env.SUGGEST_FOLD_DIST ? ["--outDir", process.env.SUGGEST_FOLD_DIST] : [] });
try {
  for (const engine of engineNames) {
    const keeper = keepBrowser(() => ENGINES[engine].launch(), `suggest-fold ${engine}`);
    try {
      const wanted = (process.env.N3_SCENES || Object.keys(SCENES).join(",")).split(",");
      for (let round = 0; round < Number(process.env.N3_REPEAT ?? 1); round += 1)
      for (const width of (process.env.N3_WIDTHS || "1440,390").split(",").map(Number)) for (const reduced of process.env.N3_REDUCED === "0" ? [false] : [false, true]) for (const [name, scene] of Object.entries(SCENES).filter(([name]) => wanted.includes(name))) {
        const label = `${engine} ${width}${reduced ? " 줄임" : ""} ${name}`;
        const results = (await keeper.run(label, (browser) => runScene(browser, server.origin, label, scene, { width, reduced }))) ?? [];
        for (const { label: part, text, problems } of results) {
          console.log(`${problems.length === 0 ? "PASS" : "FAIL"} ${part}: ${text}`);
          failures.push(...problems.map((problem) => `${part}: ${problem}`));
        }
      }
      unmeasured.push(...keeper.lost.map((label) => `${label}: 브라우저가 두 번 꺼졌다`));
    } finally {
      await keeper.close();
    }
  }
} finally {
  await server.stop();
}
const code = outcome("suggest-fold", { failures, unmeasured });
if (code === 0) console.log("gate:suggest-fold PASS");
process.exitCode = code;
