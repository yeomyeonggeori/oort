#!/usr/bin/env node
// GATE: #8075 — 부른 글 아래 한 장(시안 W2). 실제 번들 · 실제 가상 목록에서 잰다.
//
//   짧은 답    수령 때의 시작 보고만 있고 끝난 일에는 장이 서지 않는다.
//   끝남      성공한 일의 장은 접힌다(#8092): 한 일이 있을 때의 한 줄과 답글로 가는 길만 부른 말풍선 쪽 끝에 남고, 장 아래 글은 0px이다.
//   아직      아무도 가져가지 않은 요청에는 장이 서지 않고 입력창 위 줄이 말한다(#8092). 대화는 움직이지 않는다.
//   한 번만    장이 처음 설 때 바닥을 보고 있으면 장 아래 글과 입력창은 0px이고, 부른 글과 그 위만 장 높이만큼 한 번 올라간다.
//   0px        선 뒤에는 단계 · 물음 · 결정 · 답글 · 그만하기 확인 · 멈춤 · 끊김에 부른 글 위쪽까지 모든 줄이 한 픽셀도 움직이지 않는다.
//   한 자리    장이 화면에 다 보이는 동안 입력창 위 줄은 비고, 장이 나가면 돌아온다. 같은 물음의 단추가 두 자리에 서지 않는다.
//   읽기 수    장이 1개든 20개든 같은 사건에 나가는 읽기 요청 수가 같다(끝점마다 센다). 활동 기록은 끝난 일의 한 줄을 위해 여는 때 한 번씩만 읽는다.
//
// 사용: npm run build && node gates/gate-request-card.mjs
//   REQUEST_CARD_GATE_PORT=<포트>  기본 5262        REQUEST_CARD_GATE_ENGINES=chromium,webkit
//   REQUEST_CARD_GATE_OUT=<폴더>   밝은 · 어두운 화면 × 1280 · 390 캡처를 남긴다(판정하지 않는다)

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as playwright from "playwright";
import { advanceToAccount } from "../e2e/advanceOnboarding.mjs";
import { assertLayout, openLayout } from "./message-layout.mjs";
import { startGuardedPreview } from "./preview-guard.mjs";
import { generalId, installBackend, json, meId, wait, workspaceId } from "./timeline-fake-backend.mjs";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.REQUEST_CARD_GATE_PORT || 5262);
const engines = (process.env.REQUEST_CARD_GATE_ENGINES || "chromium,webkit").split(",").map((name) => name.trim()).filter(Boolean);
const outDir = process.env.REQUEST_CARD_GATE_OUT ? resolve(process.env.REQUEST_CARD_GATE_OUT) : null;
const VIEWPORTS = { 1280: { width: 1280, height: 800 }, 390: { width: 390, height: 844 } };

const seoyeon = "00000000-0000-7000-8000-000000000123";
const jihun = "00000000-0000-7000-8000-000000000124";
const hermes = "00000000-0000-7000-8000-000000000301";

const problems = [];
const check = (ok, message) => {
  if (!ok) problems.push(message);
};

// ---------------------------------------------------------------------------------------------- 지어낸 팀과 대화

const member = (id, kind, displayName, handle, role = "member") => ({
  id, workspaceId, kind, status: "active", role, displayName, handle, channelCount: 2, channelIds: [generalId, "00000000-0000-7000-8000-000000000223"],
  capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...(kind === "agent" ? { ownerHumanId: meId } : {}),
});
const roster = [
  member(meId, "human", "한지후", "jihu", "owner"),
  member(seoyeon, "human", "이서연", "seoyeon", "admin"),
  member(jihun, "human", "박지훈", "jihun"),
  member(hermes, "agent", "Hermes", "hermes"),
];
const otherChannel = "00000000-0000-7000-8000-000000000223";
const channels = [
  { id: generalId, workspaceId, kind: "public", name: "general", topic: "", muted: false },
  { id: otherChannel, workspaceId, kind: "private", name: "디자인", topic: "", muted: false },
];
const BEFORE = [
  [seoyeon, "고객 문의는 세 건 왔어요. 답장 초안은 제가 써 둘게요."],
  [jihun, "고마워요. 상태 페이지 글도 같이 올려 주세요."],
  [seoyeon, "네, 올렸어요. 링크는 고객-지원에 있어요."],
  [jihun, "확인했어요."],
];
const NEAR = [
  [seoyeon, "어제 밤에 502가 몇 번 있었어요."],
  [jihun, "재시작이 겹친 것 같아요. 누가 볼까요?"],
];
const CALL = [meId, "@hermes 502 원인 찾아서 고치는 PR까지 부탁해요"];
const AFTER = [
  [jihun, "오늘 배포는 5시로 미룰게요."],
  [seoyeon, "네, 공지에 적어 둘게요."],
];
const messageId = (i) => `0199eeee-0000-7000-8000-${String(i).padStart(12, "0")}`;
const runId = (n) => `0199cccc-0000-7000-8000-${String(n).padStart(12, "0")}`;
const askId = (n) => `0199dddd-0000-7000-8000-${String(n).padStart(12, "0")}`;
const MIN = 60_000;

function talk(lines) {
  const t0 = Date.now() - 60 * MIN;
  return lines.map(([author, body], i) => ({
    id: messageId(i), channelId: generalId, seq: i + 1, hlcTs: t0 + i * MIN, hlcCount: 0, authorMemberId: author, type: "text", body,
    state: "sent", createdAtMs: t0 + i * MIN,
  }));
}
/** 부른 글 위로 화면을 넘칠 만큼 옛 글이 있고 아래로 두 줄이 있는 대화. */
const ONE = [...BEFORE, ...BEFORE, ...BEFORE, ...BEFORE, ...NEAR, CALL, ...AFTER];
const CALL_AT = ONE.indexOf(CALL);

