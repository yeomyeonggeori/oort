// =============================================================================
// 비서들의 움직임을 그리는 틀 (#8092). 브라우저 안에서 돈다(부르는 쪽은 build.mjs).
//
// 닷츠 · 그록봇 · 피클은 공식 얼굴 그림(src/assets/brand/agents)의 바깥선 · 눈 · 모자를 512 격자에서 재어 같은 모양의 벡터로 옮긴 것이고, 몸 · 눈 ·
// 모자 · 손 · 소품이 따로 움직인다. Hermes 는 선으로 그린 얼굴이라 다시 그리지 않는다: 공식 그림을 머리 · 머리칼 끝 · 어깨마다 다르게 휘고(warp),
// 눈꺼풀과 눈동자만 그 위에 얹는다. 노트북 · 종이는 우리가 그린 것이고 넷이 함께 쓴다.
//
// 모든 값은 때(t, 0~1)만의 함수다. 되풀이하는 모습은 t=0 과 t=1 이 같은 자세이고, calling 과 done 은 공식 그림의 자세에서 시작한다.
// =============================================================================

const TAU = Math.PI * 2;
const sin = (turns) => Math.sin(turns * TAU);
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const smooth = (v) => v * v * (3 - 2 * v);
const mix = (a, b, k) => a + (b - a) * k;
const n = (v) => Number(v.toFixed(2));

/** 때마다의 값을 부드럽게 잇는다: [[때, 값], …]. */
function track(points, t) {
  if (t <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i += 1) {
    const [to, value] = points[i];
    if (t > to) continue;
    const [from, before] = points[i - 1];
    return mix(before, value, smooth((t - from) / (to - from)));
  }
  return points[points.length - 1][1];
}

/** 깜박임: 가운데 때와 반쪽 길이. 1 이면 감은 눈. */
const blinks = (t, ...at) => at.reduce((shut, [mid, half]) => Math.max(shut, smooth(clamp(1.35 - Math.abs(t - mid) / half * 1.35))), 0);

/** 점들을 지나는 닫힌 선. */
function closed(points) {
  const at = (i) => points[(i + points.length) % points.length];
  let d = "M" + n(at(0)[0]) + " " + n(at(0)[1]);
  for (let i = 0; i < points.length; i += 1) {
    const [a, b, c, e] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    d += "C" + [b[0] + (c[0] - a[0]) / 6, b[1] + (c[1] - a[1]) / 6, c[0] - (e[0] - b[0]) / 6, c[1] - (e[1] - b[1]) / 6, c[0], c[1]].map(n).join(" ");
  }
  return d + "Z";
}

const group = (transform, inner) => '<g transform="' + transform + '">' + inner + "</g>";
/** 한 점을 붙들고 돌리고 늘인다. */
const about = (x, y, { dx = 0, dy = 0, turn = 0, sx = 1, sy = 1 } = {}) =>
  "translate(" + n(x + dx) + " " + n(y + dy) + ") rotate(" + n(turn) + ") scale(" + sx.toFixed(4) + " " + sy.toFixed(4) + ") translate(" + -x + " " + -y + ")";

// ----------------------------------------------------------------------------- 자세

const REST = { y: 0, squash: 0, lean: 0, wob: 0, wobAmp: 0, eyeX: 0, eyeY: 0, shut: 0, hat: 0, hatY: 0, hands: null, wave: 0, back: 0, laptop: null, paper: null };

/** 부르는 중: 숨을 쉬고, 두리번거리고, 가끔 깜박인다. */
function calling(t) {
  const breath = (1 - Math.cos(t * TAU * 2)) / 2;
  return {
    ...REST,
    y: -5 * breath,
    squash: -0.022 * breath,
    lean: track([[0, 0], [0.16, 0], [0.26, 2.2], [0.46, 2.2], [0.58, -1.8], [0.78, -1.8], [0.92, 0], [1, 0]], t),
    wob: t * 2,
    wobAmp: 5 * smooth(clamp(Math.min(t, 1 - t) / 0.12)),
    eyeX: track([[0, 0], [0.18, 0], [0.23, 20], [0.45, 20], [0.52, -20], [0.76, -20], [0.83, 0], [1, 0]], t),
    eyeY: track([[0, 0], [0.18, 0], [0.23, -6], [0.45, -6], [0.52, -2], [0.76, -2], [0.83, 0], [1, 0]], t),
    shut: blinks(t, [0.2, 0.034], [0.485, 0.034], [0.88, 0.034]),
    hat: track([[0, 0], [0.18, 0], [0.32, -2.6], [0.42, -2], [0.5, -2], [0.66, 2.8], [0.76, 2], [0.96, 0], [1, 0]], t),
    hatY: -3 * (1 - Math.cos((t * 2 - 0.12) * TAU)) / 2 + 3 * (1 - Math.cos(-0.12 * TAU)) / 2,
  };
}

