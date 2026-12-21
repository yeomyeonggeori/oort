#!/usr/bin/env node
// =============================================================================
// oort 오브제 — 한 원본에서 웹 · 맥 앱 그림과 폰 그림을 만든다 (#6727).
//
//   node scripts/objets.mjs               → 아래 생성물을 다시 쓴다(폰 래스터는 Chromium으로 떠낸다)
//   node scripts/objets.mjs --check-text  → 글 생성물(웹 표 · 폰 표 · 목록)이 원본과 한 글자도 다르지 않은지만 본다
//   node scripts/objets.mjs --check       → 위 + 폰 래스터를 다시 떠서 커밋된 것과 견주고, 잘림 · 층 이음을 잰다
//   node scripts/objets.mjs --sheet <폴더> → 스무 개 × 세 크기 × 밝게 · 어둡게 검수 시트(PNG)를 그 폴더에 남긴다
//
// 원본: docs/brand/objets/ — SVG 스무 개(64 격자, 색은 hex 셋)와 목록 catalog.json(이름 · 쓰임 · 장면 · 크기 ·
// 크기별 선 굵기). 확정된 첫 카탈로그를 모양 그대로 옮겨 담은 것이다. 그림을 고치려면 원본을 고치고 이 파일을 돌린다.
//
// 생성물(손으로 고치지 않는다):
//   clients/web/src/design/objet/objetArt.generated.ts     이름 → 도형 목록(색은 역할 이름 ink · paper · accent)
//   clients/mobile/src/design/objet/objetArt.generated.ts  이름 · 크기 → 폰 래스터(require)
//   clients/mobile/src/design/objet/art/<이름>.<크기>.png    폰 래스터: 알파만 있는 층 셋을 옆으로 이은 띠
//   clients/mobile/src/design/objet/art/manifest.json      원본 SVG · 래스터의 sha256, 크기별 선 굵기
//
// 웹 · 맥 앱은 도형 목록을 인라인 SVG로 그리고 색 역할을 var(--objet-ink | --objet-paper | --objet-accent)로 칠한다.
// 폰에는 SVG를 그릴 길이 없어서(react-native-svg 없음) 층 래스터에 tintColor로 지금 팔레트 색을 입힌다.
// 층은 아래에서 위로 종이 → 포인트 → 잉크다. 먼저 완성된 그림에서 역할마다 「보이는 몫」 w(그 역할만 검정, 나머지는
// 흰색으로 그린 그림의 어둡기)를 잰다. 뒤에 그린 종이가 앞의 잉크를 가리는 자리(종 · 봉투의 배지 테)도 완성된 그림에서
// 재므로 그대로 가려진다. 층의 알파는 겹쳐 칠했을 때 그 몫이 정확히 다시 나오게 고른다:
//   잉크 = w잉크, 포인트 = w포인트 / (1 − w잉크), 종이 = w종이 / (1 − w잉크 − w포인트)   (분모가 0이면 0)
// 그래서 반투명 가장자리에서도 어느 팔레트로 칠하든 바로 그린 그림과 같은 색이 나온다(8비트 반올림만 남는다).
// =============================================================================

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(WEB_ROOT, "..", "..");
export const SOURCE_DIR = join(REPO_ROOT, "docs/brand/objets");
export const WEB_OUT = join(WEB_ROOT, "src/design/objet/objetArt.generated.ts");
const PHONE_DIR = join(REPO_ROOT, "clients/mobile/src/design/objet");
export const PHONE_OUT = join(PHONE_DIR, "objetArt.generated.ts");
export const PHONE_ART_DIR = join(PHONE_DIR, "art");
export const PHONE_MANIFEST = join(PHONE_ART_DIR, "manifest.json");

/** 원본 파일의 hex 셋 → 색 역할. 이 밖의 색이 원본에 있으면 멈춘다. */
export const ROLE_OF_HEX = { "#16171b": "ink", "#fffefc": "paper", "#ff8a3d": "accent" };
/** 목록의 크기 id → 오브제 자리의 크기 단. */
export const SIZE_OF_TIER = { L: "large", M: "medium", S: "small" };
/** 폰 층의 차례(아래 → 위). 래스터 띠의 왼쪽 → 오른쪽도 이 차례다. */
export const LAYERS = ["paper", "accent", "ink"];
/** 폰 래스터의 밀도(@3x). 자리 한 변 × 3 픽셀로 떠서 기기가 줄여 그린다. */
export const RASTER_SCALE = 3;

