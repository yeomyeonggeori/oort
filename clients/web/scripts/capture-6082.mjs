#!/usr/bin/env node
// =============================================================================
// #6082 (2026-11-30 시안 3 S1) 프로필 메뉴 캡처 + 실측.
//
//   npm run build && OUT_DIR=<스크래치>/cap6082 node scripts/capture-6082.mjs
//   CAPTURE_DIST=<고치기 전 빌드> BEFORE=1 OUT_DIR=… node scripts/capture-6082.mjs   (전 캡처만, 단정 없음)
//
// 진짜 앱 셸을 번들 Chromium(헤드리스)으로 열고 `/v1/**`는 고정 응답, 실시간 소켓은 곧바로 연결되는 흉내다(운영 환경에
// 닿지 않는다). 브라우저 언어는 ko-KR. 사람 이름은 가상 인물이다.
//
// 크기: 1280×800(2x) · 900×700(1x, 폭 900) · 200%(1280×800 창의 200% = 640×400 CSS, 2x). 밝게 · 어둡게.
// 잰다:
//   - 메뉴 폭 240 · 줄 높이 32(머리 카드 빼고) · 머리 사진 32 · 위험한 줄 둘이 마지막이고 그 아래 줄 0
//   - 메뉴를 열고 닫을 때 사이드바 맨 아래 줄(프로필 · 업데이트 알약 · 도움말)의 자리 이동 0px
//   - 잘리는 줄 0: 줄마다 실제 사각형이 창과 판 안에 들고, 말줄임 글자 칸이 넘치지 않는다(펼침 · 접힌 사이드바 · 하위 판)
//   - 글자 대비 4.5:1(줄 글자 · 연한 글자 · 위험 글자 · 키캡, 판 바탕과 가리킴 바탕 위)
//   - 키보드: ↓ 로 모든 줄 · → 하위 판 열고 첫 줄 · ← 닫기 · Esc 뒤 초점 = 프로필 줄
//   - 네 상태: 쉬는 · 가리킴(채움) · 눌림(채움) · 잠김(이 판에는 잠기는 줄이 없다 — 규칙) · 키보드 초점 고리
//   - 상태 쓰기 실패: 메뉴는 닫히고 프로필 줄 위의 한 줄이 창 안에 뜨고, 아래 줄 자리 이동 0px
//   - 설정 › 워크스페이스의 「서버 주소」 줄
// 수리 1회차(r1 코드 H3 · M1 ~ M3, 화면 H1 · H2):
//   - 아래 줄 세 대상(프로필 · 업데이트 알약 · 도움말)을 id로 잰다. 알약은 데스크탑 셸 흉내(`__TAURI_INTERNALS__`)가 새 판을
//     알려 서게 한다. 접힘 200%의 알려진 이동(#6219)은 「모든 대상이 같은 dy 만큼 세로로만」일 때만 알려진 결함으로 센다.
//   - 빠른 실패(PUT이 곧바로 500) · 늦은 실패(1.5초 뒤) × 초점이 프로필 줄 / 입력창: 한 줄이 남고, 입력창의 초점 · Esc는
//     한 줄을 걷지 않고, 프로필 줄에서 Shift+Tab 한 번이 「다시 시도」, ⌘K 를 열고 닫아도 초점이 BODY로 떨어지지 않는다.
//   - 실패 한 줄과 입력창(단추 줄 · 입력 칸) · 업데이트 알약의 겹침 0(펼침 · 접힘 × 세 크기 × 두 테마), 접힘에서 한 줄은
//     입력창 위에 서고 글을 쓰기 시작하면 걷힌다(트리거의 설명은 실패를 계속 말한다).
//
// 단정이 하나라도 빨가면 exit 1.
// =============================================================================
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startGuardedPreview } from "../gates/preview-guard.mjs";
import { advanceToAccount } from "../e2e/advanceOnboarding.mjs";

const PROD_CSP = "default-src 'self'; connect-src 'self' ws://localhost:* ws://127.0.0.1:* https://www.googleapis.com; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";
const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = process.env.OUT_DIR ? resolve(process.env.OUT_DIR) : resolve(WEB_ROOT, "artifacts/cap6082");
const PORT = Number(process.env.CAPTURE_PORT || 6082);
const BEFORE = process.env.BEFORE === "1";

const workspaceId = "00000000-0000-7000-8000-000000000001";
const memberId = "019f94e3-7a10-79cd-9dee-208f47edd9a8";
const channels = [
  { id: "00000000-0000-7000-8000-000000000201", workspaceId, kind: "public", name: "general", muted: false },
  { id: "00000000-0000-7000-8000-000000000202", workspaceId, kind: "public", name: "엔진", muted: false },
];
const auth = {
  accessToken: "capture-only-not-a-credential",
  refreshToken: "capture-only-not-a-credential",
  member: { id: memberId, workspaceId, kind: "human", displayName: "김도현", handle: "dohyeon" },
  realtimeWebSocketUrl: "ws://cap-6082.invalid/connection/websocket",
};
let presence = "auto";
const roster = () => [
  {
    id: memberId, workspaceId, kind: "human", status: "active", role: "owner", displayName: "김도현", handle: "dohyeon",
    presenceStatus: presence, channelCount: 2, channelIds: channels.map((c) => c.id), capabilities: [], createdAtMs: 0, updatedAtMs: 0,
  },
];
const WORKSPACE = {
  id: workspaceId, slug: "saebyeok", name: "새벽팀", updatedAtMs: 1_760_000_000_000,
  roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: false,
};
/** true 면 상태 쓰기(PUT presence)가 500으로 실패한다. */
let failPresence = false;
/** 상태 쓰기 응답이 오기까지(밀리초). 0 이면 같은 클릭에서 바로 거절되는 「빠른 실패」다. */
let presenceDelayMs = 300;