/** 두 손이 번갈아 치는 때. 고르지 않은 것이 사람의 타자다. */
const TAPS = [[0.05, 0], [0.13, 1], [0.2, 0], [0.29, 1], [0.36, 0], [0.43, 1], [0.56, 0], [0.63, 1], [0.7, 0], [0.79, 1], [0.86, 0], [0.94, 1]];
const tapping = (t, hand) =>
  TAPS.reduce((deep, [at, which]) => {
    if (which !== hand) return deep;
    const away = Math.abs(((t - at + 1.5) % 1) - 0.5);
    return Math.max(deep, smooth(clamp(1 - away / 0.05)));
  }, 0);

/** 일하는 중: 노트북 앞에서 두 손이 번갈아 치고, 눈은 줄을 따라 읽는다. */
function working(t) {
  const [left, right] = [tapping(t, 0), tapping(t, 1)];
  const line = (u) => track([[0, -7], [0.09, 0], [0.18, 6], [0.27, 12], [0.36, 12], [0.5, -7]], u);
  return {
    ...REST,
    y: 4 * Math.max(left, right),
    squash: 0.012 * Math.max(left, right),
    lean: 1.2 * sin(t) + 0.9 * (right - left),
    wob: t * 2,
    wobAmp: 4,
    eyeX: line(t % 0.5),
    eyeY: 0,
    shut: blinks(t, [0.46, 0.05]),
    hat: -1.4 * sin(t - 0.1) + 1.2 * (left - right),
    hatY: -2.5 * Math.max(left, right),
    hands: { left, right },
    laptop: { typed: track([[0, 0.3], [0.62, 1], [0.93, 1], [0.94, 0.3], [1, 0.3]], t) },
  };
}

/** 정리하는 중: 종이 한 장이 내려앉고, 두 손이 양옆을 톡톡 쳐서 가지런히 맞춘다. */
function making(t) {
  const fall = clamp(t / 0.3);
  const pat = Math.max(smooth(clamp(1 - Math.abs(t - 0.5) / 0.09)), smooth(clamp(1 - Math.abs(t - 0.7) / 0.09)));
  const land = smooth(clamp(1 - Math.abs(t - 0.32) / 0.08));
  return {
    ...REST,
    y: 5 * land + 5 * pat,
    squash: 0.016 * land + 0.014 * pat,
    lean: track([[0, 0], [0.16, 2.4], [0.34, 0], [1, 0]], t) + 0.8 * sin(t),
    wob: t * 2,
    wobAmp: 4,
    eyeX: track([[0, 0], [0.1, 10], [0.3, 0], [0.42, -8], [0.6, 8], [0.8, 0], [1, 0]], t),
    eyeY: track([[0, 2], [0.1, -12], [0.3, 8], [0.8, 8], [0.95, 2], [1, 2]], t),
    shut: blinks(t, [0.86, 0.055]),
    hat: 2.6 * land - 1.6 * pat,
    hatY: -4 * land - 3 * pat,
    paper: { fall, pat, sink: 14 * smooth(clamp((t - 0.82) / 0.18)), square: track([[0, 1], [0.3, 0], [0.5, 0.72], [0.62, 0.62], [0.7, 1], [1, 1]], t) },
  };
}

