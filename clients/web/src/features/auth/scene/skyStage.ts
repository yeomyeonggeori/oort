import moonDark from "@/assets/brand/entry/sky-moon-dark.webp";
import moonLight from "@/assets/brand/entry/sky-moon-light.webp";
import ringDark from "@/assets/brand/entry/sky-ring-dark.webp";
import ringLight from "@/assets/brand/entry/sky-ring-light.webp";
import { subscribeEffectiveAppearance, subscribeSystemScheme, systemScheme } from "@/design/theme";

// =============================================================================
// 장면의 하늘 (#8126, owner 확정 A 「별먼지 고리」). 두 층을 하늘의 그라데이션 위에 놓는다: 구운 고리 그림 한 장(.entry-ring)과
// 그 위에서 움직이는 별 · 먼지 · 위성(.entry-live, 캔버스). 지금 테마의 그림만 받고, 다 읽은 뒤에야 놓으므로 그 전과
// 받지 못한 곳에서는 그라데이션이 그대로 선다. 첫 화면을 기다리게 하지 않으려고 부품이 뜬 뒤에 따로 받는다(EntryScene).
//
// 자리의 단위는 그림과 같은 1000 × 800이고, 창이 어떤 모양이든 그림처럼 바닥에 맞춰 넘치게 채운다. 색은 tokens.css의
// --entry-*에만 있다.
// =============================================================================

const WIDTH = 1000;
const HEIGHT = 800;
const TAU = Math.PI * 2;
/** 초당 30장이면 넉넉하다: 고리는 한 바퀴에 몇 분이 걸린다. */
const FRAME_S = 0.03;
const MAX_FRAME_S = 0.1;

/** 그림에 구운 고리: 가운데 · 반지름 · 눕힌 정도 · 기운 각. 다르면 먼지가 고리에서 벗어난다. */
const RING = { x: 300, y: 430, r: 560, squash: 0.27, tilt: -0.27 };
const TILT = [Math.cos(RING.tilt), Math.sin(RING.tilt)] as const;
/** 먼지가 놓이는 띠: 안쪽 · 바깥쪽(반지름에 대한 비율) · 먼지의 몫. */
const BANDS = [
  [0.545, 0.64, 0.55],
  [0.715, 0.83, 1.15],
  [0.866, 0.93, 0.8],
  [0.95, 1, 0.3],
] as const;
const GRAINS = 620;
/** 가장 바깥 먼지가 한 바퀴 도는 시간(초). 안쪽일수록 빠르다. */
const TURN_S = 230;
/** 위성은 두 띠 사이의 빈틈을 돈다. 처음 자리는 그림의 오른쪽 위다. */
const MOON = { q: 0.848, from: -1.22, turn: TURN_S * 0.78, r: 9 };

/** 밤하늘에서 반짝이는 큰 별: 자리 · 크기 · 색(0 하양, 1 따뜻함, 2 푸름). 코메토와 글자를 피한 자리다. */
const STARS: readonly (readonly [number, number, number, 0 | 1 | 2])[] = [
  [92, 232, 1.1, 0], [168, 262, 0.7, 1], [352, 246, 1.25, 0], [418, 206, 0.75, 2], [505, 214, 1.15, 0], [398, 330, 0.9, 2], [540, 330, 0.7, 0],
  [452, 392, 1.05, 0], [28, 420, 0.7, 2], [312, 190, 0.6, 1], [612, 236, 0.7, 0], [742, 214, 0.9, 1], [930, 212, 0.8, 2], [890, 340, 0.75, 1],
];

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (from: number, to: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/** 고리 위의 한 점: 가운데에서의 거리(비율)와 각 → 그림 속 자리. */
function onRing(q: number, angle: number): readonly [number, number] {
  const along = q * RING.r * Math.cos(angle);
  const across = q * RING.r * Math.sin(angle) * RING.squash;
  return [RING.x + along * TILT[0] - across * TILT[1], RING.y + along * TILT[1] + across * TILT[0]];
}

/** 같은 씨앗이면 같은 하늘이다. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function scatter() {
  const next = seeded(7);
  const total = BANDS.reduce((sum, [, , share]) => sum + share, 0);
  return Array.from({ length: GRAINS }, () => {
    let at = next() * total;
    const [inner, outer] = BANDS.find(([, , share]) => (at -= share) <= 0) ?? BANDS[1];
    return {
      q: mix(inner, outer, next()),
      angle: next() * TAU,
      size: 0.9 + 1.3 * next() * next(),
      light: 0.35 + 0.65 * next(),
      pace: 0.5 + 1.6 * next(),
      phase: next() * TAU,
    };
  });
}

/** 지금 밤을 그리는가. 앱에서 고정한 테마가 먼저고, 없으면 기기를 따른다. */
const isNight = () => (document.documentElement.dataset.theme ?? systemScheme()) === "dark";

/**
 * 토큰 하나를 지금 쪽의 색으로 읽어 빛 한 점을 만든다. 가운데는 제 색이고 가장자리로 갈수록 스민다. 토큰의 값은 여섯 자리 색
 * 하나이거나 `light-dark(낮, 밤)`이다. 같은 모양을 읽는 배경화면의 `parseColorPair`는 로그인 뒤에 받는 묶음에 있어 가져오지 않는다.
 */
function lightDot(token: string, night: boolean): HTMLCanvasElement {
  const colors = getComputedStyle(document.documentElement).getPropertyValue(token).match(/[\da-f]{6}/gi) ?? [];
  const color = colors[night ? colors.length - 1 : 0] ?? "";
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(color.slice(at, at + 2), 16));
  const side = 32;
  const art = document.createElement("canvas");
  art.width = side;
  art.height = side;
  const pen = art.getContext("2d");
  if (!pen) return art;
  const pixels = pen.createImageData(side, side);
  for (let i = 0; i < side * side; i += 1) {
    const d = Math.hypot((i % side) + 0.5 - side / 2, Math.floor(i / side) + 0.5 - side / 2) / (side / 2);
    const alpha = d < 0.32 ? mix(1, 0.8, d / 0.32) : d < 0.6 ? mix(0.8, 0.2, (d - 0.32) / 0.28) : mix(0.2, 0, Math.min(1, (d - 0.6) / 0.4));
    pixels.data.set([r, g, b, alpha * 255], i * 4);
  }
  pen.putImageData(pixels, 0, 0);
  return art;
}

