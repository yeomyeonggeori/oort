// [진단] 끝에 지운다: 리눅스 WebKit 의 「WebKit encountered an internal error」가 언제 나는지 센다.
import { mkdtempSync, rmSync } from "node:fs";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { webkit } from "playwright";
import { createServer } from "vite";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MODE = process.env.HELD_MODE || "blank";
const WORKERS = Number(process.env.HELD_WORKERS || 3);
const UNTIL = Date.now() + Number(process.env.HELD_MS || 420_000);
const CODE = "Ab3-_xYz0123456789abcdefghij01";
const WS = "00000000-0000-7000-8000-000000000001";
const CHANNEL = "00000000-0000-7000-8000-000000000201";
const ME = { id: "019f94e3-7a10-79cd-9dee-208f47edd9a8", workspaceId: WS, kind: "human", displayName: "김도현", handle: "dohyeon" };
const SESSION = { accessToken: "fixture", refreshToken: "fixture", member: ME, realtimeWebSocketUrl: "ws://fixture.invalid/connection/websocket" };
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const sh = (cmd) => { try { return execSync(cmd, { encoding: "utf8" }).trim(); } catch (error) { return String(error.message).slice(0, 200); } };
const at = () => new Date().toISOString().slice(11, 23);

const cacheDir = mkdtempSync(join(tmpdir(), "oort-diag-held-"));
const vite = await createServer({ root: WEB_ROOT, cacheDir, logLevel: "silent", server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
await vite.listen();
const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;

async function openApp(browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "ko-KR", reducedMotion: "reduce", serviceWorkers: "block" });
  await context.route("**/v1/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/v1/auth/login") return json(route, SESSION);
    if (pathname === "/v1/auth/refresh") return json(route, { accessToken: "fixture", refreshToken: "fixture" });
    if (pathname === "/v1/auth/realtime-token") return json(route, { token: "fixture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId: WS, memberId: ME.id });
    if (pathname.endsWith("/channels")) return json(route, { channels: [{ id: CHANNEL, workspaceId: WS, kind: "public", name: "general", muted: false }] });
    if (pathname.endsWith("/roster")) return json(route, { members: [{ ...ME, status: "active", role: "owner", channelCount: 1, channelIds: [CHANNEL], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }] });
    if (pathname.endsWith("/read-state")) return json(route, { read_states: [] });
    if (pathname.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (pathname.endsWith("/work-hosts")) return json(route, { workHosts: [] });
    if (pathname.endsWith(`/workspaces/${WS}`)) return json(route, { workspace: { id: WS, slug: "saebyeok", name: "새벽팀", updatedAtMs: 1_760_000_000_000, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: false } });
    if (pathname.includes("/messages")) return json(route, { messages: [] });
    return json(route, {});
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.getByTestId("connect-entry-submit").click();
  await page.getByTestId("login-email").fill("dohyeon@example.test");
  await page.getByTestId("login-password").fill("fixture-only");
  await page.getByTestId("login-submit").click();
  await page.getByTestId("workspace-current").waitFor({ state: "attached", timeout: 150_000 });
  return { context, page };
}

const stats = { gotos: 0, internal: 0, other: 0 };
const pids = () => sh("ps -eo pid,etimes,comm | grep -i 'WPE\\|MiniBrowser' | awk '{print $1\":\"$3\":\"$2\"s\"}' | tr '\\n' ' '");
async function worker(id) {
  while (Date.now() < UNTIL) {
    const browser = await webkit.launch({ headless: true });
    try {
      for (let context = 0; context < 6 && Date.now() < UNTIL; context += 1) {
        const app = await openApp(browser);
        app.page.on("crash", () => console.log(`${at()} [held] ${id} page crash`));
        for (let round = 0; round < 6 && Date.now() < UNTIL; round += 1) {
          const started = Date.now();
          const before = pids();
          try {
            if (MODE === "blank") await app.page.goto("about:blank");
            stats.gotos += 1;
            await app.page.goto(`${origin}/${MODE === "blank" ? "" : `?r=${round}`}#join?code=${CODE}`, { waitUntil: "domcontentloaded" });
          } catch (error) {
            const text = String(error.message).split("\n")[0];
            if (/internal error/.test(text)) stats.internal += 1; else stats.other += 1;
            console.log(`${at()} [held] ${id} 묶음 ${context} · ${round}번째 · ${Date.now() - started}ms · ${text}`);
            console.log(`[held]   앞 ${before}`);
            console.log(`[held]   뒤 ${pids()}`);
            console.log("[held]   dmesg " + sh("sudo -n dmesg | tail -4").replaceAll("\n", " | "));
            // 다시 가면 되는가
            const again = await app.page.goto(`${origin}/#join?code=${CODE}`, { waitUntil: "domcontentloaded" }).then(() => "된다", (retry) => String(retry.message).split("\n")[0]);
            console.log("[held]   한 번 더: " + again);
            if (again !== "된다") break;
          }
          await app.page.getByTestId("workspace-current").waitFor({ state: "attached" });
        }
        await app.context.close();
      }
    } catch (error) {
      stats.other += 1;
      console.log(`${at()} [held] ${id} 묶음이 끊김: ${String(error.message).split("\n")[0]}`);
    } finally {
      await browser.close().catch(() => {});
    }
  }
}
await Promise.all(Array.from({ length: WORKERS }, (_, id) => worker(id)));
console.log(`[held] 끝 ${MODE} · 이동 ${stats.gotos} · 내부 오류 ${stats.internal} · 다른 오류 ${stats.other}`);
console.log("[held] dmesg segfault: " + (sh("sudo -n dmesg | grep -i segfault | cut -c1-160 | sort | uniq -c | tail -12") || "없음"));
await vite.close();
rmSync(cacheDir, { recursive: true, force: true });
