import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CANVAS_STOPS,
  COLOR_ROLES,
  DEFAULT_THEME_ID,
  DERIVED_ROLES,
  SIGNAL_MIN_DISTANCE,
  THEMES,
} from "@momo/core/design/themes";

import {
  readComposedTokensCss,
  readSharedTokensCss,
} from "../../scripts/lib/cssSource.mjs";

/**
 * The Dawn palette is not "checked by eye". tokens.css is parsed here and every
 * foreground/surface pair is measured with the WCAG 2.1 relative-luminance
 * formula, in BOTH schemes. If someone retunes a hex and drops below AA, this
 * test fails before the pixel ever ships (MOMO-597 / ADR-0133 P1).
 */

const css = readSharedTokensCss();

/**
 * `--name: light-dark(#aaa, #bbb);` -> { name: [light, dark] }.
 *
 * ADR-0189 D6 migration aliases (`--accent: var(--signal);`) resolve to their
 * target's pair, so a legacy name keeps meaning what the screen paints. A name
 * that already has a literal pair keeps it: an alias never overwrites a value.
 */
export function parseLightDarkTokens(source: string): Record<string, [string, string]> {
  const out: Record<string, [string, string]> = {};
  const re =
    /--([a-z0-9-]+):\s*light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)/gi;
  for (const m of source.matchAll(re)) out[m[1]] = [m[2], m[3]];
  const aliases = [...source.matchAll(/--([a-z-]+):\s*var\(--([a-z-]+)\);/g)];
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [, name, target] of aliases) {
      if (!out[name] && out[target]) out[name] = out[target];
    }
  }
  return out;
}

const TOKENS = parseLightDarkTokens(css);

/**
 * `--scrim` is the one token that is not opaque, so the generic parser above
 * cannot see it and the pairs it produces cannot describe it. It gets its own
 * reader: `light-dark(rgba(r,g,b,a), rgba(r,g,b,a))` — the form core emits
 * (ADR-0189 D5) — or the older `rgb(r g b / a)`.
 */
function parseScrim(source: string): [ScrimLayer, ScrimLayer] {
  const rgba = String.raw`rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*[,/]\s*([\d.]+)\s*\)`;
  const m = source.match(
    new RegExp(String.raw`--scrim:\s*light-dark\(\s*${rgba}\s*,\s*${rgba}\s*\)`)
  );
  if (!m) throw new Error("--scrim missing from tokens.css, or not light-dark(rgba(...), rgba(...))");
  const layer = (o: number): ScrimLayer => ({
    rgb: [Number(m[o]), Number(m[o + 1]), Number(m[o + 2])],
    alpha: Number(m[o + 3]),
  });
  return [layer(1), layer(5)];
}

interface ScrimLayer {
  rgb: [number, number, number];
  alpha: number;
}

const SCRIM = parseScrim(css);

function channels(hex: string): [number, number, number] {
  const v = hex.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
}

function linearize(hex: string): [number, number, number] {
  return channels(hex).map((c) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  ) as [number, number, number];
}