/** 답함: 웅크렸다가 폴짝 뛰고, 내려앉으며 손을 흔든다. 한 번. */
function done(t) {
  const hop = clamp((t - 0.13) / 0.27);
  const up = 4 * hop * (1 - hop);
  return {
    ...REST,
    y: -46 * up + track([[0, 0], [0.1, 9], [0.16, 0], [0.39, 0], [0.45, 9], [0.54, -3], [0.62, 0], [1, 0]], t),
    squash: track([[0, 0], [0.1, 0.075], [0.2, -0.06], [0.34, -0.02], [0.45, 0.07], [0.54, -0.022], [0.63, 0], [1, 0]], t),
    lean: track([[0, 0], [0.38, 0], [0.5, -2.6], [0.6, 2], [0.7, -2], [0.8, 1.6], [0.92, 0], [1, 0]], t),
    wob: t * 3,
    wobAmp: 8 * smooth(clamp(Math.min(t, 1 - t) / 0.2)),
    eyeY: track([[0, 0], [0.1, 5], [0.22, -10], [0.36, -6], [0.46, 3], [0.6, 0], [1, 0]], t),
    shut: Math.max(track([[0, 0], [0.18, 0], [0.24, 1], [0.38, 1], [0.44, 0], [1, 0]], t), blinks(t, [0.86, 0.045])),
    hat: track([[0, 0], [0.16, 2], [0.3, -5], [0.42, 4], [0.52, -2], [0.62, 0], [1, 0]], t),
    hatY: track([[0, 0], [0.12, 4], [0.28, -20], [0.36, -24], [0.47, 5], [0.56, -2], [0.64, 0], [1, 0]], t),
    wave: track([[0, 0], [0.16, 0], [0.32, 1], [0.84, 1], [0.97, 0], [1, 0]], t),
    swing: Math.sin(clamp((t - 0.36) / 0.46) * TAU * 3) * 20,
    back: track([[0, 0], [0.04, 0], [0.26, 1], [0.8, 1], [1, 0]], t),
  };
}

const POSE = { calling, working, making, done };

// ----------------------------------------------------------------------------- 소품: 넷이 함께 쓰는 노트북과 종이

const PROP_DEFS =
  '<linearGradient id="lid" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d9dbe0"/><stop offset="1" stop-color="#a9adb6"/></linearGradient>' +
  '<linearGradient id="deck" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c3c6cd"/><stop offset="1" stop-color="#e6e7eb"/></linearGradient>' +
  '<linearGradient id="sheet" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#eceef2"/></linearGradient>' +
  '<filter id="soft" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="9"/></filter>' +
  '<filter id="far" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="26"/></filter>';

/** 비스듬히 놓인 노트북. 뮤즈의 영상처럼 화면은 오른쪽에 서고 글쇠가 앞에 보인다. 치는 만큼 화면에 줄이 는다. */
function laptop({ typed }) {
  const keys = [0, 1, 2]
    .map((row) => '<path d="M' + (194 + row * 17) + " " + (434 + row * 14) + "H" + (394 + row * 17) + '" stroke="#565b66" stroke-width="9" stroke-linecap="round" stroke-dasharray="17 13"/>')
    .join("");
  // 화면은 기운 판이다: 가로 한 칸이 (72, 54), 세로 한 칸이 (34, -176).
  const lines = [0.62, 0.86, 0.5, 0.74, 0.4]
    .map((long, i) => {
      const shown = clamp(typed * 5 - i);
      return shown === 0 ? "" : '<path d="M0.13 ' + n(0.17 + i * 0.165) + "h" + (long * 0.84 * shown).toFixed(3) + '" stroke="' + (i % 3 === 1 ? "#7fd0a5" : "#8fb4ff") + '" stroke-width=".075" stroke-linecap="round"/>';
    })
    .join("");
  return {
    ground: '<path d="M170 492 H520 V516 H170 Z" fill="#000" opacity=".28" filter="url(#soft)"/>',
    front:
      '<path d="M146 420 H398 L478 480 H232 Z" fill="url(#deck)" stroke="#9a9ea8" stroke-width="3" stroke-linejoin="round"/>' +
      '<path d="M146 420 L232 480 H478 V494 H240 Q230 494 224 488 L146 432 Z" fill="#8e929c"/>' +
      keys +
      '<path d="M398 420 L434 226 Q437 214 447 221 L516 273 Q523 279 521 288 L484 484 L478 480 Z" fill="#8e929c"/>' +
      '<path d="M398 420 L434 226 Q436 217 444 223 L507 270 Q513 275 511 283 L476 480 Z" fill="url(#lid)"/>' +
      '<path d="M410 416 L442 238 L502 283 L470 461 Z" fill="#20242e"/>' +
      '<g transform="matrix(60 45 -32 178 442 238)" fill="none">' + lines + "</g>",
  };
}