/** 실행 하나의 진행. 기본은 단계를 둘 알린(시작 보고 다음) 도는 일이다. */
const run = (n, trigger, over = {}) => {
  const now = Date.now();
  return {
    id: runId(n), channelId: generalId, agentMemberId: hermes, triggerMessageId: messageId(trigger), triggerSummary: "502 원인",
    status: over.phase ?? "running", phase: "running", leaseState: "live", stepCount: 2, latestStage: "재시작 로그를 읽는 중", ahead: [], planDone: 2, planTotal: 4,
    claimedAtMs: now - 12 * MIN, startedAtMs: now - 12 * MIN - 5000, createdAtMs: now - 13 * MIN, updatedAtMs: now, lastEventAtMs: now, ...over,
  };
};
const QUESTION = "스테이징에 배포해서 확인할까요?";
const asking = (n, trigger, over = {}, bundle = {}) =>
  run(n, trigger, {
    phase: "awaiting_approval",
    status: "awaiting_approval",
    bundle: { approvalId: askId(n), status: "pending", decisionMode: "inline", canDecide: true, actionType: "tool_call", intent: QUESTION, line: QUESTION, ...bundle },
    ...over,
  });

async function installServer(context, backend, lines) {
  const messages = talk(lines);
  const state = { runs: [], decisions: [], cancels: [], reads: new Map() };
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (request.method() === "GET") {
      const name = path.replace(`/v1/workspaces/${workspaceId}`, "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id");
      state.reads.set(name, (state.reads.get(name) ?? 0) + 1);
    }
    if (path === "/v1/auth/login" || path === "/v1/auth/refresh") return route.fallback();
    if (path.endsWith("/roster")) return json(route, { members: roster });
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path === `/v1/workspaces/${workspaceId}`) {
      return json(route, { workspace: { id: workspaceId, slug: "dawn", name: "새벽팀", updatedAtMs: 0, roleLabels: {} } });
    }
    if (path.endsWith("/messages")) return json(route, { messages: url.searchParams.has("after") || !path.includes(generalId) ? [] : messages });
    if (path.endsWith("/agent-runs/progress")) return json(route, { runs: path.includes(generalId) ? state.runs : [] });
    if (/\/agent-runs\/[^/]+\/events$/.test(path)) return json(route, { runId: path.split("/").at(-2), events: [] });
    if (path.endsWith("/liveness")) return json(route, { agentMemberId: hermes, state: "quiet", lastSignalAtMs: Date.now() - 40 * MIN });
    if (path.endsWith("/approvals")) {
      const wanted = url.searchParams.get("status");
      const rows = state.runs.filter((r) => r.bundle?.status === wanted && r.ledger !== false);
      return json(route, {
        approvals: rows.map((r) => ({
          id: r.bundle.approvalId, workspaceId, runId: r.id, channelId: generalId, requestedBy: hermes, actionType: "tool_call",
          payload: { tool_call: { name: "deploy.staging" } }, status: r.bundle.status, createdAtMs: r.createdAtMs, decisionMode: r.bundle.decisionMode,
          isDirect: false, requestMessageId: r.triggerMessageId,
        })),
      });
    }
    const decision = /\/approvals\/([0-9a-f-]{36})\/decision$/.exec(path);
    if (decision) {
      const { approve } = request.postDataJSON();
      state.decisions.push(approve);
      const target = state.runs.find((r) => r.bundle?.approvalId === decision[1]);
      target.bundle = { ...target.bundle, status: approve ? "approved" : "rejected", canDecide: false, intent: undefined };
      target.phase = target.status = approve ? "running" : "cancelled";
      if (!approve) target.endReason = "approval_rejected";
      return json(route, { approval_id: decision[1], status: target.bundle.status, decided_by: meId, decided_at_ms: Date.now() });
    }
    const cancel = /\/agent-runs\/([0-9a-f-]{36})\/cancel$/.exec(path);
    if (cancel) {
      state.cancels.push(cancel[1]);
      const target = state.runs.find((r) => r.id === cancel[1]);
      Object.assign(target, { phase: "cancelled", status: "cancelled", endReason: "human_cancelled", finishedAtMs: Date.now() });
      return json(route, { runId: cancel[1], status: "cancelled", workSessionsTerminated: false, linkedWorkSessionIds: [] });
    }
    return route.fallback();
  });
  const topic = `ch:ws${workspaceId.toUpperCase()}.${generalId.toUpperCase()}`;
  let seq = lines.length;
  const send = (channelId, over) => {
    seq += 1;
    backend.publish(`ch:ws${workspaceId.toUpperCase()}.${channelId.toUpperCase()}`, {
      type: "message.new", v: 1, ts: Date.now(), seq,
      payload: { id: messageId(1000 + seq), channel_id: channelId, seq, body: "", author_member_id: hermes, hlc_ts: Date.now(), hlc_count: 0, created_at_ms: Date.now(), ...over },
    });
  };
  const publish = () =>
    backend.publish(topic, { type: "agent.run.event", v: 1, ts: Date.now(), payload: { run_id: runId(1), channel_id: generalId, kind: "stage" } });
  return {
    state,
    publish,
    /** 진행을 바꾼다. 승인 원장도 다시 읽게 다른 대화의 승인 카드 글로 알린다(이 대화의 줄은 늘지 않는다). */
    set(runs) {
      state.runs = runs;
      publish();
      send(otherChannel, { type: "approval_request" });
    },
    /** 부른 글의 스레드에 에이전트의 답이 달린다. */
    reply: (root, body) => send(generalId, { type: "text", body, root_id: messageId(root) }),
  };
}

