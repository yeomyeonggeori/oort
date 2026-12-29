#!/usr/bin/env node
// GATE: #8066 — 입력창 위에서 묻고 바로 답한다(시안 W1). 실제 번들 · 실제 가상 목록에서 잰다.
//
//   0px        물음이 서고 · 결정되고 · 지는 동안 대화의 보이는 줄과 입력창 카드가 한 픽셀도 움직이지 않는다(프레임마다 잰다).
//   1초        단추가 막 선 1초 동안 포인터 누름은 결정을 보내지 않는다.
//   한 번      부른 글 아래와 입력창 위에서 동시에(엇갈리게도) 눌러도 원장에 적힌 결정은 하나이고, 두 자리에 오류가 서지 않으며, 남는
//              말은 원장에 적힌 방향이다. 서버의 「먼저 닿은 것만 적는다」는 가짜 서버가 흉내 낸 것이다(실제 서버의 몫은 서버 시험).
//   차례       둘 이상이면 가장 오래된 물음과 남은 수. 남의 것은 단추가 없다. 끊기면 단추 대신 까닭.
//   없어진 것  사이드바 에이전트 카드 · 맨 위 띠의 에이전트 몫 · 화면의 「승인 필요」. 채널 줄은 점 하나.
//
// 사용: npm run build && node gates/gate-answer-in-place.mjs
//   ANSWER_GATE_PORT=<포트>  기본 5260        ANSWER_GATE_ENGINES=chromium,webkit
//   ANSWER_GATE_OUT=<폴더>   밝은 · 어두운 화면 × 1280 · 390 캡처를 남긴다(판정하지 않는다)

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as playwright from "playwright";
import { advanceToAccount } from "../e2e/advanceOnboarding.mjs";
import { startGuardedPreview } from "./preview-guard.mjs";
import { generalId, installBackend, json, meId, wait, workspaceId } from "./timeline-fake-backend.mjs";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.ANSWER_GATE_PORT || 5260);
const engines = (process.env.ANSWER_GATE_ENGINES || "chromium,webkit").split(",").map((name) => name.trim()).filter(Boolean);
const outDir = process.env.ANSWER_GATE_OUT ? resolve(process.env.ANSWER_GATE_OUT) : null;
const VIEWPORTS = { 1280: { width: 1280, height: 800 }, 390: { width: 390, height: 844 } };

const QUESTION = "스테이징에 배포해서 확인할까요?";
const seoyeon = "00000000-0000-7000-8000-000000000123";
const jihun = "00000000-0000-7000-8000-000000000124";
const hermes = "00000000-0000-7000-8000-000000000301";
const otherChannel = "00000000-0000-7000-8000-000000000223";
const T0 = Date.UTC(2026, 11, 22, 2, 10);

const problems = [];
const check = (ok, message) => {
  if (!ok) problems.push(message);
};

// ---------------------------------------------------------------------------------------------- 지어낸 팀과 대화

const member = (id, kind, displayName, handle, role = "member") => ({
  id, workspaceId, kind, status: "active", role, displayName, handle, channelCount: 2, channelIds: [generalId, otherChannel],
  capabilities: [], createdAtMs: 0, updatedAtMs: 0,
  ...(kind === "agent" ? { ownerHumanId: meId } : {}),
});
const roster = [
  member(meId, "human", "한지후", "jihu", "owner"),
  member(seoyeon, "human", "이서연", "seoyeon", "admin"),
  member(jihun, "human", "박지훈", "jihun"),
  member(hermes, "agent", "Hermes", "hermes"),
];
const channels = [
  { id: generalId, workspaceId, kind: "public", name: "general", topic: "", muted: false },
  { id: otherChannel, workspaceId, kind: "private", name: "디자인", topic: "", muted: false },
];
const CALL_INDEX = 3;
const TALK = [
  [jihun, "배포가 어제부터 두 번 실패했어요."],
  [seoyeon, "로그를 보면 마이그레이션 순서 쪽 같아요."],
  [jihun, "오늘 안에 고칠 수 있을까요?"],
  [meId, "@Hermes 배포 실패 원인 찾아서 고쳐 줘"],
  [seoyeon, "고마워요. 저는 고객 공지를 먼저 쓸게요."],
  [jihun, "공지는 짧게 부탁해요."],
  [seoyeon, "초안 올려 뒀어요. 한 번 봐 주세요."],
  [jihun, "읽었어요. 두 번째 문장만 줄이면 좋겠어요."],
  [seoyeon, "줄였어요."],
  [jihun, "좋아요. 그대로 나가요."],
  [seoyeon, "점심 뒤에 회의 하나 있어요."],
  [jihun, "네, 회의실은 제가 잡을게요."],
  [jihun, "오늘 배포는 5시로 미룰게요."],
  [seoyeon, "고객 문의는 세 건 왔어요. 답장 초안은 제가 써 둘게요."],
  [jihun, "고마워요. 상태 페이지 글도 같이 올려 주세요."],
  [seoyeon, "네, 올렸어요. 링크는 고객-지원에 있어요."],
  [jihun, "확인했어요."],
  [seoyeon, "회의는 2시에 해요."],
  [jihun, "좋아요. 그때 원인도 같이 봐요."],
  [seoyeon, "네, 그때 봐요."],
];
const messageId = (i) => `0199eeee-0000-7000-8000-${String(i).padStart(12, "0")}`;
const messages = TALK.map(([author, body], i) => ({
  id: messageId(i), channelId: generalId, seq: i + 1, hlcTs: T0 + i * 60_000, hlcCount: 0, authorMemberId: author, type: "text", body,
  state: "sent", createdAtMs: T0 + i * 60_000,
}));