/** 앞에 놓인 종이 묶음과 옆에서 날아와 얹히는 한 장. */
function papers({ fall, square, sink }) {
  const off = 1 - square;
  const sheet = (x, y, turn, lines) =>
    group(
      "translate(" + n(x) + " " + n(y) + ") rotate(" + n(turn) + ")",
      '<path d="M-104 -28 H92 L118 28 H-118 Z" fill="url(#sheet)" stroke="#a3a9b7" stroke-width="5" stroke-linejoin="round"/>' +
        (lines ? '<path d="M-74 -9 H50 M-80 9 H16" stroke="#8d95a7" stroke-width="8" stroke-linecap="round"/>' : "")
    );
  const flying = fall < 1;
  const out = 1 - fall;
  return (
    '<ellipse cx="256" cy="494" rx="160" ry="16" fill="#000" opacity=".28" filter="url(#soft)"/>' +
    // 되풀이해도 묶음이 튀지 않게, 끝에서 한 장 두께만큼 내려앉아 첫 칸과 같은 높이가 된다.
    [506, 492, 478].map((y) => sheet(256, y + sink, 0, false)).join("") +
    sheet(256 + 10 * off, 464 + sink, 4 * off, false) +
    sheet(256 - 12 * off, 450 + sink, -5 * off, flying) +
    (flying ? sheet(266 + 400 * out, 436 - 190 * out * (1 - 0.55 * out), 30 * out - 6, true) : sheet(256 + 10 * off, 436 + sink, -6 * off, true))
  );
}

// ----------------------------------------------------------------------------- Hermes: 공식 그림을 휜다

let portrait = null;
/** 공식 그림(256)을 흰 판 위에 두 배로 펴 둔다. */
export async function prepare({ hermes }) {
  const image = new Image();
  image.src = hermes;
  await image.decode();
  portrait = image;
}

/** 눈꺼풀과 눈동자. 좌표는 공식 그림을 여섯 배로 편 판에서 잰 것이다(원점 300, 560). */
function face(pen, { eyeX, eyeY, shut }) {
  pen.save();
  pen.scale(1 / 3, 1 / 3);
  pen.translate(300, 560);
  pen.lineCap = "round";
  const fill = (color, path) => {
    pen.fillStyle = color;
    pen.fill(new Path2D(path));
  };
  const [gx, gy] = [eyeX * 0.8, eyeY * 0.5];
  if (Math.abs(gx) + Math.abs(gy) > 0.4) {
    for (const [white, x, y, rx, ry] of [
      ["M252 184 Q256 152 300 138 Q350 140 380 168 Q352 200 305 207 Q266 206 252 184Z", 305 + gx, 170 + gy, 33, 36],
      ["M88 184 Q104 170 128 180 Q138 204 124 232 Q104 252 90 244 Q82 214 88 184Z", 118 + gx * 0.55, 208 + gy, 18, 37],
    ]) {
      pen.save();
      pen.clip(new Path2D(white));
      fill("#fff", white);
      pen.fillStyle = "#000";
      pen.beginPath();
      pen.ellipse(x, y, rx, ry, 0, 0, TAU);
      pen.fill();
      pen.restore();
    }
  }
  if (shut > 0.04) {
    const low = mix(104, 226, shut);
    fill("#fff", "M230 160 Q236 118 290 110 Q372 122 410 160 L396 " + n(mix(160, 178, shut)) + " Q312 " + low + " 240 " + n(mix(152, 184, shut)) + "Z");
    const near = mix(172, 250, shut);
    fill("#fff", "M84 176 Q112 158 142 186 L" + "142 " + n(mix(186, 212, shut)) + " Q112 " + near + " 86 " + n(mix(180, 216, shut)) + "Z");
    pen.strokeStyle = "#000";
    pen.lineWidth = 13;
    pen.stroke(new Path2D("M240 " + n(mix(152, 184, shut)) + " Q312 " + low + " 400 " + n(mix(158, 174, shut))));
    pen.lineWidth = 10;
    pen.stroke(new Path2D("M88 " + n(mix(180, 216, shut)) + " Q112 " + near + " 140 " + n(mix(186, 210, shut))));
  }
  pen.restore();
}

