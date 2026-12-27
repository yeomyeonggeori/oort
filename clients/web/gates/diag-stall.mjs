// [진단] 그리기(rAF)가 멎은 쪽을 찾아 그때의 상태와, 무엇을 하면 다시 도는지 적는다.
import { exec } from "node:child_process";

const run = (command) => new Promise((done) => exec(command, { encoding: "utf8", timeout: 20_000, maxBuffer: 4_000_000 }, (error, stdout, stderr) => done(`${stdout}${error ? ` [${error.code ?? error.message}] ${stderr.slice(0, 200)}` : ""}`)));
/** 막힌 때 웹 프로세스의 스레드: 1초 동안 쓴 CPU(틱)와 무엇을 기다리는지. */
async function threads() {
  if (process.platform !== "linux") return "";
  const probe = `
    pids=$(pgrep -f 'WPEWebProcess|WebKitWebProcess' | head -6)
    for p in $pids; do for t in /proc/$p/task/*; do echo "$t $(awk '{print $14+$15}' $t/stat 2>/dev/null)"; done; done > /tmp/n3a 2>/dev/null
    sleep 1
    for p in $pids; do
      echo "PID $p $(awk '/VmRSS|Threads/{printf "%s %s ", $1, $2}' /proc/$p/status 2>/dev/null) $(ps -o etimes=,pcpu= -p $p)"
      for t in /proc/$p/task/*; do
        now=$(awk '{print $14+$15}' $t/stat 2>/dev/null); was=$(grep "^$t " /tmp/n3a | awk '{print $2}')
        echo "   $(cat $t/comm 2>/dev/null) $(awk '{print $3}' $t/stat 2>/dev/null) +$((now - was)) $(sudo -n cat $t/wchan 2>/dev/null)"
      done | sort | uniq -c | sort -rn | head -24
    done
    command -v gdb eu-stack perf || echo "gdb 없음"`;
  return run(`bash -c '${probe.replaceAll("'", "'\\''")}'`);
}
export async function watchStall(page, label) {
  await page.addInitScript(() => {
    const S = (window.__stall = { last: performance.now(), beat: performance.now(), lag: 0, gaps: [] });
    const frame = () => {
      const now = performance.now();
      if (now - S.last > 400) S.gaps.push([Math.round(S.last), Math.round(now - S.last), document.visibilityState, Math.round(S.lag)]);
      S.last = now;
      S.lag = 0;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    setInterval(() => {
      const now = performance.now();
      S.lag = Math.max(S.lag, now - S.beat);
      S.beat = now;
    }, 50);
  });
  // 죽기 직전에 무엇이 움직이고 있었는가: 도는 애니메이션이 바뀔 때마다 적어 두고, 꺼지면 마지막 것들을 낸다.
  const trail = [];
  await page.addInitScript(() => {
    let was = "";
    const name = (el) => (el === null ? "?" : `${el.tagName?.toLowerCase()}${el.id ? "#" + el.id : ""}${el.dataset?.testid ? "[" + el.dataset.testid + "]" : ""}.${String(el.className?.baseVal ?? el.className ?? "").split(/\s+/).slice(0, 7).join(".")}`.slice(0, 170));
    const tick = () => {
      const now = document.getAnimations().map((each) => `${each.animationName ?? "→" + each.transitionProperty}|${each.playState}|${each.effect?.pseudoElement ?? ""}|${name(each.effect?.target ?? null)}`);
      const count = {};
      for (const each of now) count[each] = (count[each] ?? 0) + 1;
      const text = JSON.stringify(count);
      if (text !== was) console.debug(`[anim] ${Math.round(performance.now())} ${text}`);
      was = text;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  page.on("console", (line) => {
    if (!line.text().startsWith("[anim]")) return;
    trail.push(line.text().slice(0, 1500));
    if (trail.length > 9) trail.shift();
  });
  page.on("crash", () => console.log(`[n3 crash] ${label}\n[n3 crash] ${trail.join("\n[n3 crash] ")}`));
  const look = () =>
    Promise.race([
      page
        .evaluate(() => ({ now: Math.round(performance.now()), since: Math.round(performance.now() - window.__stall.last), lag: Math.round(window.__stall.lag), seen: document.visibilityState, focus: document.hasFocus(), hash: location.hash, nodes: document.querySelectorAll("*").length, gaps: window.__stall.gaps }))
        .catch((error) => ({ error: String(error?.message ?? error).slice(0, 120) })),
      new Promise((done) => setTimeout(() => done({ blocked: true }), 1500)),
    ]);
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  let busy = false;
  let told = 0;
  let latest = null;
  const pokes = [
    ["기다림", () => pause(1500)],
    ["마우스", () => page.mouse.move(5, 5).then(() => page.mouse.move(9, 9))],
    ["모양 바꿈", () => page.evaluate(() => { document.documentElement.classList.toggle("n3-poke"); return document.body.offsetHeight; })],
    ["앞으로", () => page.bringToFront()],
    ["사진", () => page.screenshot({ timeout: 4000 })],
    ["창 크기", async () => { const size = page.viewportSize(); await page.setViewportSize({ ...size, height: size.height + 1 }); await page.setViewportSize(size); }],
  ];
  const timer = setInterval(async () => {
    if (busy || page.isClosed()) return;
    busy = true;
    try {
      const seen = await look();
      if (seen.gaps) latest = seen;
      if ((seen.blocked || seen.since > 3000) && told < 4) {
        told += 1;
        console.log(`[n3 stall] ${label} ${JSON.stringify(seen)}`);
        if (seen.blocked) console.log(`[n3 threads] ${(await threads()).split("\n").join("\n[n3 threads] ")}`);
        for (const [name, poke] of seen.blocked ? [] : pokes) {
          if (page.isClosed()) break;
          const failed = await Promise.race([Promise.resolve(poke()).then(() => null, (error) => String(error?.message ?? error).slice(0, 100)), pause(5000).then(() => "5초 넘음")]);
          await pause(700);
          const after = await look();
          console.log(`[n3 stall]    ${name}${failed ? `(${failed})` : ""} → 마지막 프레임 뒤 ${after.since ?? "?"}ms`);
          if (after.since !== undefined && after.since < 700) break;
          if (after.error !== undefined && /crash|closed/i.test(after.error)) break;
        }
        if (seen.blocked && process.platform === "linux") console.log(`[n3 dmesg] ${(await run("sudo -n dmesg | tail -8; free -m | head -2")).split("\n").join("\n[n3 dmesg] ")}`);
      }
    } finally {
      busy = false;
    }
  }, 700);
  page.once("close", () => {
    clearInterval(timer);
    const gaps = latest?.gaps ?? [];
    if (gaps.length > 0) console.log(`[n3 gaps] ${label} ${gaps.length}번 · 가장 긴 ${Math.max(...gaps.map((gap) => gap[1]))}ms · 합 ${gaps.reduce((sum, gap) => sum + gap[1], 0)}ms / ${latest.now}ms`);
  });
  timer.unref?.();
}