async function open(browser, origin, { width, lines = ONE, runs = [], colorScheme = "light", layout = "bubble", locale = "ko-KR", wide = false }) {
  const context = await browser.newContext({
    viewport: VIEWPORTS[width], colorScheme, reducedMotion: "reduce", locale, timezoneId: "Asia/Seoul", deviceScaleFactor: outDir ? 2 : 1,
  });
  await openLayout(context, layout);
  const backend = await installBackend(context, { port, rows: [] });
  const server = await installServer(context, backend, lines);
  server.state.runs = runs;
  const page = await context.newPage();
  await page.goto(origin, { waitUntil: "networkidle" });
  await advanceToAccount(page);
  await page.getByTestId("login-email").fill("jihu@example.test");
  await page.getByTestId("login-password").fill("gate-only");
  await page.getByTestId("login-submit").click();
  await page.locator(`[data-testid="channel-item"][data-channel-id="${generalId}"]`).waitFor({ state: "attached" });
  await page.evaluate((id) => { window.location.hash = `#/c/${id}`; }, generalId);
  await page.getByTestId("composer-input").waitFor();
  await page.locator(`[data-message-id="${messageId(lines.length - 1)}"]`).waitFor();
  // 글이 넓은 기계(한글 한 글자가 1em 인 리눅스의 글꼴)를 이 맥의 넓은 글꼴로 흉내 낸다(#8126).
  if (wide) await page.addStyleTag({ content: "* { font-family: Verdana, sans-serif !important; letter-spacing: 0.16em !important; }" });
  const deadline = Date.now() + 15_000;
  while (!backend.subscribed("ch:")) {
    if (Date.now() > deadline) throw new Error("실시간 구독이 서지 않았다");
    await wait(100);
  }
  await wait(900);
  return { context, page, backend, server };
}

// ---------------------------------------------------------------------------------------------- 재기

/** 재기 시작하기 전에 그림이 이만큼 이어져야 한다. */
const FLOWING_FRAMES = 10;
/** 막 연 화면은 느린 WebKit에서 한동안 그림을 내지 않는다. 그때 재기 시작하면 장면이 끝날 때까지 두어 장뿐이라 「덜 쟀다」(런 53155048961). */
async function flowing(page) {
  await page.evaluate(
    (frames) =>
      new Promise((done, fail) => {
        const late = setTimeout(() => fail(new Error(`30초 안에 그림이 ${frames}장 이어지지 않았다`)), 30_000);
        let seen = 0;
        const tick = () => {
          seen += 1;
          if (seen < frames) return requestAnimationFrame(tick);
          clearTimeout(late);
          done();
        };
        requestAnimationFrame(tick);
      }),
    FLOWING_FRAMES
  );
}

/**
 * 보이는 대화 줄의 위 끝과 입력창 카드를 프레임마다 **그리기 직전에** 적는다(`still-measure` 와 같은 때). 가상 목록은 줄이 자란 것을 그리기 직전(ResizeObserver)에
 * 바로잡으므로 rAF 안에서 읽으면 화면에 나온 적 없는 중간 자리를 센다. 그린 뒤의 태스크에서 읽어도 같다: 느린 기계에서는 다음 그림의 DOM 이 먼저 바뀌어 있을 수 있다(#8126).
 */