/** 머리는 목을 붙들고 갸웃하고, 머리칼 끝은 늦게 따라오고, 어깨는 숨만 쉰다. */
function bend(pose) {
  const SIDE = 512;
  /** 아래로 이어 그린 몸: 뛰거나 숨 쉴 때 잘린 밑동이 드러나지 않게 맨 아랫줄을 늘인다. */
  const TALL = 640;
  const flat = new OffscreenCanvas(SIDE, SIDE);
  const pen = flat.getContext("2d", { willReadFrequently: true });
  pen.fillStyle = "#fff";
  pen.fillRect(0, 0, SIDE, SIDE);
  pen.imageSmoothingQuality = "high";
  pen.drawImage(portrait, 0, 0, SIDE, SIDE);
  face(pen, pose);
  const from = pen.getImageData(0, 0, SIDE, SIDE).data;
  const paper = document.createElement("canvas");
  paper.width = SIDE;
  paper.height = TALL;
  const out = paper.getContext("2d");
  const to = out.createImageData(SIDE, TALL);
  const tilt = ((pose.lean * 0.9 + pose.eyeX * 0.06) * Math.PI) / 180;
  const nod = pose.eyeY * 0.25;
  const sway = pose.hat * 5;
  const breath = pose.squash * 120;
  for (let y = 0; y < TALL; y += 1) {
    const head = 1 - smooth(clamp((y - 385) / 105));
    const tip = smooth(clamp((y - 290) / 130));
    for (let x = 0; x < SIDE; x += 1) {
      const loose = tip * Math.max(smooth(clamp((175 - x) / 80)), 0.75 * smooth(clamp((x - 330) / 80)) * (1 - smooth(clamp((y - 440) / 60))));
      const dx = -(y - 430) * tilt * head + sway * loose;
      const dy = (x - 250) * tilt * head + nod * head + breath * (1 - head);
      const u = clamp(x - dx, 0, SIDE - 1.001);
      const v = clamp(y - dy, 0, SIDE - 1.001);
      const [a, b] = [u | 0, v | 0];
      const [fx, fy] = [u - a, v - b];
      const i = (b * SIDE + a) * 4;
      const at = (y * SIDE + x) * 4;
      const ink = (from[i] * (1 - fx) + from[i + 4] * fx) * (1 - fy) + (from[i + SIDE * 4] * (1 - fx) + from[i + SIDE * 4 + 4] * fx) * fy;
      to.data[at] = ink;
      to.data[at + 1] = ink;
      to.data[at + 2] = ink;
      to.data[at + 3] = 255;
    }
  }
  out.putImageData(to, 0, 0);
  return paper.toDataURL("image/png");
}

// ----------------------------------------------------------------------------- 닷츠 · 그록봇 · 피클

let arms = 0;
/**
 * 몸빛 팔: 몸에서 나와 둥글게 끝난다. 뿌리는 몸의 빛깔이고, 몸과 같은 색이라 테는 손 쪽에서만 짙어진다. 선으로 그린 비서(ink)는 검은 테를 두르고
 * 손이 소매보다 조금 크다.
 */
const arm = (skin, from, to, wide = 58) => {
  const id = "arm" + (arms += 1);
  const bow = skin.ink ? 0.08 : 0.18;
  const [x1, y1, x2, y2] = [...from, ...to].map(n);
  const d = "M" + x1 + " " + y1 + " Q" + n((x1 + x2) / 2 + (y2 - y1) * bow) + " " + n((y1 + y2) / 2 - (x2 - x1) * bow) + " " + x2 + " " + y2;
  const line = (color, width, more = "") => '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="' + n(width) + '" stroke-linecap="round" ' + more + "/>";
  const ramp = (name, stops) =>
    '<linearGradient id="' + id + name + '" gradientUnits="userSpaceOnUse" x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '">' + stops.map(([at, color, seen]) => '<stop offset="' + at + '" stop-color="' + color + '" stop-opacity="' + seen + '"/>').join("") + "</linearGradient>";
  if (skin.ink) {
    const palm = (r, color) => '<circle cx="' + x2 + '" cy="' + y2 + '" r="' + n(r) + '" fill="' + color + '"/>';
    return ramp("e", [[0, "#000", 0], [0.12, "#000", 1]]) + line("url(#" + id + "e)", wide * 0.78 + 8) + palm(wide * 0.5 + 5, "#000") + line("#fff", wide * 0.78 - 8) + palm(wide * 0.5 - 4, "#fff");
  }
  return (
    ramp("e", [[0.12, skin.edge, 0], [0.75, skin.edge, 1]]) + ramp("f", [[0, skin.root, 1], [0.8, skin.fill, 1]]) +
    line("url(#" + id + "e)", wide + 4, 'opacity=".45" filter="url(#soft)" transform="translate(0 6)"') + line("url(#" + id + "e)", wide + 7) + line("url(#" + id + "f)", wide - 2)
  );
};

const oval = (cx, cy, rx, ry, fill, shut) => '<ellipse cx="' + cx + '" cy="' + n(cy + ry * 0.12 * shut) + '" rx="' + n(rx * (1 + 0.14 * shut)) + '" ry="' + n(mix(ry, Math.min(ry, 6.5), shut)) + '" fill="' + fill + '"/>';

