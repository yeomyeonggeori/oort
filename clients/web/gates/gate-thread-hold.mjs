#!/usr/bin/env node
// GATE: #5649 — 보던 줄은 앱이 직접 지킨다(브라우저 스크롤 앵커링에 기대지 않기). 스레드 답글 목록 + 타임라인 「스크롤 중」.
//
// 실제 번들을 **WebKit** 과 Chromium 에서 잰다(1280×800). 두 목록 모두 스크롤 상자의 계산된 `overflow-anchor` 가 `none` 인 채로다 —
// 앵커링이 없는 엔진(문서상 macOS 14~26 의 시스템 WebKit)과 같은 조건이다. 손보정(`scrollHold`)이 빠지면 여기서 RED 다.
//
// 스레드 답글 목록(가상화 없는 스크롤 상자):
//   T0 상자의 계산된 overflow-anchor = none · 열면 맨 위(scrollTop 0 — 들어갈 때 바닥으로 끌려가지 않는다)
//   T1 위를 읽는 중 화면 위 밖 답글 +120px / −120px → 보던 답글 이동 ≤ 2px · 되돌아옴 0
//   T2 휠로 내리는 중(같은 휠 열을 자람 없이 한 번 · 자람과 함께 한 번) → 보던 답글의 이동 차 ≤ 2px · 거꾸로 간 프레임 0
//   T3 휠을 멈춘 지 60ms 뒤 자람 → ≤ 2px
//   T4 바닥: 마지막 답글이 120px 자람(늦게 뜨는 그림) · 남의 새 답글 → 그려진 모든 프레임에서 바닥 거리 ≤ 1px
//   T5 창 높이 800 → 640 → 800: 위 읽기 ≤ 2px · 바닥 ≤ 1px
//   T6 움직임 줄이기 설정에서 T1
//   T7 한 화면에 다 들어오는 짧은 스레드: 답글이 자라 넘쳐도 맨 위 그대로(맨 위에 선 채로는 「바닥」이 아니다)
//   T8 스레드 A 를 10~45px 내려 둔 채(창 높이 640, 루트가 상자보다 긴 아직 안 받은 스레드 B 로) 바꿔 열기 → B 는 맨 위(scrollTop ≤ 1) (검수 H2)
//   T9 위를 읽다(상자 30% 자리) 내 답글을 보냄 → 서버가 답하기 **전**(메아리 줄만 선 때) 바닥 거리 ≤ 1px (#6923 · #6930). 보내기 응답은
//      재는 동안 붙잡아 둔다: 확정 때의 따라가기만으로 통과하지 않게. 따로 연 맥락에서 돈다(T7 · T8 의 답글 수를 바꾸지 않게).
// 타임라인(가상 목록):
//   L1 가만히 위 읽기 +120px (대조 — 이 칸 전부터 지키던 장면)
//   L2 휠로 **내리는 중** 위 밖 줄 ±120px → 이동 차 ≤ 2px · 거꾸로 간 프레임 0
//   L3 내리다 멈춘 지 60ms 뒤 ±120px → ≤ 2px
//   L4 올리는 중 · 올리다 멈춘 직후 +120px — **기록만**(가상 목록의 위쪽 보정 몫, 이 칸이 바꾸지 않는 길)
//   L5 휠로 한 번 내린 뒤 30 · 80 · 160ms 에 「최신 메시지로 이동」 → 끝 바닥 거리 ≤ 9px(휠 없이 누른 값 7px 이 상한 근거 — 검수 1·2회차)
//   L6 휠 뒤 30 · 80 · 160ms 에 키보드 End(바닥 ≤ 9px) · PageDown(≥ 450px) — 줄에 초점을 둔 채(검수 2회차 H1)
//   L7 누른 뒤에도 휠이 이어진다(20ms 간격 6px 세 번) → 바닥 ≤ 9px (검수 2회차 H1 · 3회차 H1 — 이동 중 ⋯ 단추로 넘어가는 초점이
//      부드러운 스크롤을 끊으면 조용해진 뒤 바닥으로 마무리)
//   L6b 휠 뒤 80ms 에 키보드 PageDown, 그 스크롤 도중 화면 위 밖 줄이 120px 자랐다 되돌아감 → 움직인 거리 ≥ 450px(검수 3회차 M1 —
//      키보드 스크롤을 사람의 손으로 치면 그 줄 높이 변화에서 자리를 붙들어 스크롤을 끊는다. 줄 높이가 안 바뀌면 그 길을 안 타서 L6 은 못 잡는다)
//   L8 진짜 키로 키보드 초점을 세운 뒤 줄에 초점을 두고 휠 뒤 160ms 에 「최신 메시지로 이동」 × 6 → 멈칫(끝 자리까지 9px 넘게 남은 채 50ms 이상
//      정지) 0 = 멈춤 뒤 한 프레임 이동 0 · 누른 뒤 목록 안 focus() 모두 스크롤 막음 · 바닥 ≤ 9px (#5747 — ⋯ 로 넘어가는 초점이 스크롤을 끊음)
//   L9 키보드로 줄 오가기: 아래 가장자리에서 Tab × 6 · 위 가장자리에서 Shift+Tab × 6 → 매 번 다른 줄 · 초점 요소(⋯)가 목록 안 · 그 줄이 목록과 겹침
//      (#5747 범위 — WebKit 은 ⋯ 넘겨주기의 스크롤이 줄을 드러낸다)
//
// 재는 법: 프레임마다 그려진 모양(rAF 뒤의 태스크에서 읽고, 그 사이 DOM 이 바뀐 표본은 버린다 — #5641 `still-measure` 와 같은 규칙)의
// 보던 줄 위 끝(창 좌표) · scrollTop · 바닥 거리를 적는다. 휠 장면은 A/B 다: 같은 휠 열을 자람 없이 돌린 값이 기준이라 엔진이 휠을
// 어떻게 옮기든(바로 · 부드럽게) 견줄 수 있다. 트랙패드 관성(OS 가 만드는 모멘텀 휠)은 자동으로 못 만든다 — runtime-unverified.
// 이 파일의 재는 코드는 #5641(장면표 게이트)이 착륙하면 그 공용 모듈(`still-measure` · `timeline-fake-backend`)로 옮긴다.
//
// 사용: npm run build && node gates/gate-thread-hold.mjs
//   THREAD_HOLD_ENGINES=webkit,chromium   (기본 둘 다)
//   THREAD_HOLD_PORT=<포트>               미리보기 포트(기본 5271)
//   THREAD_HOLD_DIST=<폴더>               dist 대신 이 번들(수리 전 · 사보타주 번들로 RED 를 보일 때)
//   THREAD_HOLD_SETS=thread,timeline      장면 묶음(기본 둘 다)
//   THREAD_HOLD_FORCE_NONE=1              스레드 상자에 인라인 `overflow-anchor:none` 을 건다 — **수리 전 번들의 대조 측정 전용**
//                                         (그 번들은 상자가 auto 라 브라우저 앵커링이 대신 지킨다). T0 는 그대로 계산값을 단정한다.
//   THREAD_HOLD_OUT=<파일>                표를 JSON 으로도 남긴다

import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";
import { keepBrowser, outcome } from "./browser-keeper.mjs";
import { startGuardedPreview } from "./preview-guard.mjs";
import { watchStall } from "./diag-stall.mjs";
import { advanceToAccount } from "../e2e/advanceOnboarding.mjs";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.THREAD_HOLD_PORT || 5271);
const origin = `http://127.0.0.1:${port}`;
const distOverride = process.env.THREAD_HOLD_DIST || null;
const forceNone = process.env.THREAD_HOLD_FORCE_NONE === "1";
const outFile = process.env.THREAD_HOLD_OUT || null;
const viewport = { width: 1280, height: 800 };

/** 쉼표 목록 환경 값. 모르는 이름이 하나라도 있으면 던진다(오타가 장면을 통째로 건너뛰고 PASS 하지 않게). */
function listEnv(name, allowed) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return [...allowed];
  const names = raw.split(",").map((part) => part.trim()).filter(Boolean);
  const unknown = names.filter((part) => !allowed.includes(part));
  if (names.length === 0 || unknown.length > 0) throw new Error(`${name}=${JSON.stringify(raw)}: ${allowed.join(" · ")} 가운데서 고른다`);
  return names;
}
const engineNames = listEnv("THREAD_HOLD_ENGINES", ["webkit", "chromium"]);
const sets = listEnv("THREAD_HOLD_SETS", ["thread", "timeline"]);

/** 문턱(px): 위 읽기 · 스크롤 중 ≤ 2, 바닥 ≤ 1, 되돌아옴은 1px 넘게 반대로 간 횟수(#5641 장면표와 같은 정의). */
const LIMIT = Object.freeze({ readingPx: 2, bottomPx: 1, reversalFloorPx: 1 });
const GROW_PX = 120;
const WHEEL = Object.freeze({ steps: 8, dy: 30, gapMs: 40, growAtStep: 4 });

const workspaceId = "00000000-0000-7000-8000-000000000001";
const meId = "00000000-0000-7000-8000-000000000131";
const peerId = "00000000-0000-7000-8000-000000000132";
const channelId = "00000000-0000-7000-8000-000000000231";
const ROOT_MSG = "0199ffff-0000-7000-8000-000000000a20";
/** 답글 둘뿐인 짧은 스레드의 루트(T7). */
const SHORT_ROOT_MSG = "0199ffff-0000-7000-8000-000000000a22";
/** 루트가 답글 상자보다 긴 스레드의 루트(T8). 답글 30개, 답글 응답은 500ms 늦다(뼈대가 서는 순간을 만든다). */
const LONG_ROOT_MSG = "0199ffff-0000-7000-8000-000000000a24";
const LONG_BODY = Array.from({ length: 5 }, (_, i) => `${i + 1}번째 문단: 릴리스 노트에 넣을 변경을 한 줄씩 적어 두었어요. 읽고 빠진 것이 있으면 이어서 적어 주세요.`).join("\n\n");

const session = {
  accessToken: "gate-only-not-a-credential",
  refreshToken: "gate-only-not-a-credential",
  member: { id: meId, workspaceId, kind: "human", displayName: "한울", handle: "haneul" },
  realtimeWebSocketUrl: "ws://thread-hold.invalid/connection/websocket",
};

function member(over) {
  return { workspaceId, status: "active", role: "member", channelCount: 1, channelIds: [channelId], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over };
}
const roster = [
  member({ id: meId, kind: "human", role: "owner", displayName: "한울", handle: "haneul" }),
  member({ id: peerId, kind: "human", displayName: "다온", handle: "daon" }),
];
const channels = [{ id: channelId, workspaceId, kind: "public", name: "release-notes", muted: false }];