async function record(page, act) {
  await flowing(page);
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
    const rec = { base: read(), max: {}, steps: {}, last: null, frames: 0, on: true };
    rec.last = rec.base;
    window.__rec = rec;
    const probe = document.documentElement.appendChild(document.createElement("div"));
    probe.style.cssText = "position:fixed;left:-9px;top:0;width:1px;height:1px;pointer-events:none";
    const sample = () => {
      if (!rec.on) return;
      rec.frames += 1;
      const now = read();
      for (const [key, y] of Object.entries(rec.base)) {
        if (now[key] === undefined) continue;
        rec.max[key] = Math.max(rec.max[key] ?? 0, Math.abs(now[key] - y));
        if (rec.last[key] !== undefined && Math.abs(now[key] - rec.last[key]) > 0.01) rec.steps[key] = (rec.steps[key] ?? 0) + 1;
      }
      rec.last = now;
    };
    // 새 관찰자는 목록의 맨 끝이라, 그 프레임의 다른 관찰자가 바로잡은 뒤 · 그리기 앞에 돈다.
    const tick = () => {
      if (!rec.on) return probe.remove();
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        sample();
      });
      observer.observe(probe);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await act();
  await wait(500);
  return page.evaluate(() => {
    window.__rec.on = false;
    const { max, steps, frames } = window.__rec;
    return { max, steps, frames };
  });
}
async function still(page, label, act) {
  const { max, frames } = await record(page, act);
  const worst = Object.entries(max).sort((a, b) => b[1] - a[1])[0] ?? ["-", Infinity];
  check(frames >= 10 && Object.keys(max).length >= 5, `${label}: 덜 쟀다(줄 ${Object.keys(max).length} · 프레임 ${frames} · 지금 붙은 줄 ${await page.locator('[data-testid="timeline-message"]').count()})`);
  check(worst[1] <= 0.01, `${label}: ${worst[0]}가 ${worst[1]}px 움직였다`);
  console.log(`  ${label}: 최대 이동 ${worst[1]}px · 줄 ${Object.keys(max).length} · 프레임 ${frames}`);
}
/** 성공한 일의 장이 접힌다: 아래 글과 입력창은 0px, 부른 글과 그 위는 줄어든 만큼 한 번에 내려온다. 남은 답글 줄은 부른 말풍선의 오른쪽 끝에 붙는다. */
async function folds(page, label, call, act) {
  const before = await height(page);
  const fell = await record(page, act);
  const left = await page.locator(`[data-message-id="${messageId(call)}"]`).evaluate((row) => {
    const shape = row.querySelector(".bubble-shape").getBoundingClientRect();
    const slot = row.querySelector('[data-testid="message-run-status-slot"]').getBoundingClientRect();
    // 단추의 상자가 아니라 글의 끝으로 잰다: 상자는 칸만큼 늘어난 채 글만 반대쪽 끝에 설 수 있다.
    const thread = row.querySelector('[data-testid="thread-count"]')?.getBoundingClientRect();
    return { slot: slot.height, thread: thread ? { off: shape.right - thread.right, below: thread.top - shape.bottom } : null };
  });
  const below = Math.max(...[call + 1, call + 2].map((i) => fell.max[messageId(i)]));
  const above = fell.max[messageId(call)];
  check(below <= 0.01, `${label}: 장 아래 글이 ${below}px 움직였다`);
  check(fell.steps[messageId(call)] === 1 && above > 0 && above < before + 8.5, `${label}: 부른 글이 ${above}px를 ${fell.steps[messageId(call)]}번에 움직였다(장 ${before})`);
  check(left.slot < before / 2, `${label}: 접힌 자리가 ${left.slot}px 남았다(장 ${before})`);
  check(left.thread !== null, `${label}: 답글로 가는 길이 사라졌다`);
  if (left.thread !== null) check(left.thread.off >= 0 && left.thread.off <= 20 && left.thread.below >= 0 && left.thread.below <= 20, `${label}: 답글 줄이 부른 말풍선에서 떨어졌다(오른쪽 끝 ${left.thread.off}px · 아래 ${left.thread.below}px)`);
  console.log(`  ${label}: 아래 글 ${below}px · 부른 글과 그 위 ${above}px 한 번 · 남은 자리 ${left.slot}px · 답글 줄 ${JSON.stringify(left.thread)}`);
}
const card = (page) => page.getByTestId("request-card");
const stateIs = (page, name) => page.locator(`[data-testid="request-card"][data-state="${name}"]`).waitFor();
const height = async (page) => (await card(page).boundingBox()).height;
const railSays = async (page) => (await page.getByTestId("composer-working").getAttribute("data-state")) !== "idle";
/** 장 안의 글과 단추가 장 밖으로 나가거나 서로 겹치지 않는가. */
async function fits(page, label) {
  const bad = await card(page).evaluate((root) => {
    const box = root.getBoundingClientRect();
    const out = [];
    const shown = [...root.querySelectorAll("button, [data-testid^='request-card-'], p")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2 && el.dataset.testid !== "request-card-open" && !el.closest(".sr-only") && getComputedStyle(el).visibility !== "hidden";
    });
    for (const el of shown) {
      const r = el.getBoundingClientRect();
      if (r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5) out.push(`밖: ${el.dataset.testid ?? el.textContent}`);
    }
    const buttons = shown.filter((el) => el.tagName === "BUTTON");
    for (const a of buttons) for (const b of buttons) {
      if (a === b) continue;
      const [x, y] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
      if (x.left < y.right - 0.5 && y.left < x.right - 0.5 && x.top < y.bottom - 0.5 && y.top < x.bottom - 0.5) out.push(`겹침: ${a.textContent} · ${b.textContent}`);
    }
    for (const p of root.querySelectorAll(".request-card-over p, [data-testid='request-card-aside'], [data-tone]")) {
      if (p.getBoundingClientRect().height > 2 && p.scrollHeight > p.clientHeight + 1) out.push(`잘림: ${p.textContent}`);
    }
    if (document.documentElement.scrollWidth > window.innerWidth) out.push("화면 가로 넘침");
    return out;
  });
  check(bad.length === 0, `${label}: ${bad.join(" / ")}`);
}