interface Sky {
  night: boolean;
  layers: readonly [HTMLElement, HTMLElement];
  /** 하늘의 크기에 맞춘다. 캔버스가 비므로 바로 다시 그린다. */
  fit: () => void;
  paint: (seconds: number) => void;
}

/** 지금 테마의 그림 둘을 읽고 두 층을 만든다. 하나라도 받지 못하면 그라데이션만 남긴다. */
async function loadSky(host: HTMLElement, night: boolean): Promise<Sky | null> {
  const ring = new Image();
  const moon = new Image();
  ring.className = "entry-ring";
  ring.alt = "";
  ring.src = night ? ringDark : ringLight;
  moon.src = night ? moonDark : moonLight;
  const live = document.createElement("canvas");
  live.className = "entry-live";
  const pen = live.getContext("2d");
  if (!pen) return null;
  try {
    await Promise.all([ring.decode(), moon.decode()]);
  } catch {
    return null;
  }

  const dust = ["--entry-dust-cool", "--entry-dust", "--entry-dust-warm"].map((token) => lightDot(token, night));
  const starlight = ["--entry-star", "--entry-star-warm", "--entry-dust-cool"].map((token) => lightDot(token, night));
  const halo = lightDot("--entry-moon-glow", night);
  const grains = scatter();
  let scale = 1;
  let left = 0;
  let top = 0;

  /** 가운데가 (x, y)이고 가로 · 세로 반지름이 rx · ry인 자리에 그린다. */
  const put = (art: CanvasImageSource, x: number, y: number, rx: number, ry: number, alpha: number) => {
    if (alpha < 0.012) return;
    pen.globalAlpha = Math.min(1, alpha);
    pen.drawImage(art, left + (x - rx) * scale, top + (y - ry) * scale, 2 * rx * scale, 2 * ry * scale);
  };

  const paint = (seconds: number) => {
    pen.globalCompositeOperation = "source-over";
    pen.clearRect(0, 0, live.width, live.height);
    if (night) {
      pen.globalCompositeOperation = "lighter";
      STARS.forEach(([x, y, size, tint], n) => {
        // 별마다 박자가 다르다(시안의 번호는 셋에 하나를 건너뛴다).
        const beat = n + (n >> 1);
        const glow = 0.62 + 0.38 * Math.sin(seconds * (0.55 + (beat % 5) * 0.17) + beat * 2.1);
        const r = 0.95 * size;
        put(starlight[tint], x, y, 1.9 * r, 1.9 * r, glow);
        put(starlight[tint], x, y, 8.5 * r, 8.5 * r, glow * 0.16);
        put(starlight[tint], x, y, 13 * r, 0.55 * r, glow * 0.55);
        put(starlight[tint], x, y, 0.55 * r, 13 * r, glow * 0.55);
      });
    }
    for (const grain of grains) {
      const angle = grain.angle + (seconds * TAU) / (TURN_S * grain.q ** 1.5);
      const [x, y] = onRing(grain.q, angle);
      // 앞쪽(아래)은 가깝고 밝다. 오른쪽 끝은 그림처럼 스러진다.
      const near = 1 + 0.42 * Math.sin(angle);
      const lit = 0.34 + 0.66 * smooth(-0.9, 1.05, Math.sin(angle) * 0.62 + (x - 140) / 900);
      const fade = (1 - smooth(600, 900, x)) * smooth(-40, 200, x + 90);
      const twinkle = 0.55 + 0.45 * Math.sin(seconds * grain.pace + grain.phase);
      const warmth = smooth(300, 720, y + (x - 300) * 0.3);
      const glow = grain.light * twinkle * lit * fade * (night ? 1 : 0.95);
      put(dust[warmth > 0.62 ? 2 : warmth > 0.3 ? 1 : 0], x, y, grain.size * near, grain.size * near, glow);
    }
    const angle = MOON.from + (seconds * TAU) / MOON.turn;
    const [x, y] = onRing(MOON.q, angle);
    const r = MOON.r * (1 + 0.16 * Math.sin(angle));
    pen.globalCompositeOperation = "source-over";
    put(halo, x, y, r * 3.6, r * 3.6, night ? 0.26 : 0.34);
    // 그림은 240칸이고 위성의 반지름이 80칸이다.
    put(moon, x, y, r * 1.5, r * 1.5, 1);
  };

  const fit = () => {
    const density = Math.min(2, window.devicePixelRatio || 1);
    live.width = Math.max(1, Math.round(host.clientWidth * density));
    live.height = Math.max(1, Math.round(host.clientHeight * density));
    scale = Math.max(live.width / WIDTH, live.height / HEIGHT);
    left = (live.width - WIDTH * scale) / 2;
    top = live.height - HEIGHT * scale;
  };

  return { night, layers: [ring, live], fit, paint };
}

