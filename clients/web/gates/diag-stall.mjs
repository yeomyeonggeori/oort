// [진단] 그리기(rAF)가 멎은 쪽을 찾아 그때의 상태와, 무엇을 하면 다시 도는지 적는다.
export async function watchStall(page, label) {
  await page.addInitScript(() => {
    const S = (window.__stall = { last: performance.now(), beat: performance.now(), lag: 0, gaps: [] });
    const frame = () => {
      const now = performance.now();
      if (now - S.last > 1500) S.gaps.push([Math.round(S.last), Math.round(now - S.last), document.visibilityState, Math.round(S.lag)]);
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
      if ((seen.blocked || seen.since > 3000) && told < 4) {
        told += 1;
        console.log(`[n3 stall] ${label} ${JSON.stringify(seen)}`);
        for (const [name, poke] of pokes) {
          if (page.isClosed()) break;
          const failed = await Promise.race([Promise.resolve(poke()).then(() => null, (error) => String(error?.message ?? error).slice(0, 100)), pause(5000).then(() => "5초 넘음")]);
          await pause(700);
          const after = await look();
          console.log(`[n3 stall]    ${name}${failed ? `(${failed})` : ""} → 마지막 프레임 뒤 ${after.since ?? "?"}ms`);
          if (after.since !== undefined && after.since < 700) break;
        }
      }
    } finally {
      busy = false;
    }
  }, 700);
  page.once("close", () => clearInterval(timer));
  timer.unref?.();
}