const DOTS_BODY = [[384, 172], [432, 186], [462, 214], [475, 256], [474, 300], [488, 330], [506, 356], [512, 386], [507, 416], [489, 447], [464, 465], [431, 480], [413, 498], [406, 540], [420, 640], [100, 640], [112, 540], [95, 502], [80, 479], [75, 448], [76, 414], [72, 390], [55, 368], [41, 340], [37, 316], [41, 290], [62, 262], [112, 236], [200, 206], [290, 184]];
const DOTS_HAT = [[290, 77], [323, 80], [352, 89], [372, 104], [383, 128], [376, 150], [359, 176], [336, 194], [304, 208], [255, 223], [205, 239], [160, 251], [112, 258], [79, 256], [55, 245], [40, 230], [36, 208], [44, 184], [63, 160], [95, 135], [137, 112], [177, 96], [230, 83]];
const PICKLE_BODY = [[216, 85], [256, 90], [290, 101], [320, 114], [352, 96], [390, 83], [440, 75], [482, 79], [520, 92], [556, 122], [576, 170], [578, 220], [562, 268], [534, 306], [566, 344], [590, 410], [592, 490], [580, 640], [96, 640], [84, 530], [69, 496], [63, 460], [66, 420], [80, 386], [102, 354], [113, 336], [102, 316], [84, 288], [71, 252], [66, 218], [70, 188], [83, 154], [103, 128], [126, 109], [152, 96], [184, 88]];

/** 말랑한 몸: 가장자리가 제 박자로 물결친다. */
const soft = (points, { wob, wobAmp }, cx, cy) =>
  closed(points.map(([x, y]) => {
    const angle = Math.atan2(y - cy, x - cx);
    const push = (wobAmp * (Math.sin(angle * 3 + wob * TAU) + 0.6 * Math.sin(angle * 2 - wob * TAU))) / Math.hypot(x - cx, y - cy);
    return [x + (x - cx) * push, y + (y - cy) * push];
  }));