const askId = (n) => `0199dddd-0000-7000-8000-${String(n).padStart(12, "0")}`;
const runId = (n) => `0199cccc-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** 에이전트가 묻는 것 하나. `trigger`는 부른 글(기본은 화면 위로 지나간 내 글). */
const ask = (n, over = {}) => ({ n, question: QUESTION, mode: "inline", canDecide: true, status: "pending", trigger: CALL_INDEX, agent: hermes, ...over });

/** 가짜 서버: 원장과 진행을 같은 사실에서 짓고, 결정은 먼저 닿은 것만 적는다. */
async function installAsks(context, backend) {
  const state = { asks: [], decisions: [], posts: 0, decisionDelayMs: 0, failNext: false };
  const approvalWire = (a) => ({
    id: askId(a.n), workspaceId, runId: runId(a.n), channelId: generalId, requestedBy: a.agent, actionType: "tool_call",
    payload: { tool_call: { name: "deploy.staging" }, ...a.payload }, status: a.status, createdAtMs: T0 + a.n * 1000, decisionMode: a.mode,
    isDirect: false, requestMessageId: messageId(a.trigger),
  });
  const runWire = (a) => ({
    id: runId(a.n), channelId: generalId, agentMemberId: a.agent, triggerMessageId: messageId(a.trigger), triggerSummary: "배포 실패 원인",
    status: a.status === "pending" ? "awaiting_approval" : "running", phase: a.status === "pending" ? "awaiting_approval" : a.done ? "succeeded" : "running",
    leaseState: "live", stepCount: 2, ahead: [], startedAtMs: T0, claimedAtMs: T0, createdAtMs: T0, updatedAtMs: Date.now(), lastEventAtMs: Date.now(),
    bundle: {
      approvalId: askId(a.n), status: a.status, decisionMode: a.mode, canDecide: a.status === "pending" && a.canDecide, actionType: "tool_call",
      ...(a.status === "pending" ? { intent: a.question, line: a.question } : {}),
    },
  });
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/v1/auth/login" || path === "/v1/auth/refresh") return route.fallback();
    if (path.endsWith("/roster")) return json(route, { members: roster });
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path === `/v1/workspaces/${workspaceId}`) {
      return json(route, { workspace: { id: workspaceId, slug: "dawn", name: "새벽팀", updatedAtMs: T0, roleLabels: {} } });
    }
    if (path.endsWith("/messages") && path.includes(generalId)) {
      return json(route, { messages: new URL(request.url()).searchParams.has("after") ? [] : messages });
    }
    if (path.endsWith("/agent-runs/progress")) return json(route, { runs: path.includes(generalId) ? state.asks.map(runWire) : [] });
    if (path.endsWith("/approvals")) {
      const status = new URL(request.url()).searchParams.get("status");
      return json(route, { approvals: state.asks.filter((a) => a.status === status).map(approvalWire) });
    }
    const decision = /\/approvals\/([0-9a-f-]{36})\/decision$/.exec(path);
    if (decision) {
      const body = request.postDataJSON();
      const target = state.asks.find((a) => askId(a.n) === decision[1]);
      if (state.failNext) {
        state.failNext = false;
        return json(route, { error: { message: "unavailable" } }, 503);
      }
      state.posts += 1;
      // 먼저 닿은 것만 적고, 뒤의 것은 적힌 상태를 실은 영수증으로 409를 받는다(서버 계약과 같은 모양).
      const first = target.status === "pending";
      if (first) {
        target.status = body.approve ? "approved" : "rejected";
        state.decisions.push({ approvalId: decision[1], approve: body.approve });
      }
      const status = target.status;
      await wait(state.decisionDelayMs);
      return json(route, { approval_id: decision[1], status, decided_by: meId, decided_at_ms: Date.now() }, first ? 200 : 409);
    }
    return route.fallback();
  });
  /** 원장과 진행이 바뀌었다고 알린다. 카드 글은 다른 대화로 알려 이 대화의 줄이 늘지 않게 한다(잴 것과 섞지 않는다). */
  let seq = 100;
  const publish = () => {
    backend.publish(`ch:ws${workspaceId.toUpperCase()}.${generalId.toUpperCase()}`, {
      type: "agent.run.event", v: 1, ts: Date.now(), payload: { run_id: runId(1), channel_id: generalId, kind: "approval" },
    });
    seq += 1;
    backend.publish(`ch:ws${workspaceId.toUpperCase()}.${otherChannel.toUpperCase()}`, {
      type: "message.new", v: 1, ts: Date.now(), seq,
      payload: { id: `0199bbbb-0000-7000-8000-${String(seq).padStart(12, "0")}`, channel_id: otherChannel, seq, type: "approval_request", body: "", author_member_id: hermes, hlc_ts: Date.now(), hlc_count: 0, created_at_ms: Date.now() },
    });
  };
  return { state, set: (asks) => { state.asks = asks; publish(); }, publish };
}

// ---------------------------------------------------------------------------------------------- 화면

async function open(browser, origin, { width, colorScheme = "light" }) {
  const context = await browser.newContext({
    viewport: VIEWPORTS[width], colorScheme, reducedMotion: "reduce", locale: "ko-KR", timezoneId: "Asia/Seoul", deviceScaleFactor: outDir ? 2 : 1,
  });
  const backend = await installBackend(context, { port, rows: [] });
  const asks = await installAsks(context, backend);
  const page = await context.newPage();
  await page.goto(origin, { waitUntil: "networkidle" });
  await advanceToAccount(page);
  await page.getByTestId("login-email").fill("jihu@example.test");
  await page.getByTestId("login-password").fill("gate-only");
  await page.getByTestId("login-submit").click();
  await page.locator(`[data-testid="channel-item"][data-channel-id="${generalId}"]`).waitFor({ state: "attached" });
  await page.evaluate((id) => { window.location.hash = `#/c/${id}`; }, generalId);
  await page.getByTestId("composer-input").waitFor();
  await page.getByText("네, 그때 봐요.").waitFor();
  await page.getByTestId("composer-working").waitFor({ state: "attached" });
  const deadline = Date.now() + 15_000;
  while (!backend.subscribed("ch:")) {
    if (Date.now() > deadline) throw new Error("실시간 구독이 서지 않았다");
    await wait(100);
  }
  // 두 자리 누름과 캡처에도 쓰는 첫 화면의 최소 대기다. 측정 기준은 매 동작 직전의 열 프레임이다.
  await Promise.all([wait(900), page.evaluate(() => document.fonts.ready)]);
  return { context, page, backend, asks };
}