const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const results = [];
function check(tag, name, ok, detail, known = false) {
  results.push({ tag, name, ok: Boolean(ok), detail, known: !ok && known });
  console.log(JSON.stringify({ tag, check: name, ok: Boolean(ok), known: !ok && known, detail }));
}

async function installRoutes(context) {
  await context.route("**/healthz", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await context.route("**/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    if (path === "/v1/auth/login") return json(route, auth);
    if (path === "/v1/auth/refresh") return json(route, { accessToken: auth.accessToken, refreshToken: auth.refreshToken });
    if (path === "/v1/auth/logout") return json(route, {});
    if (path === "/v1/auth/realtime-token") {
      return json(route, { token: "capture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId, memberId });
    }
    if (path.endsWith("/presence") && method === "PUT") {
      if (presenceDelayMs > 0) await new Promise((r) => setTimeout(r, presenceDelayMs));
      if (failPresence) return json(route, { error: "capture failure" }, 500);
      presence = JSON.parse(req.postData() ?? "{}").status ?? presence;
      return json(route, { status: presence });
    }
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path.endsWith("/roster")) return json(route, { members: roster() });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (path.endsWith(`/workspaces/${workspaceId}`)) return json(route, { workspace: WORKSPACE });
    if (path.includes("/messages")) return json(route, { messages: [] });
    return json(route, {});
  });
}

async function installRealtime(page) {
  await page.addInitScript(() => {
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
          if (c.connect) return { id: c.id, connect: { client: "cap-6082", version: "6" } };
          if (c.subscribe) return { id: c.id, subscribe: { recoverable: true, positioned: true, recovered: false, epoch: "cap", offset: 0 } };
          return { id: c.id };
        });
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: replies.map((r) => JSON.stringify(r)).join("\n") })));
      }
      close() { this.readyState = 3; this.onclose?.(new CloseEvent("close", { code: 1000 })); }
    }
    window.WebSocket = CaptureSocket;
  });
}

/** 데스크탑 셸 흉내: 새 판이 있다고 알려 「업데이트」 알약이 서게 한다(받기는 끝나지 않는다). 운영에 닿지 않는다. */
async function installDesktop(page) {
  await page.addInitScript(() => {
    const callbacks = new Map();
    let next = 1;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      transformCallback(callback) { const id = next++; callbacks.set(id, callback); return id; },
      unregisterCallback(id) { callbacks.delete(id); },
      convertFileSrc: (p) => p,
      async invoke(cmd) {
        if (cmd.startsWith("plugin:event|")) return 1;
        if (cmd === "updater_check") return { version: "0.1.48", currentVersion: "0.1.47", notes: null, publishedAt: null };
        if (cmd === "updater_install") return new Promise(() => {});
        if (cmd === "detect_local_harnesses") return { harnesses: [] };
        if (cmd === "detect_hosted_agents") return [];
        if (cmd === "keychain_available") return true;
        if (cmd === "keychain_store_refresh_token") { window.__kc = true; return null; }
        if (cmd === "keychain_refresh_token_handle") return window.__kc ? "shell:00000000000000000000000000000001" : null;
        if (cmd === "deep_link_take_pending") return [];
        if (cmd === "app_version") return "0.1.47";
        if (cmd === "notification_permission") return "denied";
        return null;
      },
    };
  });
}