async function measure(browser, origin, engine, width) {
  const at = `${engine} ${width}`;
  const { context, page, server } = await open(browser, origin, { width });
  const T = CALL_AT;
  try {
    // 1) 짧은 답: 수령의 시작 보고 하나뿐이면 도는 동안에도 끝난 뒤에도 장이 없다. 대화도 움직이지 않는다.
    const short = { stepCount: 1, latestStage: "로그 확인", planDone: undefined, planTotal: undefined };
    await still(page, `${at} 짧은 답`, async () => {
      server.set([run(1, T, short)]);
      await page.locator('[data-testid="composer-working"][data-state="active"]').waitFor();
      await wait(300);
      check((await card(page).count()) === 0, `${at}: 짧은 답이 도는 동안 장이 섰다`);
      server.set([run(1, T, { ...short, phase: "succeeded", finishedAtMs: Date.now() })]);
      await page.locator('[data-testid="composer-working"][data-state="idle"]').waitFor();
    });
    check((await card(page).count()) === 0, `${at}: 짧은 답에 장이 섰다`);

    // 2) 두 번째 단계에서 장이 선다. 바닥을 보고 있으므로 아래는 0, 부른 글과 그 위는 장 높이만큼 한 번.
    const first = run(2, T);
    const rise = await record(page, async () => {
      server.set([first]);
      await stateIs(page, "working");
    });
    const tall = await height(page);
    const below = Math.max(...[T + 1, T + 2].map((i) => rise.max[messageId(i)]), rise.max.card);
    const above = rise.max[messageId(T)];
    check(below <= 0.01, `${at} 장이 섬: 장 아래 글이나 입력창이 ${below}px 움직였다`);
    check(Math.abs(above - (tall + 8)) <= 0.5 && rise.steps[messageId(T)] === 1, `${at} 장이 섬: 부른 글이 ${above}px를 ${rise.steps[messageId(T)]}번에 움직였다(장 ${tall})`);
    console.log(`  ${at} 장이 섬: 아래 글 · 입력창 ${below}px · 부른 글과 그 위 ${above}px 한 번(장 ${tall} + 틈 8)`);
    await wait(250);
    check(!(await railSays(page)), `${at}: 장이 보이는데 입력창 위 줄이 같은 일을 말한다`);
    await fits(page, `${at} 진행 중`);

    // 3) 선 뒤에는 부른 글 위쪽까지 0px.
    await still(page, `${at} 단계가 바뀜`, async () => {
      server.set([{ ...first, stepCount: 3, latestStage: "재시작 간격을 늘리고 시험을 돌리는 중이에요. 시험이 끝나면 PR을 올릴게요. 그다음 원인을 정리해요" }]);
      // 왼쪽 목록의 낭독 전용 글도 같은 단계를 말한다(#8092): 재는 것은 장에 보이는 줄이다.
      await card(page).getByTestId("request-card-line").filter({ hasText: "재시작 간격을 늘리고" }).waitFor();
    });
    await fits(page, `${at} 긴 단계`);
    const ask = asking(2, T);
    await still(page, `${at} 물음이 옴`, async () => {
      server.set([ask]);
      await page.getByTestId("request-card-approval-approve").waitFor();
    });
    check((await page.getByTestId("composer-ask").count()) === 0, `${at}: 같은 물음이 입력창 위에도 섰다`);
    check(!(await page.locator("body").innerText()).includes("승인 필요"), `${at}: 화면에 「승인 필요」가 있다`);
    await fits(page, `${at} 물음`);
    await page.getByTestId("request-card-approval-approve").click({ force: true });
    await wait(250);
    check(server.state.decisions.length === 0, `${at}: 막 선 1초 동안의 누름이 결정을 보냈다`);
    await wait(1100);
    await still(page, `${at} 결정함`, async () => {
      await page.getByTestId("request-card-approval-approve").click();
      await stateIs(page, "working");
    });
    check(JSON.stringify(server.state.decisions) === "[true]", `${at}: 적힌 결정 ${JSON.stringify(server.state.decisions)}`);
    await still(page, `${at} 답글이 달림`, async () => {
      server.reply(T, "재시작이 겹치던 것을 고쳤어요.");
      await card(page).getByTestId("thread-count").waitFor();
    });
    await folds(page, `${at} 끝나 접힘`, T, async () => {
      server.set([{ ...server.state.runs[0], phase: "succeeded", status: "succeeded", finishedAtMs: Date.now() }]);
      await card(page).waitFor({ state: "detached" });
      await wait(4200);
    });

    // 4) 그만하기: 묻고, 접고, 다시 묻고, 멈춘다.
    //    답글 줄만 남은 자리에 새 일의 장이 다시 선다. 이 순간도 잰다: 기준 자리를 장이 선 뒤 곧바로 읽으면 목록이 바로잡기 전의 값이라, 다음 장면이
    //    움직이지 않은 줄을 움직였다고 말한다(리눅스 WebKit에서 104px = 장 120 + 틈 8 − 답글 줄 24).
    const again = await record(page, async () => {
      server.set([run(3, T)]);
      await stateIs(page, "working");
      await wait(400);
    });
    const beneath = Math.max(...[T + 1, T + 2].map((i) => again.max[messageId(i)]), again.max.card);
    check(beneath <= 0.01, `${at} 장이 다시 섬: 아래 글 · 입력창이 ${beneath}px 움직였다`);
    check(again.steps[messageId(T)] === 1, `${at} 장이 다시 섬: 부른 글이 ${again.steps[messageId(T)] ?? 0}번에 움직였다`);
    console.log(`  ${at} 장이 다시 섬: 아래 글 · 입력창 ${beneath}px · 부른 글과 그 위 ${again.max[messageId(T)]}px 한 번`);
    await still(page, `${at} 그만하기`, async () => {
      await page.getByTestId("agent-work-panel-stop-arm").click();
      await page.getByTestId("agent-work-panel-stop-confirm").waitFor({ state: "attached" });
      await fits(page, `${at} 그만하기 확인`);
      await page.getByTestId("agent-work-panel-stop-keep").click();
      await page.getByTestId("agent-work-panel-stop-arm").click();
      await page.getByTestId("agent-work-panel-stop-commit").click();
      await stateIs(page, "stopped");
      await fits(page, `${at} 멈춤`);
      await wait(4200);
    });
    check(server.state.cancels.length === 1, `${at}: 멈춤 요청 ${server.state.cancels.length}건`);
    check((await height(page)) === tall, `${at}: 멈춘 장의 높이가 ${await height(page)}이다`);

    // 5) 아무도 가져가지 않음: 장이 아니라 입력창 위 줄이 말한다. 가져가 짧게 끝나도 장은 서지 않고, 그 사이 대화는 움직이지 않는다.
    server.set([]);
    await card(page).waitFor({ state: "detached" });
    await wait(400);
    const waiting = run(4, T, { phase: "queued", status: "queued", claimedAtMs: undefined, startedAtMs: undefined, stepCount: 0, latestStage: undefined, lastEventAtMs: undefined, planDone: undefined, planTotal: undefined });
    await still(page, `${at} 아직 가져가지 않음 → 뒤늦게 가져가 짧게 끝남`, async () => {
      server.set([waiting]);
      await page.locator('[data-testid="composer-working"][data-state="active"]').waitFor();
      await wait(300);
      check((await page.getByTestId("composer-working-text").innerText()).includes("못 봤어요"), `${at}: 아직 가져가지 않은 것을 입력창 위 줄이 말하지 않는다`);
      check((await card(page).count()) === 0, `${at}: 아무도 가져가지 않은 요청에 장이 섰다`);
      server.set([run(4, T, { ...short, phase: "running" })]);
      await wait(400);
      check((await card(page).count()) === 0, `${at}: 뒤늦게 가져간 짧은 일에 장이 섰다`);
      server.set([run(4, T, { ...short, phase: "succeeded", finishedAtMs: Date.now() })]);
      await page.locator('[data-testid="composer-working"][data-state="idle"]').waitFor();
    });

    // 6) 남의 물음 · 끊김.
    //    여기서도 장이 새로 선다. 4)와 같은 까닭으로 서는 순간을 재고, 목록이 바로잡은 뒤에 다음 장면을 잰다. 선 직후를 기준으로 읽으면 장이 선 높이
    //    (리눅스 WebKit에서 106px)를 다음 장면이 움직인 것으로 센다.
    //    바로 아래 글은 장과의 틈이 안쪽 여백이라(14 → 16px) 줄 상자의 위 끝은 2px 올라가고 글은 그대로다. 그래서 그 글은 말한 사람의 이름이 선 자리를 본다.
    const nameBelow = async () => (await page.locator(`[data-message-id="${messageId(T + 1)}"] .bubble-name`).boundingBox()).y;
    const nameAt = await nameBelow();
    const asked = await record(page, async () => {
      server.set([run(5, T)]);
      await stateIs(page, "working");
      await wait(400);
    });
    const under = Math.max(Math.abs((await nameBelow()) - nameAt), asked.max[messageId(T + 2)], asked.max.card);
    check(under <= 0.01, `${at} 물음 앞의 장이 섬: 아래 글 · 입력창이 ${under}px 움직였다`);
    check(asked.steps[messageId(T)] === 1, `${at} 물음 앞의 장이 섬: 부른 글이 ${asked.steps[messageId(T)] ?? 0}번에 움직였다`);
    console.log(`  ${at} 물음 앞의 장이 섬: 아래 글 · 입력창 ${under}px · 부른 글과 그 위 ${asked.max[messageId(T)]}px 한 번`);
    await still(page, `${at} 남의 물음`, async () => {
      server.set([asking(5, T, {}, { canDecide: false })]);
      await stateIs(page, "someoneElse");
    });
    check((await page.locator("[data-decision]:visible").count()) === 0, `${at}: 남의 물음에 결정 단추가 있다`);
    await fits(page, `${at} 남의 물음`);
    server.set([asking(6, T)]);
    await page.getByTestId("request-card-approval-approve").waitFor();
    // 앱의 끊김 띠가 대화 칸을 줄이는 움직임은 장과 무관하다(일이 없는 대화에서도 같다). 여기서는 장의 높이만 본다.
    await context.setOffline(true);
    await page.getByTestId("request-card-aside").waitFor();
    check((await height(page)) === tall, `${at} 끊김: 장의 높이가 ${await height(page)}이다`);
    check((await page.locator("[data-decision]:visible").count()) === 0, `${at}: 끊겼는데 결정 단추가 서 있다`);
    await fits(page, `${at} 끊김`);
    await context.setOffline(false);
    await page.getByTestId("request-card-approval-approve").waitFor();

    // 7) 누르면 진행 과정이 그 자리의 작은 창으로 열린다(#8092). 장이 화면 밖으로 나가면 입력창 위 줄이 돌아온다.
    await page.locator('[data-testid="chat-timeline"]').hover();
    await page.evaluate(() => { document.querySelector('[data-testid="timeline-virtuoso"]').scrollTop -= 500; });
    await page.getByTestId("composer-ask").waitFor();
    await page.evaluate(() => { const el = document.querySelector('[data-testid="timeline-virtuoso"]'); el.scrollTop = el.scrollHeight; });
    await page.getByTestId("composer-ask").waitFor({ state: "detached" });
    await page.getByTestId("request-card-approval-approve").waitFor();
    server.set([run(5, T)]);
    await stateIs(page, "working");
    const box = await page.getByTestId("request-card-line").boundingBox();
    await page.mouse.click(box.x + 10, box.y + 8);
    await page.getByTestId("composer-working-popover").getByText("재시작 로그를 읽는 중").first().waitFor();
  } finally {
    await context.close();
  }
}