/** 화면에 보이는 대화 줄과 입력창 카드의 y를 프레임마다 적기 시작한다. */
async function startRecorder(page) {
  await page.evaluate(() => {
    const read = () => {
      const out = {};
      for (const row of document.querySelectorAll('[data-testid="timeline-message"]')) {
        const box = row.getBoundingClientRect();
        if (box.bottom > 0 && box.top < window.innerHeight) out[row.dataset.messageId] = box.top;
      }
      out.card = document.querySelector('[data-testid="composer-frame"]').getBoundingClientRect().top;
      return out;
    };
    const rec = { base: null, max: 0, who: "", frames: 0, on: true };
    window.__answerRec = rec;
    let previous = "";
    let stable = 0;
    const tick = () => {
      if (!rec.on) return;
      const now = read();
      requestAnimationFrame(tick);
      // 가상 목록이 줄을 더 세우거나 자리를 고치면 열 프레임을 처음부터 다시 센다.
      if (!rec.base) {
        const signature = JSON.stringify(now);
        stable = signature === previous ? stable + 1 : 1;
        previous = signature;
        if (stable === 10 && Object.keys(now).length - 1 >= 5) rec.base = now;
        return;
      }
      rec.frames += 1;
      for (const [key, y] of Object.entries(rec.base)) {
        const moved = now[key] === undefined ? Infinity : Math.abs(now[key] - y);
        if (moved > rec.max) { rec.max = moved; rec.who = key; }
      }
    };
    requestAnimationFrame(tick);
  });
  await page.waitForFunction(() => window.__answerRec.base !== null, undefined, { timeout: 8_000 });
}
const stopRecorder = (page) =>
  page.evaluate(() => {
    const rec = window.__answerRec;
    rec.on = false;
    return { max: rec.max, who: rec.who, frames: rec.frames, rows: Object.keys(rec.base).length - 1 };
  });

