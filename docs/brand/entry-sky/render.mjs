#!/usr/bin/env node
// =============================================================================
// 첫 화면 하늘의 그림을 굽는다 (#8126, owner 확정 A 「별먼지 고리」 · 폰 A 「하늘 가득」).
//
//   node docs/brand/entry-sky/render.mjs           → 아래 그림을 다시 쓴다
//   node docs/brand/entry-sky/render.mjs --check   → 다시 구운 것이 커밋된 파일과 바이트까지 같은지만 본다
//
//   웹 · 맥  clients/web/src/assets/brand/entry/      sky-ring-* · sky-moon-*
//   폰       clients/mobile/src/design/brand/entry/   sky-* · star · glow · word, 그리고 웹에서 그대로 옮긴 위성과 코메토
//
// 사진도 생성 모델도 없이 식으로만 그린다. 빛을 실수로 쌓고(더하기) 마지막에 한 번 색으로 바꾼다. 자리의 단위는 웹이
// 1000 × 800, 폰이 1000 × 2174(402 × 874pt)이다. 위성은 두 화면 모두 고리를 따라 옮기므로 따로 굽는다.
//
//   웹 · 맥  고리를 검은 바탕 위에 놓고 두 배로 굽는다. 앱이 screen으로 섞어 빛만 얹으므로 알파가 없어도 되고, 투명한 webp보다
//            절반 아래로 가볍다. 하늘의 그라데이션과 움직이는 별 · 먼지는 앱이 그린다(entryScene.css · skyStage.ts).
//   폰       그라데이션 · 고리 · 먼지까지 합친 불투명한 한 장이다(3배 폰의 화소와 하나씩 맞는 1206 × 2622). 반짝이는 큰 별과 위성만
//            앱이 그 위에서 움직인다. 색은 웹의 tokens.css, 글자의 윤곽은 웹의 OortWord.tsx에서 읽는다.
//
// 고리의 자리(ring)를 바꾸면 웹은 clients/web/src/features/auth/scene/skyStage.ts, 폰은
// clients/mobile/src/features/onboarding/entrySceneLayout.ts의 같은 값도 바꾼다.
// 구운 바이트는 Playwright 크로미엄의 부호화기를 따라간다. 엔진 판이 바뀌어 --check가 어긋나면 눈으로 견주고 다시 커밋한다.
// =============================================================================

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const WEB = join(REPO, "clients/web/src/assets/brand/entry");
const PHONE = join(REPO, "clients/mobile/src/design/brand/entry");
const { chromium } = createRequire(join(REPO, "clients/web/package.json"))("playwright");