function todayAt(hour, minute) {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
}
function row(over) {
  return { channelId, hlcCount: 0, type: "text", state: "sent", ...over, hlcTs: over.hlcTs ?? over.createdAtMs };
}
/** 두 사람이 2분마다 번갈아 한 말 60줄. 가운데 둘이 스레드 루트다: 답글 30개짜리와 답글 2개짜리. */
function history() {
  const rows = [];
  for (let i = 0; i < 60; i += 1) {
    const at = todayAt(9, 0) + i * 120_000;
    const isRoot = i === 30;
    const isShortRoot = i === 32;
    const isLongRoot = i === 34;
    rows.push(
      row({
        id: isRoot ? ROOT_MSG : isShortRoot ? SHORT_ROOT_MSG : isLongRoot ? LONG_ROOT_MSG : `0199ffff-0000-7000-8000-${String(0xa00 + i).padStart(12, "0")}`,
        seq: 100 + i,
        authorMemberId: i % 2 === 0 ? peerId : meId,
        body: isRoot ? "릴리스 노트 초안은 이 스레드에서 이어 갈게요." : isShortRoot ? "짧은 확인은 이 스레드에서 할게요." : isLongRoot ? LONG_BODY : `${i + 1}번째 이야기입니다. 오늘 일정과 남은 일을 정리했어요.`,
        createdAtMs: at,
        ...(isRoot ? { thread: { reply_count: 30, last_reply_seq: 1029, last_reply_at: at + 30 * 60_000 } } : {}),
        ...(isShortRoot ? { thread: { reply_count: 2, last_reply_seq: 1101, last_reply_at: at + 10 * 60_000 } } : {}),
        ...(isLongRoot ? { thread: { reply_count: 30, last_reply_seq: 1229, last_reply_at: at + 30 * 60_000 } } : {}),
      })
    );
  }
  return rows;
}
function replies(rootId = ROOT_MSG, count = 30, firstSeq = 1000, idBase = 0xc00) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    rows.push(
      row({
        id: `0199ffff-0000-7000-8000-${String(idBase + i).padStart(12, "0")}`,
        seq: firstSeq + i,
        rootId,
        authorMemberId: i % 2 === 0 ? peerId : meId,
        body: `답글 ${i + 1}: 항목을 하나씩 확인하고 있어요.`,
        createdAtMs: todayAt(11, 0) + i * 120_000,
      })
    );
  }
  return rows;
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const round2 = (value) => Math.round(value * 100) / 100;
const load1 = () => round2(loadavg()[0]);

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function installBackend(context) {
  const state = {
    messages: history(),
    replies: replies(),
    shortReplies: replies(SHORT_ROOT_MSG, 2, 1100, 0xd00),
    longReplies: replies(LONG_ROOT_MSG, 30, 1200, 0xf00),
    /** 보낸 글(T9) · 붙잡힌 응답 · 돌려준 응답 수. */
    sent: [],
    held: [],
    answered: 0,
    holdReplies: false,
  };
  state.releaseReplies = () => {
    state.holdReplies = false;
    for (const release of state.held.splice(0)) release();
  };
  await context.route("**/healthz", (route) => json(route, { status: "ok" }));
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/v1/auth/login") return json(route, session);
    if (path === "/v1/auth/realtime-token") {
      return json(route, { token: "gate-only-not-a-credential", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 600, workspaceId, memberId: meId });
    }
    if (path === "/v1/auth/refresh") return json(route, { accessToken: session.accessToken, refreshToken: session.refreshToken });
    if (path.endsWith("/roster")) return json(route, { members: roster });
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/reactions")) return json(route, { reactions: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-sessions")) return json(route, { sessions: [] });
    if (/\/expressions$/.test(path)) return json(route, { workspaceId, version: "1", baseVersion: null, reset: true, addPolicy: "members", items: [] });
    if (path.endsWith("/replies")) {
      const lower = path.toLowerCase();
      if (lower.includes(LONG_ROOT_MSG)) {
        await wait(500);
        return json(route, { messages: state.longReplies, following: true });
      }
      return json(route, { messages: lower.includes(SHORT_ROOT_MSG) ? state.shortReplies : state.replies, following: true });
    }
    if (request.method() === "POST" && path.endsWith("/messages")) {
      // 보내기(T9). 스레드 답글은 장면이 놓아줄 때까지 붙잡는다(`state.holdReplies`). 그 밖은 곧바로 확정본을 돌려준다.
      const sent = JSON.parse(request.postData() ?? "{}");
      const seq = 5000 + state.sent.length;
      const message = row({
        id: `0199ffff-0000-7000-8000-${String(0x1000 + state.sent.length).padStart(12, "0")}`,
        seq,
        rootId: sent.rootId,
        authorMemberId: meId,
        body: sent.body ?? "",
        clientMsgId: sent.clientMsgId,
        createdAtMs: Date.now(),
      });
      state.sent.push(message);
      if (sent.rootId !== undefined && state.holdReplies) await new Promise((release) => state.held.push(release));
      if (sent.rootId === ROOT_MSG) state.replies.push(message);
      state.answered += 1;
      return json(route, message);
    }
    if (path.includes("/messages")) {
      if (url.searchParams.has("after") || url.searchParams.has("before")) return json(route, { messages: [] });
      return json(route, { messages: state.messages });
    }
    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    return json(route, {});
  });
  // 가짜 실시간(센트리퓨고 JSON 프로토콜의 최소판). 공용 가짜 서버(`timeline-fake-backend`)와 같은 `routeWebSocket` 이다: 앱이 소켓 객체를 직접
  // 건드려도(다시 붙기 · 조용히 죽은 소켓 판정) 진짜 소켓처럼 구는 쪽이 낫다.
  const sockets = new Set();
  let offset = 0;
  await context.routeWebSocket(/\/connection\/websocket/, (ws) => {
    const entry = { ws, channels: new Set() };
    sockets.add(entry);
    ws.onClose(() => sockets.delete(entry));
    ws.onMessage((raw) => {
      for (const line of String(raw).split("\n")) {
        if (!line.trim()) continue;
        const command = JSON.parse(line);
        if (command.connect) ws.send(JSON.stringify({ id: command.id, connect: { client: "thread-hold", version: "6.0.0" } }));
        else if (command.subscribe) {
          entry.channels.add(command.subscribe.channel);
          ws.send(JSON.stringify({ id: command.id, subscribe: { recoverable: true, positioned: true, epoch: "thread-hold", offset, recovered: false, publications: [] } }));
        } else if (command.unsubscribe) {
          entry.channels.delete(command.unsubscribe.channel);
          ws.send(JSON.stringify({ id: command.id, unsubscribe: {} }));
        } else if (command.id !== undefined) {
          const key = Object.keys(command).find((name) => name !== "id") ?? "ping";
          ws.send(JSON.stringify({ id: command.id, [key]: {} }));
        }
      }
    });
  });
  state.subscribed = () => [...sockets].some((entry) => [...entry.channels].some((name) => name.startsWith("ch:")));
  state.publish = (frame) => {
    offset += 1;
    const stamped = { ...frame, ts: Date.now() };
    for (const entry of sockets) {
      for (const name of entry.channels) {
        if (name.startsWith("ch:")) entry.ws.send(JSON.stringify({ push: { channel: name, pub: { data: stamped, offset } } }));
      }
    }
  };
  return state;
}