const BRANDS = {
  dots: {
    skin: { fill: "#5fa2f5", edge: "#2f6fc6", root: "#569af1" },
    defs:
      '<linearGradient id="room" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".55" stop-color="#f8f8f8"/><stop offset="1" stop-color="#ececec"/></linearGradient>' +
      '<linearGradient id="felt" x1=".2" y1="0" x2=".5" y2="1"><stop offset="0" stop-color="#2a2a2a"/><stop offset=".55" stop-color="#232323"/><stop offset="1" stop-color="#171717"/></linearGradient>',
    room: '<rect x="-16" y="-16" width="544" height="544" fill="url(#room)"/><ellipse cx="20" cy="420" rx="60" ry="70" fill="#d5d5d5" opacity=".7" filter="url(#far)"/>',
    body(pose) {
      const d = soft(DOTS_BODY, pose, 270, 360);
      return (
        '<clipPath id="skin"><path d="' + d + '"/></clipPath><path d="' + d + '" fill="#589cf2"/>' +
        '<g clip-path="url(#skin)"><ellipse cx="92" cy="404" rx="70" ry="80" fill="#7ab6f8" opacity=".85" filter="url(#far)"/><ellipse cx="190" cy="350" rx="150" ry="110" fill="#62a6f6" opacity=".55" filter="url(#far)"/>' +
        '<ellipse cx="400" cy="460" rx="120" ry="60" fill="#4388e6" opacity=".55" filter="url(#far)"/><ellipse cx="470" cy="330" rx="36" ry="90" fill="#4a90ec" opacity=".5" filter="url(#far)"/>' +
        group(about(210, 200, { turn: pose.hat, dy: pose.hatY }), '<path d="' + closed(DOTS_HAT) + '" transform="translate(6 16)" fill="#1f4f92" opacity=".6" filter="url(#soft)"/>') + "</g>"
      );
    },
    top: (pose) =>
      group(about(210, 215, { turn: pose.hat, dy: pose.hatY }), '<path d="M209 96 Q216 84 211 70 H226 Q224 84 232 94 Z" fill="#1d1d1d"/><circle cx="218" cy="71" r="16.5" fill="#1c1c1c"/><path d="' + closed(DOTS_HAT) + '" fill="url(#felt)"/>'),
    eyes: ({ eyeX, eyeY, shut }) => group("translate(" + n(eyeX) + " " + n(eyeY) + ")", oval(232, 305, 16, 23.5, "#1f1f1f", shut) + oval(332, 305, 16, 23.5, "#1f1f1f", shut)),
    work: { dx: -34, dy: -30, size: 0.86 },
    make: { dx: -6, dy: -34, size: 0.88 },
    away: { dx: -30, dy: 0, size: 0.82 },
    elbows: [[150, 418], [306, 372]],
    sides: [[56, 392], [456, 392]],
    waveAt: [448, 412],
  },
  pickle: {
    skin: { fill: "#10de56", edge: "#049a2c", root: "#08d248" },
    defs: '<linearGradient id="leaf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0ee058"/><stop offset=".6" stop-color="#0ad94e"/><stop offset="1" stop-color="#04c93e"/></linearGradient>',
    room: '<rect x="-16" y="-16" width="544" height="544" fill="#fdfdfd"/>',
    body(pose) {
      const d = soft(PICKLE_BODY, pose, 320, 340);
      return (
        '<clipPath id="skin"><path d="' + d + '"/></clipPath><path d="' + d + '" fill="url(#leaf)"/>' +
        '<g clip-path="url(#skin)"><ellipse cx="92" cy="300" rx="34" ry="70" fill="#009a22" opacity=".75" filter="url(#far)"/><ellipse cx="72" cy="486" rx="26" ry="60" fill="#009a22" opacity=".6" filter="url(#far)"/>' +
        '<ellipse cx="528" cy="304" rx="46" ry="34" fill="#008f1e" opacity=".85" filter="url(#far)"/><ellipse cx="330" cy="528" rx="190" ry="34" fill="#008c1a" opacity=".8" filter="url(#far)"/>' +
        '<ellipse cx="320" cy="128" rx="22" ry="40" fill="#04b83a" opacity=".45" filter="url(#soft)"/><ellipse cx="300" cy="384" rx="90" ry="26" fill="#1bee62" opacity=".4" filter="url(#far)"/></g>'
      );
    },
    top: () => "",
    eyes: ({ eyeX, eyeY, shut }) => {
      const eye = (cx, cy, rx, sx, sy) => oval(cx, cy, rx, 74.5, "#181516", shut) + (shut < 0.55 ? '<circle cx="' + n(sx + eyeX * 0.25) + '" cy="' + n(mix(sy, cy, shut)) + '" r="' + n(13.2 * (1 - shut)) + '" fill="#fff"/>' : "");
      return group("translate(" + n(eyeX * 1.1) + " " + n(eyeY * 1.1) + ")", eye(231.5, 306, 39.5, 245, 252) + eye(389, 302, 41, 399, 246));
    },
    work: { dx: -76, dy: -44, size: 0.8 },
    make: { dx: -46, dy: -46, size: 0.8 },
    away: { dx: -74, dy: -10, size: 0.76 },
    elbows: [[150, 418], [306, 372]],
    sides: [[56, 392], [456, 392]],
    waveAt: [548, 440],
  },
  grokbot: {
    skin: { fill: "#f7f7f7", edge: "#8f9196", root: "#eaeaea" },
    defs:
      '<linearGradient id="ball" gradientUnits="userSpaceOnUse" x1="0" y1="88" x2="0" y2="512"><stop offset="0" stop-color="#ffffff"/><stop offset=".3" stop-color="#fdfdfd"/><stop offset=".48" stop-color="#f6f6f6"/><stop offset=".7" stop-color="#ededed"/><stop offset="1" stop-color="#e3e3e4"/></linearGradient>' +
      '<linearGradient id="rim" x1="0" y1="0" x2="1" y2=".25"><stop offset="0" stop-color="#b4b4b4"/><stop offset=".5" stop-color="#7a7a7a"/><stop offset="1" stop-color="#2a2a2a"/></linearGradient>',
    room: '<rect x="-16" y="-16" width="544" height="544" fill="#000"/><rect x="2" y="2" width="508" height="508" rx="70" fill="none" stroke="url(#rim)" stroke-width="7"/>',
    body(pose) {
      const ring = Array.from({ length: 28 }, (_, i) => [215 + 296 * Math.cos((i / 28) * TAU), 384 + 296 * Math.sin((i / 28) * TAU)]);
      const d = soft(ring, { wob: pose.wob, wobAmp: pose.wobAmp * 0.8 }, 215, 384);
      return '<path d="' + d + '" fill="url(#ball)"/>';
    },
    top: () => "",
    eyes: ({ eyeX, eyeY, shut }) => {
      // 비스듬한 눈은 제 축을 따라 감긴다.
      const eye = (cx, cy, axis, shape) => group(about(cx, cy, { turn: axis, sx: 1 + 0.06 * shut, sy: 1 - 0.74 * shut }), group("rotate(" + -axis + " " + cx + " " + cy + ")", shape));
      const left = '<path d="M222 250 L272.5 320.5" stroke="#000" stroke-width="72" stroke-linecap="round"/>';
      const right = '<path d="' + closed([[343, 156], [359, 160], [379, 175], [393, 191], [406, 209], [417, 227], [427, 246], [434, 263], [434, 280], [420, 290], [403, 285], [391, 272], [380, 255], [371, 240], [361, 224], [349, 208], [335, 191], [326, 174], [330, 160]]) + '" fill="#000"/>';
      return group("translate(" + n(eyeX) + " " + n(eyeY) + ")", eye(247, 285, -35.6, left) + eye(381, 223, -36, right));
    },
    work: { dx: -44, dy: -22, size: 0.88 },
    make: { dx: 0, dy: -22, size: 0.88 },
    away: { dx: -34, dy: 0, size: 0.8 },
    elbows: [[150, 418], [306, 372]],
    sides: [[56, 392], [456, 392]],
    waveAt: [466, 424],
  },
  hermes: {
    skin: { fill: "#fff", edge: "#000", ink: true },
    facesLeft: true,
    defs: "",
    room: '<rect x="-16" y="-16" width="544" height="544" fill="#fff"/>',
    body: (pose) => '<image width="512" height="640" preserveAspectRatio="none" href="' + bend(pose) + '"/>',
    top: () => "",
    eyes: () => "",
    work: { dx: 62, dy: -62, size: 0.84 },
    make: { dx: 0, dy: -44, size: 0.86 },
    away: { dx: -20, dy: 0, size: 0.84 },
    elbows: [[128, 470], [296, 408]],
    // 흰 소매는 몸에 녹지 않으니 그림 아래에서 올라온다.
    sides: [[50, 566], [462, 566]],
    waveAt: [404, 474],
  },
};