/** 페이지 안에서 돈다(바깥 변수를 쓰지 않는다). webp를 base64로 돌려준다. */
async function bake({ art, night, quality, colors, letters }) {
  const TAU = 6.28318;

  // ---- 셈 ---------------------------------------------------------------------
  const mix = (a, b, t) => a + (b - a) * t;
  const clamp = (x, a = 0, b = 1) => (x < a ? a : x > b ? b : x);
  const smooth = (a, b, x) => {
    const t = clamp((x - a) / (b - a));
    return t * t * (3 - 2 * t);
  };
  const fade5 = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const srgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  /** sRGB hex → 선형 빛 */
  const light = (hex) => srgb(hex).map((v) => Math.pow(v, 2.2));
  const mix3 = (a, b, t) => [0, 1, 2].map((i) => mix(a[i], b[i], t));
  const seeded = (seed) => {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const gauss = (next) => {
    let u = 0;
    let v = 0;
    while (!u) u = next();
    while (!v) v = next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * v);
  };
  const valueNoise = (seed) => {
    const next = seeded(seed);
    const grid = Float32Array.from({ length: 65536 }, next);
    const at = (x, y) => grid[((x & 255) << 8) | (y & 255)];
    return (x, y) => {
      const [X, Y] = [Math.floor(x), Math.floor(y)];
      const [u, v] = [fade5(x - X), fade5(y - Y)];
      const [a, b, c, d] = [at(X, Y), at(X + 1, Y), at(X, Y + 1), at(X + 1, Y + 1)];
      return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
    };
  };
  const gradientNoise = (seed) => {
    const next = seeded(seed);
    const grid = new Float32Array(131072);
    for (let i = 0; i < 65536; i += 1) {
      const a = next() * 6.2831853;
      grid[i * 2] = Math.cos(a);
      grid[i * 2 + 1] = Math.sin(a);
    }
    const dot = (X, Y, x, y) => {
      const i = (((X & 255) << 8) | (Y & 255)) * 2;
      return grid[i] * x + grid[i + 1] * y;
    };
    return (x, y) => {
      const [X, Y] = [Math.floor(x), Math.floor(y)];
      const [a, b] = [x - X, y - Y];
      const [u, v] = [fade5(a), fade5(b)];
      const [p, q, s, t] = [dot(X, Y, a, b), dot(X + 1, Y, a - 1, b), dot(X, Y + 1, a, b - 1), dot(X + 1, Y + 1, a - 1, b - 1)];
      return 0.5 + 0.72 * ((p + (q - p) * u) * (1 - v) + (s + (t - s) * u) * v);
    };
  };
  /** 겹겹의 결 */
  const layered = (noise, x, y, octaves = 5) => {
    let [sum, weight, total] = [0, 0.5, 0];
    for (let i = 0; i < octaves; i += 1) {
      sum += weight * noise(x, y);
      total += weight;
      weight *= 0.5;
      x = x * 2.03 + 17.1;
      y = y * 2.03 + 9.7;
    }
    return sum / total;
  };

  // ---- 위성: 코메토의 방울과 같은 빛(오른쪽 아래의 따뜻한 빛, 왼쪽 위의 하늘빛). 240칸에 반지름 80칸 -----
  const paintMoon = () => {
    const S = 2;
    const [size, r, center, soft, texture] = [240, 80 / S, 120 / S, 0.5, 0.1];
    const canvas = new OffscreenCanvas(size, size);
    const pen = canvas.getContext("2d");
    const image = pen.getImageData(0, 0, size, size);
    const grain = valueNoise(3);
    const [low, mid, high, rim] = (night ? ["#7d3f2a", "#f08a43", "#ffcf98", "#8fb4ff"] : ["#d9763a", "#ff9f55", "#ffd6a8", "#fff2e2"]).map(light);
    const length = Math.hypot(0.52, 0.6, 0.61);
    const sun = [0.52, 0.6, 0.61].map((v) => v / length);
    for (let row = 0; row < size; row += 1) {
      for (let col = 0; col < size; col += 1) {
        const px = (col + 0.5) / S - center;
        const py = (row + 0.5) / S - center;
        const cover = clamp((r - Math.hypot(px, py)) * S + 0.5);
        if (cover <= 0) continue;
        const [nx, ny, q] = [px / r, py / r, Math.hypot(px, py) / r];
        const nz = Math.sqrt(Math.max(0, 1 - q * q));
        const shade = clamp((nx * sun[0] + ny * sun[1] + nz * sun[2] + soft) / (1 + soft));
        const k = clamp(shade + (layered(grain, (nx + 2) * 3.1, (ny + 2) * 3.1 + nz, 4) - 0.5) * texture * 2);
        const edge = Math.pow(1 - nz, 2.6) * (0.55 + 0.45 * clamp(-nx * 0.6 - ny * 0.8));
        const at = (row * size + col) * 4;
        for (let i = 0; i < 3; i += 1) {
          const body = k < 0.5 ? mix(low[i], mid[i], smooth(0, 0.5, k)) : mix(mid[i], high[i], smooth(0.5, 1, k));
          image.data[at + i] = 255 * Math.pow(clamp(mix(body, rim[i], clamp(edge * 0.62))), 1 / 2.2) * cover;
        }
        image.data[at + 3] = 255 * cover;
      }
    }
    pen.putImageData(image, 0, 0);
    return canvas;
  };

  // ---- 고리와 하늘: 식은 하나이고, 자리와 굵기만 화면마다 다르다 ----------------------------
  const SKIES = {
    web: {
      S: 2,
      H: 800,
      ring: { x: 300, y: 430, r: 560, squash: 0.27, tilt: -0.27 },
      mist: { bend: 240, sway: 220, wide: 230, tall: 150, gain: 0.055, left: (y) => 1 - smooth(420, 720, y) * 0.7 },
      mistColor: (x, y, [blue, violet, rose]) => mix3(mix3(blue, violet, smooth(100, 700, x)), rose, smooth(180, 620, y) * 0.55),
      stars: { small: 430, size: [0.26, 0.12], big: 48, bigSize: [0.42, 0.2], halo: 2.6, tall: 560, spare: 260, dim: [] },
      starry: (x, y, patch) => (0.25 + 0.75 * Math.exp(-Math.pow((y - (430 - 0.42 * x)) / 150, 2))) * (0.35 + 0.9 * layered(patch, x / 90, y / 90, 3)) * (1 - smooth(370, 560, y)),
      warmth: (x, y) => smooth(300, 720, y + (x - 300) * 0.3),
      lit: [0.34, 0.66],
      edge: (x) => (1 - smooth(600, 900, x)) * smooth(-40, 200, x + 90),
      dust: { count: night ? 620000 : 460000, drift: 0.55, size: [0.2, 0.09] },
      grit: { drift: 2.2, size: [0.36, 0.3], halo: 2.4 },
      wrap: Infinity,
    },
    phone: {
      S: 1.3,
      H: 2174,
      ring: { x: 560, y: 1076, r: 840, squash: 0.3, tilt: -0.3 },
      mist: { bend: 260, sway: 240, wide: 260, tall: 170, gain: 0.085, left: (y) => 1 - smooth(1050, 1750, y) * 0.75 },
      mistColor: (x, y, [blue, violet, rose]) => {
        const t = smooth(180, 1500, y + (x - 500) * 0.3);
        return t < 0.5 ? mix3(blue, violet, t * 2) : mix3(violet, rose, t * 2 - 1);
      },
      // 흰 글의 바로 뒤(시각 · 상태 표시 · 언어 · 키가 작은 폰의 언어)에서는 흰 별이 글보다 훨씬 어둡다. 자리는 그대로다.
      stars: { small: 900, size: [0.42, 0.22], big: 90, bigSize: [0.7, 0.35], halo: 4.2, tall: 1650, spare: 700, dim: [[100, 35, 260, 120], [690, 35, 940, 118], [720, 148, 960, 302], [710, 570, 930, 665]] },
      starry: (x, y) => (0.3 + 0.7 * Math.exp(-Math.pow((y - (900 - 0.62 * x)) / 300, 2))) * (1 - smooth(1200, 1650, y)),
      warmth: (x, y) => smooth(926, 1406, y + (x - 560) * 0.25),
      lit: [0.4, 0.6],
      edge: (_x, y) => 1 - smooth(1650, 1910, y),
      dust: { count: night ? 760000 : 560000, drift: 0.85, size: [0.34, 0.15] },
      grit: { drift: 3.2, size: [0.6, 0.5], halo: 4 },
      wrap: 6,
    },
  };

  /** 기울인 원판 위의 한 점(반지름의 비율, 각) → 하늘 */
  const toSky = (ring, q, a) => {
    const [cos, sin] = [Math.cos(ring.tilt), Math.sin(ring.tilt)];
    const [u, v] = [q * ring.r * Math.cos(a), q * ring.r * Math.sin(a) * ring.squash];
    return [ring.x + u * cos - v * sin, ring.y + u * sin + v * cos];
  };

  /** 쌓은 빛을 투명한 바탕에 돌려준다. */
  const paintRing = ({ S, H: height, ring, mist, mistColor, stars, starry, warmth, lit: [dim, bright], edge, dust, grit, wrap }) => {
    const W = 1000 * S;
    const H = Math.round(height * S);
    const field = new Float32Array(W * H * 3);
    const add = (i, color, k) => {
      field[i * 3] += color[0] * k;
      field[i * 3 + 1] += color[1] * k;
      field[i * 3 + 2] += color[2] * k;
    };
    /** 번진 빛 한 점 */
    const dot = (x, y, spread, color, k) => {
      [x, y, spread] = [x * S, y * S, spread * S];
      const reach = Math.ceil(spread * 3);
      const falloff = 1 / (2 * spread * spread);
      for (let row = Math.max(0, Math.floor(y - reach)); row <= Math.min(H - 1, Math.ceil(y + reach)); row += 1) {
        for (let col = Math.max(0, Math.floor(x - reach)); col <= Math.min(W - 1, Math.ceil(x + reach)); col += 1) {
          const e = Math.exp(-((col - x) * (col - x) + (row - y) * (row - y)) * falloff) * k;
          if (e > 1e-4) add(row * W + col, color, e);
        }
      }
    };

    // 밤하늘에만: 엷은 성운과 작은 별. 큰 별은 앱이 그린다.
    if (night) {
      const [cloud, warp] = [gradientNoise(5), gradientNoise(9)];
      const hues = ["#4d8dff", "#7a6bff", "#ff8f8f"].map(light);
      for (let row = 0; row < H; row += 1) {
        for (let col = 0; col < W; col += 1) {
          const [x, y] = [col / S, row / S];
          const w = (layered(warp, x / mist.bend + 3, y / mist.bend + 7, 3) - 0.5) * mist.sway;
          const f = layered(cloud, (x * 0.82 + y * 0.57 + w) / mist.wide + 11, (y * 0.82 - x * 0.57 - w * 0.7) / mist.tall + 5, 5);
          const d = Math.pow(clamp((f - 0.44) * 3.4), 1.6) * mist.left(y);
          if (d < 0.004) continue;
          add(row * W + col, mistColor(x, y, hues), d * mist.gain);
        }
      }
      const next = seeded(21);
      const patch = valueNoise(77);
      const [peach, white, ice] = ["#ffdcb8", "#ffffff", "#c6dcff"].map(light);
      const tint = () => {
        const t = next();
        return t < 0.22 ? peach : t < 0.62 ? white : ice;
      };
      const spot = () => {
        for (let k = 0; k < 40; k += 1) {
          const x = next() * 1000;
          const y = next() * stars.tall;
          if (next() < starry(x, y, patch)) return [x, y];
        }
        return [next() * 1000, next() * stars.spare];
      };
      const speck = (x, y, spread, color, k) => {
        const behindText = stars.dim.some(([left, top, right, bottom]) => x > left && x < right && y > top && y < bottom);
        dot(x, y, spread, color, behindText ? Math.min(k, 0.11) : k);
      };
      for (let i = 0; i < stars.small; i += 1) {
        const [x, y] = spot();
        speck(x, y, stars.size[0] + stars.size[1] * next(), tint(), 0.1 + 0.55 * next() * next());
      }
      for (let i = 0; i < stars.big; i += 1) {
        const [x, y] = spot();
        const color = tint();
        const k = 0.7 + 1.3 * next();
        speck(x, y, stars.bigSize[0] + stars.bigSize[1] * next(), color, k);
        speck(x, y, stars.halo, color, k * 0.035);
      }
    }

    // 고리: 기울인 원판 위의 띠. 화면의 점 ↔ 원판의 (반지름의 비율, 각)
    const BANDS = [[0.44, 0.52, 0.16], [0.545, 0.64, 0.55], [0.655, 0.7, 0.32], [0.715, 0.83, 1], [0.842, 0.852, 0.1], [0.866, 0.93, 0.78], [0.95, 1, 0.26]];
    const [cos, sin] = [Math.cos(ring.tilt), Math.sin(ring.tilt)];
    const toDisc = (x, y) => {
      const [dx, dy] = [x - ring.x, y - ring.y];
      const [u, v] = [dx * cos + dy * sin, (-dx * sin + dy * cos) / ring.squash];
      return [Math.hypot(u, v) / ring.r, Math.atan2(v, u)];
    };
    const [grooves, clumps] = [valueNoise(11), valueNoise(29)];
    const density = (q) => {
      let d = 0;
      for (const [a, b, k] of BANDS) {
        const e = (b - a) * 0.16;
        d = Math.max(d, k * smooth(a - e, a + e, q) * (1 - smooth(b - e, b + e, q)));
      }
      return d * (0.55 + 0.75 * grooves(q * 150, 3.3)) * (0.75 + 0.5 * grooves(q * 38, 8.1));
    };
    const [cool, middle, warm] = (night ? ["#b9d3ff", "#ffe0dd", "#ffbf86"] : ["#ffffff", "#fffdf8", "#fff1df"]).map(light);
    const tint = (x, y) => {
      const t = warmth(x, y);
      return t < 0.5 ? mix3(cool, middle, t * 2) : mix3(middle, warm, t * 2 - 1);
    };
    const lit = (x, a) => dim + bright * smooth(-0.9, 1.05, Math.sin(a) * 0.62 + (x - 140) / 900);
    /** 폰에서는 하늘 밖으로 나간 알갱이를 세지 않는다(그만큼 뒤의 난수가 달라진다). */
    const outside = (x) => x < -wrap || x > 1000 + wrap;

    // 1. 멀리서 보면 이어진 띠
    for (let row = 0; row < H; row += 1) {
      for (let col = 0; col < W; col += 1) {
        const [x, y] = [col / S, row / S];
        const [q, a] = toDisc(x, y);
        if (q < 0.4 || q > 1.06) continue;
        const d = density(q);
        if (d < 0.004) continue;
        const clump = 0.6 + 0.8 * layered(clumps, q * 22 + 40, a * 5.2 + 20, 4);
        add(row * W + col, tint(x, y), d * clump * lit(x, a) * edge(x, y) * (night ? 0.27 : 0.42));
      }
    }
    // 2. 가까이서 보면 가루
    const next = seeded(7);
    for (let i = 0; i < dust.count; i += 1) {
      const q = 0.42 + 0.62 * Math.sqrt(next());
      const a = next() * TAU;
      const d = density(q);
      if (next() > d * (0.25 + 1.2 * clumps(q * 26 + 5, a * 9 + 50))) continue;
      const near = 1 + 0.42 * Math.sin(a);
      const [x, y0] = toSky(ring, q, a);
      const y = y0 + gauss(next) * dust.drift * near;
      if (outside(x)) continue;
      const k = (0.11 + 0.26 * next() + 2.1 * Math.pow(next(), 26)) * lit(x, a) * edge(x, y) * (night ? 0.72 : 0.85);
      if (k < 0.012) continue;
      dot(x, y, (dust.size[0] + dust.size[1] * next()) * near, tint(x, y), k);
    }
    // 3. 그 가운데 굵은 알갱이
    for (let i = 0; i < 1500; i += 1) {
      const q = 0.5 + 0.5 * Math.sqrt(next());
      const a = next() * TAU;
      if (next() > density(q)) continue;
      const [x, y0] = toSky(ring, q, a);
      const near = 1 + 0.5 * Math.sin(a);
      const y = y0 + gauss(next) * grit.drift * near;
      if (outside(x)) continue;
      const color = tint(x, y);
      const k = (0.8 + 2.2 * next() * next()) * lit(x, a) * edge(x, y) * (night ? 1 : 0.95);
      dot(x, y, (grit.size[0] + grit.size[1] * next() * next()) * near, color, k);
      if (next() < 0.4) dot(x, y, grit.halo * near, color, k * 0.035);
    }

    // 쌓인 빛 → 색(밝을수록 덜 밝아지게)
    const canvas = new OffscreenCanvas(W, H);
    const pen = canvas.getContext("2d");
    const image = pen.createImageData(W, H);
    const gain = night ? 1.12 : 1.05;
    for (let i = 0; i < W * H; i += 1) {
      const rgb = [0, 1, 2].map((c) => 1 - Math.exp(-field[i * 3 + c] * gain));
      const top = Math.max(...rgb);
      if (top <= 0) continue;
      for (let c = 0; c < 3; c += 1) image.data[i * 4 + c] = 255 * Math.pow(rgb[c] / top, 1 / 2.2);
      image.data[i * 4 + 3] = 255 * Math.min(night ? 1 : 0.94, Math.pow(top, 1 / 1.7));
    }
    pen.putImageData(image, 0, 0);
    return canvas;
  };

  const onBlack = (art, width, height) => {
    const flat = new OffscreenCanvas(width, height);
    const pen = flat.getContext("2d", { alpha: false });
    pen.fillStyle = "#000";
    pen.fillRect(0, 0, width, height);
    pen.imageSmoothingQuality = "high";
    pen.drawImage(art, 0, 0, width, height);
    return flat;
  };

  // ---- 폰 -----------------------------------------------------------------------
  /** 가운데는 제 색이고 가장자리로 갈수록 스미는 빛 한 점. 웹의 움직이는 층과 같은 모양이다. */
  const lightDot = (hex) => {
    const art = new OffscreenCanvas(32, 32);
    const pen = art.getContext("2d");
    const fall = pen.createRadialGradient(16, 16, 0, 16, 16, 16);
    for (const [at, alpha] of [[0, "ff"], [0.32, "cc"], [0.6, "33"], [1, "00"]]) fall.addColorStop(at, hex + alpha);
    pen.fillStyle = fall;
    pen.fillRect(0, 0, 32, 32);
    return art;
  };
  /** 가운데가 (x, y)이고 가로 · 세로 반지름이 rx · ry인 자리에 그린다. */
  const put = (pen, art, x, y, rx, ry, alpha) => {
    pen.globalAlpha = Math.min(1, alpha);
    pen.drawImage(art, x - rx, y - ry, 2 * rx, 2 * ry);
  };

  /** 화면 전체의 하늘 한 장: 그라데이션 위에 고리의 빛을 screen으로 얹고, 고리 위에 떠 있는 먼지를 흩는다. */
  const paintPhoneSky = () => {
    const [W, H, WIDE, TALL, GROUND] = [1206, 2622, 402, 874, 272];
    const flat = onBlack(paintRing(SKIES.phone), W, H);
    const pen = flat.getContext("2d");
    const image = pen.getImageData(0, 0, W, H);
    const [top, low, core, mid, far] = ["sky-top", "sky-low", "glow-core", "glow-mid", "glow-far"].map((name) => srgb(colors[name]));
    // 노을: 글자 아래에 번지는 타원. 밝은 하늘의 끝 색은 투명하다. 색은 알파를 곱한 채로 섞는다(CSS와 같다).
    const farther = colors["glow-far"].length === 9 ? parseInt(colors["glow-far"].slice(7), 16) / 255 : 1;
    const stops = [[0, core, 1], [0.3, mid, 1], [0.62, far, farther], [0.9, [0, 0, 0], 0], [Infinity, [0, 0, 0], 0]];
    // 여덟 자리 색의 계단이 띠로 보이지 않게 반 칸씩 흔든다.
    const shake = seeded(11);
    for (let row = 0; row < H; row += 1) {
      const y = ((row + 0.5) * TALL) / H;
      const down = Math.min(1, y / TALL / 0.72);
      for (let col = 0; col < W; col += 1) {
        const x = ((col + 0.5) * WIDE) / W;
        const t = Math.hypot((x - 0.46 * WIDE) / 640, (y - (TALL - GROUND + 58)) / 330);
        const k = stops.findIndex(([at]) => at > t) - 1;
        const [[t0, c0, a0], [t1, c1, a1]] = [stops[k], stops[k + 1]];
        const f = t1 === Infinity ? 0 : (t - t0) / (t1 - t0);
        const alpha = mix(a0, a1, f);
        const at = (row * W + col) * 4;
        for (let i = 0; i < 3; i += 1) {
          const ground = mix(c0[i] * a0, c1[i] * a1, f) + mix(top[i], low[i], down) * (1 - alpha);
          image.data[at + i] = Math.round(255 * (1 - (1 - ground) * (1 - image.data[at + i] / 255)) + shake() + shake() - 1);
        }
      }
    }
    pen.putImageData(image, 0, 0);

    // 고리 위의 먼지: 웹의 움직이는 층과 같은 먼지를 한순간(2초)에 멈춘 것. 앞쪽은 가깝고 밝다.
    const { ring, warmth, lit: [dim, bright] } = SKIES.phone;
    const dust = ["dust-cool", "dust", "dust-warm"].map((name) => lightDot(colors[name]));
    const bands = [[0.545, 0.64, 0.55], [0.715, 0.83, 1.15], [0.866, 0.93, 0.8], [0.95, 1, 0.3]];
    const next = seeded(7);
    pen.scale(W / 1000, W / 1000);
    for (let i = 0; i < 560; i += 1) {
      let left = next() * bands.reduce((sum, [, , share]) => sum + share, 0);
      const [inner, outer] = bands.find(([, , share]) => (left -= share) <= 0) ?? bands[1];
      const q = mix(inner, outer, next());
      const from = next() * 2 * Math.PI;
      const size = 1.7 + 2.2 * next() * next();
      const glow = 0.35 + 0.65 * next();
      const pace = 0.5 + 1.6 * next();
      const beat = next() * 2 * Math.PI;
      const a = from + (2 * 2 * Math.PI) / (230 * Math.pow(q, 1.5));
      const [x, y] = toSky(ring, q, a);
      const near = 1 + 0.42 * Math.sin(a);
      const warm = warmth(x, y);
      const shine = glow * (0.55 + 0.45 * Math.sin(2 * pace + beat)) * (dim + bright * smooth(-0.9, 1.05, Math.sin(a) * 0.62 + (x - 140) / 900)) * (night ? 1 : 0.95);
      if (shine >= 0.012) put(pen, dust[warm > 0.62 ? 2 : warm > 0.3 ? 1 : 0], x, y, size * near, size * near, shine);
    }
    return flat;
  };

  /** 큰 별: 심 · 번진 빛 · 가로세로로 뻗은 빛. 흰색 한 장이고 앱이 세 색을 입힌다. 96칸의 절반이 별 크기의 21배다. */
  const paintStar = () => {
    const canvas = new OffscreenCanvas(96, 96);
    const pen = canvas.getContext("2d");
    pen.globalCompositeOperation = "lighter";
    const [dot, unit] = [lightDot("#ffffff"), 48 / 21];
    put(pen, dot, 48, 48, 3.2 * unit, 3.2 * unit, 1);
    put(pen, dot, 48, 48, 14 * unit, 14 * unit, 0.15);
    put(pen, dot, 48, 48, 48, 0.95 * unit, 0.5);
    put(pen, dot, 48, 48, 0.95 * unit, 48, 0.5);
    return canvas;
  };

  /** oort 글자: 웹의 윤곽 그대로, 한 칸에 네 화소. 흰색이고 앱이 색을 입힌다. */
  const paintWord = () => {
    const [left, top, width, height] = letters.box;
    const canvas = new OffscreenCanvas(width * 4, height * 4);
    const pen = canvas.getContext("2d");
    pen.scale(4, 4);
    pen.translate(-left, -top);
    pen.fillStyle = "#fff";
    for (const outline of letters.outlines) pen.fill(new Path2D(outline), "evenodd");
    return canvas;
  };

  const paint = {
    ring: () => onBlack(paintRing(SKIES.web), 2000, 1600),
    moon: paintMoon,
    phoneSky: paintPhoneSky,
    star: paintStar,
    glow: () => lightDot("#ffffff"),
    word: paintWord,
  }[art];
  const blob = await paint().convertToBlob({ type: "image/webp", quality });
  return await new Promise((done) => {
    const reader = new FileReader();
    reader.onload = () => done(String(reader.result).split(",")[1]);
    reader.readAsDataURL(blob);
  });
}