/** 승인이 첫 신호인 일: 장이 물음을 담은 채 한 번에 선다. 위로 올려 읽는 중이면 화면 위쪽에서 서는 장이 보던 줄을 밀지 않는다. */
async function standing(browser, origin, engine, width) {
  const at = `${engine} ${width}`;
  const { context, page, server } = await open(browser, origin, { width });
  try {
    const rise = await record(page, async () => {
      server.set([asking(1, CALL_AT, { stepCount: 0, latestStage: undefined })]);
      await page.getByTestId("request-card-approval-approve").waitFor();
    });
    const tall = await height(page);
    check(rise.max.card <= 0.01 && rise.max[messageId(CALL_AT + 1)] <= 0.01, `${at} 물음이 첫 신호: 아래가 움직였다`);
    check(rise.steps[messageId(CALL_AT)] === 1 && Math.abs(rise.max[messageId(CALL_AT)] - tall - 8) <= 0.5, `${at} 물음이 첫 신호: 부른 글이 ${rise.max[messageId(CALL_AT)]}px · ${rise.steps[messageId(CALL_AT)]}번`);
    console.log(`  ${at} 물음이 첫 신호: 아래 0px · 부른 글과 그 위 ${rise.max[messageId(CALL_AT)]}px 한 번`);
  } finally {
    await context.close();
  }
  // 부른 글이 화면 위쪽 밖에 있고 사람은 그 아래를 읽는 중이다.
  const lines = [...BEFORE, CALL, ...BEFORE, ...BEFORE, ...BEFORE, ...BEFORE, ...BEFORE, ...BEFORE, ...BEFORE];
  const up = await open(browser, origin, { width, lines });
  try {
    await up.page.locator('[data-testid="chat-timeline"]').hover();
    await up.page.mouse.wheel(0, -200);
    await wait(700);
    await still(up.page, `${at} 올려 읽는 중 화면 위에서 장이 섬`, async () => {
      up.server.set([run(1, 4)]);
      await wait(600);
    });
    check(await railSays(up.page), `${at}: 장이 화면 밖인데 입력창 위 줄이 비었다`);
    // 최근 30건 밖으로 밀려난 일은 진행 읽기에서 빠진다. 장이 화면 밖이면 지는 것도 보던 줄을 밀지 않는다.
    await still(up.page, `${at} 화면 위에서 장이 짐`, async () => {
      up.server.set([]);
      await wait(600);
    });
  } finally {
    await up.context.close();
  }
  // 부른 글이 화면 안에 있는데 바닥은 아니다: 읽던 자리(부른 글과 그 위)가 0이고 아래가 한 번 내려간다.
  const midLines = [...BEFORE, ...BEFORE, ...BEFORE, CALL, ...BEFORE, ...BEFORE, ...BEFORE];
  const mid = await open(browser, origin, { width, lines: midLines });
  try {
    await mid.page.locator('[data-testid="chat-timeline"]').hover();
    await mid.page.mouse.wheel(0, -560);
    await wait(700);
    const down = await record(mid.page, async () => {
      mid.server.set([run(1, 12)]);
      await stateIs(mid.page, "working");
    });
    const top = Math.max(...Object.entries(down.max).filter(([id]) => id <= messageId(12)).map(([, y]) => y), down.max.card);
    const next = down.max[messageId(13)];
    check(top <= 0.01 && down.steps[messageId(13)] === 1, `${at} 올려 읽는 중 화면 안에서 섬: 위쪽 ${top}px · 아래 ${next}px ${down.steps[messageId(13)]}번`);
    console.log(`  ${at} 올려 읽는 중 화면 안에서 섬: 부른 글과 그 위 · 입력창 ${top}px · 그 아래 ${next}px 한 번`);
  } finally {
    await mid.context.close();
  }
}