function draw(brand, mood, t) {
  const it = BRANDS[brand];
  const pose = POSE[mood](t);
  // 앉는 자리: 소품이 놓일 만큼 물러난다. 손을 흔들 때는 물러났다가 공식 그림의 자리로 돌아온다.
  const [seat, k] = mood === "working" ? [it.work, 1] : mood === "making" ? [it.make, 1] : [it.away, pose.back];
  const size = mix(1, seat.size, k);
  const place = (inner) =>
    group(about(256, 512, { dx: seat.dx * k, dy: seat.dy * k, sx: size, sy: size }), group(about(256, 560, { dy: pose.y, turn: pose.lean, sx: 1 + pose.squash * 0.9, sy: 1 - pose.squash }), inner));
  const mirrored = (inner) => (it.facesLeft ? group("matrix(-1 0 0 1 512 0)", inner) : inner);
  let front = "";
  if (pose.laptop) {
    const { ground, front: desk } = laptop(pose.laptop);
    const reach = (x, y, down) => [x, y - 36 * (1 - down)];
    front = mirrored(ground + desk + arm(it.skin, it.elbows[0], reach(236, 446, pose.hands.left), 54) + arm(it.skin, it.elbows[1], reach(336, 440, pose.hands.right), 50));
  }
  if (pose.paper) {
    const push = 24 * pose.paper.pat;
    front = papers(pose.paper) + it.sides.map(([x, y], i) => arm(it.skin, [x, y], [i ? 412 - push : 100 + push, 448], 54)).join("");
  }
  let wave = "";
  if (pose.wave > 0) {
    const [x, y] = it.waveAt;
    const angle = ((-54 + pose.swing) * Math.PI) / 180;
    const long = 165 * pose.wave;
    // 몸 안에 있는 동안은 테가 비치지 않게, 나오면서 짙어진다.
    wave = '<g opacity="' + n(smooth(clamp((pose.wave - 0.2) / 0.3))) + '">' + arm(it.skin, [x, y], [x + Math.cos(angle) * long, y + Math.sin(angle) * long], 62 * smooth(clamp(pose.wave * 3))) + "</g>";
  }
  return it.room + place(it.body(pose) + it.eyes(pose) + it.top(pose) + wave) + front;
}

/** 한 칸의 그림. id 가 겹치지 않게 칸마다 앞에 이름을 붙인다. */
export function cell(brand, mood, t, key) {
  const body = "<defs>" + PROP_DEFS + BRANDS[brand].defs + "</defs>" + draw(brand, mood, t);
  return body.replace(/id="(\w+)"/g, 'id="' + key + '$1"').replace(/url\(#(\w+)\)/g, "url(#" + key + "$1)");
}