const SHAPES = new Set(["path", "rect", "circle", "ellipse"]);
const GEOMETRY = ["d", "x", "y", "width", "height", "rx", "ry", "cx", "cy", "r", "transform"];
const REGENERATE = "cd clients/web && node scripts/objets.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// ---- 원본 읽기 -------------------------------------------------------------------

export function readSource() {
  const catalog = JSON.parse(readFileSync(join(SOURCE_DIR, "catalog.json"), "utf8"));
  const files = readdirSync(SOURCE_DIR).filter((f) => f.endsWith(".svg")).sort();
  const listed = catalog.objets.map((o) => o.file).sort();
  if (JSON.stringify(files) !== JSON.stringify(listed)) {
    throw new Error("docs/brand/objets: SVG 파일과 목록이 다르다\n  파일 " + files.join(",") + "\n  목록 " + listed.join(","));
  }
  const svgs = {};
  for (const o of catalog.objets) svgs[o.name] = readFileSync(join(SOURCE_DIR, o.file));
  return { catalog, svgs };
}

/** 목록의 크기 표 → { large: 2, medium: 2.2, small: 2.8 }. */
export function strokesOf(catalog) {
  const out = {};
  for (const s of catalog.sizes) {
    const size = SIZE_OF_TIER[s.id];
    if (!size) throw new Error("catalog.sizes: 모르는 크기 id " + s.id);
    out[size] = s.strokeWidth;
  }
  return out;
}

/** 목록의 크기 표 → { large: 96, medium: 56, small: 32 }. */
export function sidesOf(catalog) {
  const out = {};
  for (const s of catalog.sizes) out[SIZE_OF_TIER[s.id]] = s.px;
  return out;
}