async function still(page, label, act) {
  await startRecorder(page);
  await act();
  // 클릭·응답을 기다리며 그린 프레임은 이동 판정에는 넣되, 결과가 선 뒤의 스무 장에는 넣지 않는다.
  const atResult = await page.evaluate(() => window.__answerRec.frames);
  await Promise.all([
    page.waitForFunction((from) => window.__answerRec.frames >= from + 20, atResult, { timeout: 8_000 }),
    wait(500), // 빠른 화면에서도 늦게 오는 변화와 두 번째 누름의 부작용을 원래만큼 지켜본다.
  ]);
  const result = await stopRecorder(page);
  check(result.rows >= 5, `${label}: 잰 줄이 ${result.rows}개뿐이다`);
  check(result.frames - atResult >= 20, `${label}: 결과 뒤 프레임을 ${result.frames - atResult}개만 쟀다`);
  check(result.max <= 0.01, `${label}: ${result.who}가 ${result.max}px 움직였다`);
  console.log(`  ${label}: 최대 이동 ${result.max}px · 줄 ${result.rows} · 프레임 ${result.frames}`);
}

const visible = (page, id) => page.getByTestId(id).isVisible();

async function measure(browser, origin, engine, width) {
  const at = `${engine} ${width}`;
  const { context, page, asks } = await open(browser, origin, { width });
  try {
    // 짧은 물음은 좁은 폭에서도 그 자리에서 답한다.
    const first = ask(1, { question: "지금 배포할까요?" });
    await still(page, `${at} 물음이 섬`, async () => {
      asks.set([first]);
      await page.getByTestId("composer-approval-approve").waitFor();
    });
    check((await page.getByTestId("composer-ask-question").textContent()) === first.question, `${at}: 물음 문장이 다르다`);
    const reach = await page.evaluate(() => {
      const button = document.querySelector('[data-testid="composer-approval-approve"]').getBoundingClientRect();
      const shell = document.querySelector('[data-testid="composer-working"]').getBoundingClientRect();
      const x = button.left + button.width / 2;
      const hit = (y) => document.elementFromPoint(x, y)?.closest('[data-testid="composer-approval-approve"]') != null;
      // 넓은 창에서 목록은 입력창 뒤로 이어진다(#8126). 덮였는지는 목록 상자가 아니라 맨 아래 글이 말한다.
      const last = [...document.querySelectorAll('[data-testid="timeline-message"]')].at(-1).getBoundingClientRect();
      return { shell: shell.height, inShell: button.top >= shell.top - 0.01 && button.bottom <= shell.bottom + 0.01, edge: hit(shell.top + 2) && hit(shell.bottom - 2), clear: shell.top >= last.bottom - 0.5, wide: document.documentElement.scrollWidth <= window.innerWidth };
    });
    check(reach.shell === (width < 600 ? 44 : 36), `${at}: 칸 높이 ${reach.shell}`);
    check(reach.inShell && reach.clear && reach.wide, `${at}: 단추가 칸을 넘치거나 대화를 덮는다 ${JSON.stringify(reach)}`);
    if (width < 600) check(reach.edge, `${at}: 폰 폭의 누르는 면이 칸 높이(44)를 채우지 않는다`);

    // 새 물음은 서 있던 단추를 밀어내지 않고 수만 는다.
    await still(page, `${at} 새 물음이 옴`, async () => {
      asks.set([first, ask(2, { question: "다음 것도 지울까요?" })]);
      await page.getByTestId("composer-ask-more").waitFor();
    });
    check((await page.getByTestId("composer-ask-question").textContent()) === first.question, `${at}: 서 있던 물음이 바뀌었다`);

    // 결정하면 다음 물음이 서고, 막 선 단추는 같은 자리를 연달아 눌러도 받지 않는다.
    await wait(1100);
    const posts = asks.state.posts;
    await still(page, `${at} 결정하고 다음 물음이 섬`, async () => {
      const box = await page.getByTestId("composer-approval-approve").boundingBox();
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      await page.mouse.click(x, y);
      await page.locator('[data-testid="composer-ask-question"]', { hasText: "다음 것도 지울까요?" }).waitFor();
      await page.mouse.click(x, y);
      await wait(150);
      await page.mouse.click(x, y);
    });
    check(asks.state.posts === posts + 1, `${at}: 막 선 1초 동안의 누름이 결정을 보냈다(${asks.state.posts - posts}건)`);
    await wait(700);
    await still(page, `${at} 마지막 결정 뒤 줄이 짐`, async () => {
      await page.getByTestId("composer-approval-reject").click();
      await page.getByTestId("composer-ask-receipt").waitFor();
      asks.set(asks.state.asks.map((a) => ({ ...a, done: true })));
      await page.getByTestId("composer-ask-receipt").waitFor({ state: "detached" });
    });
    check(JSON.stringify(asks.state.decisions.map((d) => d.approve)) === "[true,false]", `${at}: 적힌 결정 ${JSON.stringify(asks.state.decisions)}`);

    // 보내지 못하면 단추는 남고 까닭이 같은 칸에 선다. 이름을 누르면 일하는 에이전트가 열린다.
    asks.set([ask(9, { question: "지금 지울까요?" })]);
    await page.getByTestId("composer-approval-approve").waitFor();
    await wait(1100);
    asks.state.failNext = true;
    await still(page, `${at} 결정을 보내지 못함`, async () => {
      await page.getByTestId("composer-approval-approve").click();
      await page.getByTestId("composer-approval-error").waitFor();
    });
    const failed = await page.evaluate(() => {
      const box = (id) => document.querySelector(`[data-testid="${id}"]`).getBoundingClientRect();
      const [text, approve, shell] = [box("composer-approval-error"), box("composer-approval-approve"), box("composer-working")];
      const el = document.querySelector('[data-testid="composer-approval-error"]');
      return { apart: text.right <= approve.left, inside: text.top >= shell.top - 0.5 && text.bottom <= shell.bottom + 0.5, whole: el.scrollHeight <= el.clientHeight + 1, text: el.textContent, height: el.clientHeight, question: getComputedStyle(document.querySelector('[data-testid="composer-ask-question"]')).visibility };
    });
    check(failed.apart && failed.inside && failed.whole && failed.question === "hidden", `${at}: 실패 문장의 자리가 틀렸다 ${JSON.stringify(failed)}`);
    await page.getByTestId("composer-ask-agent").click();
    await page.getByTestId("composer-working-popover").waitFor();
    check(!(await page.getByTestId("composer-working-popover").innerText()).includes("승인 필요"), `${at}: 에이전트 목록이 「승인 필요」라고 말한다`);
    await page.keyboard.press("Escape");

    // 남이 결정할 것: 말만 있고 단추가 없다.
    await still(page, `${at} 남의 물음`, async () => {
      asks.set([ask(3, { canDecide: false })]);
      await page.getByText("관리자의 승인을 기다려요").waitFor();
    });
    check(!(await visible(page, "composer-ask")), `${at}: 남의 물음에 답하는 줄이 섰다`);
    check((await page.getByTestId("channel-ask-dot").count()) === 0, `${at}: 남의 물음에 채널 점이 섰다`);

    // 끊김: 단추 대신 까닭.
    asks.set([ask(4)]);
    await page.locator('[data-testid="composer-ask-question"]', { hasText: QUESTION }).waitFor();
    check((await page.getByTestId("channel-ask-dot").count()) === 1, `${at}: 답할 물음이 있는데 채널 점이 없다`);
    check((await page.getByTestId("sidebar-now-card").count()) === 0, `${at}: 사이드바 에이전트 카드가 남아 있다`);
    check((await page.getByTestId("ade-summary").count()) === 0, `${at}: 맨 위 띠가 에이전트 몫을 말한다`);
    await context.setOffline(true);
    await page.getByTestId("composer-ask-blocked").waitFor();
    check((await page.locator("[data-decision]:visible").count()) === 0, `${at}: 끊겼는데 결정 단추가 서 있다`);
    const reason = await page.getByTestId("composer-ask-blocked").evaluate((el) => el.scrollHeight <= el.clientHeight + 1);
    check(reason, `${at}: 끊긴 까닭이 잘렸다`);
    await context.setOffline(false);
  } finally {
    await context.close();
  }
}