/** 페이지 안의 재는 도구(가짜 실시간은 `installBackend` 의 `routeWebSocket` 이 맡는다). */
async function installPage(page) {
  await page.addInitScript(() => {
    // ---- 재는 도구 ----
    const round = (value) => Math.round(value * 100) / 100;
    const H = (window.__hold = { gen: 0, frames: [], marks: [] });
    /** 사람이 보는 칸: 상자에서 떠 있는 머리와 입력칸이 덮은 띠(`scroll-padding`)를 뺀 것(#8126). */
    H.open = (node) => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        top: box.top + (Number.parseFloat(style.scrollPaddingTop) || 0),
        bottom: box.bottom - (Number.parseFloat(style.scrollPaddingBottom) || 0),
      };
    };
    /** 보던 줄(창 위 끝에서 `watchOffset` 아래의 첫 줄)과 키울 줄(화면 위 밖에 통째로 있는 마지막 줄)을 고른다. */
    H.pick = (selector, rowSelector, watchOffset) => {
      const node = document.querySelector(selector);
      if (node === null) return { error: "목록이 없다" };
      const box = node.getBoundingClientRect();
      const rows = [...node.querySelectorAll(rowSelector)];
      const above = rows.filter((el) => el.getBoundingClientRect().bottom < box.top - 10);
      const watch = rows.find((el) => el.getBoundingClientRect().top >= box.top + watchOffset) ?? null;
      H.node = node;
      H.watch = watch;
      H.grower = above[above.length - 1] ?? null;
      H.growerBase = H.grower?.getBoundingClientRect().height ?? 0;
      if (H.grower === null || watch === null || node.scrollTop < 1) {
        return { error: `장면을 못 만들었다(위 밖 ${above.length}줄 · 보던 줄 ${watch ? 1 : 0} · scrollTop ${node.scrollTop})` };
      }
      return { aboveRows: above.length, scrollTop: node.scrollTop };
    };
    /** 바닥 장면: 보던 줄 없이 목록만 잡는다. 키울 줄은 마지막 줄이다. */
    H.pickBottom = (selector, rowSelector) => {
      const node = document.querySelector(selector);
      if (node === null) return { error: "목록이 없다" };
      const rows = [...node.querySelectorAll(rowSelector)];
      H.node = node;
      H.watch = null;
      H.grower = rows[rows.length - 1] ?? null;
      H.growerBase = H.grower?.getBoundingClientRect().height ?? 0;
      return H.grower === null ? { error: "줄이 없다" } : { rows: rows.length };
    };
    H.mark = (name) => H.marks.push({ name, t: round(performance.now() - H.t0), frame: H.frames.length });
    H.grow = (px) => {
      H.grower.style.minHeight = `${H.growerBase + px}px`;
      H.mark(`grow${px}`);
    };
    H.ungrow = () => {
      H.grower.style.removeProperty("min-height");
      H.mark("ungrow");
    };
    /** `count` 번째 휠 이벤트 안에서 `action` 을 한다 — 그 휠의 스크롤과 같은 프레임에 줄이 자란다. */
    H.onWheel = (count, action) => {
      let seen = 0;
      const on = () => {
        seen += 1;
        if (seen !== count) return;
        H.node.removeEventListener("wheel", on);
        action();
      };
      H.node.addEventListener("wheel", on, { passive: true });
    };
    H.start = () => {
      H.gen += 1;
      const gen = H.gen;
      H.frames = [];
      H.marks = [];
      H.dropped = 0;
      H.scripted = 0;
      H.t0 = performance.now();
      // 그려진 모양만 센다: 이 프레임의 rAF 뒤로 DOM 이 바뀌었으면 그 표본은 아직 그려지지 않은 중간 상태다(버린다).
      let dirty = false;
      const dirtyWatch = new MutationObserver(() => {
        dirty = true;
      });
      dirtyWatch.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      const channel = new MessageChannel();
      const sample = () => {
        if (H.gen !== gen) return;
        if (dirty) {
          H.dropped += 1;
          return;
        }
        const node = H.node;
        H.frames.push({
          t: round(performance.now() - H.t0),
          top: round(node.scrollTop),
          gap: round(node.scrollHeight - node.scrollTop - node.clientHeight),
          height: node.scrollHeight,
          watch: H.watch !== null && H.watch.isConnected ? round(H.watch.getBoundingClientRect().top) : null,
        });
      };
      channel.port1.onmessage = sample;
      sample();
      const tick = () => {
        if (H.gen !== gen) {
          dirtyWatch.disconnect();
          return;
        }
        dirty = false;
        channel.port2.postMessage(0);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
    H.stop = () => {
      H.gen += 1;
      return { frames: H.frames, marks: H.marks, dropped: H.dropped, scripted: H.scripted };
    };
    /**
     * 스크립트가 이 목록을 옮긴 거리의 합(px). 전체 이동에서 이것을 빼면 휠이 옮긴 거리다. 리눅스의 WebKit 은 휠 한 칸을 약 35ms 에 걸쳐 옮기고, 그 사이에
     * 스크립트가 스크롤하면(`scrollTop =` 이든 `scrollBy` 든) 나머지를 버린다(#8126, 앱 없는 빈 쪽에서 잰 값). 그만큼은 앱이 잃은 것이 아니다.
     */
    H.scripted = 0;
    const topOf = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    const counted = (el, run) => {
      const before = topOf.get.call(el);
      const out = run();
      if (el === H.node) {
        H.scripted += topOf.get.call(el) - before;
        H.log.push([now(), "script", before, topOf.get.call(el)]);
      }
      return out;
    };
    Object.defineProperty(Element.prototype, "scrollTop", {
      ...topOf,
      set(value) {
        counted(this, () => topOf.set.call(this, value));
      },
    });
    for (const name of ["scrollTo", "scrollBy"]) {
      const native = Element.prototype[name];
      Element.prototype[name] = function (...args) {
        return counted(this, () => native.apply(this, args));
      };
    }
    // [진단] 휠 · 스크롤 이벤트.
    H.log = [];
    const now = () => round(performance.now() - (H.t0 ?? 0));
    H.listen = () => {
      if (H.node.__n3) return;
      H.node.__n3 = true;
      H.node.addEventListener("wheel", (event) => H.log.push([now(), "wheel", event.deltaY, H.node.scrollTop, event.deltaMode]), { passive: true, capture: true });
      H.node.addEventListener("scroll", () => H.log.push([now(), "scroll", H.node.scrollTop, H.node.scrollHeight]), { passive: true, capture: true });
      let last = performance.now();
      const beat = () => {
        const at = performance.now();
        if (at - last > 60) H.log.push([now(), "stall", Math.round(at - last)]);
        last = at;
        setTimeout(beat, 5);
      };
      beat();
    };
    // L8: 타임라인 안 요소의 focus() 호출 — 언제 · 어느 단추 · 스크롤을 막았는지(#5747). 지나가기만 한다(동작은 그대로).
    H.focusLog = [];
    const nativeFocus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (options) {
      const list = document.querySelector('[data-testid="timeline-virtuoso"]');
      if (list !== null && list.contains(this)) {
        H.focusLog.push({
          t: round(performance.now() - (H.t0 ?? 0)),
          action: this.getAttribute("data-row-action"),
          preventScroll: options?.preventScroll === true,
          gap: round(list.scrollHeight - list.scrollTop - list.clientHeight),
        });
      }
      return nativeFocus.call(this, options);
    };
  });
}

const TIMELINE = '[data-testid="timeline-virtuoso"]';
const THREAD = '[data-testid="thread-panel"] [data-message-scroll-container]';

async function openChannel(page, backend) {
  await page.goto(origin, { waitUntil: "networkidle" });
  await advanceToAccount(page);
  await page.getByTestId("login-email").fill("haneul@example.test");
  await page.getByTestId("login-password").fill("gate-only");
  await page.getByTestId("login-submit").click();
  await page.locator(`[data-testid="channel-item"][data-channel-id="${channelId}"]`).click();
  await page.getByTestId("composer-input").waitFor();
  for (const start = Date.now(); !backend.subscribed(); await wait(100)) {
    if (Date.now() - start > 15_000) throw new Error("채널 구독이 15초 안에 서지 않았다");
  }
  await page.waitForFunction(
    (selector) => {
      const node = document.querySelector(selector);
      return node !== null && node.scrollHeight > node.clientHeight + 1200;
    },
    TIMELINE,
    { timeout: 15_000 }
  );
  await wait(600);
}

/** 스레드를 연다. 연 뒤 **게이트가 스크롤을 건드리기 전의** scrollTop 을 돌려준다(T0: 열면 맨 위). */
async function openThread(page, rootId = ROOT_MSG, rowCount = 31) {
  const rootRow = page.locator(`${TIMELINE} [data-testid="timeline-message"][data-message-id="${rootId}"]`);
  // 루트는 목록 가운데에 있다. 아직 들어가는 중이면(느린 기계에서는 몇 초, #8126) 목록이 바닥으로 되돌아가므로, 그 줄이 그려질 때까지 다시 옮긴다.
  for (let i = 0; i < 30; i += 1) {
    await page.locator(TIMELINE).evaluate((node) => {
      node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) * 0.5);
    });
    await wait(500);
    if ((await rootRow.count()) > 0) break;
  }
  await rootRow.scrollIntoViewIfNeeded();
  await rootRow.hover();
  await rootRow.getByTestId("toolbar-reply").click();
  await page.getByTestId("thread-composer-input").waitFor({ state: "visible" });
  await page.waitForFunction(
    ([selector, root, count]) => {
      const node = document.querySelector(selector);
      const panel = document.querySelector('[data-testid="thread-panel"]');
      return node !== null && panel?.getAttribute("data-root-id") === root && node.querySelectorAll("[data-message-id]").length === count;
    },
    [THREAD, rootId, rowCount],
    { timeout: 15_000 }
  );
  await wait(700);
  if (forceNone) {
    await page.locator(THREAD).evaluate((node) => {
      node.style.overflowAnchor = "none";
    });
  }
  return page.locator(THREAD).evaluate((node) => ({
    scrollTop: node.scrollTop,
    overflowAnchor: getComputedStyle(node).getPropertyValue("overflow-anchor") || "(계산값 없음)",
  }));
}

/** 값 열의 움직임: 폭(최대−최소) · 처음→끝 · 되돌아옴(1px 넘게 반대로 간 횟수) · 프레임 사이 가장 큰 +/− 변화. */
function motionOf(series) {
  const values = series.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (values.length < 2) return null;
  let reversals = 0;
  let direction = 0;
  let pivot = values[0];
  let maxDown = 0;
  let maxUp = 0;
  for (let i = 1; i < values.length; i += 1) {
    const value = values[i];
    const step = value - values[i - 1];
    if (step > maxDown) maxDown = step;
    if (-step > maxUp) maxUp = -step;
    if (direction === 0) {
      if (Math.abs(value - pivot) > LIMIT.reversalFloorPx) {
        direction = value > pivot ? 1 : -1;
        pivot = value;
      }
    } else if (direction === 1) {
      if (value > pivot) pivot = value;
      else if (pivot - value > LIMIT.reversalFloorPx) {
        reversals += 1;
        direction = -1;
        pivot = value;
      }
    } else if (value < pivot) pivot = value;
    else if (value - pivot > LIMIT.reversalFloorPx) {
      reversals += 1;
      direction = 1;
      pivot = value;
    }
  }
  return {
    samples: values.length,
    range: round2(Math.max(...values) - Math.min(...values)),
    net: round2(values[values.length - 1] - values[0]),
    reversals,
    /** 프레임 사이 가장 큰 아래쪽(+) · 위쪽(−) 변화(px). */
    maxDown: round2(maxDown),
    maxUp: round2(maxUp),
  };
}

const record = (page) => page.evaluate(() => window.__hold.start());
/** 바뀐 뒤로 그려진 것을 이만큼은 보아야 잰 것이다. */
const LEAST_FRAMES = 10;
/**
 * 그만 적는다. 느린 기계(리눅스의 WebKit)는 1초에 한두 장만 그리기도 한다(#8126): 마지막으로 바꾼 때(`mark`)부터 열 장이 찰 때까지, 늦어도 5초까지 더 본다.
 * `after` 는 그 뒤로 적은 프레임 수다.
 */
async function stop(page) {
  await page
    .waitForFunction((least) => window.__hold.frames.length - (window.__hold.marks.at(-1)?.frame ?? 0) >= least, LEAST_FRAMES, { timeout: 5_000, polling: 50 })
    .catch(() => {});
  const { frames, marks, dropped, scripted } = await page.evaluate(() => window.__hold.stop());
  return { frames, marks, dropped, scripted, after: frames.length - (marks.at(-1)?.frame ?? 0) };
}
/** 줄 높이가 아닌 것(창 높이 · 새 답글)을 바꾸기 직전에 부른다. */
const mark = (page, name) => page.evaluate((name) => window.__hold.mark(name), name);

async function park(page, selector, fraction) {
  await page.locator(selector).evaluate((node, f) => {
    window.__hold.grower?.style.removeProperty("min-height");
    node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) * f);
  }, fraction);
  // 사람의 스크롤이 「방금」이 아니게 넉넉히 기다린다(scrollHold 의 스크롤 중 창 150ms, 가상 목록의 방향 창 50ms).
  await wait(600);
}