function attrsOf(raw) {
  const out = {};
  for (const m of raw.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

function roleOf(value, where) {
  if (value === undefined) return undefined;
  if (value === "none") return "none";
  const role = ROLE_OF_HEX[value.toLowerCase()];
  if (!role) throw new Error(where + ": 목록 밖의 색 " + value);
  return role;
}

/**
 * 원본 SVG 하나 → 도형 목록. 뿌리(svg)는 64 격자 · 채움 없음 · 잉크 선 · 둥근 끝이어야 하고,
 * 제목(title)은 버린다(이름은 자리가 준다). path · rect · circle · ellipse · g(transform)만 받는다.
 */
export function parseObjetSvg(text, name) {
  const src = String(text);
  const root = src.match(/<svg\b([^>]*)>/);
  if (!root) throw new Error(name + ": <svg> 없음");
  const r = attrsOf(root[1]);
  const expect = { viewBox: "0 0 64 64", fill: "none", stroke: "#16171b", "stroke-linecap": "round", "stroke-linejoin": "round" };
  for (const [k, v] of Object.entries(expect)) {
    if (r[k] !== v) throw new Error(name + ": 뿌리 " + k + '="' + r[k] + '", 기대 "' + v + '"');
  }
  if (/\s(id|mask|filter|style|class)=|<(use|defs|text|image|linearGradient|radialGradient|mask|filter|style)\b/.test(src)) {
    throw new Error(name + ": 금지 요소 · 속성(id · mask · filter · style · class · use · text · 그라데이션)");
  }
  const body = src.slice(root.index + root[0].length).replace(/<title>[\s\S]*?<\/title>/, "");
  const stack = [{ children: [] }];
  for (const m of body.matchAll(/<(\/?)([a-zA-Z]+)\b([^>]*?)(\/?)>/g)) {
    const [, close, tag, raw, selfClose] = m;
    if (tag === "svg") break;
    if (close) {
      if (tag !== "g" || stack.length < 2) throw new Error(name + ": 짝 없는 </" + tag + ">");
      stack.pop();
      continue;
    }
    const a = attrsOf(raw);
    const where = name + " <" + tag + ">";
    if (tag === "g") {
      const known = Object.keys(a).filter((k) => k !== "transform");
      if (known.length > 0 || !a.transform) throw new Error(where + ": g 는 transform 하나만 받는다");
      const group = { tag: "g", attrs: { transform: a.transform }, children: [] };
      stack.at(-1).children.push(group);
      if (!selfClose) stack.push(group);
      continue;
    }
    if (!SHAPES.has(tag)) throw new Error(where + ": 받지 않는 요소");
    const attrs = {};
    for (const [k, v] of Object.entries(a)) {
      if (k === "fill" || k === "stroke") continue;
      if (!GEOMETRY.includes(k)) throw new Error(where + ": 받지 않는 속성 " + k);
      attrs[k] = v;
    }
    const part = { tag, attrs };
    const fill = roleOf(a.fill, where);
    const stroke = roleOf(a.stroke, where);
    if (fill !== undefined) part.fill = fill;
    if (stroke !== undefined) part.stroke = stroke;
    stack.at(-1).children.push(part);
  }
  if (stack.length !== 1) throw new Error(name + ": 닫히지 않은 <g>");
  return stack[0].children;
}

export function parseAll(catalog, svgs) {
  const out = {};
  for (const o of catalog.objets) out[o.name] = parseObjetSvg(svgs[o.name], o.name);
  return out;
}

// ---- 글 생성물 ---------------------------------------------------------------------

const q = (s) => JSON.stringify(s);

function partTs(part, indent) {
  const pad = " ".repeat(indent);
  const fields = ["tag: " + q(part.tag)];
  const attrs = Object.entries(part.attrs).map(([k, v]) => k + ": " + q(v)).join(", ");
  fields.push("attrs: { " + attrs + " }");
  if (part.fill !== undefined) fields.push("fill: " + q(part.fill));
  if (part.stroke !== undefined) fields.push("stroke: " + q(part.stroke));
  if (part.children) {
    const kids = part.children.map((c) => partTs(c, indent + 4)).join("\n");
    return pad + "{\n" + pad + "  " + fields.join(",\n" + pad + "  ") + ",\n" + pad + "  children: [\n" + kids + "\n" + pad + "  ],\n" + pad + "},";
  }
  return pad + "{ " + fields.join(", ") + " },";
}

export function buildWebModule(catalog, parts) {
  const strokes = strokesOf(catalog);
  const lines = [
    "// 생성물 — clients/web/scripts/objets.mjs 가 docs/brand/objets/ 에서 만든다. 손으로 고치지 않는다(#6727).",
    "// 원본을 고친 뒤 「" + REGENERATE + "」 를 돌린다. 어긋나면 objetArt.source.test.ts 가 빨갛다.",
    "",
    'import type { ObjetName, ObjetSize } from "@momo/core/design/objets";',
    "",
    "/** 그림 안의 색 역할. 자리가 앱 색 토큰(--objet-ink · --objet-paper · --objet-accent)으로 칠한다. */",
    'export type ObjetRole = "ink" | "paper" | "accent";',
    "",
    "/** 도형 하나. fill · stroke 가 없으면 뿌리(채움 없음 · 잉크 선)를 물려받는다. */",
    "export interface ObjetPart {",
    '  readonly tag: "path" | "rect" | "circle" | "ellipse" | "g";',
    "  readonly attrs: Readonly<Record<string, string>>;",
    '  readonly fill?: ObjetRole | "none";',
    '  readonly stroke?: ObjetRole | "none";',
    "  readonly children?: readonly ObjetPart[];",
    "}",
    "",
    "/** 크기 단마다 선 굵기(64 격자 단위). 목록의 크기 표 그대로다. */",
    "export const OBJET_STROKE: Readonly<Record<ObjetSize, number>> = {",
    ...Object.entries(strokes).map(([k, v]) => "  " + k + ": " + v + ","),
    "};",
    "",
    "/** 이름 → 도형 목록(원본 SVG 의 차례 그대로). */",
    "export const OBJET_PARTS: Readonly<Record<ObjetName, readonly ObjetPart[]>> = {",
  ];
  for (const o of catalog.objets) {
    lines.push("  " + (/^[a-z]+$/.test(o.name) ? o.name : q(o.name)) + ": [");
    for (const p of parts[o.name]) lines.push(partTs(p, 4));
    lines.push("  ],");
  }
  lines.push("};", "");
  return lines.join("\n");
}

export function rasterFile(name, size) {
  return name + "." + size + ".png";
}

export function buildPhoneModule(catalog) {
  const sizes = Object.values(SIZE_OF_TIER);
  const lines = [
    "// 생성물 — clients/web/scripts/objets.mjs 가 docs/brand/objets/ 에서 만든다. 손으로 고치지 않는다(#6727).",
    "// 래스터 한 장은 알파만 있는 층 셋(" + LAYERS.join(" · ") + ")을 옆으로 이은 띠다. 한 칸 = 자리 한 변 × " + RASTER_SCALE + " 픽셀.",
    "import type {ImageSourcePropType} from 'react-native';",
    "import type {ObjetName, ObjetSize} from '@momo/core/design/objets';",
    "",
    "/** 층의 차례(아래 → 위)이자 띠의 칸 차례(왼쪽 → 오른쪽). */",
    "export const OBJET_LAYERS = [" + LAYERS.map((l) => "'" + l + "'").join(", ") + "] as const;",
    "",
    "/** 이름 · 크기 단 → 층 띠 래스터. */",
    "export const OBJET_RASTER: Readonly<",
    "  Record<ObjetName, Readonly<Record<ObjetSize, ImageSourcePropType>>>",
    "> = {",
  ];
  for (const o of catalog.objets) {
    const key = /^[a-z]+$/.test(o.name) ? o.name : "'" + o.name + "'";
    lines.push("  " + key + ": {");
    for (const s of sizes) {
      lines.push("    " + s + ": require('./art/" + rasterFile(o.name, s) + "') as ImageSourcePropType,");
    }
    lines.push("  },");
  }
  lines.push("};", "");
  return lines.join("\n");
}

/** 목록: 원본 SVG 의 sha256(바뀌면 폰 시험이 빨갛다), 크기별 선 굵기, 래스터마다 sha256 · 픽셀 크기. */
export function buildManifest(catalog, svgs, rasters) {
  const strokes = strokesOf(catalog);
  const sides = sidesOf(catalog);
  const out = {
    generator: "clients/web/scripts/objets.mjs",
    source: "docs/brand/objets",
    layers: LAYERS,
    scale: RASTER_SCALE,
    strokes,
    sides,
    objets: {},
  };
  for (const o of catalog.objets) {
    const entry = { svgSha256: sha256(svgs[o.name]), rasters: {} };
    for (const size of Object.values(SIZE_OF_TIER)) {
      const file = rasterFile(o.name, size);
      const bytes = rasters[file];
      const px = sides[size] * RASTER_SCALE;
      entry.rasters[size] = { file, width: px * LAYERS.length, height: px, sha256: bytes ? sha256(bytes) : null };
    }
    out.objets[o.name] = entry;
  }
  return JSON.stringify(out, null, 2) + "\n";
}

// ---- 래스터 (Chromium) ----------------------------------------------------------------

/** 도형 목록 → SVG 글. paint(역할) 이 색을 준다. viewBox 는 바꿀 수 있다(잘림 검사용 여백). */
export function svgText(parts, { stroke, paint, px, viewBox = "0 0 64 64" }) {
  const el = (p) => {
    const a = Object.entries(p.attrs).map(([k, v]) => " " + k + '="' + v + '"').join("");
    const f = p.fill === undefined ? "" : ' fill="' + (p.fill === "none" ? "none" : paint(p.fill)) + '"';
    const s = p.stroke === undefined ? "" : ' stroke="' + (p.stroke === "none" ? "none" : paint(p.stroke)) + '"';
    if (p.children) return "<g" + a + ">" + p.children.map(el).join("") + "</g>";
    return "<" + p.tag + a + f + s + "/>";
  };
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + viewBox + '" width="' + px + '" height="' + px + '" fill="none" stroke="' +
    paint("ink") + '" stroke-width="' + stroke + '" stroke-linecap="round" stroke-linejoin="round">' +
    parts.map(el).join("") + "</svg>"
  );
}

/** 역할 하나의 보이는 몫을 재는 그림: 그 역할만 검정, 나머지 역할은 흰색으로 칠한 완성 그림. */
export function roleSvg(parts, role, stroke, px) {
  return svgText(parts, { stroke, px, paint: (r) => (r === role ? "#000000" : "#ffffff") });
}

async function withPage(fn) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ deviceScaleFactor: 1 })).newPage();
    await page.setContent("<!doctype html><html><body></body></html>");
    await page.evaluate(() => {
      window.__raster = async (svg, px) => {
        const img = new Image();
        img.src = "data:image/svg+xml;base64," + btoa(svg);
        await img.decode();
        const c = document.createElement("canvas");
        c.width = px;
        c.height = px;
        const g = c.getContext("2d", { willReadFrequently: true });
        g.fillStyle = "#ffffff";
        g.fillRect(0, 0, px, px);
        g.drawImage(img, 0, 0, px, px);
        return g.getImageData(0, 0, px, px).data;
      };
      // svgs: 역할마다(층 차례, 아래 → 위) 그 역할만 검정으로 그린 그림. 띠의 칸 k 의 알파는 위 층들이 남긴 몫으로 나눈 값.
      window.__strip = async (svgs, px) => {
        const n = svgs.length;
        const w = [];
        for (let k = 0; k < n; k++) {
          const d = await window.__raster(svgs[k], px);
          const wk = new Float64Array(px * px);
          for (let i = 0; i < px * px; i++) wk[i] = (255 - d[i * 4]) / 255;
          w.push(wk);
        }
        const c = document.createElement("canvas");
        c.width = px * n;
        c.height = px;
        const g = c.getContext("2d");
        const out = g.createImageData(px * n, px);
        for (let y = 0; y < px; y++) {
          for (let x = 0; x < px; x++) {
            const i = y * px + x;
            let above = 0;
            for (let k = n - 1; k >= 0; k--) {
              const rest = 1 - above;
              const a = rest <= 1e-6 ? 0 : Math.min(1, Math.max(0, w[k][i] / rest));
              above += w[k][i];
              out.data[(y * px * n + k * px + x) * 4 + 3] = Math.round(a * 255);
            }
          }
        }
        g.putImageData(out, 0, 0);
        return c.toDataURL("image/png").split(",")[1];
      };
      window.__alphaOf = async (b64) => {
        const img = new Image();
        img.src = "data:image/png;base64," + b64;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const g = c.getContext("2d", { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data;
        const a = new Uint8Array(c.width * c.height);
        for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3];
        return { w: c.width, h: c.height, a: Array.from(a) };
      };
    });
    return await fn(page);
  } finally {
    await browser.close();
  }
}

