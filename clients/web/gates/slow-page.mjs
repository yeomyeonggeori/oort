// 느린 기계 흉내 (#8126). 밤마다 도는 검사는 개발 맥을 여덟 배쯤 늦춘 것과 비슷한 클라우드 기계에서 돈다. 거기서만 보이던 흠을 이 맥에서 다시 본다.
//
// Chromium 은 CDP 가 늦춘다. WebKit 에는 그런 문이 없고, `taskpolicy -b` 로 띄워도 화면 프로세스는 launchd 가 따로 띄워 빠른 코어에 남는다(실측: 같은 셈이
// 256ms → 256ms). 그래서 페이지 안에서 늦춘다: 앱이 부른 일(프레임 · 타이머 · 관찰자 · 메시지)마다 그 일의 (배수 − 1)배를 더 쓰고, 프레임마다 그리는 값을 더한다.

/** 앱의 스크립트보다 먼저 심는다(`page.addInitScript` 나 첫 `<script>`). `slowDown` 을 부르기 전에는 아무것도 늦추지 않는다. */
export function installSlowPage() {
  let rate = 1;
  let inside = false;
  const spend = (ms) => {
    const end = performance.now() + ms;
    while (performance.now() < end);
  };
  const slowed = (run) =>
    typeof run !== "function"
      ? run
      : function (...args) {
          if (rate <= 1 || inside) return run.apply(this, args);
          inside = true;
          const startedAt = performance.now();
          try {
            return run.apply(this, args);
          } finally {
            inside = false;
            spend((performance.now() - startedAt) * (rate - 1));
          }
        };
  const nextFrame = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (run) => nextFrame(slowed(run));
  const later = window.setTimeout.bind(window);
  window.setTimeout = (run, ...rest) => later(slowed(run), ...rest);
  for (const name of ["ResizeObserver", "MutationObserver", "IntersectionObserver"]) {
    const Native = window[name];
    window[name] = class extends Native {
      constructor(run, ...rest) {
        super(slowed(run), ...rest);
      }
    };
  }
  const port = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage");
  Object.defineProperty(MessagePort.prototype, "onmessage", {
    ...port,
    set(run) {
      port.set.call(this, slowed(run));
    },
  });
  window.__slowPage = (next) => {
    rate = next;
    const paint = () => {
      spend(rate * 4);
      nextFrame(paint);
    };
    nextFrame(paint);
  };
}

/** 아래 셈이 개발 맥에서 걸리는 시간(ms). */
const MAC_MS = 43;

/** 개발 맥을 `times` 배 늦춘 것과 비슷해지는 배수. 이미 느린 기계에서는 그만큼 덜 늦춘다(여덟 배 느린 기계를 또 여덟 배 늦추면 한 장면에 20초가 넘는다). */
export function slowRate(times) {
  let best = Infinity;
  for (let round = 0; round < 3; round += 1) {
    const startedAt = performance.now();
    let sum = 0;
    for (let i = 0; i < 1e7; i += 1) sum = (sum * 31 + i) | 0;
    // `sum & 0` 은 셈이 통째로 지워지지 않게 한다.
    best = Math.min(best, performance.now() - startedAt + (sum & 0));
  }
  return Math.min(times, Math.max(1, (times * MAC_MS) / best));
}

/** 지금부터 이 페이지를 `rate` 배 늦춘다. */
export async function slowDown(page, rate) {
  if (page.context().browser().browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    return;
  }
  await page.evaluate((rate) => window.__slowPage(rate), rate);
}