async function newContext(browser, origin, scheme, vp) {
  const context = await browser.newContext({
    viewport: { width: vp.w, height: vp.h },
    deviceScaleFactor: vp.dpr,
    colorScheme: scheme,
    locale: "ko-KR",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await installRoutes(context);
  const page = await context.newPage();
  await installRealtime(page);
  await installDesktop(page);
  await page.addInitScript((server) => { try { localStorage.setItem("momo.web.server.v1", server); } catch { /* 저장소 없음 */ } }, origin);
  // 데스크탑 흉내의 판(0.1.47) 「업데이트 소식」 창은 이미 본 것으로 둔다(이 레인이 재는 화면을 덮지 않게).
  await page.addInitScript(() => { try { localStorage.setItem("momo.web.release-notes.seen.v1", "0.1.47"); } catch { /* 저장소 없음 */ } });
  return { context, page };
}

async function signIn(page, origin) {
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await advanceToAccount(page);
  await page.getByTestId("login-email").fill("dohyeon@example.test");
  await page.getByTestId("login-password").fill("not-a-secret");
  await page.getByTestId("login-submit").click();
  await page.getByTestId("profile-card").waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForTimeout(600);
}

const shots = [];
async function shot(page, tag, name) {
  await page.waitForTimeout(250);
  const file = `${name}-${tag}.png`;
  await page.screenshot({ path: resolve(OUT_DIR, file) });
  shots.push(file);
  console.log("shot", file);
}

/** 펼침의 맨 아래 줄 세 대상, 접힘의 레일 아래 두 대상(id로 찾는다 — 빠진 대상이 있으면 그 자리는 null). */
const FOOT_IDS = ["profile-card", "update-pill", "shortcut-help-trigger"];
const RAIL_FOOT_IDS = ["update-pill", "profile-card"];

/** 사이드바 맨 아래 줄의 대상(프로필 · 업데이트 알약 · 도움말)의 사각형. 접힘이면 레일의 알약 · 프로필. */
async function footRects(page) {
  return page.evaluate(([footIds, railIds]) => {
    const foot = document.querySelector('[data-testid="sidebar-profile-foot"]');
    const expanded = Boolean(foot && foot.offsetParent !== null);
    return (expanded ? footIds : railIds).map((id) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (!el) return { id, missing: true };
      const r = el.getBoundingClientRect();
      return { id, x: r.x, y: r.y, w: r.width, h: r.height };
    });
  }, [FOOT_IDS, RAIL_FOOT_IDS]);
}

const footComplete = (rects) => rects.length > 0 && rects.every((r) => !r.missing && r.w > 0 && r.h > 0);

function maxShift(a, b) {
  if (!footComplete(a) || !footComplete(b) || a.length !== b.length) return Infinity;
  let worst = 0;
  for (let i = 0; i < a.length; i += 1) {
    const p = a[i];
    const q = b[i];
    if (p.id !== q.id) return Infinity;
    worst = Math.max(worst, Math.abs(p.x - q.x), Math.abs(p.y - q.y), Math.abs(p.w - q.w), Math.abs(p.h - q.h));
  }
  return worst;
}

/** 모든 대상이 같은 dy 만큼 세로로만 움직였는가(레일이 스크롤된 것 — #6219의 모양). x · 폭 · 높이는 0이어야 한다. */
function pureSharedDy(a, b) {
  if (!footComplete(a) || !footComplete(b) || a.length !== b.length) return null;
  const dys = a.map((p, i) => b[i].y - p.y);
  const flat = a.every((p, i) => Math.abs(p.x - b[i].x) < 0.01 && Math.abs(p.w - b[i].w) < 0.01 && Math.abs(p.h - b[i].h) < 0.01);
  const same = dys.every((dy) => Math.abs(dy - dys[0]) < 0.01);
  return flat && same ? Math.round(dys[0] * 100) / 100 : null;
}

/** 두 사각형이 겹치는 넓이(px²). */
function overlapArea(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? Math.round(w * h * 100) / 100 : 0;
}

/** 실패 한 줄과 겹치면 안 되는 것들: 입력창 · 그 안의 단추 · 입력 칸, 업데이트 알약(줄 · 레일), 프로필 줄. */
async function failedLineOverlaps(page) {
  return page.evaluate(() => {
    const line = document.querySelector('[data-testid="presence-failed"]');
    if (!line) return null;
    const lr = line.getBoundingClientRect();
    const box = (r) => ({ x: r.x, y: r.y, w: r.width, h: r.height });
    const targets = [];
    for (const el of document.querySelectorAll('[data-composer-shell], [data-composer-shell] button, [data-composer-shell] textarea, [data-composer-shell] [contenteditable], [data-testid="update-pill"], [data-testid="profile-card"]')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      targets.push({ id: el.getAttribute("data-testid") ?? el.getAttribute("aria-label") ?? el.tagName, ...box(r) });
    }
    const composer = [...document.querySelectorAll("[data-composer-shell]")].map((el) => box(el.getBoundingClientRect())).filter((r) => r.w > 0).sort((p, q) => p.x - q.x)[0] ?? null;
    return { line: box(lr), targets, composer, placement: line.getAttribute("data-placement") };
  });
}

function checkNoOverlap(tag, where, measured) {
  if (!measured) {
    check(tag, `${where}: 실패 한 줄이 섰다`, false, null);
    return;
  }
  const hits = measured.targets.map((t) => ({ id: t.id, area: overlapArea(measured.line, t) })).filter((h) => h.area > 0);
  const ids = new Set(measured.targets.map((t) => t.id));
  check(tag, `${where}: 겹침을 잴 대상(입력창 · 업데이트 알약 · 프로필 줄)이 모두 있다`, measured.composer !== null && ids.has("update-pill") && ids.has("profile-card"), [...ids]);
  check(tag, `${where}: 실패 한 줄과 입력창 · 단추 줄 · 입력 칸 · 업데이트 알약 · 프로필 줄의 겹침 0`, measured.targets.length > 0 && hits.length === 0, { line: measured.line, hits });
}

async function openMenu(page) {
  await page.getByTestId("profile-card").click();
  await page.getByTestId("profile-card-menu").waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForTimeout(300);
}

async function closeMenu(page) {
  for (let i = 0; i < 3; i += 1) {
    if ((await page.locator('[data-testid="profile-card-menu"]').count()) === 0) break;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
  }
}

/** 판(메뉴 · 하위 판)의 줄 실측: 사각형이 창 · 판 안에 드는가, 말줄임 칸이 넘치지 않는가. */
async function measurePanel(page, testId) {
  return page.evaluate((id) => {
    const panel = document.querySelector(`[data-testid="${id}"]`);
    if (!panel) return null;
    const pr = panel.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const rows = [...panel.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')].map((row) => {
      const r = row.getBoundingClientRect();
      const truncated = [...row.querySelectorAll(".truncate")].filter((el) => el.scrollWidth > el.clientWidth + 0.5).map((el) => el.textContent);
      return {
        id: row.getAttribute("data-testid"),
        h: r.height,
        clipped: r.left < pr.left - 0.5 || r.right > pr.right + 0.5 || r.top < pr.top - 0.5 || r.bottom > pr.bottom + 0.5 || r.left < -0.5 || r.right > vw + 0.5 || r.top < -0.5 || r.bottom > vh + 0.5,
        truncated,
        rowOverflow: row.scrollWidth > row.clientWidth + 0.5,
      };
    });
    return {
      x: pr.x, y: pr.y, w: pr.width, h: pr.height, vw, vh,
      scrolls: panel.scrollHeight > panel.clientHeight + 0.5,
      inViewport: pr.left >= -0.5 && pr.top >= -0.5 && pr.right <= vw + 0.5 && pr.bottom <= vh + 0.5,
      rows,
    };
  }, testId);
}

/** 글자 대비: 줄마다 글자색 · 연한 글자 · 키캡과 그 바탕(판 바탕 또는 가리킴 바탕). 색은 캔버스로 sRGB 로 바꾼다. */
async function contrast(page, testId, hoverId) {
  return page.evaluate(([id, hoverRow]) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const rgb = (c) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = "#000"; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
    const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const over = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3]));
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
    const bgOf = (el) => { let n = el; const stack = []; while (n && n !== document.documentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c[3] > 0) stack.push(c); if (c[3] >= 1) break; n = n.parentElement; } let base = [255, 255, 255]; for (const c of stack.reverse()) base = over(c, base); return base; };
    const panel = document.querySelector(`[data-testid="${id}"]`);
    if (!panel) return [];
    const out = [];
    for (const el of panel.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="menuitem"] span, [role="menuitemradio"] span, kbd')) {
      const text = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join("");
      if (!text) continue;
      const fg = rgb(getComputedStyle(el).color);
      const bg = bgOf(el);
      out.push({ text, ratio: Math.round(ratio(over(fg, bg), bg) * 100) / 100, hovered: Boolean(hoverRow && el.closest(`[data-testid="${hoverRow}"]`)) });
    }
    return out;
  }, [testId, hoverId ?? null]);
}