/** 가만히 위 읽기: +120 → −120. */
async function readingScene(page, list, rows) {
  await park(page, list.selector, list.park);
  const picked = await page.evaluate(([s, r, o]) => window.__hold.pick(s, r, o), [list.selector, list.rowSelector, 0]);
  if (picked.error) return [{ scene: `${list.name} 위 읽기 +${GROW_PX}px`, verdict: "FAIL", note: picked.error }];
  const out = [];
  for (const step of [
    { name: `+${GROW_PX}px`, act: (px) => window.__hold.grow(px), want: GROW_PX },
    { name: `−${GROW_PX}px`, act: () => window.__hold.ungrow(), want: -GROW_PX },
  ]) {
    await record(page);
    await wait(150);
    const before = await page.evaluate(() => window.__hold.node.scrollHeight);
    await page.evaluate(step.act, GROW_PX);
    await wait(700);
    const { frames, dropped, after } = await stop(page);
    const grew = (frames[frames.length - 1]?.height ?? before) - before;
    const m = motionOf(frames.map((frame) => frame.watch));
    const built = Math.abs(grew - step.want) <= 1 && m !== null && after >= LEAST_FRAMES;
    const ok = built && m.range <= LIMIT.readingPx && m.reversals === 0;
    out.push({
      scene: `${list.name} 위 읽기 ${step.name}`,
      verdict: ok ? "PASS" : "FAIL",
      movedPx: m?.range ?? null,
      reversals: m?.reversals ?? null,
      note: `${built ? "" : "장면을 못 만들었다 · "}목록 높이 ${grew >= 0 ? "+" : ""}${grew}px · 위 밖 ${picked.aboveRows}줄 · 프레임 ${m?.samples ?? 0}(버림 ${dropped})`,
    });
    rows.push(out[out.length - 1]);
  }
  return out;
}

/** 휠 한 번 돌리기. `inject` 가 있으면 `growAtStep` 번째 휠 안에서 줄을 키우거나 줄인다. */
async function wheelRun(page, list, { dy, inject, preGrown }) {
  await park(page, list.selector, list.park);
  const picked = await page.evaluate(([s, r, o]) => window.__hold.pick(s, r, o), [list.selector, list.rowSelector, dy > 0 ? 280 : 40]);
  if (picked.error) return { error: picked.error };
  if (preGrown) {
    // 줄이는 장면: 가만히 있을 때 먼저 키워 두고(그 보정은 L1/T1 이 잰다) 다시 자리를 잡는다.
    await page.evaluate((px) => window.__hold.grow(px), GROW_PX);
    await wait(600);
  }
  const box = await page.locator(list.selector).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => { window.__hold.listen(); window.__hold.log = []; });
  await record(page);
  await wait(100);
  if (inject === "grow") await page.evaluate(([n, px]) => window.__hold.onWheel(n, () => window.__hold.grow(px)), [WHEEL.growAtStep, GROW_PX]);
  if (inject === "shrink") await page.evaluate((n) => window.__hold.onWheel(n, () => window.__hold.ungrow()), WHEEL.growAtStep);
  for (let i = 0; i < WHEEL.steps; i += 1) {
    await page.mouse.wheel(0, dy);
    await wait(WHEEL.gapMs);
  }
  await wait(600);
  const { frames, marks, scripted } = await stop(page);
  const m = motionOf(frames.map((frame) => frame.watch));
  const scrolled = frames.length > 0 ? round2(frames[frames.length - 1].top - frames[0].top) : 0;
  if (process.env.N3 === "1") {
    const events = await page.evaluate(() => window.__hold.log);
    const moved = frames.filter((frame, i) => i === 0 || i === frames.length - 1 || frame.top !== frames[i - 1].top || frame.height !== frames[i - 1].height || frame.watch !== frames[i - 1].watch);
    console.log(`[n3 wheel ${process.env.N3_VARIANT ?? "asis"}] ${list.name} dy ${dy} ${inject ?? "기준"}${preGrown ? " 키워 둠" : ""} · 이동 ${m?.net}px · marks ${JSON.stringify(marks)}`);
    console.log(`   frames[t,top,watch,height] ${JSON.stringify(moved.map((frame) => [frame.t, frame.top, frame.watch, frame.height]))}`);
    console.log(`   events ${JSON.stringify(events)}`);
  }
  return {
    m,
    marks,
    scrolled,
    /** 휠이 옮긴 거리: 스크립트가 옮긴 것을 뺀다. */
    hand: round2(scrolled - scripted),
    height: frames.length > 0 ? frames[frames.length - 1].height - frames[0].height : 0,
  };
}

/** 휠을 옮기는 도중에 스크립트가 스크롤하면 그 칸의 나머지를 버리는 엔진인가(`H.scripted` 의 설명). 맥의 WebKit 과 Chromium 은 버리지 않는다. */
const dropsWheel = (page) => process.platform === "linux" && page.context().browser()?.browserType().name() === "webkit";

/**
 * 스크롤 중 A/B: 같은 휠 열을 자람 없이(A) · 자람과 함께(B). 보던 줄은 휠이 옮긴 만큼만 움직이고(≤2px) 거꾸로 간 프레임이 없어야 한다. 휠이 옮긴 거리도 두 번이
 * 같아야 한다. 엔진이 버리는 것(`dropsWheel`)은 한 칸 안에서만 봐준다: 바로잡기는 한 번이다.
 */
async function scrollingScene(page, list, rows, { dy, change, recordOnly = false }) {
  const scene = `${list.name} 휠로 ${dy > 0 ? "내리는" : "올리는"} 중 ${change === "grow" ? "+" : "−"}${GROW_PX}px`;
  const base = await wheelRun(page, list, { dy, inject: null, preGrown: change === "shrink" });
  const withChange = await wheelRun(page, list, { dy, inject: change, preGrown: change === "shrink" });
  if (base.error || withChange.error || base.m === null || withChange.m === null) {
    const result = { scene, verdict: recordOnly ? "기록" : "FAIL", note: `장면을 못 만들었다: ${base.error ?? withChange.error ?? "프레임 없음"}` };
    rows.push(result);
    return result;
  }
  const want = change === "grow" ? GROW_PX : -GROW_PX;
  // 지키지 않으면 자란 만큼(120px), 휠이 옮긴 것까지 되돌리면 그만큼 어긋난다.
  const diff = round2(Math.abs(withChange.m.net + withChange.hand));
  const lost = round2((base.hand - withChange.hand) * Math.sign(dy));
  const carried = Math.abs(lost) <= LIMIT.readingPx || (dropsWheel(page) && lost > 0 && lost < Math.abs(dy));
  // 거꾸로 간 프레임: 내리는 중이면 줄은 위로만 간다(아래로 간 프레임 변화가 기준보다 2px 넘게 크면 튄 것이다).
  const against = round2(dy > 0 ? withChange.m.maxDown - base.m.maxDown : withChange.m.maxUp - base.m.maxUp);
  const built = Math.abs(withChange.height - want) <= 1 && withChange.marks.length === 1 && Math.abs(base.scrolled) >= WHEEL.dy;
  const ok = built && carried && diff <= LIMIT.readingPx && against <= LIMIT.readingPx && withChange.m.reversals === base.m.reversals;
  const result = {
    scene,
    verdict: recordOnly ? "기록" : ok ? "PASS" : "FAIL",
    movedPx: diff,
    reversals: withChange.m.reversals - base.m.reversals,
    note:
      `${built ? "" : "장면을 못 만들었다 · "}보던 줄 처음→끝 기준 ${base.m.net}px · 변화와 함께 ${withChange.m.net}px · 휠이 옮긴 거리 ${base.hand}px · ${withChange.hand}px` +
      `${lost > LIMIT.readingPx && carried ? `(엔진이 버린 휠 ${lost}px)` : ""} · 거꾸로 간 프레임 ${against}px · ` +
      `scrollTop 기준 ${base.scrolled >= 0 ? "+" : ""}${base.scrolled} · 변화와 함께 ${withChange.scrolled >= 0 ? "+" : ""}${withChange.scrolled} · 목록 높이 ${withChange.height >= 0 ? "+" : ""}${withChange.height}px`,
  };
  rows.push(result);
  return result;
}

/** 멈춘 직후: 휠 두 번 뒤 60ms 에 줄이 자라거나 준다. 그 순간부터 보던 줄 이동 ≤ 2px. */
async function justStoppedScene(page, list, rows, { dy, change, recordOnly = false }) {
  const scene = `${list.name} ${dy > 0 ? "내리다" : "올리다"} 멈춘 지 60ms 뒤 ${change === "grow" ? "+" : "−"}${GROW_PX}px`;
  await park(page, list.selector, list.park);
  const picked = await page.evaluate(([s, r, o]) => window.__hold.pick(s, r, o), [list.selector, list.rowSelector, 80]);
  if (picked.error) {
    rows.push({ scene, verdict: recordOnly ? "기록" : "FAIL", note: picked.error });
    return;
  }
  if (change === "shrink") {
    await page.evaluate((px) => window.__hold.grow(px), GROW_PX);
    await wait(600);
  }
  const box = await page.locator(list.selector).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await record(page);
  const topBefore = await page.evaluate(() => window.__hold.node.scrollTop);
  await page.mouse.wheel(0, dy);
  await wait(WHEEL.gapMs);
  await page.mouse.wheel(0, dy);
  // 두 휠이 모두 목록을 옮긴 뒤, 마지막 스크롤 이벤트에서 60ms 를 센다. 느린 기계에서는 둘째 휠이 그보다 늦게 옮겨, 자란 뒤의 이동에 섞였다(#8126).
  const info = await page.evaluate(
    ([change, px, topBefore, goal]) =>
      new Promise((done) => {
        const H = window.__hold;
        const giveUpAt = performance.now() + 5_000;
        let last = performance.now();
        const on = () => {
          last = performance.now();
        };
        H.node.addEventListener("scroll", on, { passive: true });
        const poll = () => {
          const quiet = performance.now() - last;
          const arrived = Math.abs(H.node.scrollTop - topBefore) >= goal - 1 || performance.now() > giveUpAt;
          if (quiet < 60 || !arrived) return setTimeout(poll, 4);
          H.node.removeEventListener("scroll", on);
          const height = H.node.scrollHeight;
          if (change === "grow") H.grow(px);
          else H.ungrow();
          done({ quietMs: Math.round(quiet), height, arrived: performance.now() <= giveUpAt });
        };
        setTimeout(poll, 30);
      }),
    [change, GROW_PX, topBefore, 2 * Math.abs(dy)]
  );
  await wait(700);
  const { frames, marks, dropped, after } = await stop(page);
  const from = Math.max(0, (marks[marks.length - 1]?.frame ?? 0) - 1);
  const m = motionOf(frames.slice(from).map((frame) => frame.watch));
  const grew = (frames[frames.length - 1]?.height ?? info.height) - info.height;
  const want = change === "grow" ? GROW_PX : -GROW_PX;
  const built = Math.abs(grew - want) <= 1 && m !== null && after >= LEAST_FRAMES && info.quietMs < 150 && info.arrived;
  const ok = built && m.range <= LIMIT.readingPx && m.reversals === 0;
  rows.push({
    scene,
    verdict: recordOnly ? "기록" : ok ? "PASS" : "FAIL",
    movedPx: m?.range ?? null,
    reversals: m?.reversals ?? null,
    note: `${built ? "" : "장면을 못 만들었다 · "}마지막 스크롤 뒤 ${info.quietMs}ms · 목록 높이 ${grew >= 0 ? "+" : ""}${grew}px · 프레임 ${m?.samples ?? 0}(버림 ${dropped})`,
  });
}