export async function renderRasters(catalog, parts) {
  const strokes = strokesOf(catalog);
  const sides = sidesOf(catalog);
  const out = {};
  await withPage(async (page) => {
    for (const o of catalog.objets) {
      for (const size of Object.values(SIZE_OF_TIER)) {
        const px = sides[size] * RASTER_SCALE;
        const svgs = LAYERS.map((role) => roleSvg(parts[o.name], role, strokes[size], px));
        const b64 = await page.evaluate(([s, p]) => window.__strip(s, p), [svgs, px]);
        out[rasterFile(o.name, size)] = Buffer.from(b64, "base64");
      }
    }
  });
  return out;
}

/** 잘림 · 층 이음 · 커밋된 래스터와의 차이를 잰다. 문제 목록과 잰 값을 돌려준다. */
export async function measure(catalog, parts, committed) {
  const strokes = strokesOf(catalog);
  const sides = sidesOf(catalog);
  const problems = [];
  const numbers = { clipInkPx: 0, clipChecks: 0, seamMaxDiff: 0, seamMeanDiff: 0, rasterMaxMeanDiff: 0, rasterMaxOver16: 0 };
  // 잘림: 사방 16 여백을 둔 캔버스에 단마다의 선 굵기로 그려, 64 격자 밖에 잉크가 한 점도 없는지 본다.
  // 32 · 56 · 64 · 96 은 모두 같은 viewBox 를 줄이거나 늘린 것이라, 잘림은 크기 단의 선 굵기로만 갈린다(64 는 중간 단 범위 40 ~ 64).
  const UNIT = 6;
  const PAD = 16;
  const SIZE_FOR_PX = { 32: "small", 56: "medium", 64: "medium", 96: "large" };
  await withPage(async (page) => {
    for (const o of catalog.objets) {
      for (const [display, size] of Object.entries(SIZE_FOR_PX)) {
        const px = (64 + PAD * 2) * UNIT;
        const svg = svgText(parts[o.name], {
          stroke: strokes[size],
          px,
          viewBox: -PAD + " " + -PAD + " " + (64 + PAD * 2) + " " + (64 + PAD * 2),
          paint: () => "#000000",
        });
        const outside = await page.evaluate(
          async ([s, p, lo, hi]) => {
            const d = await window.__raster(s, p);
            let n = 0;
            for (let y = 0; y < p; y++) {
              for (let x = 0; x < p; x++) {
                if (x >= lo && x < hi && y >= lo && y < hi) continue;
                if (d[(y * p + x) * 4] < 250) n++;
              }
            }
            return n;
          },
          [svg, px, PAD * UNIT, (PAD + 64) * UNIT]
        );
        numbers.clipChecks += 1;
        numbers.clipInkPx += outside;
        if (outside > 0) problems.push(o.name + " " + display + "px(" + size + "): 64 격자 밖 잉크 " + outside + "px");
      }
    }
    // 층 이음: 띠 래스터의 세 층을 팔레트 색으로 겹친 것과, 같은 색으로 바로 그린 그림을 캔버스 바탕 위에서 견준다.
    // 밝게 · 어둡게 두 팔레트. 층 알파가 보이는 몫을 정확히 다시 내므로 남는 것은 8비트 반올림뿐이다(허용 평균 0.5 · 최대 8,
    // 0 ~ 255 척도). 층 차례를 바꾸거나, 위 층 몫으로 나누지 않거나, 칸을 어긋내면 가장자리에서 수십으로 뛴다.
    const PALETTES = {
      light: { bg: "#efedea", ink: "#16171b", paper: "#fffefc", accent: "#c2410c" },
      dark: { bg: "#171a20", ink: "#f1f1f3", paper: "#1b1e25", accent: "#ff8a4c" },
    };
    for (const o of catalog.objets) {
      for (const size of Object.values(SIZE_OF_TIER)) {
        const px = sides[size] * RASTER_SCALE;
        const svgs = LAYERS.map((role) => roleSvg(parts[o.name], role, strokes[size], px));
        const strip = await page.evaluate(([s, p]) => window.__strip(s, p), [svgs, px]);
        for (const [scheme, pal] of Object.entries(PALETTES)) {
          const direct = svgText(parts[o.name], { stroke: strokes[size], px, paint: (r) => pal[r] });
          const r = await page.evaluate(
            async ([b64, dsvg, p, colors, order]) => {
              const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
              const { a } = await window.__alphaOf(b64);
              const n = order.length;
              const bg = hex(colors.bg);
              const comp = new Float64Array(p * p * 3);
              for (let i = 0; i < p * p; i++) comp.set(bg, i * 3);
              for (let k = 0; k < n; k++) {
                const c = hex(colors[order[k]]);
                for (let y = 0; y < p; y++) {
                  for (let x = 0; x < p; x++) {
                    const i = y * p + x;
                    const al = a[y * p * n + k * p + x] / 255;
                    for (let j = 0; j < 3; j++) comp[i * 3 + j] = comp[i * 3 + j] * (1 - al) + c[j] * al;
                  }
                }
              }
              const img = new Image();
              img.src = "data:image/svg+xml;base64," + btoa(dsvg);
              await img.decode();
              const cv = document.createElement("canvas");
              cv.width = p;
              cv.height = p;
              const g = cv.getContext("2d", { willReadFrequently: true });
              g.fillStyle = colors.bg;
              g.fillRect(0, 0, p, p);
              g.drawImage(img, 0, 0, p, p);
              const dd = g.getImageData(0, 0, p, p).data;
              let max = 0;
              let sum = 0;
              for (let i = 0; i < p * p; i++) {
                for (let j = 0; j < 3; j++) {
                  const diff = Math.abs(comp[i * 3 + j] - dd[i * 4 + j]);
                  if (diff > max) max = diff;
                  sum += diff;
                }
              }
              return { max, mean: sum / (p * p * 3) };
            },
            [strip, direct, px, pal, LAYERS]
          );
          numbers.seamMaxDiff = Math.max(numbers.seamMaxDiff, Math.round(r.max));
          numbers.seamMeanDiff = Math.max(numbers.seamMeanDiff, Number(r.mean.toFixed(3)));
          if (r.mean > 0.5 || r.max > 8) {
            problems.push(o.name + " " + size + " " + scheme + ": 층을 겹친 그림이 바로 그린 그림과 다르다(평균 " + r.mean.toFixed(2) + ", 최대 " + Math.round(r.max) + ")");
          }
        }
      }
    }
    // 커밋된 래스터: 다시 뜬 것과 알파를 견준다(Chromium 판이 달라도 견디게 허용 폭을 둔다).
    if (committed) {
      for (const o of catalog.objets) {
        for (const size of Object.values(SIZE_OF_TIER)) {
          const file = rasterFile(o.name, size);
          const px = sides[size] * RASTER_SCALE;
          const path = join(PHONE_ART_DIR, file);
          if (!existsSync(path)) {
            problems.push(file + ": 커밋된 래스터가 없다");
            continue;
          }
          const svgs = LAYERS.map((role) => roleSvg(parts[o.name], role, strokes[size], px));
          const fresh = await page.evaluate(([s, p]) => window.__strip(s, p), [svgs, px]);
          const [a, b] = await Promise.all([
            page.evaluate((x) => window.__alphaOf(x), fresh),
            page.evaluate((x) => window.__alphaOf(x), readFileSync(path).toString("base64")),
          ]);
          if (a.w !== b.w || a.h !== b.h) {
            problems.push(file + ": 크기 " + b.w + "×" + b.h + ", 기대 " + a.w + "×" + a.h);
            continue;
          }
          let sum = 0;
          let over = 0;
          for (let i = 0; i < a.a.length; i++) {
            const diff = Math.abs(a.a[i] - b.a[i]);
            sum += diff;
            if (diff > 16) over++;
          }
          const mean = sum / a.a.length;
          const frac = over / a.a.length;
          numbers.rasterMaxMeanDiff = Math.max(numbers.rasterMaxMeanDiff, Number(mean.toFixed(3)));
          numbers.rasterMaxOver16 = Math.max(numbers.rasterMaxOver16, Number(frac.toFixed(5)));
          if (mean > 1 || frac > 0.005) {
            problems.push(file + ": 원본에서 다시 뜬 것과 다르다(평균 " + mean.toFixed(2) + ", 16 넘게 다른 픽셀 " + (frac * 100).toFixed(2) + "%)");
          }
        }
      }
    }
  });
  return { problems, numbers };
}