async function run(page, origin, tag) {
  await signIn(page, origin);
  const footBefore = await footRects(page);
  await openMenu(page);
  const footOpen = await footRects(page);
  await shot(page, tag, "menu");
  if (BEFORE) {
    await closeMenu(page);
    return;
  }
  check(tag, "아래 줄 세 대상(프로필 · 업데이트 알약 · 도움말)이 모두 섰다", footComplete(footBefore) && footBefore.length === 3, footBefore);
  const menu = await measurePanel(page, "profile-card-menu");
  check(tag, "메뉴 폭 240", Math.abs(menu.w - 240) < 0.5 || (menu.w < 240 && menu.w >= menu.vw - 16), { w: menu.w, vw: menu.vw });
  const rows = menu.rows.filter((r) => r.id !== "profile-head");
  check(tag, "줄 높이 32(머리 카드 빼고)", rows.every((r) => Math.abs(r.h - 32) < 0.5), rows.map((r) => `${r.id}:${r.h}`));
  const head = await page.getByTestId("profile-head-avatar").boundingBox();
  check(tag, "머리 사진 32", head && Math.abs(head.width - 32) < 0.5 && Math.abs(head.height - 32) < 0.5, head);
  const headRow = menu.rows.find((r) => r.id === "profile-head");
  check(tag, "머리 카드 줄 높이 = 사진 32 · 두 줄 + 위아래 8(54)", headRow && Math.abs(headRow.h - 54) < 1, headRow?.h);
  const order = menu.rows.map((r) => r.id);
  check(tag, "위험한 줄 둘이 마지막이고 그 아래 줄 0", order.slice(-2).join(",") === "profile-leave-workspace,profile-logout", order);
  check(tag, "메뉴가 창 안", menu.inViewport, { x: menu.x, y: menu.y, w: menu.w, h: menu.h, vw: menu.vw, vh: menu.vh, scrolls: menu.scrolls });
  check(tag, "잘리는 줄 0(사각형 · 말줄임)", menu.rows.every((r) => !r.clipped && r.truncated.length === 0 && !r.rowOverflow), menu.rows.filter((r) => r.clipped || r.truncated.length || r.rowOverflow));
  check(tag, "메뉴를 열 때 아래 줄 자리 이동 0px", maxShift(footBefore, footOpen) <= 0.01, { footBefore, footOpen });

  // 대비(쉬는 상태) — 판 바탕 위.
  const restC = await contrast(page, "profile-card-menu");
  check(tag, "글자 대비 4.5:1(쉬는)", restC.length >= 7 && restC.every((c) => c.ratio >= 4.5), restC.filter((c) => c.ratio < 4.5).concat([{ min: Math.min(...restC.map((c) => c.ratio)) }]));

  // 가리킴 · 눌림 채움(줄 하나), 가리킴 바탕 위 대비.
  const target = page.getByTestId("profile-workspace-settings");
  await target.hover();
  await page.waitForTimeout(150);
  const hoverBg = await target.evaluate((el) => getComputedStyle(el).backgroundColor);
  const restBg = await page.getByTestId("profile-add-workspace").evaluate((el) => getComputedStyle(el).backgroundColor);
  check(tag, "가리킴은 채움이 바뀐다", hoverBg !== restBg, { hoverBg, restBg });
  const hovC = await contrast(page, "profile-card-menu", "profile-workspace-settings");
  const hovRow = hovC.filter((c) => c.hovered);
  check(tag, "글자 대비 4.5:1(가리킴)", hovRow.length > 0 && hovRow.every((c) => c.ratio >= 4.5), hovRow);
  const box = await target.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(80);
  const pressBg = await target.evaluate((el) => getComputedStyle(el).backgroundColor);
  const pressBox = await target.boundingBox();
  await shot(page, tag, "menu-pressed");
  check(tag, "눌림은 채움이고(쉬는 · 가리킨 채움과 다르다) 자리 · 크기가 그대로", pressBg !== restBg && pressBg !== hoverBg && Math.abs(pressBox.width - box.width) < 0.01 && Math.abs(pressBox.y - box.y) < 0.01, { pressBg, hoverBg, restBg, box, pressBox });
  // 누른 채 밖으로 빼고 떼서 고르지 않는다.
  await page.mouse.move(2, 2);
  await page.mouse.up();
  check(tag, "잠기는 줄 0(이 판의 규칙)", (await page.locator('[data-testid="profile-card-menu"] [data-disabled]').count()) === 0, null);

  // 하위 판(「상태 ›」).
  if ((await page.locator('[data-testid="profile-card-menu"]').count()) === 0) await openMenu(page);
  await page.getByTestId("profile-status").click();
  await page.getByTestId("profile-status-menu").waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(300);
  await shot(page, tag, "menu-status-sub");
  const sub = await measurePanel(page, "profile-status-menu");
  check(tag, "하위 판이 창 안이고 잘리는 줄 0", sub.inViewport && sub.rows.every((r) => !r.clipped && !r.rowOverflow), sub);
  check(tag, "하위 판 줄 높이 32", sub.rows.every((r) => Math.abs(r.h - 32) < 0.5), sub.rows.map((r) => `${r.id}:${r.h}`));
  const subC = await contrast(page, "profile-status-menu");
  check(tag, "하위 판 글자 대비 4.5:1", subC.length >= 3 && subC.every((c) => c.ratio >= 4.5), subC.filter((c) => c.ratio < 4.5));
  await closeMenu(page);
  await page.waitForTimeout(300);
  const footClosed = await footRects(page);
  check(tag, "메뉴를 닫은 뒤 아래 줄 자리 이동 0px", maxShift(footBefore, footClosed) <= 0.01, { footClosed });
  check(tag, "Esc 뒤 초점 = 프로필 줄", await page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "profile-card"), null);

  // 키보드 길.
  await page.getByTestId("profile-card").focus();
  await page.keyboard.press("Enter");
  await page.getByTestId("profile-card-menu").waitFor({ state: "visible" });
  await page.waitForTimeout(250);
  const seen = [];
  const first = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
  if (first && first !== "profile-card-menu") seen.push(first);
  for (let i = 0; i < 10; i += 1) {
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(60);
    const id = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    if (seen.includes(id)) break;
    seen.push(id);
  }
  check(tag, "↓ 로 모든 줄에 닿는다", ["profile-head", "profile-status", "profile-set-status", "nav-settings", "profile-workspace-settings", "profile-add-workspace", "profile-leave-workspace", "profile-logout"].every((id) => seen.includes(id)), seen);
  const ring = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return { style: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor }; });
  check(tag, "키보드 초점 고리가 보인다", ring.style !== "none" && parseFloat(ring.width) >= 2, ring);
  await shot(page, tag, "menu-focus");
  // 「상태」로 올라가 → · ←.
  for (let i = 0; i < 12; i += 1) {
    if ((await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))) === "profile-status") break;
    await page.keyboard.press("ArrowUp");
    await page.waitForTimeout(80);
  }
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(250);
  const subFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(250);
  const back = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
  const subGone = (await page.locator('[data-testid="profile-status-menu"]').count()) === 0;
  check(tag, "→ 가 하위 판을 열고 첫 줄 · ← 가 닫고 「상태」로", subFocus === "presence-option-auto" && back === "profile-status" && subGone, { subFocus, back, subGone });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check(tag, "키보드 Esc 뒤 초점 = 프로필 줄", await page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "profile-card"), null);

  // 상태를 바꾼다(성공): 트리거 사진의 점과 머리 카드의 점이 같은 값.
  await openMenu(page);
  await page.getByTestId("profile-status").click();
  await page.getByTestId("presence-option-away").click();
  await page.waitForTimeout(150);
  check(tag, "고르면 메뉴가 곧바로 닫힌다(응답 전)", (await page.locator('[data-testid="profile-card-menu"]').count()) === 0, null);
  await page.waitForTimeout(700);
  await openMenu(page);
  const dots = await page.evaluate(() => [...document.querySelectorAll('[data-testid="presence-control"]')].map((n) => n.getAttribute("data-effective")));
  const word = await page.getByTestId("profile-status-word").textContent();
  check(tag, "상태를 바꾼 뒤 트리거 · 머리 카드의 점 · 「상태」 낱말이 같은 상태", dots.length === 2 && dots.every((d) => d === "away") && word === "자리 비움", { dots, word });
  await closeMenu(page);

  // 실패: 메뉴는 닫히고 프로필 줄 위에 한 줄. 아래 줄은 움직이지 않는다.
  failPresence = true;
  const footBeforeFail = await footRects(page);
  await openMenu(page);
  await page.getByTestId("profile-status").click();
  await page.getByTestId("presence-option-auto").click();
  await page.getByTestId("presence-failed-line").waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(300);
  await shot(page, tag, "failed-line");
  const line = await page.getByTestId("presence-failed").boundingBox();
  const vpSize = page.viewportSize();
  check(tag, "실패 한 줄이 창 안", line && line.x >= 0 && line.y >= 0 && line.x + line.width <= vpSize.width + 0.5 && line.y + line.height <= vpSize.height + 0.5, line);
  const footFail = await footRects(page);
  check(tag, "실패 한 줄이 떠도 아래 줄 자리 이동 0px", maxShift(footBeforeFail, footFail) <= 0.01, { footBeforeFail, footFail });
  checkNoOverlap(tag, "펼침", await failedLineOverlaps(page));
  const lineC = await contrast(page, "presence-failed");
  const lineText = await page.getByTestId("presence-failed").evaluate((el) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const rgb = (c) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2]]; };
    const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const bg = rgb(getComputedStyle(el).backgroundColor);
    const ratioOf = (node) => {
      if (!node) return null;
      const fg = rgb(getComputedStyle(node).color);
      const [x, y] = [lum(fg), lum(bg)].sort((m, n) => n - m);
      return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100;
    };
    // 글자를 실제로 품은 노드(아이콘 싸개가 아니라): 문장 칸과 「다시 시도」 단추.
    const holds = (node, text) => node && (node.textContent ?? "").trim() === text;
    const message = [...el.querySelectorAll('[role="alert"] span')].find((n) => holds(n, "상태를 바꾸지 못했어요")) ?? null;
    const retry = el.querySelector("button");
    return { message: ratioOf(message), retry: holds(retry, "다시 시도") ? ratioOf(retry) : null };
  });
  check(tag, "실패 한 줄 글자 대비 4.5:1(문장 · 「다시 시도」)", lineText.message !== null && lineText.retry !== null && lineText.message >= 4.5 && lineText.retry >= 4.5, { lineText, lineC });
  const dotsAfterFail = await page.evaluate(() => [...document.querySelectorAll('[data-testid="presence-control"]')].map((n) => n.getAttribute("data-effective")));
  check(tag, "못 바꾸면 점이 서버가 받은 값(자리 비움)으로 돌아간다", dotsAfterFail.length === 1 && dotsAfterFail.every((d) => d === "away"), dotsAfterFail);
  const activeId = () => page.evaluate(() => document.activeElement?.closest("[data-testid]")?.getAttribute("data-testid") ?? document.activeElement?.tagName);
  const onRetry = () => page.evaluate(() => document.activeElement?.tagName === "BUTTON" && document.activeElement.closest('[data-testid="presence-failed-line"]') !== null);
  check(tag, "실패가 오면 초점이 「다시 시도」(고른 뒤 초점이 프로필 줄에 있었다)", await onRetry(), await activeId());
  check(tag, "실패 한 줄은 대화 상자가 아니다(다른 대화 상자 판정을 막지 않는다)", (await page.locator('[role="dialog"][data-state="open"]').count()) === 0, null);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check(tag, "Esc 로 걷으면 초점 = 프로필 줄", (await page.locator('[data-testid="presence-failed-line"]').count()) === 0 && (await activeId()) === "profile-card", await activeId());

  // 한 줄이 서 있는 동안에도 ? 단축키 도움말이 열린다.
  await openMenu(page);
  await page.getByTestId("profile-status").click();
  await page.getByTestId("presence-option-auto").click();
  await page.getByTestId("presence-failed-line").waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(250);
  await page.keyboard.press("Shift+Slash");
  const helpOpened = await page.getByTestId("shortcut-help-dialog").waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false);
  check(tag, "실패 한 줄이 서 있어도 ? 단축키 도움말이 열린다", helpOpened, null);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  // 「다시 시도」(키보드 Enter)가 성공하면 한 줄이 걷히고 초점은 프로필 줄.
  await openMenu(page);
  await page.getByTestId("profile-status").click();
  await page.getByTestId("presence-option-auto").click();
  await page.getByTestId("presence-failed-line").waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(250);
  failPresence = false;
  const retryFocused = await onRetry();
  await page.keyboard.press("Enter");
  await page.getByTestId("presence-failed-line").waitFor({ state: "detached", timeout: 5_000 });
  await page.waitForTimeout(300);
  check(tag, "「다시 시도」가 성공하면 한 줄이 걷히고 초점 = 프로필 줄", retryFocused && (await activeId()) === "profile-card", { retryFocused, active: await activeId() });
  const dotsRetried = await page.evaluate(() => [...document.querySelectorAll('[data-testid="presence-control"]')].map((n) => n.getAttribute("data-effective")));
  check(tag, "다시 시도가 받은 값(온라인)으로 점이 바뀐다", dotsRetried.length === 1 && dotsRetried.every((d) => d === "online"), dotsRetried);
  await failureFocusFlows(page, tag);
}