/** 바닥 장면 하나: `act` 뒤 그려진 모든 프레임의 바닥 거리. */
async function bottomScene(page, rows, scene, act, built) {
  // 앞 장면이 바닥을 놓쳤어도 이 장면은 바닥에서 시작한다(장면마다 따로 잰다).
  await page.evaluate(() => {
    window.__hold.node.scrollTop = window.__hold.node.scrollHeight;
  });
  await wait(500);
  await page.evaluate(() => { window.__hold.listen(); window.__hold.log = []; });
  await record(page);
  await wait(150);
  const before = await page.evaluate(() => ({ height: window.__hold.node.scrollHeight, gap: window.__hold.node.scrollHeight - window.__hold.node.scrollTop - window.__hold.node.clientHeight }));
  await mark(page, "act");
  await act();
  await wait(900);
  const { frames, dropped, after } = await stop(page);
  if (process.env.N3 === "1") {
    console.log(`[n3 bottom] ${scene} · frames[t,gap,height] ${JSON.stringify(frames.map((frame) => [Math.round(frame.t), frame.gap, frame.height]))}`);
    console.log(`   events ${JSON.stringify((await page.evaluate(() => window.__hold.log.splice(0))).filter((entry) => entry[1] !== "wheel"))}`);
  }
  const gaps = frames.map((frame) => frame.gap);
  const worst = gaps.length > 0 ? round2(Math.max(...gaps)) : null;
  const grew = (frames[frames.length - 1]?.height ?? before.height) - before.height;
  const sceneBuilt = before.gap <= 1 && after >= LEAST_FRAMES && (await built(grew));
  rows.push({
    scene,
    verdict: sceneBuilt && worst !== null && worst <= LIMIT.bottomPx ? "PASS" : "FAIL",
    gapPx: worst,
    note: `${sceneBuilt ? "" : "장면을 못 만들었다 · "}목록 높이 ${grew >= 0 ? "+" : ""}${grew}px · 끝 바닥 거리 ${gaps[gaps.length - 1] ?? "?"}px · 프레임 ${frames.length}(버림 ${dropped})`,
  });
}

async function threadScenes(page, backend, rows, tag, measured) {
  const list = { name: `스레드${tag}`, selector: THREAD, rowSelector: "[data-message-id]", park: 0.5 };
  const opened = await openThread(page);
  rows.push({
    scene: `스레드${tag} 상자 overflow-anchor · 열면 맨 위`,
    verdict: opened.overflowAnchor === "none" && opened.scrollTop <= 1 && !forceNone ? "PASS" : forceNone && opened.scrollTop <= 1 ? "대조" : "FAIL",
    note: `계산값 ${opened.overflowAnchor}${forceNone ? "(게이트가 인라인으로 건 대조)" : ""} · 연 직후 scrollTop ${opened.scrollTop}`,
  });
  await readingScene(page, list, rows);
  await scrollingScene(page, list, rows, { dy: WHEEL.dy, change: "grow" });
  await scrollingScene(page, list, rows, { dy: WHEEL.dy, change: "shrink" });
  await justStoppedScene(page, list, rows, { dy: WHEEL.dy, change: "grow" });

  // T5 창 높이(위 읽기): 상자의 아래 끝만 움직인다 — 보던 줄은 제자리.
  await park(page, THREAD, 0.5);
  const picked = await page.evaluate(([s, r]) => window.__hold.pick(s, r, 0), [THREAD, "[data-message-id]"]);
  if (picked.error) rows.push({ scene: `스레드${tag} 창 높이 800→640→800 — 위 읽기`, verdict: "FAIL", note: picked.error });
  else {
    await record(page);
    await wait(150);
    await page.setViewportSize({ width: viewport.width, height: 640 });
    await wait(500);
    await mark(page, "resize");
    await page.setViewportSize(viewport);
    await wait(500);
    const { frames, after } = await stop(page);
    const m = motionOf(frames.map((frame) => frame.watch));
    rows.push({
      scene: `스레드${tag} 창 높이 800→640→800 — 위 읽기`,
      verdict: m !== null && after >= LEAST_FRAMES && m.range <= LIMIT.readingPx && m.reversals === 0 ? "PASS" : "FAIL",
      movedPx: m?.range ?? null,
      reversals: m?.reversals ?? null,
      note: `프레임 ${m?.samples ?? 0}`,
    });
  }

  // T4 바닥.
  await page.locator(THREAD).evaluate((node) => {
    window.__hold.grower?.style.removeProperty("min-height");
    node.scrollTop = node.scrollHeight;
  });
  await wait(600);
  const bottom = await page.evaluate(([s, r]) => window.__hold.pickBottom(s, r), [THREAD, "[data-message-id]"]);
  if (bottom.error) {
    rows.push({ scene: `스레드${tag} 바닥`, verdict: "FAIL", note: bottom.error });
    return;
  }
  await bottomScene(page, rows, `스레드${tag} 바닥 — 마지막 답글 +${GROW_PX}px(늦게 뜨는 그림)`, () => page.evaluate((px) => window.__hold.grow(px), GROW_PX), async (grew) => Math.abs(grew - GROW_PX) <= 1);
  await page.evaluate(() => window.__hold.ungrow());
  await wait(500);
  const replyId = `0199ffff-0000-7000-8000-${String(0xe00 + rows.length).padStart(12, "0")}`;
  const replyBody = `남이 단 새 답글 ${rows.length}`;
  await bottomScene(
    page,
    rows,
    `스레드${tag} 바닥 — 남의 새 답글`,
    async () => {
      const seq = 3000 + rows.length;
      backend.replies.push(row({ id: replyId, seq, rootId: ROOT_MSG, authorMemberId: peerId, body: replyBody, createdAtMs: Date.now() }));
      backend.publish({
        type: "message.new",
        v: 1,
        seq,
        payload: { id: replyId, channel_id: channelId, root_id: ROOT_MSG, seq, type: "text", body: replyBody, author_member_id: peerId, hlc_ts: Date.now(), hlc_count: 0 },
      });
    },
    async (grew) => grew >= 20 && (await page.locator(THREAD).getByText(replyBody).count()) === 1
  );
  await bottomScene(
    page,
    rows,
    `스레드${tag} 바닥 — 창 높이 800→640→800`,
    async () => {
      await page.setViewportSize({ width: viewport.width, height: 640 });
      await wait(400);
      await page.setViewportSize(viewport);
    },
    async () => true
  );

  // T7 짧은 스레드: 한 화면에 다 들어와 맨 위에 서 있다(위도 바닥도 되는 자리). 답글이 자라 넘쳐도 맨 위 그대로다.
  const shortScene = `스레드${tag} 짧은 목록(한 화면) — 답글이 자라 넘쳐도 맨 위`;
  const short = await openThread(page, SHORT_ROOT_MSG, 3);
  const fits = await page.locator(THREAD).evaluate((node) => node.scrollHeight <= node.clientHeight);
  const shortPicked = await page.evaluate(([s, r]) => window.__hold.pickBottom(s, r), [THREAD, "[data-message-id]"]);
  if (shortPicked.error || !fits || short.scrollTop > 1) {
    rows.push({ scene: shortScene, verdict: "FAIL", note: `장면을 못 만들었다(${shortPicked.error ?? ""} 한 화면 ${fits} · 연 직후 scrollTop ${short.scrollTop})` });
    return;
  }
  await record(page);
  await wait(150);
  await page.evaluate(() => window.__hold.grow(900));
  await wait(700);
  const grown = await stop(page);
  const tops = grown.frames.map((frame) => frame.top);
  const overflow = await page.locator(THREAD).evaluate((node) => node.scrollHeight - node.clientHeight);
  const worstTop = tops.length > 0 ? Math.max(...tops) : null;
  rows.push({
    scene: shortScene,
    verdict: overflow >= 400 && grown.after >= LEAST_FRAMES && worstTop !== null && worstTop <= 1 ? "PASS" : "FAIL",
    note: `${overflow >= 400 ? "" : "장면을 못 만들었다 · "}넘친 높이 ${overflow}px · 가장 큰 scrollTop ${worstTop} · 프레임 ${tops.length}`,
  });
  await threadSwitchScene(page, backend, rows, tag, measured);
}

/** T8: 스레드 A 를 조금 내려 둔 채 긴 루트의 B 로 바꿔 열면 B 는 루트가 보이는 맨 위에서 열린다. `measured` 는 B 루트 높이를 따로 잰 값이다. */
async function threadSwitchScene(page, backend, rows, tag, measured) {
  // 띠 [M−64, M] 안의 세 자리(M 은 잰 B 루트 높이와 창 높이 640 에서 나온다 — 1280×640 에서 M−64 ≥ 1 이 되게 본문 길이를 맞춰 두었다).
  // 글이 서는 높이는 상자에서 떠 있는 머리와 입력칸 뒤로 들어간 몫(안쪽 여백)을 뺀 값이다(#8126).
  const readBox = () =>
    page.locator(THREAD).evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        openHeight: node.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom),
        max: node.scrollHeight - node.clientHeight,
      };
    });
  await page.setViewportSize({ width: viewport.width, height: 640 });
  await wait(300);
  const bandNow = Math.round(measured.rootHeight + 32 - (await readBox()).openHeight);
  for (const delta of [bandNow - 55, bandNow - 30, bandNow - 8].map((value) => Math.max(1, value))) {
    const scene = `스레드${tag} 바꿔 열기 — A 를 ${delta}px 내려 둔 채 긴 루트의 B 로`;
    await page.setViewportSize({ width: viewport.width, height: 640 });
    await wait(300);
    await openThread(page, ROOT_MSG, backend.replies.length + 1);
    const box = await readBox();
    // 뼈대가 서는 순간의 최대 scrollTop M = 루트 높이 + 32 − 상자 높이. A 의 scrollTop 이 [M−64, M] 에 들어야 틈이 열린다.
    const band = measured.rootHeight + 32 - box.openHeight;
    // 장면이 서려면 M > 0 이고 delta 가 띠 안이다. 띠에서 벗어난 delta 는 건너뛰지 않고 「장면을 못 만들었다」로 FAIL 한다(헛도는 칸 금지).
    const inBand = band > 0 && delta >= band - 64 && delta <= band;
    await page.locator(THREAD).evaluate((node, top) => {
      node.scrollTop = top;
    }, delta);
    await wait(500);
    const set = await page.locator(THREAD).evaluate((node) => node.scrollTop);
    await openThread(page, LONG_ROOT_MSG, 31);
    const samples = [];
    for (let i = 0; i < 6; i += 1) {
      samples.push(await page.locator(THREAD).evaluate((node) => Math.round(node.scrollTop)));
      await wait(250);
    }
    const worst = Math.max(...samples.map(Math.abs));
    const built = inBand && Math.abs(set - delta) <= 1;
    rows.push({
      scene,
      verdict: built && worst <= 1 ? "PASS" : "FAIL",
      note: `${built ? "" : "장면을 못 만들었다 · "}B 루트 ${measured.rootHeight}px · 상자 ${box.openHeight}px · 띠 M=${band} · A 의 scrollTop ${set} · 연 뒤 scrollTop ${samples.join("/")}`,
    });
    await page.setViewportSize(viewport);
    await wait(300);
  }
}