/** 하늘을 펼치고 `signal`이 멈추라고 할 때까지 돌린다. */
export function startSky(host: HTMLElement, signal: AbortSignal): void {
  if (signal.aborted) return;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const plain = matchMedia("(prefers-contrast: more)");
  let sky: Sky | null = null;
  let turn = 0;
  let clock = 0;
  let frame = 0;
  let last = 0;
  let seen = true;

  const draw = (now: number) => {
    frame = requestAnimationFrame(draw);
    const dt = last === 0 ? 0 : (now - last) / 1000;
    if (last !== 0 && dt < FRAME_S) return;
    last = now;
    clock += Math.min(MAX_FRAME_S, dt);
    sky?.paint(clock);
  };
  // 화면 밖 · 다른 탭에서는 멎고, 움직임을 줄인 사람에게는 놓인 한 장이 그대로 선다.
  const sync = () => {
    cancelAnimationFrame(frame);
    last = 0;
    if (sky && seen && !document.hidden && !still.matches) frame = requestAnimationFrame(draw);
  };
  const refit = () => {
    sky?.fit();
    sky?.paint(clock);
  };
  // 배율이 다른 모니터로 창을 옮기면 상자의 크기는 그대로라 ResizeObserver가 부르지 않는다. 지금 배율에서 벗어나는 때를 듣고, 새 배율로 다시 건다.
  const followDensity = () => {
    const moved = () => {
      refit();
      followDensity();
    };
    matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener("change", moved, { once: true, signal });
  };
  // 낮과 밤이 바뀌거나 대비를 바꾸면 걷고 다시 놓는다. 늦게 온 그림이 새 하늘을 덮지 않게 차례를 센다.
  const lay = async () => {
    const mine = (turn += 1);
    sky = null;
    sync();
    host.replaceChildren();
    if (plain.matches) return;
    const next = await loadSky(host, isNight());
    if (!next || signal.aborted || mine !== turn) return;
    sky = next;
    refit();
    host.replaceChildren(...next.layers);
    sync();
  };
  const relight = () => {
    if (sky?.night !== isNight()) void lay();
  };

  const resized = new ResizeObserver(refit);
  resized.observe(host);
  const watcher = new IntersectionObserver((entries) => {
    seen = entries[entries.length - 1]?.isIntersecting ?? true;
    sync();
  });
  watcher.observe(host);
  const forget = [subscribeEffectiveAppearance(relight), subscribeSystemScheme(relight)];
  document.addEventListener("visibilitychange", sync);
  still.addEventListener("change", sync);
  plain.addEventListener("change", lay);
  followDensity();
  signal.addEventListener(
    "abort",
    () => {
      sky = null;
      sync();
      resized.disconnect();
      watcher.disconnect();
      forget.forEach((off) => off());
      document.removeEventListener("visibilitychange", sync);
      still.removeEventListener("change", sync);
      plain.removeEventListener("change", lay);
      host.replaceChildren();
    },
    { once: true }
  );
  void lay();
}