/** 장면의 색(--entry-*)을 낮 · 밤으로 나눠 읽는다. 값은 색 하나이거나 light-dark(낮, 밤)이다. */
function readColors(night) {
  const css = readFileSync(join(REPO, "clients/web/src/design/tokens.css"), "utf8");
  const found = [...css.matchAll(/^\s*--entry-([a-z-]+):\s*(?:light-dark\((#[\da-f]{6,8}),\s*(#[\da-f]{6,8})\)|(#[\da-f]{6,8}));/gm)];
  return Object.fromEntries(found.map(([, name, day, dark, one]) => [name, one ?? (night ? dark : day)]));
}

/** 웹의 글자 윤곽과 그 상자. */
function readLetters() {
  const source = readFileSync(join(REPO, "clients/web/src/design/brand/OortWord.tsx"), "utf8");
  const outlines = [...source.matchAll(/^ {2}"(M[^"]+)",$/gm)].map((match) => match[1]);
  const box = source.match(/OORT_WORD_VIEW_BOX = "([^"]+)"/)?.[1].split(" ").map(Number);
  if (outlines.length !== 4 || box?.length !== 4) throw new Error("OortWord.tsx에서 글자 넷과 상자를 읽지 못했다");
  return { outlines, box };
}

// 폰의 하늘은 낮의 품질이 더 높다: 흰 가루가 밝은 하늘과 비슷한 밝기라 낮은 품질에서 먼저 뭉개진다. 색을 입혀 쓰는 흰 그림 셋은
// 품질 1, 곧 무손실이다.
const PICTURES = [
  ...["dark", "light"].flatMap((theme) => [
    [WEB, `sky-ring-${theme}.webp`, { art: "ring", theme, quality: 0.72 }],
    [WEB, `sky-moon-${theme}.webp`, { art: "moon", theme, quality: 0.92 }],
    [PHONE, `sky-${theme}.webp`, { art: "phoneSky", theme, quality: theme === "dark" ? 0.8 : 0.94 }],
  ]),
  ...["star", "glow", "word"].map((art) => [PHONE, `${art}.webp`, { art, theme: "dark", quality: 1 }]),
];
/** 위성과 앉은 코메토는 웹의 그림을 그대로 옮긴다: 폰 번들은 웹 폴더를 읽지 않는다. */
const COPIES = ["sky-moon-dark.webp", "sky-moon-light.webp", "cometto-perch.webp", "cometto-perch-eyes.webp"];

const check = process.argv.includes("--check");
let off = 0;
const settle = (folder, name, bytes) => {
  const path = join(folder, name);
  const same = existsSync(path) && readFileSync(path).equals(bytes);
  if (!same) off += 1;
  if (!check && !same) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path, bytes);
  }
  const where = folder === WEB ? "웹" : "폰";
  console.log(`${where} ${name}  ${(bytes.length / 1000).toFixed(1)} KB  ${same ? "커밋된 것과 같다" : check ? "다르다" : "다시 썼다"}`);
};

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const letters = readLetters();
  for (const [folder, name, { theme, ...job }] of PICTURES) {
    const night = theme === "dark";
    settle(folder, name, Buffer.from(await page.evaluate(bake, { ...job, night, colors: readColors(night), letters }), "base64"));
  }
} finally {
  await browser.close();
}
for (const name of COPIES) settle(PHONE, name, readFileSync(join(WEB, name)));
if (check && off > 0) process.exit(1);