/**
 * T9: 위를 읽다 내 답글을 보낸다. 패널은 서버가 답하기 전(메아리 줄이 선 때) 맨 아래로 가야 한다(대화와 같은 규칙, #6923). 응답을 붙잡아
 * 두므로 확정 때의 따라가기(`onReplySent`)는 아직 돌지 않는다. 장면이 서지 않으면(위에 서 있지 않음 · 메아리 줄이 안 섬 · 응답이 이미 감)
 * 건너뛰지 않고 「장면을 못 만들었다」로 FAIL 한다.
 */
async function ownReplyScene(browser, rows) {
  const scene = "스레드 위 읽다 내 답글 보냄 — 서버가 답하기 전(메아리) 바닥";
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, locale: "ko-KR", colorScheme: "light" });
  try {
    const backend = await installBackend(context);
    const page = await context.newPage();
    await installPage(page);
    await openChannel(page, backend);
    await openThread(page);
    await park(page, THREAD, 0.3);
    await page.evaluate((selector) => {
      window.__hold.node = document.querySelector(selector);
      window.__hold.watch = null;
    }, THREAD);
    const gapBefore = await page.locator(THREAD).evaluate((node) => Math.round(node.scrollHeight - node.scrollTop - node.clientHeight));
    backend.holdReplies = true;
    const body = "위를 읽다가 보낸 내 답글";
    await page.getByTestId("thread-composer-input").fill(body);
    await record(page);
    await wait(150);
    await page.getByTestId("thread-composer-send").click();
    const echo = page.locator('[data-testid="thread-panel"] [data-testid="timeline-pending"]');
    const echoed = await echo
      .first()
      .waitFor({ state: "attached", timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    // 손이 바닥으로 옮기고(부드러운 스크롤이어도) 자리를 잡을 만큼 기다린다. 그동안 응답은 붙잡혀 있다.
    await mark(page, "echo");
    await wait(900);
    const { frames, dropped, after } = await stop(page);
    const answeredWhileMeasuring = backend.answered;
    const held = backend.held.length;
    const gapNow = await page.locator(THREAD).evaluate((node) => Math.round((node.scrollHeight - node.scrollTop - node.clientHeight) * 100) / 100);
    backend.releaseReplies();
    await wait(300);
    const tail = frames.slice(-5).map((frame) => frame.gap);
    const worstTail = tail.length > 0 ? round2(Math.max(...tail)) : null;
    const built = gapBefore >= 200 && echoed && answeredWhileMeasuring === 0 && held >= 1 && after >= LEAST_FRAMES;
    rows.push({
      scene,
      verdict: built && worstTail !== null && worstTail <= LIMIT.bottomPx && gapNow <= LIMIT.bottomPx ? "PASS" : "FAIL",
      gapPx: worstTail,
      note: `${built ? "" : "장면을 못 만들었다 · "}보내기 전 바닥 거리 ${gapBefore}px · 메아리 줄 ${echoed ? "섬" : "안 섬"} · 재는 동안 응답 ${answeredWhileMeasuring}건(붙잡힘 ${held}) · 끝 바닥 거리 ${gapNow}px · 프레임 ${frames.length}(버림 ${dropped})`,
    });
  } catch (error) {
    rows.push({ scene, verdict: "FAIL", note: `장면을 못 만들었다 · ${error instanceof Error ? error.message : String(error)}` });
  } finally {
    await context.close();
  }
}

/** B 루트의 높이를 따로 잰다(받아 두지 않은 채로 T8 을 하려고 별도 맥락에서). */
async function measureLongRoot(browser) {
  const context = await browser.newContext({ viewport: { width: viewport.width, height: 640 }, deviceScaleFactor: 2, locale: "ko-KR", colorScheme: "light" });
  try {
    const backend = await installBackend(context);
    const page = await context.newPage();
    await installPage(page);
    await openChannel(page, backend);
    await openThread(page, LONG_ROOT_MSG, 31);
    // 루트 높이가 두 번 연달아 같을 때까지 기다려 읽는다(그림 · 글꼴이 늦게 자리를 잡을 수 있다).
    let rootHeight = -1;
    for (let i = 0; i < 10; i += 1) {
      const now = await page.locator(THREAD).evaluate((node) => Math.round(node.querySelector("[data-message-id]").getBoundingClientRect().height));
      if (now === rootHeight) break;
      rootHeight = now;
      await wait(300);
    }
    return { rootHeight };
  } finally {
    await context.close();
  }
}

/**
 * L5~L7: 휠로 한 번 내린 뒤 `afterMs` 에 이동을 한다(null 이면 휠 없이 — 기준). `via` 는 이동 방법:
 *   click    「최신 메시지로 이동」 누르기(L5)  ·  end  키보드 End(L6)  ·  pagedown  키보드 PageDown(L6)
 *   clickWheels  누른 뒤 20ms 간격으로 작은 휠 세 번이 이어진다(L7 — 휠이 이어져도 바닥에 간다).
 * 끝 바닥 거리 · 움직인 거리를 돌려준다.
 */
async function jumpRun(page, afterMs, via = "click") {
  await park(page, TIMELINE, 0.4);
  await page.waitForFunction(() => document.querySelector('[data-testid="jump-latest"]') !== null, null, { timeout: 5000 }).catch(() => {});
  const box = await page.locator(TIMELINE).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => {
    window.__hold.node = document.querySelector('[data-testid="timeline-virtuoso"]');
    window.__hold.watch = null;
  });
  const focused = await page.evaluate(() => {
    const list = document.querySelector('[data-testid="timeline-virtuoso"]');
    const edge = list.getBoundingClientRect();
    const row = [...list.querySelectorAll('[data-testid="timeline-message"]')].find((el) => el.getBoundingClientRect().top > edge.top + 80);
    row?.focus();
    return row !== undefined && list.contains(document.activeElement) && document.activeElement !== list;
  });
  await record(page);
  await wait(100);
  const topBefore = await page.evaluate(() => window.__hold.node.scrollTop);
  if (afterMs !== null) {
    await page.mouse.wheel(0, WHEEL.dy);
    await wait(afterMs);
  }
  let pill = true;
  let grew = null;
  if (via === "pagedownGrow") {
    // 다음 스크롤(= PageDown 의 첫 프레임)에서 화면 위 밖 줄을 120px 키우고 세 프레임 뒤 되돌린다. 그동안 그 줄이 붙어 있어야 장면이 선다.
    grew = await page.evaluate(
      ([selector, px]) => {
        const H = window.__hold;
        const picked = H.pick(selector, "[data-index]", 0);
        H.watch = null;
        if (picked.error) return { error: picked.error };
        const report = { grown: false, attachedAtUngrow: false };
        const node = H.node;
        const onScroll = () => {
          node.removeEventListener("scroll", onScroll);
          H.grow(px);
          report.grown = true;
          let frames = 0;
          const tick = () => {
            frames += 1;
            if (frames < 3) {
              requestAnimationFrame(tick);
              return;
            }
            report.attachedAtUngrow = H.grower.isConnected;
            H.ungrow();
          };
          requestAnimationFrame(tick);
        };
        node.addEventListener("scroll", onScroll, { passive: true });
        H.growReport = report;
        return { aboveRows: picked.aboveRows };
      },
      [TIMELINE, GROW_PX]
    );
  }
  if (via === "click" || via === "clickWheels") {
    pill = await page.evaluate(() => {
      const button = document.querySelector('[data-testid="jump-latest"]');
      if (button === null) return false;
      button.click();
      return true;
    });
    if (via === "clickWheels") {
      for (let i = 0; i < 3; i += 1) {
        await wait(20);
        await page.mouse.wheel(0, 6);
      }
    }
  } else await page.keyboard.press(via === "end" ? "End" : "PageDown");
  await wait(1800);
  const { frames } = await stop(page);
  const last = frames[frames.length - 1];
  if (grew !== null && !grew.error) grew = await page.evaluate(() => window.__hold.growReport);
  return { pill, focused, grew, gap: last ? last.gap : null, moved: last ? round2(last.top - topBefore) : null, client: viewport.height };
}

/** 이동 뒤 바닥 거리 상한(px): 이 장면의 원래 값이 7px 이다(휠 없이 누른 값). 기준 실행과 견주지 않고 상한으로 단정한다(검수 2회차 M1). */
const JUMP_GAP_MAX = 9;