/** 장의 자리와 말이 달라도 넘치거나 겹치거나 높이가 바뀌지 않는다: 줄 보기 · 남이 부른 글 · 넓은 글꼴 · 영어(앱이 지금 띄우는 다른 언어). */
async function shapes(browser, origin, engine) {
  const theirs = ONE.map((line) => (line === CALL ? [jihun, CALL[1]] : line));
  for (const [name, options] of [["줄 보기", { layout: "row" }], ["남이 부른 글", { lines: theirs }], ["넓은 글꼴", { lines: theirs, wide: true }], ["영어", { locale: "en-US" }]]) {
    for (const width of [1280, 390]) {
      const at = `${engine} ${width} ${name}`;
      const { context, page, server } = await open(browser, origin, { width, ...options });
      try {
        await assertLayout(page, options.layout ?? "bubble", at);
        const heights = new Set();
        const look = async (label) => {
          await wait(250);
          await fits(page, `${at} ${label}`);
          heights.add(await height(page));
        };
        server.set([run(1, CALL_AT)]);
        await stateIs(page, "working");
        await look("진행 중");
        check((await page.getByTestId("trigger-chip").count()) === 0, `${at}: 장이 선 일을 칩이 한 번 더 말한다`);
        await page.getByTestId("agent-work-panel-stop-arm").click();
        await look("그만하기 확인");
        await page.getByTestId("agent-work-panel-stop-keep").click();
        server.reply(CALL_AT, "보고 있어요.");
        server.set([asking(1, CALL_AT)]);
        await stateIs(page, "ask");
        await look("물음");
        server.set([asking(1, CALL_AT, {}, { canDecide: false })]);
        await stateIs(page, "someoneElse");
        await look("남의 물음");
        server.set([run(1, CALL_AT, { phase: "failed", status: "failed", endReason: "agent_error", finishedAtMs: Date.now() })]);
        await stateIs(page, "failed");
        await look("실패");
        check(heights.size === 1, `${at}: 장의 높이가 ${[...heights].join(" · ")}로 바뀐다`);
        if (outDir) await page.screenshot({ path: resolve(outDir, `shape-${name.replace(/ /g, "-")}-${width}.png`) });
      } finally {
        await context.close();
      }
    }
  }
}

/** 이만큼 새 읽기가 없으면 여는 동안의 읽기가 끝난 것이다. 승인 원장의 합치기(250ms)보다 길다. */
const QUIET_MS = 700;
/**
 * 대화를 여는 동안의 읽기가 끝나기를 기다린다. 그 수는 장이 아니라 답이 온 차례가 정한다: 진행 읽기는 명부와 실시간 연결이 저마다 서는 순간 다시
 * 시작하므로(`AgentWorkingRail`), 명부가 먼저면 방마다 세 번, 연결이 먼저면 한두 번이다. 장이 1개일 때도 똑같이 달라진다.
 */
async function readsRest(server) {
  const total = () => [...server.state.reads.values()].reduce((sum, n) => sum + n, 0);
  const deadline = Date.now() + 20_000;
  let seen = total();
  let since = Date.now();
  while (Date.now() - since < QUIET_MS) {
    if (Date.now() > deadline) throw new Error("20초가 지나도 여는 동안의 읽기가 멎지 않는다");
    await wait(50);
    if (total() !== seen) [seen, since] = [total(), Date.now()];
  }
}
/**
 * 장이 1개일 때와 20개일 때, 연 대화에 장들이 서고 같은 사건 다섯이 오고 장을 모두 그리는 동안의 읽기 요청을 끝점마다 센다. 장은 여는 동안의 읽기가
 * 끝난 뒤에 세운다: 여는 차례에 따라 달라지는 수가 장의 수로 보이지 않게.
 */