function luminance(hex: string): number {
  const [r, g, b] = linearize(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function luminanceRGB([r, g, b]: [number, number, number]): number {
  const [lr, lg, lb] = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

/** What the browser actually paints: source-over alpha blending in sRGB. */
function composite(layer: ScrimLayer, hex: string): [number, number, number] {
  const under = channels(hex).map((c) => c * 255);
  return under.map(
    (c, i) => layer.rgb[i] * layer.alpha + c * (1 - layer.alpha)
  ) as [number, number, number];
}

/** The two OKLab opponent axes. Hue is their angle, chroma their length. */
function oklabAB(hex: string): [number, number] {
  const [r, g, b] = linearize(hex);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** OKLab hue angle in degrees, used to police hue families (AI-tell bans). */
export function hueAngle(hex: string): number {
  const [A, B] = oklabAB(hex);
  return (((Math.atan2(B, A) * 180) / Math.PI) + 360) % 360;
}

/**
 * OKLab chroma: how colorful a token is, independent of how light it is.
 *
 * This is the ruler for the risk hierarchy (MOMO-641). Luminance contrast
 * cannot order status tokens once they all clear AA by a wide margin: the dark
 * `--danger` that shipped before this measured 10.55:1 on `--surface` against
 * `--warn`'s 8.03:1 and still read as the quieter of the two, because it was a
 * pale pink (C 0.068) standing next to a saturated yellow (C 0.141). At equal
 * legibility the eye ranks by colorfulness, so that is what is measured here,
 * with the AA table above kept as the floor underneath it.
 */
export function chroma(hex: string): number {
  return Math.hypot(...oklabAB(hex));
}

/** Accent fill must outrank the destructive fill (MOMO-642 R1 H-2). */
export const ACCENT_DANGER_FILL_CHROMA_RATIO_MIN = 1.15;
/** Two fills on one screen stay different colours. */
export const ACCENT_DANGER_FILL_DELTA_E_MIN = 0.08;
export const AGENT_HUE_GAP_MIN = 90;
export const AGENT_DELTA_E_MIN = 0.08;

/** Shortest angular distance between two hues, in degrees. */
export function hueGap(a: string, b: string): number {
  const d = Math.abs(hueAngle(a) - hueAngle(b)) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Perceptual distance in OKLab. Chroma orders two tones; this says whether they
 * are still two tones at all. Quieting the destructive fill (MOMO-642 R1 H-2)
 * moves it TOWARD the accent on the one axis the order is measured on, so the
 * order has to be bought without merging the two fills into one colour.
 */
export function deltaE(a: string, b: string): number {
  const [aA, aB] = oklabAB(a);
  const [bA, bB] = oklabAB(b);
  return Math.hypot(oklabL(a) - oklabL(b), aA - bA, aB - bB);
}

/** OKLab lightness, the third axis deltaE needs. */
function oklabL(hex: string): number {
  const [r, g, b] = linearize(hex);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const SCHEMES = [
  { name: "light", index: 0 },
  { name: "dark", index: 1 },
] as const;

/** Surfaces any body text can land on. */
export const SURFACES = [
  "surface",
  "surface-muted",
  "sheet",
  "pane",
  "canvas-top",
  "canvas-mid",
  "canvas-bottom",
  "surface-raised",
  "surface-sidebar",
  "surface-hover",
  "surface-pressed",
  "accent-soft",
  "agent-soft",
  "muted-soft",
  "ok-soft",
  "warn-soft",
  "danger-soft",
] as const;

/**
 * 어느 그릇이 어느 행 바탕 위에 서는가 — 닫힌 표 (#1515 · #1516).
 *
 * `CONTROL_SURFACES` 와 같은 성질의 표다: 「어디에 설 수 있는가」를 사람의 기억이
 * 아니라 값으로 지킨다. 그리고 **그릇마다 목록이 다르다** — 이 표가 전역 목록
 * 하나였다면 실제로는 만나지 않는 쌍에 바닥을 요구하게 되고, 그 요구를 맞추려고
 * 토큰을 조율하는 것은 화면에 없는 문제를 위해 값을 망치는 일이다.
 *
 *   `muted-soft`  원장의 칩(수명주기·단계 행)이 드는 톤 없는 그릇. 네 표면 전부에
 *                 선다 — 목록·상세의 기본 바탕(`--surface`), 가리킨·펼친 행
 *                 (`--surface-hover`), 눌린 본문 행(`--surface-pressed`),
 *                 선택된 관제 줄(`--accent-soft`), 그리고
 *                 미리보기 패널(`--surface-raised`, 단계 행 칩이 그 위에 선다).
 *   톤 그릇 셋    측정을 나르는 검증 칩이 드는 그릇. 이 칩이 서는 자리는 목록 행
 *                 (`WorkPanel` 의 두 목록)과 상세의 카드뿐이다. **관제 줄에는 이
 *                 칩이 서지 않는다** — #1514 D2 가 그 행의 셋째 줄에 칩이 들어갈
 *                 자리가 없다고 실측하고 되돌린 결정이고, 그래서 `--accent-soft`
 *                 (그 행의 선택 바탕)는 이 셋의 목록에 없다.
 *
 * 칩을 새 표면에 세우면 해당 줄을 늘려야 하고, 그러면 그 표면에서도 그릇이
 * 살아남는지를 아래 단정이 즉시 묻는다. 늘리지 않고 세우면 #1514 H-2 가 다시 조용히
 * 산다 — 그때도 이 파일은 전부 초록이었다. 관제 줄에 검증 칩을 세우는 후속이 온다면
 * `--accent-soft` 를 톤 그릇 줄에 더해야 하고, 라이트 `danger-soft` 가 그 위에서
 * 1.046 이라 **그 순간 이 파일이 빨개진다**. 그것이 이 표의 쓸모다.
 *
 * 그때 값을 조율하는 길이 **없지는 않다** (design-review D1). 브루트포스로 여섯 값이
 * 존재한다 — 예: `#ffeaeb` 은 `--accent-soft` 위에서 1.056 이고 중립 그릇과의 거리도
 * 0.0213 로 바닥을 넘는다. 다만 그 여섯이 전부 `--danger` 의 색상에서 **7.8~14.8도**
 * 떨어져 있고, 색상 가족을 5도로 조이면 해집합이 빈다. 즉 이 조율의 값은 「빨강을
 * 주황 쪽으로 최대 14.5도 밀기」이고, **칩이 서지도 않는 표면 하나를 위해 지불할 값이
 * 아니다.** 지금 1.046 을 그대로 두는 것은 불가능해서가 아니라 그 거래를 거절한
 * 것이다 — 실제로 관제 줄에 칩이 서는 날이 오면 그때 이 문단을 다시 읽고 정하면 된다.
 */
export const CHIP_VESSEL_SURFACES = [
  ["muted-soft", ["surface", "surface-hover", "accent-soft", "surface-raised", "surface-pressed"]],
  ["ok-soft", ["surface", "surface-hover", "surface-raised", "surface-pressed"]],
  ["warn-soft", ["surface", "surface-hover", "surface-raised", "accent-soft", "surface-pressed"]],
  ["danger-soft", ["surface", "surface-hover", "surface-raised", "surface-pressed"]],
] as const;

/**
 * 그릇이 자기 톤에 매인다 (#1516).
 *
 * 대비와 거리는 「그릇이 보이는가」를 재지만 「**옳은** 그릇인가」는 재지 않는다.
 * `--ok-soft` 를 붉게 칠해도 위 단정은 전부 초록이다 — 그러면 통과한 게이트가 붉은
 * 그릇에 초록 잉크로 서고, 그 조합은 사람이 다시 스크린샷을 뜰 때만 잡힌다.
 * `--danger-fill` 이 위험 색상 가족을 벗어나지 못하게 한 단정과 같은 자다.
 */
export const TONE_VESSELS = [
  ["ok-soft", "ok"],
  ["warn-soft", "warn"],
  ["danger-soft", "danger"],
] as const;

/**
 * 나란히 선 두 그릇이 서로 다른 재료여야 하는 바닥.
 *
 * 한 행에 원장의 칩(중립 그릇)과 측정의 칩(톤 그릇)이 함께 선다. 둘이 한 평면
 * (라이트 휘도 .85~.87 · 다크 .028~.029)에 서므로 명도로는 갈리지 않고, 갈리는 축은
 * 색상뿐이다. 실측 최소는 라이트 danger 쌍의 0.0203 이다 — sRGB 에서 이 명도의
 * 빨강이 채도를 다 사지 못해 가장 좁다.
 */
export const CHIP_VESSEL_MIN_SIBLING_DISTANCE = 0.02;

/**
 * 그릇이 행 바탕에서 살아남았다고 말할 수 있는 바닥.
 *
 * 두 자를 함께 건다. 대비(1.05)만 걸면 「대비는 넘는데 눈에는 같은 회색」이
 * 통과하고, 거리(0.02)만 걸면 명도가 거의 같은 쌍이 통과한다. 두 값 모두 이
 * 팔레트의 실측에서 나왔다: 라이트 --surface 위가 최악이고 1.061 / 0.0207 이다.
 * 고치기 전 --surface-hover 위의 그 칩은 1.000 / 0.0000 이었다.
 */
export const CHIP_VESSEL_MIN_CONTRAST = 1.05;
export const CHIP_VESSEL_MIN_DISTANCE = 0.02;

/**
 * 눌린 행(`--surface-pressed`)이 다른 재료여야 하는 면 (#2000 B-1). OKLab 거리 ≥ 0.02.
 * 고른 줄(`--accent-soft`)은 #8107부터 같은 면이라 여기 없다: 고른 줄을 누르면 `--muted-soft`로 한 단 더 가고, 그 둘의 거리는
 * `CHIP_VESSEL_SURFACES`의 `muted-soft` 줄이 잰다.
 */
export const PRESSED_DISTINCT_FROM = [
  "surface-hover",
  "muted-soft",
  "ok-soft",
  "warn-soft",
  "danger-soft",
  "agent-soft",
  "surface",
  "surface-raised",
  "surface-sidebar",
] as const;

/** Foregrounds that render text or meaningful glyphs. */
export const FOREGROUNDS = [
  "ink",
  "ink-muted",
  // ADR-0189 D6: 신호의 **글자**는 --signal-text 다. --signal(=--accent)은 점·막대·
  // 링의 비텍스트 색이라 3:1 을 진다(아래 "signal marks meet 3:1"). `text-accent`
  // 로 글자를 칠하던 자리는 DS2-1 이 `text-signal-text` 로 옮겼다.
  "signal-text",
  "agent",
  "danger",
  "ok",
  "warn",
] as const;

/**
 * 어느 전경이 어느 면에 서는가 — 닫힌 표 (DS2-1 #2713).
 *
 * 앞 판은 FOREGROUNDS × SURFACES 전역 곱이었다. `CHIP_VESSEL_SURFACES` 산문이 이미
 * 경고한 모양이다: 「실제로는 만나지 않는 쌍에 바닥을 요구하게 되고, 그 요구를
 * 맞추려고 토큰을 조율하는 것은 화면에 없는 문제를 위해 값을 망치는 일」. 잉크 둘은
 * 여전히 모든 면에 선다. 톤 글자는 아래 두 면을 뺀 모든 면에 선다.
 *
 *   `surface-pressed`  누르는 동안(수십 ms)만 칠해지는 채움이다. 그 위 톤 글자는
 *                      없다(잉크 둘은 여기서도 잰다).
 *   `muted-soft`       톤 없는 칩 그릇. core 가 이 그릇 위 잉크 둘만 보장한다. 그 위에
 *                      서는 톤 글자는 원장 칩의 둘뿐이다 — `SESSION_STATUS_CLASS`
 *                      (running=warn · orphaned=신호)와 ADE 서랍의 같은 두 칸. 그래서
 *                      이 그릇에는 warn·signal-text 만 재고, 다른 톤을 여기 세우면
 *                      이 표에 줄을 더해야 한다(새 줄은 곧바로 재진다).
 *   `accent-soft`      고른 줄. 톤 글자를 잉크 쪽으로 옮겨 다시 묶는다(tokens.css 「고른 줄」 #8107). 묶은 값은
 *                      `themes/derivedCatalog.contract.test.ts`가 63 테마 · 모드에서 잰다.
 */
const TONE_HOST_EXCLUDED = ["surface-pressed", "muted-soft", "accent-soft"] as const;
export const MUTED_SOFT_TONES = ["warn", "signal-text"] as const;

/** 어느 전경이 어느 면에 서는가(위 닫힌 표). 카탈로그 시험(`themes/derivedCatalog.contract.test.ts`)도 같은 표를 읽는다. */
export function foregroundHosts(fg: string): readonly string[] {
  if (fg === "ink" || fg === "ink-muted") return SURFACES;
  const hosts: string[] = SURFACES.filter(
    (bg) => !(TONE_HOST_EXCLUDED as readonly string[]).includes(bg)
  );
  if ((MUTED_SOFT_TONES as readonly string[]).includes(fg)) hosts.push("muted-soft");
  return hosts;
}

/**
 * Surfaces a bordered control (input, `<select>`, outline button) may sit on.
 *
 * The two tinted surfaces are deliberately absent: `--line-strong` lands at
 * 2.90:1 on `--accent-soft` and 2.94:1 on `--agent-soft` in dark, under the 3:1
 * non-text minimum. They carry TEXT, which the 4.5:1 assertion above already
 * covers. The membership test below turns that into a measured fact instead of
 * something a reviewer has to remember: file a surface in the wrong list, or
 * improve a token without moving it, and it fails.
 *
 * 이 산문은 「그리고 아웃라인을 인 것은 아무것도 없다」로 끝났었다. 그 문장이
 * 거짓이 되는 순간을 이 레포가 한 번 겪었다 (design-review #1937 R2 M-1):
 * 사이드바 행의 「메뉴 열림」 표식이 하필 `--accent-soft` 위에 인셋 아웃라인을
 * 세웠고, 고른 색이 `--line-strong` 이었다 — 위 두 숫자가 그 결함의 값이다.
 * 컨트롤 경계 분류는 그대로다(그 표식은 컨트롤이 아니라 일시적 상태 표시다).
 * 대신 그 표식이 자기 바닥 위에서 3:1 을 넘는지를 아래 「행 메뉴 열림 표식」이
 * **컴포넌트의 클래스에서 토큰 이름을 읽어** 잰다. 산문이 지키던 자리를 자가
 * 이어받았다.
 */
export const CONTROL_SURFACES = [
  "surface",
  "surface-muted",
  "sheet",
  "pane",
  "canvas-top",
  "canvas-mid",
  "canvas-bottom",
  "surface-raised",
  "surface-sidebar",
  "surface-hover",
  "agent-soft",
  "ok-soft",
] as const;
// ADR-0189 D6 이후 테두리를 진 컨트롤은 텍스트 입력 그릇뿐이고, core 가
// --line-strong 을 「입력이 설 수 있는 모든 면」(표면·보조 면·시트·바닥 정지점)에서
// 3:1 로 골랐다. 그 목록이 위 일곱이다. `--surface-pressed` 는 빠졌다: 누르는
// 순간의 채움이지 입력 칸이 놓이는 바닥이 아니고, 새벽하늘 라이트에서 2.98 이다.
// `--accent-soft` 도 같은 면이라 빠졌고(#8107), 그 위의 테두리는 다시 묶은 값으로 선다. `--agent-soft`·`--ok-soft` 는 들어왔다:
// 새벽하늘에서 둘 다 3:1 을 넘는다(라이트 3.17·3.34 · 다크 3.25·3.05). 표는 숫자를 따른다.
// warn-soft·danger-soft·muted-soft 는 다크에서 2.99·2.97·3.08(라이트 2.79)로 밖이다.

function pick(token: string, index: 0 | 1): string {
  const pair = TOKENS[token];
  if (!pair) throw new Error(`token --${token} missing from tokens.css`);
  return pair[index];
}

/**
 * 행 메뉴의 「열림」 표식이 서는 **세** 바닥.
 *
 * 인셋 아웃라인 밑에 실제로 깔리는 색이 세 가지다:
 *   · `--surface-hover` — 열린 트리거 자신의 채움(`data-[state=open]:bg-…`).
 *     비활성 행에서는 이것이 바닥이다(실측 `spanBg` / 링크는 투명).
 *   · `--accent-soft` — **지금 열려 있는 채널**의 행. 알파가 없어 위 채움을
 *     덮는다. design-review #1937 R2 M-1 이 잡은 자리다.
 *   · `--surface-sidebar` — 그 둘이 어느 것도 칠해지지 않은 열의 바탕.
 *
 * 세 칸으로 적는 것이 이 가드의 이름값이다: 재는 값이 「실제 바닥」이므로 목록도
 * 실제 바닥이어야 한다 (design-review #1937 R3 N-2).
 */
const ROW_MENU_MARKER_SURFACES = [
  // DS2-6 (#2718): 사이드바는 바탕이 없고 창 바닥(그라데이션 세 정지점) 위에
  // 선다. 지금 열린 채널의 행은 흰 면(`sidebar-row-selected` = --surface)이다
  // (owner 결정 2026-09-26: 선택을 호박색으로 칠하지 않는다).
  "canvas-top",
  "canvas-mid",
  "canvas-bottom",
  "surface-hover",
  "surface",
] as const;

const ROW_MENU_TRIGGER_SOURCE = readFileSync(
  new URL("../features/sidebar/SidebarRowContextMenu.tsx", import.meta.url),
  "utf8"
);

/**
 * 출하되는 클래스 목록에서 표식의 **선 색 토큰 이름**을 읽는다.
 *
 * 이름을 여기 적어 두지 않는 이유가 이 단정의 전부다: 앞 회전은 대비를
 * **주석으로** 주장했고("어느 표면 위에서도 3:1"), 그 주장은 거짓이었으며 반례는
 * 바로 위 `CONTROL_SURFACES` 산문에 소수점까지 적혀 있었다. 사본을 두면 사본이
 * 거짓말하므로, 색을 바꾸면 이 시험이 **새 색을** 재고 표식을 지우면 터진다.
 */
function rowMenuMarkerToken(): string {
  const match = /data-\[state=open\]:outline-([a-z-]+)/.exec(
    ROW_MENU_TRIGGER_SOURCE
  );
  if (!match) {
    throw new Error(
      "행 메뉴 열림 표식의 아웃라인 색을 못 찾았다 — 표식을 지웠거나 클래스 꼴이 바뀌었다"
    );
  }
  return match[1];
}

describe("행 메뉴 열림 표식", () => {
  it("두 겹이다 — 불투명한 활성 행이 배경 한 겹을 덮는다", () => {
    expect(ROW_MENU_TRIGGER_SOURCE).toMatch(
      /data-\[state=open\]:bg-surface-hover/
    );
    expect(ROW_MENU_TRIGGER_SOURCE).toMatch(/data-\[state=open\]:outline\b/);
    expect(ROW_MENU_TRIGGER_SOURCE).toMatch(
      /data-\[state=open\]:-outline-offset-1/
    );
  });

  it("선 색이 세 바닥·두 스킴 전부에서 3:1 을 넘는다", () => {
    const token = rowMenuMarkerToken();
    for (const scheme of SCHEMES) {
      for (const surface of ROW_MENU_MARKER_SURFACES) {
        const ratio = contrast(
          pick(token, scheme.index),
          pick(surface, scheme.index)
        );
        expect(
          Number(ratio.toFixed(2)),
          `--${token} on --${surface} (${scheme.name})`
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("나누는 선(--line)은 그 자를 못 넘는다 — 자가 헐겁지 않다", () => {
    // 반례를 함께 잠근다: 위 단정의 초록이 「자가 헐거워서」일 수 없게. 앞 판의
    // 반례(옛 여명 --line-strong 이 다크 --accent-soft 위 2.90)는 새벽하늘에서
    // 3.26 으로 넘어서 반례가 아니게 됐다(DS2-1). 늘 실패해야 하는 색으로 바꾼다.
    for (const scheme of SCHEMES) {
      for (const surface of ROW_MENU_MARKER_SURFACES) {
        expect(
          contrast(pick("line", scheme.index), pick(surface, scheme.index)),
          `--line on --${surface} (${scheme.name})`
        ).toBeLessThan(3);
      }
    }
    expect(rowMenuMarkerToken()).not.toBe("line");
  });

  it("포커스 링과 다른 색·다른 두께다", () => {
    // 포커스 링은 `--accent` 2px 인셋. 표식이 같으면 「캐럿이 여기 있다」와
    // 「이 행의 메뉴가 열려 있다」를 구별할 수 없다.
    expect(rowMenuMarkerToken()).not.toBe("accent");
    expect(ROW_MENU_TRIGGER_SOURCE).toMatch(/data-\[state=open\]:outline-1\b/);
  });
});

/**
 * 드롭 표지가 서는 두 바닥 (BT-5 / #1933).
 *
 * 표식은 두 겹이다 — 자기 채움(`--surface-hover`)과 그 위의 아웃라인. 아웃라인
 * 밑에 실제로 깔리는 색은 그 채움이고, 채움이 칠해지기 전 한 프레임의 바닥은 열
 * 자체(`--surface-sidebar`)다. 위 「행 메뉴 열림 표식」과 같은 규율로, 색 이름은
 * 여기 적지 않고 **출하되는 클래스에서 읽어** 잰다.
 */
const DROP_TARGET_SURFACES = [
  // DS2-6 (#2718): 열 자체의 바탕은 이제 창 바닥의 세 정지점이다.
  "canvas-top",
  "canvas-mid",
  "canvas-bottom",
  "surface-hover",
] as const;

const SECTION_SOURCE = readFileSync(
  new URL("../features/sidebar/SidebarRow.tsx", import.meta.url),
  "utf8"
);
const FOCUS_RING_SOURCE = readComposedTokensCss();

/** `outline-<낱말>` 중 색이 아닌 것들. 꼴(파선)은 위 단정이 따로 잰다. */
const OUTLINE_STYLE_WORDS = new Set([
  "dashed",
  "solid",
  "dotted",
  "double",
  "none",
  "hidden",
  "offset",
]);

function dropTargetToken(): string {
  const found = [
    ...SECTION_SOURCE.matchAll(/data-\[drop-target\]:outline-([a-z-]+)/g),
  ]
    .map((match) => match[1])
    .filter((word) => !OUTLINE_STYLE_WORDS.has(word));
  if (found.length !== 1) {
    throw new Error(
      `드롭 표지의 아웃라인 색을 하나로 못 읽었다: ${JSON.stringify(found)}`
    );
  }
  return found[0];
}

describe("드롭 표지", () => {
  it("색이 아니라 꼴로 포커스 링과 갈린다", () => {
    // 링은 실선 2px `--accent` 이고 배경을 건드리지 않는다. 표식은 같은 색을
    // 쓰되 **파선**이고 채움이 함께 바뀐다 - 드래그 중인 프레임에는 캐럿이 든
    // 행과 받는 섹션이 한 화면에 함께 선다(실캡처).
    expect(SECTION_SOURCE).toMatch(/data-\[drop-target\]:bg-surface-hover/);
    expect(SECTION_SOURCE).toMatch(/data-\[drop-target\]:outline\b/);
    expect(SECTION_SOURCE).toMatch(/data-\[drop-target\]:outline-dashed/);
    expect(SECTION_SOURCE).toMatch(/data-\[drop-target\]:-outline-offset-2/);
    // 링 쪽은 파선이 아니다 - 두 표식이 한 꼴로 수렴하는 날 여기서 터진다.
    expect(FOCUS_RING_SOURCE).not.toMatch(/outline-style:\s*dashed/);
  });

  it("선 색이 두 바닥·두 스킴 전부에서 3:1 을 넘는다", () => {
    const token = dropTargetToken();
    for (const scheme of SCHEMES) {
      for (const surface of DROP_TARGET_SURFACES) {
        const ratio = contrast(
          pick(token, scheme.index),
          pick(surface, scheme.index)
        );
        expect(
          Number(ratio.toFixed(2)),
          `--${token} on --${surface} (${scheme.name})`
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe("Dawn palette", () => {
  it("declares every semantic token exactly once, as light-dark()", () => {
    const expected = [
      ...SURFACES,
      ...FOREGROUNDS,
      "line",
      "line-strong",
      "icon",
      "primary",
      "on-primary",
      "signal",
      "on-signal",
      "signal-soft",
      "on-accent",
      "danger-fill",
      "on-danger-fill",
    ];
    for (const token of expected) expect(TOKENS[token], token).toBeDefined();
  });

  it("carries the core Dawn Sky values, role by role (ADR-0189 D5)", () => {
    // 이 파일의 :root 는 부트 스크립트가 data-palette 를 찍기 전의 답이고, 시험이
    // 읽는 값이다. 원천은 core 다. 한 칸이라도 어긋나면 화면과 시험이 다른 팔레트를
    // 보게 되므로 여기서 한 칸씩 잰다.
    const rootBlock = css.slice(css.indexOf(":root {"), css.indexOf("\n}\n", css.indexOf(":root {")));
    const root = parseLightDarkTokens(rootBlock);
    const { light, dark } = THEMES[DEFAULT_THEME_ID];
    expect(DEFAULT_THEME_ID).toBe("dawnsky");
    const lower = (hex: string) => hex.toLowerCase();
    for (const role of [...COLOR_ROLES, ...DERIVED_ROLES]) {
      const want = [
        lower(role in light.color ? light.color[role as keyof typeof light.color] : light.derived[role as keyof typeof light.derived]),
        lower(role in dark.color ? dark.color[role as keyof typeof dark.color] : dark.derived[role as keyof typeof dark.derived]),
      ];
      expect([role, root[role]], role).toEqual([role, want]);
    }
    CANVAS_STOPS.forEach((stop, i) => {
      expect([stop, root[stop]]).toEqual([stop, [lower(light.canvas[i]), lower(dark.canvas[i])]]);
    });
    // 본문 판은 웹 셸의 값이다: 라이트 surface, 다크 canvas-mid (시안 `.a-main`).
    expect(root.pane).toEqual([lower(light.color.surface), lower(dark.canvas[1])]);
  });

  it("uses no pure black or pure white (warm paper instead)", () => {
    for (const [token, pair] of Object.entries(TOKENS)) {
      for (const hex of pair) {
        expect(hex.toLowerCase(), `${token} -> ${hex}`).not.toBe("#ffffff");
        expect(hex.toLowerCase(), `${token} -> ${hex}`).not.toBe("#000000");
      }
    }
    // The scrim is translucent, so it is a shade, not paint. Dawn Sky's dark
    // scrim is core's `rgba(0,0,0,.55)` (시안 A `--scrim`): a black tint at 55%
    // composites to no pure black on any surface. White stays banned outright.
    for (const layer of SCRIM) {
      expect(layer.rgb.join(","), "scrim tint").not.toBe("255,255,255");
      expect(layer.alpha, "scrim is a translucent shade").toBeLessThan(1);
    }
  });

  // Which surfaces may carry a bordered control is a MEASUREMENT, not a habit.
  // A composition invented in a feature (the composer's routing line painted
  // itself --accent-soft and put a --line-strong `<select>` on top) was invisible
  // to this file because --accent-soft was simply not in the control table. So
  // the table is now closed: every surface is classified, and its class must
  // agree with the numbers in BOTH schemes.
  it("pressed fill is distinct from hover on both schemes (#2000 M-1)", () => {
    for (const scheme of SCHEMES) {
      const pressed = pick("surface-pressed", scheme.index);
      const hover = pick("surface-hover", scheme.index);
      expect(pressed, scheme.name).not.toBe(hover);
      expect(
        deltaE(pressed, hover),
        `--surface-pressed vs --surface-hover (${scheme.name})`
      ).toBeGreaterThanOrEqual(0.02);
    }
  });

  it("pressed is one step further toward ink than hover (#2000 M-2, ADR-0189 D5)", () => {
    // core `deriveRoles` 는 surface → hover → pressed 를 잉크 쪽으로 한 단씩 옮긴다.
    // 라이트에서는 어두워지고, 다크(잉크가 밝다)에서는 밝아진다. 방향이 스킴마다
    // 다른 것이 규칙이고, 「눌림이 hover 보다 surface 에서 멀다」가 두 스킴 공통이다.
    for (const scheme of SCHEMES) {
      const surface = luminance(pick("surface", scheme.index));
      const hover = luminance(pick("surface-hover", scheme.index));
      const pressed = luminance(pick("surface-pressed", scheme.index));
      expect(
        Math.abs(pressed - surface),
        `${scheme.name} pressed L ${pressed.toFixed(4)} vs hover ${hover.toFixed(4)} vs surface ${surface.toFixed(4)}`
      ).toBeGreaterThan(Math.abs(hover - surface));
    }
  });

  it("pressed fill is a different material from every other soft/state fill (#2000 B-1)", () => {
    const others = PRESSED_DISTINCT_FROM;
    for (const scheme of SCHEMES) {
      const pressed = pick("surface-pressed", scheme.index);
      for (const other of others) {
        expect(
          deltaE(pressed, pick(other, scheme.index)),
          `--surface-pressed vs --${other} (${scheme.name}) dE`
        ).toBeGreaterThanOrEqual(0.02);
      }
    }
  });

  it("CHIP_VESSEL_SURFACES names surface-pressed on every vessel (#2000 M-2)", () => {
    for (const [vessel, surfaces] of CHIP_VESSEL_SURFACES) {
      expect(
        [...surfaces],
        `${vessel} row backgrounds`
      ).toContain("surface-pressed");
    }
  });

  // #2000 의 R2·R3 반례(옛 여명 후보 hex 넷)는 DS2-1 에서 걷었다. 그 반례가 지키던
  // 자(두 자·hover 와 다른 재료)는 위 두 단정이 새벽하늘 값으로 계속 잰다.

  it("classifies every surface by whether a bordered control may sit on it", () => {
    for (const bg of SURFACES) {
      const passes = SCHEMES.every(
        (scheme) =>
          contrast(pick("line-strong", scheme.index), pick(bg, scheme.index)) >= 3
      );
      expect(
        passes,
        `--line-strong on ${bg}: ${SCHEMES.map(
          (scheme) =>
            `${scheme.name} ${contrast(
              pick("line-strong", scheme.index),
              pick(bg, scheme.index)
            ).toFixed(2)}`
        ).join(", ")}`
      ).toBe((CONTROL_SURFACES as readonly string[]).includes(bg));
    }
  });

  for (const scheme of SCHEMES) {
    describe(scheme.name, () => {
      it("text tokens meet WCAG AA (4.5:1) on every surface they stand on", () => {
        for (const fg of FOREGROUNDS) {
          for (const bg of foregroundHosts(fg)) {
            const ratio = contrast(
              pick(fg, scheme.index),
              pick(bg, scheme.index)
            );
            expect(
              Number(ratio.toFixed(2)),
              `${fg} on ${bg} (${scheme.name})`
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      });

      it("filled accent and destructive fill carry AA label text", () => {
        expect(
          contrast(pick("on-accent", scheme.index), pick("accent", scheme.index))
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(
            pick("on-danger-fill", scheme.index),
            pick("danger-fill", scheme.index)
          )
        ).toBeGreaterThanOrEqual(4.5);
      });

      it("control borders meet the 3:1 non-text minimum", () => {
        for (const bg of CONTROL_SURFACES) {
          const ratio = contrast(
            pick("line-strong", scheme.index),
            pick(bg, scheme.index)
          );
          expect(
            Number(ratio.toFixed(2)),
            `line-strong on ${bg} (${scheme.name})`
          ).toBeGreaterThanOrEqual(3);
        }
      });

      // 위 단정의 **반쪽**이었다 (#1211 D3). `--line-strong` 이 3:1 을 넘는다는 것은
      // 「강한 선을 쓰면 된다」를 말할 뿐, 「약한 선을 쓰면 안 된다」를 말하지 않는다.
      // 그 둘째 문장이 tokens.css:33 이 선언한 규칙의 실제 내용이고(*"--line
      // separates, --line-strong outlines controls (3:1)"*), 그것이 값으로 참인지는
      // 지금까지 아무 데서도 재지 않았다. 실측 최대는 다크 --surface 위 1.43:1 이다.
      //
      // 이 단정이 없으면 `designSystem.test.ts` 의 컨트롤 프리미티브 규칙이 근거를
      // 잃는다: 「`border-line` 은 컨트롤 경계가 될 수 없다」의 이유가 바로 이 수다.
      it("the separating line never reaches the 3:1 control minimum", () => {
        for (const bg of CONTROL_SURFACES) {
          const ratio = contrast(pick("line", scheme.index), pick(bg, scheme.index));
          expect(
            Number(ratio.toFixed(2)),
            `line on ${bg} (${scheme.name})`
          ).toBeLessThan(3);
        }
      });

      // 파괴 액션의 윤곽은 비파괴 컨트롤의 윤곽보다 **진하다** (#1211 D3).
      //
      // dark1155 M1 이 증명한 실패 양식을 값이 아니라 관계로 닫는다: 비파괴 컨트롤
      // 하나의 경계를 3:1 로 올리는 수리가, 그 옆의 파괴 형제를 화면에서 가장 흐린
      // 선으로 만들었다. 그때 각 값은 개별적으로 옳았고 이 파일의 단정은 전부
      // 초록이었다 — 위계는 어느 한 값의 성질이 아니라 **두 값 사이의 순서**이기
      // 때문이다.
      //
      // 실측(라이트/다크, --surface 위): danger 6.05/7.03 대 line-strong 3.59/3.56.
      it("outlines a destructive control louder than a neutral one", () => {
        for (const bg of CONTROL_SURFACES) {
          const destructive = contrast(pick("danger", scheme.index), pick(bg, scheme.index));
          const neutral = contrast(pick("line-strong", scheme.index), pick(bg, scheme.index));
          expect(
            [bg, destructive > neutral],
            `danger ${destructive.toFixed(2)} vs line-strong ${neutral.toFixed(
              2
            )} on ${bg} (${scheme.name})`
          ).toEqual([bg, true]);
        }
      });

      // The scrim is a direction, not a color: whatever it covers must end up
      // darker, in BOTH schemes. Painting it with --ink passed review by eye in
      // light and inverted in dark (--ink is nearly white there), which is the
      // regression these two assertions exist to make impossible (MOMO-614 R1).
      it("darkens every surface it covers", () => {
        const layer = SCRIM[scheme.index];
        for (const bg of SURFACES) {
          const hex = pick(bg, scheme.index);
          const over = luminanceRGB(composite(layer, hex));
          expect(
            Number(over.toFixed(4)),
            `scrim over ${bg} (${scheme.name})`
          ).toBeLessThanOrEqual(luminance(hex) * 0.7);
        }
      });

      it("leaves the dialog panel brighter than anything it covers", () => {
        const layer = SCRIM[scheme.index];
        const panel = luminance(pick("surface-raised", scheme.index));
        for (const bg of SURFACES) {
          const over = luminanceRGB(composite(layer, pick(bg, scheme.index)));
          expect(
            panel,
            `--surface-raised panel vs scrimmed ${bg} (${scheme.name})`
          ).toBeGreaterThan(over);
        }
      });

      it("separates the agent hue from the human accent hue", () => {
        expect(
          Math.round(
            hueGap(pick("agent", scheme.index), pick("accent", scheme.index))
          ),
          `agent vs accent hue gap (${scheme.name})`
        ).toBeGreaterThanOrEqual(AGENT_HUE_GAP_MIN);
      });

      // The risk hierarchy is an ORDER, not a taste: --danger > --warn >
      // --ink-muted, in both schemes. Five shipping surfaces put two of these
      // tones side by side and would silently invert with the tokens: the app
      // consent dialog and the ToolRow chips under 설정 > 앱, the quota chips
      // and bars under 설정 > 사용량, the AI 연결 체인 status lines, the profile
      // panel's connection bar (warn while connecting, danger while
      // disconnected, and nothing at all while healthy — presence 6b H1), and
      // the presence badge on the same row's avatar (warn = 자리 비움, danger =
      // 방해 금지). Ratios, not bare `>`, so a token that merely ties cannot
      // pass (the old dark danger sat at 0.48x of warn).
      it("ranks danger louder than warn, and warn louder than muted", () => {
        const c = (token: string) => chroma(pick(token, scheme.index));
        expect(
          Number((c("danger") / c("warn")).toFixed(2)),
          `danger vs warn chroma (${scheme.name})`
        ).toBeGreaterThanOrEqual(1.15);
        expect(
          Number((c("warn") / c("ink-muted")).toFixed(2)),
          `warn vs ink-muted chroma (${scheme.name})`
        ).toBeGreaterThanOrEqual(2);
      });

      // The SECOND surface class the chroma ruler governs: action FILLS.
      //
      // The ruler above orders risk tones against each other. It said nothing
      // about the surfaces where --danger was painted as a fill, so the ruler
      // stepped straight over `<Button variant="destructive">` and by its own
      // measurement the destructive secondary outranked the primary action:
      // 설치 해제 (C 0.178 light / 0.166 dark) stood beside 내 사용 허용 (0.136 /
      // 0.134) in 설정 > 앱 상세, at 1.31x and 1.24x. One --danger cannot serve
      // both orders — in dark it must clear warn by 1.15x (C >= 0.162) AND stay
      // under accent (C <= 0.116), an empty interval — so the fill has its own
      // token and its own assertion here (MOMO-642 R1 H-2).
      //
      // Ratios again rather than a bare `>`, for the same reason: a tie is not
      // an order. Applies to every destructive fill in the client, since they
      // all come from the one `destructive` variant.
      //
      // ADR-0189 D6 가 주 행동을 잉크(--primary)로 옮겼다. 잉크에는 채도가 없으므로
      // 「채도로 주 채움이 파괴 채움을 이긴다」는 자는 더는 성립하지 않고, 위계는
      // **명도**가 진다: 주 채움은 그것이 선 면에서 가장 큰 대비(잉크)이고, 파괴
      // 채움은 무채색 잉크 옆에서 유일한 색이라 「다른 종류의 행동」으로 읽힌다.
      // 둘이 같은 종류로 섞이지 않는다는 것은 아래 채도 비(무채색)가 잰다.
      it("ranks the primary action fill above the destructive fill", () => {
        for (const bg of ["surface", "pane", "sheet", "surface-muted"]) {
          const primary = contrast(pick("primary", scheme.index), pick(bg, scheme.index));
          const destructive = contrast(pick("danger-fill", scheme.index), pick(bg, scheme.index));
          expect(
            [bg, primary > destructive],
            `primary ${primary.toFixed(2)} vs danger-fill ${destructive.toFixed(2)} on ${bg} (${scheme.name})`
          ).toEqual([bg, true]);
        }
        expect(
          chroma(pick("primary", scheme.index)),
          `primary is ink, not a hue (${scheme.name})`
        ).toBeLessThanOrEqual(chroma(pick("ink-muted", scheme.index)) + 0.01);
        expect(
          contrast(pick("on-primary", scheme.index), pick("primary", scheme.index)),
          `on-primary label on primary (${scheme.name})`
        ).toBeGreaterThanOrEqual(4.5);
      });

      // Quieter, not merged. Lowering the destructive fill's chroma walks it
      // toward the accent on the very axis the order is read from, so the two
      // fills must stay apart as colours. Measured 0.092 light / 0.131 dark,
      // both WIDER than the 0.073 / 0.122 the two had before the split.
      //
      // DS2-1: 비교 상대가 이제 신호(--signal, 안 읽음 배지)다. 바닥은 ADR-0189 D2·D3 의
      // OKLab 0.07(core `SIGNAL_MIN_DISTANCE`)이고, 새벽하늘은 0.082 / 0.078 이다.
      it("keeps the destructive fill a different colour from the signal", () => {
        expect(
          Number(
            deltaE(
              pick("danger-fill", scheme.index),
              pick("signal", scheme.index)
            ).toFixed(3)
          ),
          `danger-fill vs signal deltaE (${scheme.name})`
        ).toBeGreaterThanOrEqual(SIGNAL_MIN_DISTANCE);
      });

      // ...and still recognisably the risk colour. A fill allowed to drift out
      // of the --danger hue family would satisfy both assertions above by
      // ceasing to look destructive, which is the cheapest way to pass this
      // file and the worst way to ship. The floor under "quieter" is the same
      // one --warn already stands on: a tone that carries meaning is at least
      // twice as colourful as the quietest foreground.
      it("keeps the destructive fill in the danger hue family", () => {
        expect(
          Math.round(
            hueGap(pick("danger-fill", scheme.index), pick("danger", scheme.index))
          ),
          `danger-fill vs danger hue gap (${scheme.name})`
        ).toBeLessThanOrEqual(15);
        expect(
          Number(
            (
              chroma(pick("danger-fill", scheme.index)) /
              chroma(pick("ink-muted", scheme.index))
            ).toFixed(2)
          ),
          `danger-fill vs ink-muted chroma (${scheme.name})`
        ).toBeGreaterThanOrEqual(2);
      });

      // 「danger 가 대비에서도 ink-muted 를 이긴다」는 바닥은 DS2-1 에서 걷었다.
      // 새벽하늘의 --ink-muted(#5a5c64)는 시안 A 가 일부러 짙게 고른 보조 잉크라
      // (표면 위 6.61 · 다크 6.94) 모든 면에서 --danger(5.69 · 5.98)보다 대비가 높다.
      // 위험 순서의 자는 처음부터 채도였고(위 단정, 1.68× · 1.30×), 대비는 AA 바닥
      // (위 닫힌 표)으로 남는다. danger 를 6.61 위로 올리려고 어둡게 하면 채도를 잃는다.

      // 칩의 그릇은 그 칩이 서는 **어떤 행 바탕과도** 같은 재료가 아니다 (#1515).
      //
      // #1514 H-2 가 실측한 결함은 값 하나가 틀린 것이 아니라 **두 축이 한 값을
      // 나눠 가진 것**이었다: 수명주기 칩의 그릇이 `--surface-hover` 였고 그 토큰은
      // 행이 주목받았다는 **상태**의 이름이라, 상태가 켜지는 순간 그릇이 꺼졌다
      // (대비 1.00). 그래서 여기서 재는 것은 「그릇이 예쁜가」가 아니라 「그릇이
      // 행의 어느 상태에서도 남아 있는가」다 — 행이 입을 수 있는 바탕을 닫힌 표로
      // 두고 전부 돈다.
      //
      // 두 자를 함께 걸어야 하는 이유는 이 팔레트의 라이트가 좁기 때문이다.
      // `--ink-muted` 의 AA 바닥이 휘도 0.769 이고 `--surface-hover` 가 0.7704 라,
      // 칩이 설 수 있는 띠는 [0.769, 0.9911] 하나뿐이고 표면 다섯이 이미 그것을
      // 나눠 갖는다. 그 안에서 얻을 수 있는 최선의 대비가 1.06 이므로, 대비만으로
      // 그릇의 생존을 정의하면 바닥을 1.06 까지 내려야 하고 그 바닥은 「거의 같은
      // 회색」도 통과시킨다. OKLab 거리가 그 자리를 메운다.
      it("keeps a chip vessel distinct from every row background it can stand on", () => {
        for (const [vessel, surfaces] of CHIP_VESSEL_SURFACES) {
          for (const bg of surfaces) {
            const ratio = contrast(pick(vessel, scheme.index), pick(bg, scheme.index));
            const distance = deltaE(
              pick(vessel, scheme.index),
              pick(bg, scheme.index)
            );
            expect(
              Number(ratio.toFixed(3)),
              `${vessel} on ${bg} (${scheme.name}) contrast`
            ).toBeGreaterThanOrEqual(CHIP_VESSEL_MIN_CONTRAST);
            expect(
              Number(distance.toFixed(4)),
              `${vessel} on ${bg} (${scheme.name}) OKLab distance`
            ).toBeGreaterThanOrEqual(CHIP_VESSEL_MIN_DISTANCE);
          }
        }
      });

      // ...and the interaction states keep that token to themselves.
      //
      // 위 단정은 「그릇이 행과 다르다」를 재지만, 다음 사람이 그릇을
      // `--surface-hover` 로 되돌리는 것을 막지는 못한다 — 되돌리면 위 단정이
      // 빨개지긴 하나, 그 실패 메시지는 「대비 1.00」이라 **왜** 안 되는지를 말하지
      // 않는다. 이 단정이 그 이유를 이름으로 적어 둔다: 상호작용 상태를 그리는
      // 토큰은 정적인 그릇이 될 수 없다. 상태는 켜졌다 꺼지고 그릇은 늘 있어야
      // 하므로, 한 값을 나눠 가지면 상태가 켜진 동안 그릇이 반드시 사라진다.
      it("never lets a chip vessel share a value with an interaction state", () => {
        for (const [vessel] of CHIP_VESSEL_SURFACES) {
          for (const state of ["surface-hover", "accent-soft", "surface-pressed"] as const) {
            expect(
              pick(vessel, scheme.index),
              `${vessel} (${scheme.name}) is the value ${state} paints interaction with`
            ).not.toBe(pick(state, scheme.index));
          }
        }
      });

      // 그릇이 자기 톤의 색상 가족 안에 머문다 (#1516).
      //
      // 위 두 단정을 만족시키는 가장 싼 방법은 「눈에 띄는 아무 색이나」다. 그러면
      // 통과한 게이트가 붉은 그릇에 서고, 대비도 거리도 전부 초록이다. 색상 가족을
      // 걸어 두면 그 통로가 닫힌다 — `--danger-fill` 이 「조용해지는 대신 위험 색을
      // 그만두는」 길로 이 파일을 통과하지 못하게 한 것과 같은 자다.
      it("keeps every tone vessel inside its own tone's hue family", () => {
        for (const [vessel, tone] of TONE_VESSELS) {
          expect(
            Math.round(hueGap(pick(vessel, scheme.index), pick(tone, scheme.index))),
            `${vessel} vs ${tone} hue gap (${scheme.name})`
          ).toBeLessThanOrEqual(15);
        }
      });

      // 그리고 한 행에 나란히 서는 두 그릇은 서로 다른 재료다 (#1516).
      //
      // 원장의 칩(중립 그릇)과 측정의 칩(톤 그릇)이 같은 행에 선다. 네 그릇이 한
      // 평면에 있으므로 명도로는 갈리지 않고, 갈리는 축은 색상뿐이다. 그 갈림이
      // 없으면 #1463 M2 가 지적한 「같은 모양 알약 둘」이 그릇에서 되살아난다.
      it("keeps the toneless vessel a different material from every tone vessel", () => {
        for (const [vessel] of TONE_VESSELS) {
          expect(
            Number(
              deltaE(
                pick(vessel, scheme.index),
                pick("muted-soft", scheme.index)
              ).toFixed(4)
            ),
            `${vessel} vs muted-soft OKLab distance (${scheme.name})`
          ).toBeGreaterThanOrEqual(CHIP_VESSEL_MIN_SIBLING_DISTANCE);
        }
      });

      it("keeps accent and agent out of the indigo/violet AI-tell band", () => {
        for (const token of ["accent", "agent"] as const) {
          const hue = hueAngle(pick(token, scheme.index));
          expect(
            hue > 265 && hue < 330,
            `${token} hue ${hue.toFixed(0)} (${scheme.name}) sits in the indigo/violet band`
          ).toBe(false);
        }
      });
    });
  }
});

/** `--onboarding-name: #hex;` — S0 single-look tokens, no light-dark pair. */
function parseOnboardingTokens(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /--(onboarding-[a-z-]+):\s*(#[0-9a-f]{6});/gi;
  for (const m of source.matchAll(re)) out[m[1]] = m[2];
  return out;
}

const ONBOARDING = parseOnboardingTokens(css);

describe("onboarding S0 palette (single look)", () => {
  it("declares the S0 tokens as one hex each", () => {
    for (const name of [
      "onboarding-space",
      "onboarding-star",
      "onboarding-ink",
      "onboarding-ink-faint",
      "onboarding-accent",
      "onboarding-on-accent",
      "onboarding-line",
    ]) {
      expect(ONBOARDING[name], name).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("uses no pure black or pure white", () => {
    for (const [name, hex] of Object.entries(ONBOARDING)) {
      expect(hex.toLowerCase(), name).not.toBe("#ffffff");
      expect(hex.toLowerCase(), name).not.toBe("#000000");
    }
  });

  it("keeps body copy and the accent readable on the space field", () => {
    expect(
      contrast(ONBOARDING["onboarding-ink"], ONBOARDING["onboarding-space"])
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(ONBOARDING["onboarding-accent"], ONBOARDING["onboarding-space"])
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(
        ONBOARDING["onboarding-on-accent"],
        ONBOARDING["onboarding-accent"]
      )
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the S0 control outline at 3:1 on the space field", () => {
    expect(
      contrast(ONBOARDING["onboarding-line"], ONBOARDING["onboarding-space"])
    ).toBeGreaterThanOrEqual(3);
  });

  it("keeps the S0 accent out of the indigo/violet AI-tell band", () => {
    const hue = hueAngle(ONBOARDING["onboarding-accent"]);
    expect(hue > 265 && hue < 330, `accent hue ${hue.toFixed(0)}`).toBe(false);
  });
});

describe("H-3R checked tool row ring vs fill", () => {
  it("ring ink on accent-soft is ≥ 3:1 both schemes; on-fill pairing fails this", () => {
    const tools = readFileSync(
      new URL("../features/agentHub/EnabledToolsSection.tsx", import.meta.url),
      "utf8"
    );
    const usesOnFill = /bg-accent-soft[\s\S]{0,500}focus-ring-on-fill/.test(
      tools
    );
    for (const scheme of SCHEMES) {
      const ring = pick(usesOnFill ? "on-accent" : "accent", scheme.index);
      const fill = pick("accent-soft", scheme.index);
      expect(
        contrast(ring, fill),
        `${usesOnFill ? "on-accent" : "accent"} on accent-soft (${scheme.name})`
      ).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("N-11 vessel table ownership", () => {
  it("muted-soft on accent-soft is not re-measured in a second UX-R4a describe", () => {
    const src = readFileSync(new URL("./tokens.contrast.test.ts", import.meta.url), "utf8");
    const banned =
      "describe(" + '"UX-R4a ' + 'tool chip vessel on selected row"';
    expect(src.includes(banned)).toBe(false);
    const muted = CHIP_VESSEL_SURFACES.find(([name]) => name === "muted-soft");
    expect(muted?.[1]).toContain("accent-soft");
  });
});

// -----------------------------------------------------------------------------
// DS2-1 (#2713, ADR-0189 D6): 신호의 **글자**는 --signal-text 다.
//
// `--accent` 는 --signal 의 별칭이고, --signal 은 점·배지·링의 비텍스트 색(3:1)이다.
// 그것으로 글자를 칠하면 위 닫힌 표(FOREGROUNDS 의 signal-text)가 재지 않는 쌍이
// 화면에 선다 — 새벽하늘 라이트에서 --surface-hover 위 4.35. 그래서 `text-accent`
// 는 코드에서 사라졌고, 돌아오면 여기서 터진다. `bg-accent*`·`border-accent` 는
// 이행 별칭으로 남는다(DS2-7 이 `data-accent` 와 함께 걷는다).
// -----------------------------------------------------------------------------
describe("신호 글자는 --signal-text 다", () => {
  it("text-accent 가 웹 src 와 core(웹이 쓰는 클래스 표) 어디에도 없다", async () => {
    const { globSync } = await import("node:fs");
    const roots = [
      new URL("../", import.meta.url).pathname,
      new URL("../../../../packages/momo-core/src/", import.meta.url).pathname,
    ];
    const files = roots.flatMap((root) =>
      (globSync("**/*.{ts,tsx,css}", { cwd: root }) as string[])
        .filter((file) => !/\.test\.(ts|tsx)$/.test(file))
        .map((file) => root + file)
    );
    const hits: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      source.split("\n").forEach((line, index) => {
        if (/(?<![\w-])text-accent(?![\w-])/.test(line) && !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*")) {
          hits.push(`${file}:${index + 1}`);
        }
      });
    }
    expect(files.length).toBeGreaterThan(100);
    expect(hits).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 로컬 터미널 칸 팔레트 (#2849). tokens.css의 `--term-*` 쌍을 읽어 두 스킴에서
// 잰다. 칸 틀이 `data-term-scheme`으로 스킴을 고정하므로 [0]=밝게, [1]=어둡게다.
// 기준은 이슈의 결정: 기본 전경·바탕 4.5:1, 흐린 색 3:1. 글자로 쓰는 ANSI 색은
// 전부 4.5:1이다. 바탕 역할 색(어둡게의 black, 밝게의 white·bright-white)만
// 글자 기준 밖이고, 바탕과 구분되는지만 본다.
// ---------------------------------------------------------------------------

const TERM_ANSI = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "bright-black",
  "bright-red",
  "bright-green",
  "bright-yellow",
  "bright-blue",
  "bright-magenta",
  "bright-cyan",
  "bright-white",
] as const;

const TERM_SCHEMES = [
  { name: "밝게", index: 0, backgroundRole: ["white", "bright-white"] },
  { name: "어둡게", index: 1, backgroundRole: ["black"] },
] as const;

/**
 * 글자가 서는 바탕: 판과 같은 색이거나, 나눈 칸에서는 `--ink`를 4%(다른 칸) · 6%(지금 칸) 얹은 색이다(#8091, `dock.css`의 `.dock-pane`).
 * 가장 진한 6%까지 잰다.
 */
const SPLIT_INK = [0, 0.04, 0.06];

function termBackgrounds(index: 0 | 1): string[] {
  const bg = TOKENS["pane"]![index];
  const ink = TOKENS["ink"]![index];
  const part = (hex: string, at: number) => Number.parseInt(hex.slice(at, at + 2), 16);
  return SPLIT_INK.map(
    (share) =>
      "#" +
      [1, 3, 5]
        .map((at) => Math.round(part(ink, at) * share + part(bg, at) * (1 - share)).toString(16).padStart(2, "0"))
        .join("")
  );
}

/** 이 시험 파일의 자리. catalog 시험이 이 파일을 다시 불러도 같은 폴더를 본다. */
const THIS_DIR = new URL(".", import.meta.url);

function termPair(name: string): [string, string] {
  const pair = TOKENS[`term-${name}`];
  if (!pair) throw new Error(`--term-${name} missing from tokens.css or not a light-dark(#hex, #hex) pair`);
  return pair;
}

describe("local terminal palette (#2849)", () => {
  it("declares every xterm color as a light-dark pair", () => {
    for (const name of ["bg", "fg", "selection", "selection-inactive", ...TERM_ANSI.map((a) => `ansi-${a}`)]) {
      expect(termPair(name), name).toHaveLength(2);
    }
  });

  it("the terminal has no ground of its own: it is the pane's color (#8091)", () => {
    expect(termPair("bg")).toEqual(TOKENS["pane"]);
  });

  it("dark is actually dark and light is actually light", () => {
    const [lightBg, darkBg] = termPair("bg");
    expect(luminance(darkBg), `dark bg ${darkBg}`).toBeLessThan(0.02);
    expect(luminance(lightBg), `light bg ${lightBg}`).toBeGreaterThan(0.9);
  });

  for (const scheme of TERM_SCHEMES) {
    describe(scheme.name, () => {
      const bg = termPair("bg")[scheme.index];
      const fg = termPair("fg")[scheme.index];

      const grounds = termBackgrounds(scheme.index);

      it("default foreground on every ground ≥ 4.5:1", () => {
        for (const ground of grounds) expect(contrast(fg, ground), ground).toBeGreaterThanOrEqual(4.5);
      });

      it("every ANSI color used as text ≥ 4.5:1 on every ground, the dim one too", () => {
        const failures: string[] = [];
        for (const ansi of TERM_ANSI) {
          if ((scheme.backgroundRole as readonly string[]).includes(ansi)) continue;
          const color = termPair(`ansi-${ansi}`)[scheme.index];
          for (const ground of grounds) {
            const ratio = contrast(color, ground);
            if (ratio < 4.5) failures.push(`ansi-${ansi} ${color} on ${ground} = ${ratio.toFixed(2)}`);
          }
        }
        expect(failures).toEqual([]);
      });

      it("background-role ANSI colors stay distinguishable from the background", () => {
        for (const ansi of scheme.backgroundRole) {
          const color = termPair(`ansi-${ansi}`)[scheme.index];
          expect(deltaE(color, bg), `ansi-${ansi} ${color} vs bg ${bg}`).toBeGreaterThan(0.02);
          // 그 위에 기본 전경을 올려도 읽혀야 한다(powerline 조각 글자).
          expect(contrast(fg, color), `fg on ansi-${ansi}`).toBeGreaterThanOrEqual(4.5);
        }
      });

      it("selection is visible and keeps the foreground readable", () => {
        for (const name of ["selection", "selection-inactive"]) {
          const sel = termPair(name)[scheme.index];
          expect(sel, name).not.toBe(bg);
          expect(contrast(fg, sel), `fg on ${name}`).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrast(termPair("selection")[scheme.index], bg)).toBeGreaterThan(
          contrast(termPair("selection-inactive")[scheme.index], bg)
        );
      });

      it("the cursor (--signal of every theme) is ≥ 3:1 on the background", () => {
        // 커서는 칸 틀 안의 `bg-signal` 탐침에서 읽는다. 액센트·팔레트 테마가
        // 신호색을 바꾸므로 그것들 모두를 잰다.
        const sources = [
          css,
          ...["./themes/", "./themes/palettes/"].flatMap((dir) => {
            const url = new URL(dir, THIS_DIR);
            return readdirSync(url)
              .filter((n) => n.endsWith(".css"))
              .map((n) => readFileSync(new URL(n, url), "utf8"));
          }),
        ];
        const signals = new Set<string>();
        for (const source of sources) {
          for (const m of source.matchAll(/--signal:\s*light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)/gi)) {
            signals.add(m[scheme.index + 1].toLowerCase());
          }
        }
        expect(signals.size).toBeGreaterThan(3);
        const failures = [...signals]
          .map((s) => [s, contrast(s, bg)] as const)
          .filter(([, ratio]) => ratio < 3)
          .map(([s, ratio]) => `${s} on ${bg} = ${ratio.toFixed(2)}`);
        expect(failures).toEqual([]);
      });
    });
  }
});

// =============================================================================
// 목록에서 고른 줄 (#8092, owner 2027-01-02). 어두운 화면은 테두리 없이 한 단 밝은 면 하나로 말한다(시안 A). 그래서 면이
// 바닥의 세 정지점과 가리킨 줄에서 갈리는지, 그 위의 글자가 읽히는지를 모든 테마에서 잰다.
// =============================================================================
describe("고른 줄의 면 (#8092)", () => {
  const share = Number(/--selected-row: light-dark\(var\(--surface\), color-mix\(in srgb, var\(--line-strong\) (\d+)%, var\(--surface\)\)\);/.exec(css)?.[1]) / 100;
  const mix = (from: string, to: string) =>
    "#" + [1, 3, 5].map((i) => Math.round(parseInt(from.slice(i, i + 2), 16) * (1 - share) + parseInt(to.slice(i, i + 2), 16) * share).toString(16).padStart(2, "0")).join("");

  it("어두운 면은 새벽하늘에서 시안 A(#2b2f38)와 한 단 안쪽이다", () => {
    const fill = mix(pick("surface", 1), pick("line-strong", 1));
    for (const i of [1, 3, 5]) expect(Math.abs(parseInt(fill.slice(i, i + 2), 16) - parseInt("#2b2f38".slice(i, i + 2), 16)), fill).toBeLessThanOrEqual(1);
  });

  it("어두운 면은 모든 테마에서 바닥 · 가리킨 줄과 갈리고 글자가 읽힌다", () => {
    const weak: string[] = [];
    for (const [id, theme] of Object.entries(THEMES)) {
      const c = theme.dark.color;
      const fill = mix(c.surface, c["line-strong"]);
      for (const floor of theme.dark.canvas) if (contrast(fill, floor) < 1.2) weak.push(`${id} 바닥 ${floor} ${contrast(fill, floor).toFixed(2)}`);
      const hover = theme.dark.derived["surface-hover"];
      if (contrast(fill, hover) < 1.1) weak.push(`${id} 가리킨 줄 ${contrast(fill, hover).toFixed(2)}`);
      for (const text of ["ink", "ink-muted", "agent", "signal-text"] as const) if (contrast(c[text], fill) < 4.5) weak.push(`${id} ${text} ${contrast(c[text], fill).toFixed(2)}`);
    }
    expect(weak).toEqual([]);
  });

  it("테두리는 대비를 높인 화면에서만 서고, 어두운 화면에는 그림자도 없다", () => {
    expect(css).toMatch(/--selected-edge: transparent;/);
    expect(css).toMatch(/@media \(prefers-contrast: more\) \{\s*:root \{\s*--selected-edge: var\(--line-strong\);/);
    const rest = /--selected-row-rest:([^;]+);/.exec(css)![1]!;
    expect(rest.match(/, transparent\)(?:,|$)/gm)).toHaveLength(2);
  });
});

// =============================================================================
// 사람 기본 아바타 여섯 색조 (#4148). 글자는 자기 채움 위에서 AA 이고, 채움은 사이드바 바탕(--sheet)과
// 구분되며, 에이전트 남색 채움과도 다른 색이다.
// =============================================================================
describe("avatar tones (#4148)", () => {
  const TONES = [1, 2, 3, 4, 5, 6];
  for (const [scheme, label] of [[0, "라이트"], [1, "다크"]] as const) {
    it(`${label}: 글자가 자기 채움 위에서 4.5:1 이상이다`, () => {
      for (const n of TONES) {
        expect(contrast(pick(`avatar-${n}`, scheme), pick(`avatar-${n}-soft`, scheme)), `avatar-${n}`).toBeGreaterThanOrEqual(4.5);
      }
    });
    it(`${label}: 채움이 --sheet 와 --agent-soft 에서 구분된다`, () => {
      for (const n of TONES) {
        expect(contrast(pick(`avatar-${n}-soft`, scheme), pick("sheet", scheme)), `avatar-${n} vs sheet`).toBeGreaterThanOrEqual(1.1);
        expect(deltaE(pick(`avatar-${n}-soft`, scheme), pick("agent-soft", scheme)), `avatar-${n} vs agent`).toBeGreaterThan(0.02);
      }
    });
  }
  // #4150 design-review Medium: 이끼·모래가 성공·경고색과 가까웠다. 글자색은 상태 글자색(ok·warn·danger)과,
  // 채움은 성공·경고·에이전트·위험 채움과 OKLab 거리 하한을 둔다(데님은 에이전트 남색에 붙어 뺐다). 옛 이끼·모래 값은 이 하한 밑이다.
  for (const [scheme, label] of [[0, "라이트"], [1, "다크"]] as const) {
    it(`${label}: 아바타 글자색이 성공·경고·위험·에이전트 글자색과 deltaE 0.09 이상 떨어진다`, () => {
      for (const n of TONES) {
        for (const state of ["ok", "warn", "danger", "agent"]) {
          expect(deltaE(pick(`avatar-${n}`, scheme), pick(state, scheme)), `avatar-${n} vs ${state}`).toBeGreaterThanOrEqual(0.09);
        }
      }
    });
    it(`${label}: 아바타 채움이 성공·경고·에이전트 채움과 deltaE 0.03, 위험 채움과 0.02 이상 떨어진다`, () => {
      for (const n of TONES) {
        for (const state of ["ok-soft", "warn-soft", "agent-soft"]) {
          expect(deltaE(pick(`avatar-${n}-soft`, scheme), pick(state, scheme)), `avatar-${n} vs ${state}`).toBeGreaterThanOrEqual(0.03);
        }
        expect(deltaE(pick(`avatar-${n}-soft`, scheme), pick("danger-soft", scheme)), `avatar-${n} vs danger-soft`).toBeGreaterThanOrEqual(0.02);
      }
    });
    it(`${label}: 워크스페이스 사진 타일의 선 --avatar-edge 가 --surface·--sheet 위에서 2:1 이상이고 --line 보다 짙다`, () => {
      for (const ground of ["surface", "sheet", "pane"]) {
        const edge = contrast(pick("avatar-edge", scheme), pick(ground, scheme));
        expect(edge, `avatar-edge vs ${ground}`).toBeGreaterThanOrEqual(2);
        expect(edge, `avatar-edge vs line on ${ground}`).toBeGreaterThan(contrast(pick("line", scheme), pick(ground, scheme)));
      }
    });
  }
  // design-review M3(#4162): 같은 hex 만 아니면 통과하던 「서로 다른 색」을 거리로 잰다. 채움은 옅은 면이라 한 쌍의
  // 채움 거리만으로는 0.02 대까지 가까워지므로, 채움 거리 + 글자색 거리의 합이 하한(0.06) 이상이어야 두 색조가 갈린다.
  for (const [scheme, label] of [[0, "라이트"], [1, "다크"]] as const) {
    it(`${label}: 색조 쌍마다 채움 거리 + 글자색 거리가 0.06 이상이다`, () => {
      for (let i = 0; i < TONES.length; i += 1) {
        for (let j = i + 1; j < TONES.length; j += 1) {
          const a = TONES[i];
          const b = TONES[j];
          const sum =
            deltaE(pick(`avatar-${a}-soft`, scheme), pick(`avatar-${b}-soft`, scheme)) +
            deltaE(pick(`avatar-${a}`, scheme), pick(`avatar-${b}`, scheme));
          expect(sum, `avatar-${a} vs avatar-${b}`).toBeGreaterThanOrEqual(0.06);
        }
      }
    });
  }
  it("여섯 채움이 서로 다른 색이다", () => {
    for (const scheme of [0, 1] as const) {
      expect(new Set(TONES.map((n) => pick(`avatar-${n}-soft`, scheme))).size).toBe(6);
    }
  });
});

// 이미지 라이트박스의 조작 (#4751 → #5190). 위 줄·양옆·아래 줄은 **스킴과 무관하게 어둡다**(`lightbox-chrome·side·foot`의 `color-scheme: dark`):
// 유리(`--glass`)·글자(`--ink`)·가는 선(`--line-strong`)은 앱이 라이트여도 다크 값으로 읽힌다. 그 뒤의 바닥(앱 → 공용 스크림 → 무대 한 겹)만
// 앱 스킴을 따른다. 유리는 반투명이라 위 표로 잴 수 없으므로(tokens.css 「유리·스크림」) 여기서 최악 합성을 직접 만들어 잰다. 블러는 평균색을
// 옮기지 않으므로 합성만 재고, `glass`의 saturate(1.4)는 재지 않는다.
//   · 단추·캡슐의 글자와 아이콘: 앱 바닥 → 공용 스크림 → 무대 한 겹 → 유리(다크) → 글자(다크 `--ink`)
//   · 머리 글자(보낸 사람·시각)는 칩이 없다: 앱 바닥 → 공용 스크림 → 무대 한 겹 → 글자. 확대하면 밝은 사진이 줄 아래로 들어오므로
//     사진 → `--lightbox-scrim` 판 → 글자도 잰다(맞춤에서는 사진이 줄 밖에 선다).
describe("이미지 라이트박스 조작 (#5190)", () => {
  type Rgb = [number, number, number];
  const CHROME = 1; // 어두운 범위(`color-scheme: dark`)가 읽는 스킴
  const alphaPair = (name: string): [ScrimLayer, ScrimLayer] => {
    const rgba = String.raw`rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:\s*[,/]\s*([\d.]+))?\s*\)`;
    const m = css.match(new RegExp(String.raw`--${name}:\s*light-dark\(\s*${rgba}\s*,\s*${rgba}\s*\)`));
    if (!m) throw new Error(`--${name} missing from tokens.css, or not light-dark(rgba(...), rgba(...))`);
    const layer = (o: number): ScrimLayer => ({
      rgb: [Number(m[o]), Number(m[o + 1]), Number(m[o + 2])],
      alpha: m[o + 3] === undefined ? 1 : Number(m[o + 3]),
    });
    return [layer(1), layer(5)];
  };
  /** 스킴 하나가 아닌 한 색(`--lightbox-scrim`: 어느 스킴에서든 같다). */
  const single = (name: string): ScrimLayer => {
    const rgba = String.raw`rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:\s*[,/]\s*([\d.]+))?\s*\)`;
    const m = css.match(new RegExp(String.raw`--${name}:\s*${rgba}\s*;`));
    if (!m) throw new Error(`--${name} missing from tokens.css, or not a single rgba(...)`);
    return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], alpha: m[4] === undefined ? 1 : Number(m[4]) };
  };
  const GLASS = alphaPair("glass");
  const STAGE = alphaPair("lightbox-stage");
  const STAGE_SOLID = alphaPair("lightbox-stage-solid");
  const LIGHTBOX_SCRIM = single("lightbox-scrim");
  const over = (layer: ScrimLayer, under: Rgb): Rgb =>
    under.map((c, i) => layer.rgb[i] * layer.alpha + c * (1 - layer.alpha)) as Rgb;
  const hexRgb = (hex: string): Rgb => channels(hex).map((c) => c * 255) as Rgb;
  const contrastRGB = (a: Rgb, b: Rgb): number => {
    const [hi, lo] = [luminanceRGB(a), luminanceRGB(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const INK = hexRgb(pick("ink", CHROME));
  /** 앱 바닥 → 공용 스크림 → 무대 한 겹: 머리 글자가 맞춤에서 실제로 올라서는 색. */
  const stageGround = (app: 0 | 1, backdrop: Rgb): Rgb => over(STAGE[app], over(SCRIM[app], backdrop));
  /** 그 위에 다크 유리: 단추·캡슐의 글자와 아이콘이 올라서는 색. */
  const chipGround = (app: 0 | 1, backdrop: Rgb): Rgb => over(GLASS[CHROME], stageGround(app, backdrop));

  for (const [app, label] of [[0, "라이트 앱"], [1, "다크 앱"]] as const) {
    it(`${label}: 단추·캡슐의 글자와 아이콘(다크 --ink)이 어느 앱 바닥 위에서도 7:1 이상이다`, () => {
      for (const bg of SURFACES) {
        expect(contrastRGB(INK, chipGround(app, hexRgb(pick(bg, app)))), `ink on dark glass over ${bg}`).toBeGreaterThanOrEqual(7);
      }
    });

    // 앱 내용이 순백·순흑이어도(SURFACES는 밝은 앱 바닥만 담는다) 지킨다. 앞 판에서 이 두 끝이 보조 글자색을 잡았다(design-review #4751).
    it(`${label}: 앱 내용이 순백·순흑이어도 단추 아이콘과 머리 글자(다크 --ink)는 4.5:1 이상이다`, () => {
      for (const backdrop of [[255, 255, 255], [0, 0, 0]] as Rgb[]) {
        expect(contrastRGB(INK, chipGround(app, backdrop)), `ink on dark glass, backdrop ${backdrop}`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRGB(INK, stageGround(app, backdrop)), `ink on the bare stage, backdrop ${backdrop}`).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${label}: 내려받기·복사 실패 문구(--danger)는 불투명한 --surface-raised 위에서 4.5:1 이상이다(배너는 유리가 아니라 앱 스킴의 이 면에 선다)`, () => {
      expect(contrast(pick("danger", app), pick("surface-raised", app))).toBeGreaterThanOrEqual(4.5);
    });

    it(`${label}: 유리를 끈 무대는 불투명하고 어둡고, 조작의 가는 선(다크 --line-strong)이 그 위에서 3:1 이상이다`, () => {
      const solid = STAGE_SOLID[app];
      expect(solid.alpha, "opaque").toBe(1);
      expect(luminanceRGB(solid.rgb), "dark stage").toBeLessThanOrEqual(0.02);
      expect(contrastRGB(hexRgb(pick("line-strong", CHROME)), solid.rgb), "line-strong on the solid stage").toBeGreaterThanOrEqual(3);
    });

    it(`${label}: 비치는 무대 한 겹은 반투명이고 흰색이 아니다(공용 스크림 위에 어둠만 더한다)`, () => {
      const layer = STAGE[app];
      expect(layer.alpha, "translucent").toBeLessThan(1);
      expect(layer.rgb.join(","), "tint").not.toBe("255,255,255");
      for (const bg of SURFACES) {
        const under = over(SCRIM[app], hexRgb(pick(bg, app)));
        expect(luminanceRGB(over(layer, under)), `stage over scrim over ${bg}`).toBeLessThanOrEqual(luminanceRGB(under));
      }
    });
  }

  it("칩이 기대는 다크 유리(--glass)는 70% 이상 불투명하다(글자 대비가 이 가정 위에 선다)", () => {
    // 위 합성은 유리 알파 .72를 전제한다. 알파를 낮추면 바닥이 더 비쳐 아이콘이 무대·사진 밝기에 먹히므로, 값이 내려가는 날 이 단정이
    // 먼저 빨개진다(합성 단정은 순백·순흑 두 끝만 보므로 알파 하락을 늦게 잡는다).
    expect(GLASS[CHROME].alpha).toBeGreaterThanOrEqual(0.7);
  });

  // 확대하면 사진이 위 줄·아래 줄 뒤로 들어온다. 판(`--lightbox-scrim`)이 없으면 흰 문서 사진 위에서 흰 이름·시각이 사라진다(폰 뷰어 머리말과 같은
  // 이유). 최악의 사진은 순백이다.
  it("확대해 순백 사진이 머리 뒤로 들어와도 판 위의 머리 글자(다크 --ink)는 4.5:1 이상이다", () => {
    expect(contrastRGB(INK, over(LIGHTBOX_SCRIM, [255, 255, 255])), "ink on the scrim over a pure white photo").toBeGreaterThanOrEqual(4.5);
    expect(contrastRGB(INK, over(LIGHTBOX_SCRIM, [0, 0, 0])), "ink on the scrim over a pure black photo").toBeGreaterThanOrEqual(4.5);
  });

  it("판은 반투명이고 순흑·순백이 아니다(사진 위에 어둠만 더한다)", () => {
    expect(LIGHTBOX_SCRIM.alpha, "translucent").toBeLessThan(1);
    expect(LIGHTBOX_SCRIM.rgb.join(","), "not pure black").not.toBe("0,0,0");
    expect(LIGHTBOX_SCRIM.rgb.join(","), "not pure white").not.toBe("255,255,255");
  });
});