async function jumpScenes(page, rows) {
  const base = await jumpRun(page, null);
  rows.push({
    scene: "타임라인 최신 메시지로 이동 — 휠 없이(기준)",
    verdict: base.pill && base.gap !== null && base.gap <= JUMP_GAP_MAX ? "PASS" : "FAIL",
    gapPx: base.gap,
    note: `${base.pill ? "" : "장면을 못 만들었다(이동 버튼이 없다) · "}끝 바닥 거리 ${base.gap}px (상한 ${JUMP_GAP_MAX})`,
  });
  for (const afterMs of [30, 80, 160]) {
    const run = await jumpRun(page, afterMs);
    const built = run.pill && run.gap !== null;
    rows.push({
      scene: `타임라인 휠 뒤 ${afterMs}ms 에 최신 메시지로 이동`,
      verdict: built && run.gap <= JUMP_GAP_MAX ? "PASS" : "FAIL",
      gapPx: run.gap,
      note: `${built ? "" : "장면을 못 만들었다 · "}끝 바닥 거리 ${run.gap}px (상한 ${JUMP_GAP_MAX})`,
    });
  }
  // L6 키보드: 휠 직후 End → 바닥 · PageDown → 한 쪽 가까이(휠 30px 에 더해 ≥ 450px).
  for (const afterMs of [30, 80, 160]) {
    const end = await jumpRun(page, afterMs, "end");
    const builtEnd = end.focused && end.gap !== null && end.moved !== null && end.moved > 200;
    rows.push({
      scene: `타임라인 휠 뒤 ${afterMs}ms 에 키보드 End`,
      verdict: builtEnd && end.gap <= JUMP_GAP_MAX ? "PASS" : "FAIL",
      gapPx: end.gap,
      note: `${builtEnd ? "" : "장면을 못 만들었다 · "}줄 초점 ${end.focused} · 끝 바닥 거리 ${end.gap}px (상한 ${JUMP_GAP_MAX}) · 움직인 거리 ${end.moved}px`,
    });
    const page_ = await jumpRun(page, afterMs, "pagedown");
    const builtPage = page_.focused && page_.moved !== null;
    rows.push({
      scene: `타임라인 휠 뒤 ${afterMs}ms 에 키보드 PageDown`,
      verdict: builtPage && page_.moved >= 450 ? "PASS" : "FAIL",
      note: `${builtPage ? "" : "장면을 못 만들었다 · "}줄 초점 ${page_.focused} · 움직인 거리 ${page_.moved}px (하한 450 — 휠 30 + 한 쪽)`,
    });
  }
  // L6b 키보드 스크롤 도중 줄 높이가 바뀐다(검수 3회차 M1): 키보드 스크롤을 사람의 손으로 치면 자리를 붙들어 PageDown 을 끊는다.
  {
    const grown = await jumpRun(page, 80, "pagedownGrow");
    const built = grown.focused && grown.moved !== null && grown.grew !== null && !grown.grew.error && grown.grew.grown && grown.grew.attachedAtUngrow;
    rows.push({
      scene: "타임라인 휠 뒤 80ms 에 키보드 PageDown · 그 도중 위 밖 줄 +120px 뒤 되돌아감",
      verdict: built && grown.moved >= 450 ? "PASS" : "FAIL",
      note: `${built ? "" : `장면을 못 만들었다(${JSON.stringify(grown.grew)}) · `}줄 초점 ${grown.focused} · 움직인 거리 ${grown.moved}px (하한 450 — 휠 30 + 한 쪽)`,
    });
  }
  // L7 누른 뒤에도 휠이 이어진다.
  for (const afterMs of [30, 80, 160]) {
    const run = await jumpRun(page, afterMs, "clickWheels");
    const built = run.pill && run.gap !== null;
    rows.push({
      scene: `타임라인 휠 뒤 ${afterMs}ms 에 최신 메시지로 이동 · 이어서 휠 세 번`,
      verdict: built && run.gap <= JUMP_GAP_MAX ? "PASS" : "FAIL",
      gapPx: run.gap,
      note: `${built ? "" : "장면을 못 만들었다 · "}끝 바닥 거리 ${run.gap}px (상한 ${JUMP_GAP_MAX})`,
    });
  }
}

/**
 * L8 되풀이 수 · 멈칫(이동 시작 뒤 끝 자리까지 9px 넘게 남은 채 이만큼 안 움직임). 수리 전 멈칫은 137~170ms, 수리 판은 이동 도중 같은 자리 표본이
 * 하나도 없다(실측 #5747). 「끝 가까이 한 프레임 이동 상한」은 쓰지 않는다: 멈추지 않은 부드러운 스크롤도 끝 100px 안에서 한 프레임에 74~90px 간다.
 * 그래서 「멈춘 구간을 끝낸 한 프레임 이동」을 멈칫과 함께 적고, 멈칫 0 을 단정한다(멈춤 뒤 한 프레임 이동 0).
 */
const KBD_JUMP = Object.freeze({ reps: 6, stallMs: 50 });

/** 누른 뒤 프레임 열에서: 멈칫 구간들(시작 시각 · 길이 · 남은 거리 · 그 구간을 끝낸 한 프레임 이동). */
function jumpMotion(frames, clickT) {
  const after = frames.filter((frame) => frame.t >= clickT);
  if (after.length < 2) return null;
  const target = after[after.length - 1].top;
  const stalls = [];
  let started = false;
  let runStart = null;
  for (let i = 1; i < after.length; i += 1) {
    const step = Math.abs(after[i].top - after[i - 1].top);
    const moved = step >= 0.5;
    if (!started) {
      started = moved;
      continue;
    }
    if (!moved && Math.abs(after[i].top - target) > JUMP_GAP_MAX) {
      if (runStart === null) runStart = i - 1;
      continue;
    }
    if (runStart !== null && after[i - 1].t - after[runStart].t >= KBD_JUMP.stallMs) {
      stalls.push({ at: round2(after[runStart].t - clickT), ms: round2(after[i - 1].t - after[runStart].t), left: round2(Math.abs(after[runStart].top - target)), stepAfter: round2(step) });
    }
    runStart = null;
  }
  if (runStart !== null && after[after.length - 1].t - after[runStart].t >= KBD_JUMP.stallMs) {
    stalls.push({ at: round2(after[runStart].t - clickT), ms: round2(after[after.length - 1].t - after[runStart].t), left: round2(Math.abs(after[runStart].top - target)), stepAfter: null });
  }
  return { stalls, gap: after[after.length - 1].gap };
}

/**
 * L8 줄에 키보드 초점을 둔 채 「최신 메시지로 이동」(#5747 — #5670 검수 4회차 M1). 진짜 키(End)로 키보드 초점을 세운 뒤, 줄에 초점을 두고
 * 휠 30px · 160ms 뒤 누름을 `reps` 번. 이동 도중 가장 새 줄의 ⋯ 로 넘어가는 초점이 스크롤을 막지 않으면 WebKit 이 부드러운 스크롤을 끊어
 * 바닥 64px 위에서 약 150ms 멈췄다가 바닥 마무리가 한 프레임에 붙였다(9/16). 끊김은 ⋯ 초점이 오는 순간에 달려 확률적이라, 누른 뒤 목록 안
 * focus() 가 모두 스크롤을 막는지도 함께 단정한다(시점과 상관없이 되돌림을 잡는다). 매 회 ⋯ 로 넘어가는 초점이 와야 장면이 선다 —
 * 오지 않으면 마우스 모드 장면이라 이 칸이 RED 를 낼 수 없다.
 */
async function keyboardJumpScenes(page, rows) {
  await page.evaluate(() => {
    document.querySelector('[data-testid="timeline-virtuoso"] [data-testid="timeline-message"]')?.focus({ preventScroll: true });
  });
  await page.keyboard.press("End");
  await wait(1500);
  const runs = [];
  for (let i = 0; i < KBD_JUMP.reps; i += 1) {
    await park(page, TIMELINE, 0.4);
    await page.waitForFunction(() => document.querySelector('[data-testid="jump-latest"]') !== null, null, { timeout: 5000 }).catch(() => {});
    const box = await page.locator(TIMELINE).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const keyboardFocus = await page.evaluate(() => {
      const H = window.__hold;
      H.node = document.querySelector('[data-testid="timeline-virtuoso"]');
      H.watch = null;
      const edge = H.node.getBoundingClientRect();
      const row = [...H.node.querySelectorAll('[data-testid="timeline-message"]')].find((el) => el.getBoundingClientRect().top > edge.top + 80);
      row?.focus();
      return row !== undefined && document.activeElement === row && row.matches(":focus-visible");
    });
    await record(page);
    await wait(100);
    await page.mouse.wheel(0, WHEEL.dy);
    await wait(160);
    const pill = await page.evaluate(() => {
      const H = window.__hold;
      H.focusLog = [];
      H.mark("click");
      const button = document.querySelector('[data-testid="jump-latest"]');
      if (button === null) return false;
      button.click();
      return true;
    });
    await wait(1800);
    const { frames, marks } = await stop(page);
    const focusLog = await page.evaluate(() => window.__hold.focusLog);
    const clickT = marks.find((mark) => mark.name === "click")?.t ?? 0;
    const motion = jumpMotion(frames, clickT);
    const handoff = focusLog.find((entry) => entry.action === "primary") ?? null;
    runs.push({ keyboardFocus, pill, motion, handoff, unprotected: focusLog.filter((entry) => !entry.preventScroll).length });
  }
  const built = runs.every((run) => run.keyboardFocus && run.pill && run.motion !== null && run.handoff !== null);
  const stalls = runs.flatMap((run) => run.motion?.stalls ?? []);
  const unprotected = runs.reduce((sum, run) => sum + run.unprotected, 0);
  const stepAfterStall = Math.max(0, ...stalls.map((stall) => stall.stepAfter ?? 0));
  const gaps = runs.map((run) => run.motion?.gap ?? null);
  const worstGap = gaps.some((gap) => gap === null) ? null : Math.max(...gaps);
  const pass = built && stalls.length === 0 && unprotected === 0 && worstGap !== null && worstGap <= JUMP_GAP_MAX;
  const scene = runs.map((run) => `${run.keyboardFocus ? "키" : "마우스"}${run.pill ? "" : "·필없음"}${run.handoff ? `·⋯@${run.handoff.gap}px` : "·⋯없음"}`).join(" ");
  rows.push({
    scene: `타임라인 줄에 키보드 초점 · 휠 뒤 160ms 에 최신 메시지로 이동 × ${KBD_JUMP.reps}`,
    verdict: pass ? "PASS" : "FAIL",
    gapPx: worstGap,
    note: `${built ? "" : "장면을 못 만들었다(키보드 초점 · 필 · ⋯ 넘겨주기가 매 회 와야 함) · "}멈칫 ${stalls.length}번${stalls.length > 0 ? ` ${JSON.stringify(stalls)}` : ""} · 멈춤 뒤 한 프레임 이동 최대 ${stepAfterStall}px · 스크롤을 막지 않은 focus() ${unprotected}번 · 끝 바닥 거리 최대 ${worstGap}px (상한 ${JUMP_GAP_MAX}) · 회차 ${scene}`,
  });
}