/** 검수 시트: 스무 개 × 세 크기 × 밝게 · 어둡게. 색은 앱 토큰의 밝게 · 어둡게 값(--ink · --surface · --signal). */
export async function renderSheet(catalog, parts, dir) {
  const strokes = strokesOf(catalog);
  const sides = sidesOf(catalog);
  const THEMES = {
    light: { bg: "#efedea", card: "#fffefc", ink: "#16171b", paper: "#fffefc", accent: "#c2410c", text: "#5a5c64" },
    dark: { bg: "#171a20", card: "#1b1e25", ink: "#f1f1f3", paper: "#1b1e25", accent: "#ff8a4c", text: "#a4a7b0" },
  };
  mkdirSync(dir, { recursive: true });
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  try {
    for (const [theme, t] of Object.entries(THEMES)) {
      const cells = catalog.objets
        .map((o) => {
          const arts = Object.values(SIZE_OF_TIER)
            .map((size) => {
              const svg = svgText(parts[o.name], { stroke: strokes[size], px: sides[size], paint: (r) => t[r] });
              return '<span class="slot" style="width:' + sides[size] + "px;height:" + sides[size] + 'px">' + svg + "</span>";
            })
            .join("");
          return '<figure><div class="arts">' + arts + "</div><figcaption>" + o.name + (o.catalogOnly ? " · 카탈로그 전용" : "") + "</figcaption></figure>";
        })
        .join("");
      const html =
        '<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>body{margin:0;padding:16px;background:' + t.bg +
        ";font:12px -apple-system,sans-serif;color:" + t.text + "}main{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}" +
        "figure{margin:0;background:" + t.card + ";border-radius:12px;padding:12px}.arts{display:flex;align-items:flex-end;gap:12px}" +
        ".slot{display:block;overflow:hidden;outline:1px dashed " + t.text + "55}.slot svg{display:block;width:100%;height:100%}figcaption{margin-top:8px}</style></head><body><main>" +
        cells + "</main></body></html>";
      const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 2 });
      await page.setContent(html);
      await page.screenshot({ path: join(dir, "objets-sheet-" + theme + ".png"), fullPage: true });
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

// ---- 실행 ------------------------------------------------------------------------

function readCommittedRasters(catalog) {
  const out = {};
  for (const o of catalog.objets) {
    for (const size of Object.values(SIZE_OF_TIER)) {
      const path = join(PHONE_ART_DIR, rasterFile(o.name, size));
      if (existsSync(path)) out[rasterFile(o.name, size)] = readFileSync(path);
    }
  }
  return out;
}

function checkText(catalog, svgs, parts) {
  const want = {
    [WEB_OUT]: buildWebModule(catalog, parts),
    [PHONE_OUT]: buildPhoneModule(catalog),
    [PHONE_MANIFEST]: buildManifest(catalog, svgs, readCommittedRasters(catalog)),
  };
  const stale = [];
  for (const [path, text] of Object.entries(want)) {
    const have = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (have !== text) stale.push(path.slice(REPO_ROOT.length + 1));
  }
  return stale;
}

async function main(argv) {
  const { catalog, svgs } = readSource();
  const parts = parseAll(catalog, svgs);
  if (argv.includes("--sheet")) {
    const dir = argv[argv.indexOf("--sheet") + 1];
    if (!dir) throw new Error("--sheet <폴더>");
    await renderSheet(catalog, parts, resolve(dir));
    console.log("objets: 시트 → " + resolve(dir));
    return 0;
  }
  if (argv.includes("--check-text") || argv.includes("--check")) {
    const stale = checkText(catalog, svgs, parts);
    if (stale.length > 0) {
      console.error("objets: 원본과 어긋난 생성물 — 「" + REGENERATE + "」 로 다시 만든다\n  " + stale.join("\n  "));
      return 1;
    }
    if (argv.includes("--check-text")) {
      console.log("objets: 글 생성물 " + catalog.objets.length + "개 이름, 원본과 같다");
      return 0;
    }
    const { problems, numbers } = await measure(catalog, parts, true);
    console.log("objets: " + JSON.stringify(numbers));
    if (problems.length > 0) {
      console.error("objets: 문제 " + problems.length + "건\n  " + problems.join("\n  "));
      return 1;
    }
    console.log("objets: 래스터 · 잘림 · 층 이음 통과");
    return 0;
  }
  const rasters = await renderRasters(catalog, parts);
  mkdirSync(PHONE_ART_DIR, { recursive: true });
  for (const [file, bytes] of Object.entries(rasters)) writeFileSync(join(PHONE_ART_DIR, file), bytes);
  writeFileSync(WEB_OUT, buildWebModule(catalog, parts));
  writeFileSync(PHONE_OUT, buildPhoneModule(catalog));
  writeFileSync(PHONE_MANIFEST, buildManifest(catalog, svgs, rasters));
  const { problems, numbers } = await measure(catalog, parts, false);
  console.log("objets: 이름 " + catalog.objets.length + "개, 래스터 " + Object.keys(rasters).length + "장 · " + JSON.stringify(numbers));
  if (problems.length > 0) {
    console.error("objets: 문제 " + problems.length + "건\n  " + problems.join("\n  "));
    return 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    }
  );
}