/** 수리 1회차: 빠른 실패 · 늦은 실패 × 초점이 프로필 줄 / 입력창. 한 줄의 수명 · 초점 · 키보드 길. */
async function failureFocusFlows(page, tag) {
  const activeId = () => page.evaluate(() => document.activeElement?.closest("[data-testid]")?.getAttribute("data-testid") ?? document.activeElement?.tagName);
  const onRetry = () => page.evaluate(() => document.activeElement?.tagName === "BUTTON" && document.activeElement.closest('[data-testid="presence-failed-line"]') !== null);
  const lineCount = () => page.locator('[data-testid="presence-failed-line"]').count();
  const choose = async (status) => {
    await openMenu(page);
    await page.getByTestId("profile-status").click();
    await page.getByTestId(`presence-option-${status}`).click();
  };

  // ① 빠른 실패(같은 클릭에서 바로 500) · 초점은 프로필 줄 → 한 줄이 남고 초점은 「다시 시도」.
  failPresence = true;
  presenceDelayMs = 0;
  await choose("away");
  await page.getByTestId("presence-failed-line").waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(600);
  check(tag, "빠른 실패: 메뉴의 닫힘 초점이 지나도 한 줄이 남고 초점이 「다시 시도」", (await lineCount()) === 1 && (await onRetry()), await activeId());
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check(tag, "빠른 실패: 그 줄의 Esc 로 걷히고 초점 = 프로필 줄", (await lineCount()) === 0 && (await activeId()) === "profile-card", await activeId());

  // ② 늦은 실패 · 초점은 입력창 → 훔치지 않고, 입력창의 Esc · 초점 이동으로 걷히지 않는다.
  presenceDelayMs = 1_500;
  await choose("away");
  await page.getByTestId("composer-input").click();
  await page.getByTestId("presence-failed-line").waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(250);
  check(tag, "늦은 실패: 초점이 입력창에 그대로(훔치지 않는다)", (await activeId()) === "composer-input", await activeId());
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check(tag, "늦은 실패: 입력창의 Esc 는 한 줄을 걷지 않는다", (await lineCount()) === 1, null);
  await page.keyboard.press("Tab");
  await page.waitForTimeout(150);
  check(tag, "늦은 실패: 초점이 밖으로 옮겨 가도 한 줄은 남는다", (await lineCount()) === 1, await activeId());
  // 키보드 길: 프로필 줄에서 Shift+Tab 한 번이 「다시 시도」.
  await page.getByTestId("profile-card").focus();
  await page.keyboard.press("Shift+Tab");
  await page.waitForTimeout(150);
  check(tag, "키보드: 프로필 줄에서 Shift+Tab 한 번이 「다시 시도」", await onRetry(), await activeId());
  await shot(page, tag, "failed-line-keyboard");
  // ⌘K 를 열고 닫아도 초점이 BODY 로 떨어지지 않는다.
  await page.keyboard.press("Meta+k");
  const switcher = await page.getByTestId("quick-switcher").waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  const afterSwitcher = await activeId();
  check(tag, "⌘K 를 열고 닫은 뒤 초점이 BODY 가 아니고 한 줄이 남는다", switcher && afterSwitcher !== "BODY" && (await lineCount()) === 1, { switcher, afterSwitcher });
  // 키보드로 다시 시도(성공).
  failPresence = false;
  presenceDelayMs = 300;
  if (!(await onRetry())) {
    await page.getByTestId("profile-card").focus();
    await page.keyboard.press("Shift+Tab");
  }
  await page.keyboard.press("Enter");
  await page.getByTestId("presence-failed-line").waitFor({ state: "detached", timeout: 5_000 });
  await page.waitForTimeout(250);
  check(tag, "키보드로 「다시 시도」 성공 → 한 줄이 걷히고 초점 = 프로필 줄", (await activeId()) === "profile-card", await activeId());
}