/** 부른 글 아래와 입력창 위, 두 자리에서 같은 순간에 누른다. */
async function twoPlaces(browser, origin, engine) {
  for (const [above, below] of [["approve", "approve"], ["reject", "approve"], ["approve", "reject"]]) {
    const at = `${engine} 두 자리(${above} · ${below})`;
    const { context, page, asks } = await open(browser, origin, { width: 1280 });
    try {
      // 부른 글 아래 장(#8075)은 화면에 다 보이면 입력창 위 줄이 비킨다. 부른 글이 화면 위로 막 지나간 자리에서는 둘 다 DOM에 있다.
      asks.state.decisionDelayMs = 120;
      asks.set([ask(1, { trigger: 7 })]);
      await page.getByTestId(`request-card-approval-${above}`).waitFor({ state: "attached" });
      await page.getByTestId(`composer-approval-${below}`).waitFor();
      await wait(1100);
      await page.evaluate(([a, b]) => {
        document.querySelector(`[data-testid="request-card-approval-${a}"]`).click();
        document.querySelector(`[data-testid="composer-approval-${b}"]`).click();
      }, [above, below]);
      await wait(600);
      check(asks.state.posts === 2, `${at}: 두 누름이 다 나가지 않았다(${asks.state.posts})`);
      check(asks.state.decisions.length === 1, `${at}: 적힌 결정이 ${asks.state.decisions.length}건이다`);
      check((await page.locator('[data-testid$="-approval-error"]').count()) === 0, `${at}: 오류 줄이 섰다`);
      check((await page.locator("[data-decision]:visible").count()) === 0, `${at}: 끝난 물음의 단추가 남아 있다`);
      const recorded = asks.state.decisions[0]?.approve ? "승인" : "거부";
      const said = (await page.getByTestId("composer-ask-announce").textContent()) ?? "";
      check(said.includes(recorded), `${at}: 원장은 ${recorded}인데 줄은 「${said}」라고 말한다`);
      console.log(`  ${at}: 요청 ${asks.state.posts} · 적힌 결정 ${asks.state.decisions.length}(${recorded}) · 「${said}」`);
    } finally {
      await context.close();
    }
  }
}