/**
 * L9 키보드로 줄을 오가기(#5747 의 범위 잠금): 아래 가장자리에 걸친 줄 바로 앞 줄에서 Tab × 6, 위 가장자리에 걸친 줄 바로 뒤 줄에서
 * Shift+Tab × 6. 매 번 초점이 다른 줄로 가고, 초점을 받은 요소(⋯)가 목록 안에 다 보이고, 그 줄이 목록과 겹친다. WebKit 은 줄 초점이
 * 줄을 드러내지 않고 ⋯ 넘겨주기의 스크롤이 드러낸다(실측: 넘겨주기를 늘 스크롤 막게 한 판에서 둘째 Tab 부터 ⋯ 가 목록 밖) — 그래서
 * L8 의 수리는 착지 초점에 이어진 넘겨주기만 막는다.
 */
const TAB_WALK_STEPS = 6;

async function tabWalkScenes(page, rows) {
  for (const edge of ["bottom", "top"]) {
    await park(page, TIMELINE, 0.5);
    const start = await page.evaluate((side) => {
      const list = document.querySelector('[data-testid="timeline-virtuoso"]');
      const box = window.__hold.open(list);
      const all = [...list.querySelectorAll('[data-testid="timeline-message"]')];
      const line = side === "bottom" ? box.bottom : box.top;
      const straddle = all.findIndex((el) => {
        const r = el.getBoundingClientRect();
        return r.top < line && r.bottom > line;
      });
      const row = straddle < 0 ? undefined : all[straddle + (side === "bottom" ? -1 : 1)];
      row?.focus({ preventScroll: true });
      return row === undefined ? null : row.getAttribute("data-seq");
    }, edge);
    await wait(300);
    const key = edge === "bottom" ? "Tab" : "Shift+Tab";
    const steps = [];
    for (let i = 0; i < TAB_WALK_STEPS; i += 1) {
      await page.keyboard.press(key);
      await wait(250);
      steps.push(
        await page.evaluate(() => {
          const list = document.querySelector('[data-testid="timeline-virtuoso"]');
          const box = window.__hold.open(list);
          const active = document.activeElement;
          const row = active?.closest?.('[data-testid="timeline-message"]') ?? null;
          if (row === null || !list.contains(row)) return { seq: null };
          const a = active.getBoundingClientRect();
          const r = row.getBoundingClientRect();
          return {
            seq: row.getAttribute("data-seq"),
            action: active.getAttribute("data-row-action"),
            activeInside: a.top >= box.top - 0.5 && a.bottom <= box.bottom + 0.5,
            activeTop: Math.round(a.top - box.top),
            activeBottom: Math.round(box.bottom - a.bottom),
            rowShown: Math.round(Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top)),
          };
        })
      );
    }
    const seqs = steps.map((step) => step.seq);
    const built = start !== null && seqs.every((seq, i) => seq !== null && seq !== (i === 0 ? start : seqs[i - 1]));
    const hidden = steps.filter((step) => !step.activeInside || !(step.rowShown > 0));
    rows.push({
      scene: `타임라인 키보드로 줄 오가기 — ${edge === "bottom" ? "아래 가장자리에서 Tab" : "위 가장자리에서 Shift+Tab"} × ${TAB_WALK_STEPS}`,
      verdict: built && hidden.length === 0 ? "PASS" : "FAIL",
      note: `${built ? "" : `장면을 못 만들었다(시작 ${start} · 줄 ${seqs.join(",")}) · `}초점 요소가 목록 밖이거나 줄이 안 보인 번 ${hidden.length} · 번마다 ${steps.map((step) => `${step.seq}:${step.action === "primary" ? "⋯" : (step.action ?? "줄")}${step.activeTop}/${step.activeBottom}·줄${step.rowShown}`).join(" ")}`,
    });
  }
}

async function timelineScenes(page, rows) {
  const list = { name: "타임라인", selector: TIMELINE, rowSelector: "[data-index]", park: 0.4 };
  const anchor = await page.locator(TIMELINE).evaluate((node) => getComputedStyle(node).getPropertyValue("overflow-anchor") || "(계산값 없음)");
  rows.push({ scene: "타임라인 스크롤러 overflow-anchor", verdict: anchor === "none" ? "PASS" : "FAIL", note: `계산값 ${anchor}` });
  await readingScene(page, list, rows);
  await scrollingScene(page, list, rows, { dy: WHEEL.dy, change: "grow" });
  await scrollingScene(page, list, rows, { dy: WHEEL.dy, change: "shrink" });
  await justStoppedScene(page, list, rows, { dy: WHEEL.dy, change: "grow" });
  await justStoppedScene(page, list, rows, { dy: WHEEL.dy, change: "shrink" });
  await scrollingScene(page, list, rows, { dy: -WHEEL.dy, change: "grow", recordOnly: true });
  await justStoppedScene(page, list, rows, { dy: -WHEEL.dy, change: "grow", recordOnly: true });
  await jumpScenes(page, rows);
  await keyboardJumpScenes(page, rows);
  await tabWalkScenes(page, rows);
}

async function runEngine(keeper, engine) {
  const rows = [];
  // 묶음마다 따로 연 창에서 재고, 다 잰 뒤에 줄을 모은다: 도중에 브라우저가 꺼지면 그 묶음만 처음부터 다시 잰다.
  const part = async (name, scenes) => {
    const own = await keeper.run(name, async (browser) => {
      const measured = [];
      await scenes(browser, measured);
      return measured;
    });
    rows.push(...(own ?? []));
  };
  const open = async (browser, options = {}) => {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 2, locale: "ko-KR", colorScheme: "light", ...options });
    const backend = await installBackend(context);
    const page = await context.newPage();
    await installPage(page);
    await watchStall(page, "thread-hold");
    await page.addInitScript((variant) => {
      if (variant.startsWith("flaw-")) window.__n3Flaw = variant.slice(5);
    }, process.env.N3_VARIANT ?? "asis");
    await openChannel(page, backend);
    return { context, backend, page };
  };
  if (sets.includes("timeline")) {
    await part("타임라인", async (browser, own) => {
      const { context, page } = await open(browser);
      await timelineScenes(page, own);
      await context.close();
    });
  }
  if (process.env.N3 === "1") {
    // [진단] 스레드에서 휠로 내리는 중 ±120 만 여러 번.
    for (let i = 0; i < Number(process.env.N3_REPEAT ?? 4); i += 1) {
      await part(`진단 ${i}`, async (browser, own) => {
        const { context, backend, page } = await open(browser);
        const list = { name: "스레드", selector: THREAD, rowSelector: "[data-message-id]", park: 0.5 };
        await openThread(page);
        await readingScene(page, list, own);
        await scrollingScene(page, list, own, { dy: WHEEL.dy, change: "grow" });
        await scrollingScene(page, list, own, { dy: WHEEL.dy, change: "shrink" });
        if (i === 0) await threadScenes(page, backend, own, "", await measureLongRoot(browser));
        await context.close();
      });
    }
    return rows.map((entry) => ({ engine, ...entry }));
  }
  if (sets.includes("thread")) {
    await part("스레드", async (browser, own) => {
      const { context, backend, page } = await open(browser);
      await threadScenes(page, backend, own, "", await measureLongRoot(browser));
      await context.close();
    });
    // T6 움직임 줄이기: 같은 위 읽기 장면을 한 번.
    await part("스레드(움직임 줄이기)", async (browser, own) => {
      const { context, page } = await open(browser, { reducedMotion: "reduce" });
      await openThread(page);
      await readingScene(page, { name: "스레드(움직임 줄이기)", selector: THREAD, rowSelector: "[data-message-id]", park: 0.5 }, own);
      await context.close();
    });
    // T9 위를 읽다 내 답글을 보냄(따로 연 맥락).
    await part("스레드 내 답글", ownReplyScene);
  }
  return rows.map((entry) => ({ engine, ...entry }));
}

async function main() {
  const server = await startGuardedPreview({
    webRoot,
    port,
    portEnvVar: "THREAD_HOLD_PORT",
    extraArgs: distOverride ? ["--outDir", resolve(distOverride)] : [],
  });
  const table = [];
  const unmeasured = [];
  const loadStart = load1();
  try {
    for (const name of engineNames) {
      const keeper = keepBrowser(() => (name === "webkit" ? webkit : chromium).launch({ headless: true }), `thread-hold ${name}`);
      try {
        console.log(`[엔진 ${name} ${await keeper.run("판", (browser) => browser.version())}] 1분 부하 ${load1()}`);
        const rows = await runEngine(keeper, name);
        for (const entry of rows) {
          const numbers = [
            entry.movedPx === undefined || entry.movedPx === null ? null : `이동 ${entry.movedPx}px`,
            entry.reversals === undefined || entry.reversals === null ? null : `되돌아옴 ${entry.reversals}`,
            entry.gapPx === undefined || entry.gapPx === null ? null : `바닥 거리 ${entry.gapPx}px`,
          ].filter(Boolean);
          console.log(`[${name}] ${entry.verdict} ${entry.scene}${numbers.length > 0 ? ` — ${numbers.join(" · ")}` : ""} (${entry.note})`);
        }
        table.push(...rows);
        unmeasured.push(...keeper.lost.map((part) => `${name} ${part}: 브라우저가 두 번 꺼졌다`));
      } finally {
        await keeper.close();
      }
    }
  } finally {
    await server.stop();
  }
  const loadEnd = load1();
  if (outFile !== null) writeFileSync(resolve(outFile), `${JSON.stringify({ loadStart, loadEnd, forceNone, dist: distOverride, rows: table }, null, 2)}\n`);
  const failed = table.filter((entry) => entry.verdict === "FAIL");
  const passed = table.filter((entry) => entry.verdict === "PASS");
  const tail = `${engineNames.join("·")} · ${sets.join("+")} · 1분 부하 ${loadStart}→${loadEnd}${forceNone ? " · 스레드 상자 대조(인라인 none)" : ""}`;
  if (passed.length === 0 && unmeasured.length === 0) {
    console.error(`FAIL thread-hold: 통과한 장면이 0개다(${table.length}칸) — ${tail}`);
    process.exit(1);
  }
  if (failed.length > 0) {
    for (const entry of failed) console.error(`FAIL ${entry.engine}: ${entry.scene} (${entry.note})`);
    console.error(`FAIL thread-hold: ${failed.length}/${table.length}칸 — ${tail}`);
    process.exit(1);
  }
  if (unmeasured.length > 0) process.exit(outcome("thread-hold", { unmeasured }));
  console.log(
    `PASS thread-hold: ${table.length}칸(단정 ${passed.length} · 기록 ${table.length - passed.length}) — 위 읽기 · 스크롤 중 ≤${LIMIT.readingPx}px · 되돌아옴 0 · 바닥 ≤${LIMIT.bottomPx}px — ${tail}`
  );
}

await main();