/** 접힌 사이드바(⌘B): 레일의 아바타에서 연 메뉴 · 하위 판이 창 안이고 잘리는 줄 0. */
async function collapsedRun(page, origin, tag, vp) {
  await signIn(page, origin);
  await page.getByTestId("sidebar-toggle").click();
  await page.waitForTimeout(800);
  const railCard = await page.getByTestId("profile-card").boundingBox();
  if (!BEFORE) check(tag, "접힘: 프로필이 레일의 아바타(44)로 섰다", railCard && Math.abs(railCard.width - 44) < 0.5, railCard);
  const footBefore = await footRects(page);
  await openMenu(page);
  await shot(page, tag, "collapsed-menu");
  const footOpen = await footRects(page);
  // 200%(640×400)에서는 고치기 전 빌드도 레일 아바타가 21px 올라간다(#6082 이전부터 있던 결함, 후속). 그 크기에서만 알려진
  // 결함으로 적고 실행을 붉히지 않는다 — 다른 크기에서 움직이면 그대로 붉다.
  if (!BEFORE) check(tag, "접힘: 레일 아래 두 대상(업데이트 알약 · 프로필)이 모두 섰다", footComplete(footBefore) && footBefore.length === 2, footBefore);
  // 200%에서는 레일 아바타가 화면 밖이라 메뉴를 열면 레일이 스크롤된다(#6082 이전부터, 후속 #6219). 알려진 결함으로는 「모든 대상이
  // 같은 dy 만큼 세로로만」일 때만 센다 — x · 폭 · 높이가 바뀌거나 대상마다 다르게 움직이면 그대로 붉다.
  const sharedDy = pureSharedDy(footBefore, footOpen);
  check(tag, "접힘: 메뉴를 열 때 레일 아래 대상 자리 이동 0px", maxShift(footBefore, footOpen) <= 0.01, { footBefore, footOpen, sharedDy }, vp.name === "zoom200" && sharedDy !== null);
  if (BEFORE) return;
  const menu = await measurePanel(page, "profile-card-menu");
  check(tag, "접힘: 메뉴가 창 안 · 잘리는 줄 0", menu.inViewport && menu.rows.every((r) => !r.clipped && r.truncated.length === 0 && !r.rowOverflow), menu);
  await page.getByTestId("profile-status").click();
  await page.getByTestId("profile-status-menu").waitFor({ state: "visible" });
  await page.waitForTimeout(300);
  const sub = await measurePanel(page, "profile-status-menu");
  check(tag, "접힘: 하위 판이 창 안 · 잘리는 줄 0", sub.inViewport && sub.rows.every((r) => !r.clipped && !r.rowOverflow), sub);
  await shot(page, tag, "collapsed-sub");
  await closeMenu(page);
  await page.waitForTimeout(250);

  // 수리 1회차(화면 H2): 접힘의 실패 한 줄은 입력창 위(타임라인 아래 가장자리)에 서고, 입력창 · 단추 줄 · 레일 알약을 덮지 않는다.
  failPresence = true;
  presenceDelayMs = 300;
  await openMenu(page);
  await page.getByTestId("profile-status").click();
  await page.getByTestId("presence-option-away").click();
  await page.getByTestId("presence-failed-line").waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(300);
  await shot(page, tag, "collapsed-failed-line");
  const onRetryC = () => page.evaluate(() => document.activeElement?.tagName === "BUTTON" && document.activeElement.closest('[data-testid="presence-failed-line"]') !== null);
  check(tag, "접힘: 실패가 오면 초점이 「다시 시도」(고른 뒤 초점이 레일 아바타에 있었다)", await onRetryC(), null);
  await page.getByTestId("profile-card").focus();
  await page.keyboard.press("Shift+Tab");
  await page.waitForTimeout(150);
  check(tag, "접힘: 레일 아바타에서 Shift+Tab 한 번이 「다시 시도」", await onRetryC(), null);
  const measured = await failedLineOverlaps(page);
  checkNoOverlap(tag, "접힘", measured);
  check(tag, "접힘: 한 줄은 입력창 위에 선다(입력창 위 끝보다 위, 레일 오른쪽)", measured && measured.composer && measured.line.y + measured.line.h <= measured.composer.y + 0.5 && measured.line.x >= railCard.x + railCard.width, measured && { line: measured.line, composer: measured.composer, rail: railCard });
  const lineBox = measured?.line;
  check(tag, "접힘: 한 줄이 창 안", lineBox && lineBox.x >= 0 && lineBox.y >= 0 && lineBox.x + lineBox.w <= vp.w + 0.5 && lineBox.y + lineBox.h <= vp.h + 0.5, lineBox);
  // 사람처럼 입력창을 눌러 들어가 쓴다. 접힘에서 한 줄이 기대는 입력창의 누름은 바깥 누름으로 세지 않아, 누른 뒤에도 한 줄이 서 있고
  // 글을 쓰기 시작하면 한 줄만 걷힌다.
  await page.getByTestId("composer-input").click();
  await page.waitForTimeout(150);
  check(tag, "접힘: 입력창을 눌러도 한 줄은 서 있다(입력창은 바깥 누름이 아니다)", (await page.locator('[data-testid="presence-failed-line"]').count()) === 1, null);
  await page.keyboard.type("안녕");
  await page.waitForTimeout(200);
  const describedBy = await page.getByTestId("profile-card").evaluate((el) => {
    const id = el.getAttribute("aria-describedby");
    return id ? document.getElementById(id)?.textContent ?? null : null;
  });
  check(tag, "접힘: 입력창에 글을 쓰면 한 줄이 걷히고 레일 아바타의 설명은 실패를 말한다", (await page.locator('[data-testid="presence-failed-line"]').count()) === 0 && describedBy === "상태를 바꾸지 못했어요", { describedBy });

  // 입력창이 없는 화면(인박스): 한 줄은 레일 아바타 오른쪽에 아래 끝을 맞추고(아바타가 창 밖으로 나간 200%에서는 창 아래 8에서
  // 멈춘다 — #6219), 창 안 · 레일 알약 · 아바타와 겹침 0.
  await page.getByTestId("rail-inbox").click();
  await page.waitForTimeout(600);
  await openMenu(page);
  await page.getByTestId("profile-status").click();
  await page.getByTestId("presence-option-away").click();
  await page.getByTestId("presence-failed-line").waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(300);
  await shot(page, tag, "collapsed-failed-line-no-composer");
  const bare = await failedLineOverlaps(page);
  const avatar = await page.getByTestId("profile-card").boundingBox();
  const bareHits = bare ? bare.targets.map((t) => ({ id: t.id, area: overlapArea(bare.line, t) })).filter((h) => h.area > 0) : null;
  check(tag, "접힘 · 입력창 없는 화면: 한 줄은 레일 아바타 오른쪽, 아래 끝이 아바타 아래 끝 · 창 안 · 알약 · 아바타와 겹침 0",
    bare !== null && bare.composer === null && bare.line.x >= avatar.x + avatar.width && Math.abs(bare.line.y + bare.line.h - Math.min(avatar.y + avatar.height, vp.h - 8)) <= 0.5
      && bare.line.y >= 0 && bare.line.x + bare.line.w <= vp.w + 0.5 && bareHits.length === 0,
    { line: bare?.line, avatar, composer: bare?.composer, bareHits });
}