async function capture(browser, origin) {
  mkdirSync(outDir, { recursive: true });
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"]) {
      const { context, page, asks } = await open(browser, origin, { width, colorScheme });
      const shot = async (name) => {
        await wait(1200);
        await page.mouse.move(2, 2);
        const text = (await page.locator("body").innerText()).includes("승인 필요");
        // 부른 글 옆 상태 칩은 이 게이트의 몫이 아니다(부른 글은 화면 위로 지나가 있다).
        check(!text, `캡처 ${name} ${width}: 화면에 「승인 필요」가 있다`);
        await page.screenshot({ path: resolve(outDir, `${name}-${width}-${colorScheme}.png`) });
      };
      try {
        asks.set([ask(1, { question: width < 600 ? "지금 배포할까요?" : QUESTION })]);
        await page.getByTestId("composer-approval-approve").waitFor();
        await shot("1-ask");
        asks.set([ask(1), ask(2), ask(3)]);
        await page.getByTestId("composer-ask-more").waitFor();
        await shot("2-several");
        asks.set([ask(4, { question: "운영 데이터베이스의 지난달 백업 가운데 겹치는 것 서른두 개를 지우고 보관 기간을 두 주로 줄여서 저장 공간을 비워도 될까요?" })]);
        await page.getByTestId("composer-ask-open").waitFor();
        await shot("3-open-to-decide");
        asks.set([ask(5, { canDecide: false })]);
        await page.getByText("관리자의 승인을 기다려요").waitFor();
        await shot("4-someone-else");
        asks.set([ask(6)]);
        await page.locator('[data-testid="composer-ask-question"]', { hasText: QUESTION }).waitFor();
        await context.setOffline(true);
        await page.getByTestId("composer-ask-blocked").waitFor();
        await shot("5-offline");
      } finally {
        await context.close();
      }
    }
  }
}

const server = await startGuardedPreview({ webRoot, port, portEnvVar: "ANSWER_GATE_PORT" });
try {
  for (const engine of engines) {
    const browser = await playwright[engine].launch();
    try {
      for (const width of [1280, 390]) await measure(browser, server.origin, engine, width);
      await twoPlaces(browser, server.origin, engine);
      if (outDir && engine === engines[0]) await capture(browser, server.origin);
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.stop();
}
if (problems.length > 0) {
  console.error(`GATE FAIL: answer-in-place\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("GATE PASS: answer-in-place");