async function reads(browser, origin, engine) {
  const lines = Array.from({ length: 24 }, (_, i) => (i < 20 ? [meId, `@hermes ${i + 1}번 일을 부탁해요`] : AFTER[i % 2]));
  const runsOf = (many) => Array.from({ length: many }, (_, i) => run(i + 1, 19 - i, i % 4 === 3 ? { phase: "succeeded", finishedAtMs: Date.now() } : {}));
  const ledgerOf = (server) => [...server.state.reads].filter(([path]) => path.includes("/events")).reduce((sum, [, n]) => sum + n, 0);
  // 장이 이미 있는 대화를 연다.
  {
    const runs = runsOf(20);
    const { context, page, server } = await open(browser, origin, { width: 1280, lines, runs });
    try {
      await page.getByTestId("request-card").first().waitFor();
      await readsRest(server);
      const finished = runs.filter((r) => r.phase === "succeeded").length;
      check(ledgerOf(server) <= finished, `${engine} 장 20개: 여는 동안 활동 기록을 ${ledgerOf(server)}번 읽었다(끝난 일 ${finished}건에 한 번씩까지)`);
    } finally {
      await context.close();
    }
  }
  const counts = {};
  for (const many of [1, 20]) {
    const { context, page, server } = await open(browser, origin, { width: 1280, lines });
    try {
      await readsRest(server);
      server.state.reads.clear();
      server.set(runsOf(many));
      await page.getByTestId("request-card").first().waitFor();
      await readsRest(server);
      const opened = ledgerOf(server);
      for (let step = 0; step < 5; step += 1) {
        // 노드에서 300ms를 띄워도 브라우저에 250ms 안에 닿으면 ApprovalsLiveSync가 두 신호를 합친다.
        // 단계마다 진행과 대기 원장의 응답을 모두 받은 뒤 다음 신호를 보낸다. 첫 조회부터 전부 센다.
        const progress = page.waitForResponse(
          (response) => response.ok() && new URL(response.url()).pathname.endsWith(`/${generalId}/agent-runs/progress`),
          { timeout: 8_000 }
        );
        const ledger = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return response.ok() && url.pathname.endsWith("/approvals") && url.searchParams.get("status") === "pending";
        }, { timeout: 8_000 });
        // 끝난 일은 더 바뀌지 않는다.
        server.set(server.state.runs.map((r) => (r.phase === "succeeded" ? r : { ...r, latestStage: `${step}번째 단계`, updatedAtMs: Date.now() })));
        await Promise.all([wait(300), progress, ledger]);
      }
      check(ledgerOf(server) === opened, `${engine} 장 ${many}개: 진행 소식에 활동 기록을 ${ledgerOf(server) - opened}번 더 읽었다`);
      // 장을 모두 한 번씩 그린다(가상 목록이 위쪽 줄을 세운다).
      await page.evaluate(() => { document.querySelector('[data-testid="timeline-virtuoso"]').scrollTop = 0; });
      await wait(800);
      const kinds = ["/agent-runs/progress", "/liveness", "/approvals", "/hosted"];
      counts[many] = Object.fromEntries(kinds.map((kind) => [kind, [...server.state.reads].filter(([path]) => path.includes(kind)).reduce((sum, [, n]) => sum + n, 0)]));
    } finally {
      await context.close();
    }
  }
  console.log(`  ${engine} 읽기 요청: 장 1개 ${JSON.stringify(counts[1])} · 장 20개 ${JSON.stringify(counts[20])}`);
  check(JSON.stringify(counts[1]) === JSON.stringify(counts[20]), `${engine}: 장이 늘자 읽기 요청이 달라졌다`);
  check(counts[20]["/agent-runs/progress"] > 0, `${engine}: 진행 읽기를 세지 못했다`);
}

async function capture(browser, origin) {
  mkdirSync(outDir, { recursive: true });
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"]) {
      const { context, page, server } = await open(browser, origin, { width, colorScheme });
      const shot = async (name) => {
        await wait(1300);
        await page.mouse.move(2, 2);
        await page.screenshot({ path: resolve(outDir, `${name}-${width}-${colorScheme}.png`) });
      };
      const T = CALL_AT;
      try {
        server.set([run(1, T, { stepCount: 1, latestStage: "로그 확인", planDone: undefined, planTotal: undefined })]);
        await page.locator('[data-testid="composer-working"][data-state="active"]').waitFor();
        await shot("0-short-answer");
        server.set([run(1, T)]);
        await stateIs(page, "working");
        await shot("1-working");
        server.set([asking(1, T)]);
        await page.getByTestId("request-card-approval-approve").waitFor();
        await shot("2-ask");
        server.set([asking(1, T, {}, { canDecide: false })]);
        await stateIs(page, "someoneElse");
        await shot("3-someone-else");
        server.set([run(1, T)]);
        await stateIs(page, "working");
        await page.getByTestId("agent-work-panel-stop-arm").click();
        await shot("4-stop-confirm");
        await page.getByTestId("agent-work-panel-stop-commit").click();
        await stateIs(page, "stopped");
        await wait(4200);
        await shot("5-stopped");
        server.set([asking(2, T)]);
        await page.getByTestId("request-card-approval-approve").waitFor();
        await context.setOffline(true);
        await page.getByTestId("request-card-aside").waitFor();
        await shot("6-offline-ask");
        await context.setOffline(false);
        await page.getByTestId("request-card-approval-approve").waitFor();
        server.set([run(3, T, { phase: "queued", status: "queued", claimedAtMs: undefined, startedAtMs: undefined, stepCount: 0, latestStage: undefined, planDone: undefined, planTotal: undefined })]);
        await card(page).waitFor({ state: "detached" });
        await shot("7-not-seen-yet");
        server.set([run(4, T, { phase: "failed", status: "failed", endReason: "agent_error", finishedAtMs: Date.now() })]);
        await stateIs(page, "failed");
        await shot("8-failed");
        server.set([run(5, T, { phase: "succeeded", status: "succeeded", finishedAtMs: Date.now() })]);
        server.reply(T, "재시작이 겹치던 것을 고쳤어요.");
        await card(page).waitFor({ state: "detached" });
        await shot("9-done");
      } finally {
        await context.close();
      }
    }
  }
}

const server = await startGuardedPreview({ webRoot, port, portEnvVar: "REQUEST_CARD_GATE_PORT" });
try {
  for (const engine of engines) {
    const browser = await playwright[engine].launch();
    try {
      if (process.env.REQUEST_CARD_GATE_ONLY !== "capture") {
        for (const width of [1280, 390]) {
          await measure(browser, server.origin, engine, width);
          await standing(browser, server.origin, engine, width);
        }
        await shapes(browser, server.origin, engine);
        await reads(browser, server.origin, engine);
      }
      if (outDir && engine === engines[0]) await capture(browser, server.origin);
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.stop();
}
if (problems.length > 0) {
  console.error(`GATE FAIL: request-card\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("GATE PASS: request-card");