async function workspaceSettingsRun(page, origin, tag) {
  await signIn(page, origin);
  await openMenu(page);
  await page.getByTestId("profile-workspace-settings").click();
  const row = page.getByTestId("workspace-server-address-row");
  if (BEFORE) {
    await page.getByTestId("workspace-card").waitFor({ timeout: 15_000 });
    await page.getByTestId("workspace-card").scrollIntoViewIfNeeded();
    await shot(page, tag, "workspace-settings");
    return;
  }
  await row.waitFor({ timeout: 15_000 });
  await row.scrollIntoViewIfNeeded();
  await shot(page, tag, "workspace-settings");
  const value = await page.getByTestId("workspace-server-address").textContent();
  check(tag, "설정 › 워크스페이스에 서버 주소 줄", value === origin, { value, origin });
  const r = await row.boundingBox();
  const vw = page.viewportSize().width;
  check(tag, "서버 주소 줄이 가로로 넘치지 않는다", r && r.x + r.width <= vw + 0.5, r);
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const distArgs = process.env.CAPTURE_DIST ? ["--outDir", resolve(process.env.CAPTURE_DIST)] : [];
  const preview = await startGuardedPreview({ webRoot: WEB_ROOT, port: PORT, portEnvVar: "CAPTURE_PORT", extraArgs: distArgs, env: { ...process.env, MOMO_CSP_GATE_HEADER: PROD_CSP } });
  // 미리보기를 얻은 뒤부터는 무엇이 실패해도 포트를 돌려준다(브라우저 시작 실패 포함, r1 M3). 브라우저와 서버는 따로 닫는다.
  let browser = null;
  try {
    browser = await chromium.launch();
    await runAll(browser, preview);
  } finally {
    await browser?.close().catch(() => {});
    await preview.stop?.();
  }
  const bad = results.filter((r) => !r.ok && !r.known);
  const known = results.filter((r) => r.known);
  if (known.length > 0) console.log(`KNOWN ${known.length} (고치기 전부터 있던 결함): ${[...new Set(known.map((r) => r.name))].join(" · ")}`);
  writeFileSync(resolve(OUT_DIR, "results.json"), JSON.stringify({ shots, results }, null, 1));
  console.log(bad.length === 0 ? `PASS ${results.length} checks, ${shots.length} shots` : `FAIL ${bad.length}/${results.length}`);
  process.exit(bad.length === 0 ? 0 : 1);
}

async function runAll(browser, preview) {
  const allSizes = [
    { w: 1280, h: 800, dpr: 2, name: "1280" },
    { w: 900, h: 700, dpr: 1, name: "900" },
    { w: 640, h: 400, dpr: 2, name: "zoom200" },
  ];
  const SIZES = (process.env.SIZES || "").split(",").map((v) => v.trim()).filter(Boolean);
  const sizes = SIZES.length === 0 ? allSizes : allSizes.filter((v) => SIZES.includes(v.name));
  const SCHEMES = (process.env.SCHEMES || "light,dark").split(",").map((v) => v.trim()).filter(Boolean);
  const scenes = [["menu", run], ["collapsed", collapsedRun], ["settings", workspaceSettingsRun]];
  for (const vp of sizes) {
    for (const scheme of SCHEMES) {
      const tag = `${vp.name}-${scheme}`;
      for (const [name, scene] of scenes) {
        if (name === "settings" && vp.name === "zoom200") continue;
        presence = "auto";
        failPresence = false;
        presenceDelayMs = 300;
        const { context, page } = await newContext(browser, preview.origin, scheme, vp);
        try {
          await scene(page, preview.origin, tag, vp);
        } catch (error) {
          await page.screenshot({ path: resolve(OUT_DIR, `FAIL-${name}-${tag}.png`) }).catch(() => {});
          check(tag, `${name} 장면이 끝까지 간다`, false, String(error).slice(0, 400));
        } finally {
          await context.close();
        }
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
