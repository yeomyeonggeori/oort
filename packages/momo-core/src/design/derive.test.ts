import { describe, expect, it } from "vitest";
import { contrast, hueGap, luminance, mixOklab, oklabDistance, parseHex, toOklch } from "./color";
import {
  DERIVED_VAR_NAMES,
  DERIVE_ENGINE_VERSION,
  TILE_BAND_VAR_NAMES,
  TILE_VAR_NAMES,
  deriveCssVars,
  deriveThemeMode,
  presetOutcomes,
  tileVars,
  type DerivedMode,
} from "./derive";
import { THEME_CATALOG } from "./themeCatalog.generated";
import { parseThemeCache } from "./themeCache";
import { extractSeed, type CatalogEntry, type ThemeSeed } from "./themeSeed";
import {
  COLOR_ROLES,
  DERIVED_ROLES,
  NON_TEXT_FOREGROUNDS,
  SIGNAL_MIN_DISTANCE,
  TEXT_FOREGROUNDS,
  VESSEL_MIN_CONTRAST,
  THEMES,
  THEME_IDS,
  VESSEL_MIN_DISTANCE,
  contrastPairs,
  deriveRoles,
  type ColorRole,
  type Mode,
  type ThemeModeTokens,
} from "./themes";
import { SIGNAL_PRESET_IDS, resolveSignal } from "./signal";

// =============================================================================
// 파생 엔진 전수 시험 (AP-1b #4188, ADR-0189 증보 3 D2). 카탈로그 41항목 × 가용 모드 = 57행 전부에서
// 첫 파티 3종과 같은 규칙을 단정한다: 356쌍 대비(+본문 판 호스트)·신호/에이전트/위험 거리 0.07·
// `deriveRoles` 성공·`primary = ink`. 행마다 따로 빨개져야 하므로 `it.each`다.
//
// **실패할 수 있는 가드인가.** 같은 위반 함수를 `adjust: false`(보정 없이 씨앗에서 파생만, Buzz처럼)로 돌린
// 결과에 걸어 「보정이 없으면 거의 전부 빨갛다」를 단정한다. 위반 함수가 헛돌거나 보정이 항등이어도 통과하는
// 시험이었다면 이 숫자가 0이다.
// =============================================================================

const ROWS: { id: string; mode: Mode; entry: CatalogEntry; seed: ThemeSeed }[] = THEME_CATALOG.flatMap((entry) =>
  (["light", "dark"] as const).flatMap((mode) => {
    const seed = entry[mode];
    return seed ? [{ id: entry.id, mode, entry, seed }] : [];
  })
);

const STATE_SURFACES = ["surface-hover", "surface-pressed", "muted-soft"] as const;
/** 신호가 중립 역할(글자·선·아이콘)과 이만큼은 달라야 한다(OKLab). 엔진 목표는 0.06이고 시험은 0.05로 잰다. 첫 파티는 0.12 이상이다. */
const NEUTRAL_MIN_DISTANCE = 0.05;
/** `ink`는 `ink-muted`와 이만큼(OKLab)은 떨어져 있다(엔진 `INK_OVER_MUTED`). 첫 파티는 .23 이상이다. */
const HIERARCHY_MIN_DISTANCE = 0.1;
const chromaOf = (hex: string): number => toOklch(hex).C;

/**
 * 설계 리뷰(AP-1b 1·2차) H1~H3·H-C의 규칙. 첫 파티가 이미 지키는 자라서(대조군 시험이 6행을 잰다) 카탈로그 전수에도 건다.
 * `contrastPairs`의 호스트 목록(표면·바닥)에는 없는 것들이라 여기서 따로 잰다.
 *  H1 글자(`ink`·`ink-muted`)는 가리킨 행·눌린 행·칩 그릇 위에서도 4.5다(README §2.2).
 *  H2 신호가 중립 역할과 같은 색으로 접히지 않는다(안 읽음·멘션·캐럿·포커스 링의 색 채널).
 *  H3 위험 순서의 자는 채도다: danger > warn > ink-muted(README §2.2). 중립 선·아이콘도 warn 밑이다.
 *  H-C `ink`와 `ink-muted`가 같은 색으로 접히지 않는다(위계는 크기·굵기만이 아니라 색에도 남는다).
 * 옅은 채움(선택 행·톤 채움) 위의 대비는 `bandViolations`가 따로 잰다(첫 파티는 손으로 맞춘 값이라 그 일부가 못 미친다).
 */
function reviewViolations(tokens: ThemeModeTokens): string[] {
  const out: string[] = [];
  const c = tokens.color;
  for (const role of ["ink", "ink-muted"] as const) {
    for (const state of STATE_SURFACES) {
      const ratio = contrast(c[role], tokens.derived[state]);
      if (ratio < 4.5 - 1e-9) out.push(`H1 ${role}/${state} ${ratio.toFixed(2)} < 4.5`);
    }
  }
  for (const [a, b] of [
    ["signal", "line-strong"],
    ["signal", "icon"],
    ["signal", "ink-muted"],
    ["signal-text", "ink"],
    ["signal-text", "ink-muted"],
  ] as const) {
    const d = oklabDistance(c[a], c[b]);
    if (d < NEUTRAL_MIN_DISTANCE) out.push(`H2 ${a}~${b} ${d.toFixed(3)} < ${NEUTRAL_MIN_DISTANCE}`);
  }
  if (!(chromaOf(c.danger) > chromaOf(c.warn))) out.push("H3 danger 채도가 warn보다 크지 않다");
  for (const role of ["ink-muted", "icon", "line-strong"] as const) {
    if (!(chromaOf(c.warn) > chromaOf(c[role]))) out.push(`H3 warn 채도가 ${role}보다 크지 않다`);
  }
  const hierarchy = oklabDistance(c.ink, c["ink-muted"]);
  if (hierarchy < HIERARCHY_MIN_DISTANCE - 1e-9) out.push(`HC ink~ink-muted ${hierarchy.toFixed(3)} < ${HIERARCHY_MIN_DISTANCE}`);
  return out;
}

/**
 * 카탈로그는 첫 파티보다 한 걸음 더 간다(설계 리뷰 2차 H-B): 가리킨 행·눌린 행·칩 그릇과 **옅은 채움 다섯**(선택 행 `signal-soft`·
 * `agent-soft`·톤 채움 셋) 위에서 글자·톤 글자·아이콘·테두리가 같은 대비를 지킨다. 채움은 칩 그릇 띠 안에 놓이므로(`softOf`) 띠의
 * 끝에서 지키면 안쪽은 따라온다. 웹의 `derivedCatalog.contract.test.ts`가 첫 파티의 닫힌 표(17면)로 같은 것을 다시 잰다.
 */
function bandViolations(tokens: ThemeModeTokens): string[] {
  const out: string[] = [];
  const c = tokens.color;
  const hosts: [string, string][] = [
    ...STATE_SURFACES.map((s): [string, string] => [s, tokens.derived[s]]),
    ["signal-soft", c["signal-soft"]],
    ["agent-soft", c["agent-soft"]],
    ["ok-soft", c["ok-soft"]],
    ["warn-soft", c["warn-soft"]],
    ["danger-soft", c["danger-soft"]],
  ];
  const need: [ColorRole, number][] = [
    ["ink", 4.5],
    ["ink-muted", 4.5],
    ["signal-text", 4.5],
    ["agent", 4.5],
    ["ok", 4.5],
    ["warn", 4.5],
    ["danger", 4.5],
    ["icon", 3],
    ["line-strong", 3],
  ];
  for (const [role, min] of need) {
    for (const [name, host] of hosts) {
      const ratio = contrast(c[role], host);
      if (ratio < min - 1e-9) out.push(`band ${role}/${name} ${ratio.toFixed(2)} < ${min}`);
    }
  }
  return out;
}

/**
 * 칩 그릇의 규칙(설계 리뷰 3차 H-1). 첫 파티가 지키는 자라서 카탈로그 전수에도 건다. 첫 파티의 표는 웹 `tokens.contrast.test.ts`의
 * `CHIP_VESSEL_SURFACES`이고, core 시험은 웹 시험을 가져올 수 없어서 같은 표를 여기 적는다. 웹 `derivedCatalog.contract.test.ts`는 그 표를
 * **가져와서** 같은 규칙을 57행에 다시 잰다: 두 표가 어긋나면 웹 쪽이 빨개진다.
 *  V1 그릇은 자기가 서는 어떤 행 바탕(면·가리킨 행·눌린 행·선택 행) 위에서도 살아남는다: 대비 ≥ 1.05 **그리고** OKLab 거리 ≥ 0.02.
 *  V2 톤 그릇은 자기 톤의 색상 가족 안에 머문다(≤ 15°): 대비·거리만 걸면 가장 싼 길이 「눈에 띄는 아무 색」이다.
 *  V3 나란히 서는 톤 그릇과 중립 그릇은 다른 재료다(OKLab ≥ 0.02): 그릇이 중립 그릇으로 접히면 「같은 모양 알약 둘」이 된다.
 *  V4 그릇은 상호작용 상태(가리킴·눌림·선택)와 값을 나누지 않는다. 상태는 켜졌다 꺼지고 그릇은 늘 있어야 한다.
 *  V5 눌린 행은 다른 모든 옅은 채움과 다른 재료다(OKLab ≥ 0.02).
 *  V6 선택 행 채움은 가리킨 행과도 다른 재료다(OKLab ≥ 0.02): 키보드 강조와 가리킴은 다른 단계다(`ComposerAutocompleteList.tsx`, 설계 리뷰
 *     M-1·4차 M-2). 마우스가 다른 줄에 있으면 「고른 줄」이 둘로 보이는 자리다.
 * `agent-soft`는 첫 파티 표에 없지만 에이전트 칩도 같은 행 위에 서므로 같은 표에 넣는다.
 */
const VESSEL_HOSTS: readonly (readonly [string, readonly string[]])[] = [
  ["muted-soft", ["surface", "surface-hover", "accent-soft", "surface-raised", "surface-pressed"]],
  ["ok-soft", ["surface", "surface-hover", "surface-raised", "surface-pressed"]],
  ["warn-soft", ["surface", "surface-hover", "surface-raised", "accent-soft", "surface-pressed"]],
  ["danger-soft", ["surface", "surface-hover", "surface-raised", "surface-pressed"]],
  ["agent-soft", ["surface", "surface-hover", "surface-pressed"]],
];
const TONE_VESSELS = [["ok-soft", "ok"], ["warn-soft", "warn"], ["danger-soft", "danger"]] as const;
const PRESSED_DISTINCT_FROM = [
  "surface-hover", "accent-soft", "muted-soft", "ok-soft", "warn-soft", "danger-soft", "agent-soft", "surface", "surface-raised", "surface-sidebar",
] as const;
/** 톤 그릇이 중립 그릇과 갈리는 가드와, 엔진이 겨냥하는 목표(여유). */
const SIBLING_GUARD = 0.02;
const SIBLING_TARGET = 0.03;

function surfaceNamed(tokens: ThemeModeTokens): Record<string, string> {
  const c = tokens.color;
  const d = tokens.derived;
  return {
    surface: c.surface,
    "surface-raised": c.surface,
    "surface-sidebar": c.sheet,
    "surface-hover": d["surface-hover"],
    "surface-pressed": d["surface-pressed"],
    "accent-soft": c["signal-soft"],
    "muted-soft": d["muted-soft"],
    "ok-soft": c["ok-soft"],
    "warn-soft": c["warn-soft"],
    "danger-soft": c["danger-soft"],
    "agent-soft": c["agent-soft"],
  };
}

function vesselViolations(tokens: ThemeModeTokens): string[] {
  const out: string[] = [];
  const S = surfaceNamed(tokens);
  const c = tokens.color;
  for (const [vessel, hosts] of VESSEL_HOSTS) {
    for (const host of hosts) {
      const ratio = Number(contrast(S[vessel], S[host]).toFixed(3));
      const distance = Number(oklabDistance(S[vessel], S[host]).toFixed(4));
      if (ratio < VESSEL_MIN_CONTRAST) out.push(`V1 ${vessel} on ${host} contrast ${ratio} < ${VESSEL_MIN_CONTRAST}`);
      if (distance < VESSEL_MIN_DISTANCE) out.push(`V1 ${vessel} on ${host} distance ${distance} < ${VESSEL_MIN_DISTANCE}`);
    }
  }
  for (const [vessel, tone] of TONE_VESSELS) {
    const gap = Math.round(hueGap(S[vessel], c[tone]));
    if (gap > 15) out.push(`V2 ${vessel} vs ${tone} hue gap ${gap} > 15`);
    const apart = Number(oklabDistance(S[vessel], S["muted-soft"]).toFixed(4));
    if (apart < SIBLING_GUARD) out.push(`V3 ${vessel} vs muted-soft distance ${apart} < ${SIBLING_GUARD}`);
  }
  for (const [vessel] of VESSEL_HOSTS) {
    for (const state of ["surface-hover", "accent-soft", "surface-pressed"]) {
      if (S[vessel].toLowerCase() === S[state].toLowerCase()) out.push(`V4 ${vessel} shares a value with ${state}`);
    }
  }
  for (const other of PRESSED_DISTINCT_FROM) {
    const distance = Number(oklabDistance(S["surface-pressed"], S[other]).toFixed(4));
    if (distance < VESSEL_MIN_DISTANCE) out.push(`V5 surface-pressed vs ${other} distance ${distance} < ${VESSEL_MIN_DISTANCE}`);
  }
  const hoverGap = Number(oklabDistance(S["accent-soft"], S["surface-hover"]).toFixed(4));
  if (hoverGap < VESSEL_MIN_DISTANCE) out.push(`V6 accent-soft vs surface-hover distance ${hoverGap} < ${VESSEL_MIN_DISTANCE}`);
  return out;
}

/** 한 파생 결과의 규칙 위반을 사람이 읽는 줄로. 비어 있으면 위반이 없다. */
function violations(derived: DerivedMode): string[] {
  const out: string[] = [];
  const { tokens, mode, pane } = derived;
  // 356쌍의 계산식 그대로(한 모드만 재도록 걸러 낸다. `contrastPairs`는 두 모드를 다 돌므로 같은 값을 양쪽에 넣는다).
  const pairs = contrastPairs({ x: { light: tokens, dark: tokens } } as never).filter((p) => p.mode === mode);
  for (const p of pairs) {
    const ratio = contrast(p.fg, p.bg);
    if (ratio < p.min - 1e-9) out.push(`${p.foreground}/${p.background} ${ratio.toFixed(2)} < ${p.min}`);
  }
  // 본문 판은 표면과 따로 선 면이다(다크에서 판은 표면·바닥 사이의 셋째 면).
  const c = tokens.color;
  for (const role of TEXT_FOREGROUNDS) {
    if (contrast(c[role], pane) < 4.5 - 1e-9) out.push(`${role}/pane < 4.5`);
  }
  for (const role of NON_TEXT_FOREGROUNDS) {
    if (contrast(c[role], pane) < 3 - 1e-9) out.push(`${role}/pane < 3`);
  }
  for (const [a, b] of [
    ["signal", "agent"],
    ["signal", "danger"],
    ["agent", "danger"],
    ["signal-text", "agent"],
    ["signal-text", "danger"],
  ] as const) {
    if (oklabDistance(c[a], c[b]) < SIGNAL_MIN_DISTANCE) out.push(`${a}~${b} < ${SIGNAL_MIN_DISTANCE}`);
  }
  if (c.primary !== c.ink) out.push("primary != ink");
  out.push(...reviewViolations(tokens));
  out.push(...bandViolations(tokens));
  out.push(...vesselViolations(tokens));
  return out;
}

function derivedOrRaw(seed: ThemeSeed, adjust: boolean): DerivedMode | null {
  try {
    return deriveThemeMode(seed, { adjust });
  } catch {
    return null; // 보정 없이는 표 밖 역할이 서지 않는 씨앗도 위반이다.
  }
}

describe("카탈로그 전수: 57 테마-모드가 첫 파티와 같은 규칙을 지킨다", () => {
  it("행 수는 57이다 (쌍 16 × 2 + 라이트 단독 1 + 다크 단독 24)", () => {
    expect(ROWS).toHaveLength(57);
  });

  it.each(ROWS.map((r) => [`${r.id} ${r.mode}`, r] as const))("%s: 대비·거리·역할 위반 0", (_name, row) => {
    const derived = deriveThemeMode(row.seed);
    expect(derived.mode).toBe(row.mode);
    expect(violations(derived)).toEqual([]);
  });

  it.each(ROWS.map((r) => [`${r.id} ${r.mode}`, r] as const))("%s: 역할 목록이 완전하고 값이 형식을 지킨다", (_name, row) => {
    const { tokens, pane } = deriveThemeMode(row.seed);
    expect(Object.keys(tokens.color).sort()).toEqual([...COLOR_ROLES].sort());
    expect(Object.keys(tokens.derived).sort()).toEqual([...DERIVED_ROLES].sort());
    for (const hex of [...Object.values(tokens.color), ...Object.values(tokens.derived), ...tokens.canvas, pane]) {
      expect([hex, parseHex(hex) !== null]).toEqual([hex, true]);
    }
    expect(tokens.band).toBeNull();
    expect(tokens.glass).toMatch(/^rgba\(\d{1,3},\d{1,3},\d{1,3},\.7[24]\)$/);
    expect(tokens.scrim).toMatch(/^rgba\(/);
    // 바닥 세 정지점은 평면이다(그라데이션은 첫 파티의 서명).
    expect(new Set(tokens.canvas).size).toBe(1);
  });

  it.each(ROWS.map((r) => [`${r.id} ${r.mode}`, r] as const))("%s: 표 밖 역할(`deriveRoles`)이 서고 두 자를 넘는다", (_name, row) => {
    const { tokens, mode } = deriveThemeMode(row.seed);
    expect(tokens.derived).toEqual(deriveRoles(tokens, mode));
    const { color: c, derived: d } = tokens;
    const hosts: [keyof typeof d, string[]][] = [
      ["surface-hover", [c.surface, c.sheet]],
      ["surface-pressed", [c.surface, c.sheet, d["surface-hover"]]],
      ["muted-soft", [c.surface, c.sheet, d["surface-hover"], d["surface-pressed"]]],
    ];
    for (const [role, bases] of hosts) {
      for (const base of bases) {
        expect([role, base, contrast(d[role], base) >= VESSEL_MIN_CONTRAST, oklabDistance(d[role], base) >= VESSEL_MIN_DISTANCE]).toEqual([
          role,
          base,
          true,
          true,
        ]);
      }
    }
    expect(contrast(d["on-danger-fill"], d["danger-fill"])).toBeGreaterThanOrEqual(4.5);
  });

  it.each(ROWS.map((r) => [`${r.id} ${r.mode}`, r] as const))("%s: on-primary는 표면이나 판이고 ink와 4.5 이상이다", (_name, row) => {
    const { tokens, pane } = deriveThemeMode(row.seed);
    const c = tokens.color;
    expect([c.surface, pane]).toContain(c["on-primary"]);
    expect(contrast(c["on-primary"], c.primary)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(ROWS.map((r) => [`${r.id} ${r.mode}`, r] as const))("%s: 보정 기록의 끝 값이 실제 토큰이다", (_name, row) => {
    const { tokens, notes } = deriveThemeMode(row.seed);
    for (const note of notes) {
      expect(note.role in tokens.color).toBe(true);
      expect(tokens.color[note.role as ColorRole]).toBe(note.to);
      expect(note.delta).toBeCloseTo(oklabDistance(note.from, note.to), 9);
      expect(note.delta).toBeGreaterThan(0);
    }
  });
});

describe("보정은 필요하고 실제로 일한다 (실패할 수 있는 가드)", () => {
  it("보정 없이 씨앗에서 파생만 하면 57행 가운데 50행 이상이 규칙을 어긴다", () => {
    const rawBad = ROWS.filter((row) => {
      const raw = derivedOrRaw(row.seed, false);
      return raw === null || violations(raw).length > 0;
    });
    // 측정: 55/57 (같은 위반 함수, 보정만 끈 값: 쌍 54 · 판 43 · H1 53 · 톤/가리킨 행 39 · 신호 거리 7 · H2 6 · H3 5).
    // 청사진 초안의 프로토타입 값은 56/57이었다(규칙이 지금보다 적었다).
    expect(rawBad.length).toBeGreaterThanOrEqual(50);
  });

  it("보정을 켜면 같은 57행의 위반이 0이다", () => {
    const bad = ROWS.filter((row) => violations(deriveThemeMode(row.seed)).length > 0);
    expect(bad.map((row) => `${row.id} ${row.mode}`)).toEqual([]);
  });

  it("보정이 `ink` 자체를 옮기는 행은 18이다: 씨앗이 대비가 모자란 셋 + 위계(`ink-muted`와 .10)를 위해 더 민 열다섯", () => {
    const moved = ROWS.filter((row) => deriveThemeMode(row.seed).notes.some((n) => n.role === "ink"));
    // 씨앗의 fg가 4.5에 못 닿는 행은 material 라이트·solarized 라이트·다크다. 나머지는 `ink-muted`가 칩 그릇·눌린 행 위
    // 4.5까지 올라오면서 `ink`와 겹쳐서 `ink`를 씨앗 너머로 민 행이다(설계 리뷰 2차 H-C).
    expect(moved.map((row) => `${row.id} ${row.mode}`).sort()).toEqual([
      "catppuccin light",
      "catppuccin-frappe dark",
      "everforest dark",
      "everforest light",
      "github-dark-dimmed dark",
      "gruvbox-soft light",
      "kanagawa light",
      "material light",
      "material-theme-palenight dark",
      "nord dark",
      "one dark",
      "plastic dark",
      "poimandres dark",
      "rose-pine light",
      "snazzy-light light",
      "solarized dark",
      "solarized light",
      "tokyo-night dark",
    ]);
  });

  it("보정은 색상각을 지킨다: 명도를 옮기고, 채도는 위험 순서(danger > warn > ink-muted)를 위해서만 누른다 (에이전트 회전은 일부러 돌린 것이라 뺀다)", () => {
    const gaps: number[] = [];
    for (const row of ROWS) {
      for (const note of deriveThemeMode(row.seed).notes) {
        if (note.rotated !== undefined) continue;
        // 무채색 근처에서는 색상각이 의미가 없다. 두 쪽 다 채도가 있을 때만 잰다.
        if (toOklch(note.from).C < 0.04 || toOklch(note.to).C < 0.04) continue;
        gaps.push(hueGap(note.from, note.to));
      }
    }
    expect(gaps.length).toBeGreaterThan(100);
    expect(Math.max(...gaps)).toBeLessThan(12);
  });
});

describe("설계 리뷰 H1~H3: 규칙마다 실패할 수 있는 가드와 대조군", () => {
  const rowsBad = (prefix: string, adjust: boolean) =>
    ROWS.filter((row) => {
      const derived = derivedOrRaw(row.seed, adjust);
      return derived !== null && reviewViolations(derived.tokens).some((v) => v.startsWith(prefix));
    }).map((row) => `${row.id} ${row.mode}`);

  it("H1 보정 없이는 거의 모든 행이 가리킨 행·눌린 행·칩 그릇 위 글자 대비 4.5에 못 미친다 (측정 53/57)", () => {
    expect(rowsBad("H1", false).length).toBeGreaterThanOrEqual(45);
    expect(rowsBad("H1", true)).toEqual([]);
  });

  it("H-B 보정 없이는 옅은 채움 다섯 위에서 글자·톤 글자·아이콘·테두리가 못 미치는 행이 대부분이다 (띠 전수)", () => {
    const bandBad = (adjust: boolean) =>
      ROWS.filter((row) => {
        const derived = derivedOrRaw(row.seed, adjust);
        return derived !== null && bandViolations(derived.tokens).length > 0;
      }).length;
    expect(bandBad(false)).toBeGreaterThanOrEqual(50);
    expect(bandBad(true)).toBe(0);
  });

  it("H-C 씨앗만으로도 겹치는 행이 있고(comment가 fg와 같은 색), 보정이 `ink-muted`를 4.5까지 올리면 더 많은 행이 겹쳐서 `ink`를 민다", () => {
    // 보정을 끈 값은 씨앗 그대로라 겹침이 적다(측정 1/57). 겹침의 대부분은 `ink-muted`가 칩 그릇 위 4.5까지 올라오면서 생긴다:
    // 그 길의 가드는 「보정을 켜면 위반 0」 시험과 `ink`를 밀지 않았을 때 그 시험이 빨개지는 사보타주(S36)가 맡는다.
    expect(rowsBad("HC", false).length).toBeGreaterThanOrEqual(1);
    expect(rowsBad("HC", true)).toEqual([]);
    // 씨앗이 이미 같은 색인 행(houston 다크·material 라이트)은 섞은 색에서 출발해 위계를 만든다.
    for (const [id, mode] of [["houston", "dark"], ["material", "light"]] as const) {
      const seed = THEME_CATALOG.find((e) => e.id === id)![mode]!;
      expect(oklabDistance(seed.fg, seed.comment ?? seed.fg)).toBeLessThan(0.05);
      const c = deriveThemeMode(seed).tokens.color;
      expect(oklabDistance(c.ink, c["ink-muted"])).toBeGreaterThanOrEqual(HIERARCHY_MIN_DISTANCE - 1e-9);
    }
  });

  it("옅은 채움 다섯은 칩 그릇 띠 안에 놓인다 (가장 바깥은 `muted-soft`의 휘도): 띠의 끝에서 지키면 안쪽은 따라온다", () => {
    for (const row of ROWS) {
      const { tokens, mode } = deriveThemeMode(row.seed);
      const edge = luminance(tokens.derived["muted-soft"]);
      for (const role of ["signal-soft", "agent-soft", "ok-soft", "warn-soft", "danger-soft"] as const) {
        const y = luminance(tokens.color[role]);
        const inside = mode === "light" ? y >= edge - 1e-6 : y <= edge + 1e-6;
        expect([row.id, row.mode, role, inside]).toEqual([row.id, row.mode, role, true]);
      }
    }
  });

  it("H2 보정 없이는 몇 행에서 신호가 중립 역할(선·아이콘·글자)에 접힌다 (측정 6/57)", () => {
    expect(rowsBad("H2", false).length).toBeGreaterThanOrEqual(4);
    expect(rowsBad("H2", true)).toEqual([]);
  });

  it("H3 보정 없이는 몇 행에서 위험 순서의 채도(danger > warn > ink-muted)가 깨진다 (측정 5/57)", () => {
    expect(rowsBad("H3", false).length).toBeGreaterThanOrEqual(3);
    expect(rowsBad("H3", true)).toEqual([]);
  });

  it.each(
    THEME_IDS.flatMap((id) => (["light", "dark"] as const).map((mode) => [`${id} ${mode}`, id, mode] as const))
  )("대조군 %s: 첫 파티도 같은 네 규칙(H1·H2·H3·위계)을 이미 지킨다 (자의 출처는 첫 파티다)", (_name, id, mode) => {
    expect(reviewViolations(THEMES[id][mode])).toEqual([]);
  });

  it("57행 가운데 신호가 중립(잉크)으로 물러나는 행은 없다: 씨앗 → 기본 → 프리셋에서 늘 하나가 선다", () => {
    const sources: Record<string, number> = {};
    for (const row of ROWS) {
      const source = deriveThemeMode(row.seed).signal.source;
      sources[source] = (sources[source] ?? 0) + 1;
    }
    expect(sources.neutral).toBeUndefined();
    // 측정: 씨앗 52 · 기본 2 · 프리셋 3. 씨앗이 쓰이는 것이 기본이다(옅은 씨앗은 채도를 올려서 받는다).
    expect(sources).toEqual({ seed: 52, default: 2, preset: 3 });
    const boosted = ROWS.filter((row) => deriveThemeMode(row.seed).signal.boosted === true).length;
    expect(boosted).toBe(19); // 씨앗 52곳 가운데 19곳이 채도를 올렸고(중립과 0.06 갈릴 만큼만), 33곳은 자기 씨앗 그대로다
  });

  it("순서를 지키려고 warn을 먼저 누르지 않는다: danger를 올린다 (tokyo-night 다크: 위험색 씨앗이 옅다)", () => {
    const seed = THEME_CATALOG.find((e) => e.id === "tokyo-night")!.dark!;
    const derived = deriveThemeMode(seed);
    const c = derived.tokens.color;
    // 위험색 씨앗(#914c54)은 채도 .093이라 경고색(.106)보다 옅다. 예전에는 warn을 .08 아래로 눌러서 베이지가 됐다(설계 리뷰 2차
    // Medium 2). 지금은 danger를 .13 넘게 올리고 warn은 씨앗의 채도를 지킨다.
    expect(chromaOf(c.danger)).toBeGreaterThan(0.13);
    expect(chromaOf(c.warn)).toBeGreaterThan(0.1);
    expect(chromaOf(c.danger)).toBeGreaterThan(chromaOf(c.warn) + 0.01);
    expect(derived.notes.find((n) => n.role === "danger")?.delta).toBeGreaterThan(0.05);
  });

  it("에이전트 색상각은 작은 쪽으로 돌린다: 57행의 회전은 모두 60° 이하다 (한 방향으로만 돌릴 때는 135°까지였다)", () => {
    const turns = ROWS.flatMap((row) =>
      deriveThemeMode(row.seed).notes.filter((n) => n.role === "agent" && n.rotated !== undefined).map((n) => n.rotated!)
    );
    expect(turns.length).toBeGreaterThanOrEqual(10);
    expect(Math.max(...turns)).toBeLessThanOrEqual(60);
  });
});

describe("설계 리뷰 3차 H-1: 칩 그릇은 한 평면에 서고 색상·채도로 갈린다", () => {
  /** 3차 이전의 그릇(2차 엔진): 면에서 톤 쪽으로 12%·18% 섞고, 띠(`muted-soft`의 휘도) 밖이면 섞는 비율을 3%까지 줄여서 띠에 가둔다. */
  function legacyVessel(surface: string, tone: string, mode: Mode, edgeY: number): string {
    let mix = mode === "light" ? 0.12 : 0.18;
    let soft = mixOklab(surface, tone, mix);
    const beyond = (hex: string) => (mode === "light" ? luminance(hex) < edgeY - 1e-9 : luminance(hex) > edgeY + 1e-9);
    while (beyond(soft) && mix > 0.03 + 1e-9) {
      mix = Math.round((mix - 0.01) * 100) / 100;
      soft = mixOklab(surface, tone, mix);
    }
    return soft;
  }

  const derivedRows = ROWS.map((row) => ({ row, derived: deriveThemeMode(row.seed) }));

  it("대조군: 옛 방식(섞는 비율을 줄여 띠에 가둔다)은 이 가드에서 많은 행이 빨갛다 (측정 3차: 다크 40행 가운데 37행에 접힌 톤 그릇)", () => {
    // 가드가 헛돌지 않는다는 증거: 같은 행·같은 톤 색·같은 띠인데 그릇만 옛 방식으로 만들면 형제 거리 가드(V3)가 빨개진다.
    const folded = derivedRows.filter(({ derived }) => {
      const { tokens, mode } = derived;
      const edgeY = luminance(tokens.derived["muted-soft"]);
      return TONE_VESSELS.some(([, tone]) => {
        const vessel = legacyVessel(tokens.color.surface, tokens.color[tone], mode, edgeY);
        return oklabDistance(vessel, tokens.derived["muted-soft"]) < SIBLING_GUARD;
      });
    });
    // 측정: 57행 가운데 37행(다크 40행 가운데 37행, 접힌 톤 그릇 72쌍). 리뷰어가 3차에서 잰 숫자와 같다.
    expect(folded.length).toBeGreaterThanOrEqual(30);
    // 같은 자를 지금 엔진의 그릇에 대면 한 곳도 접히지 않는다(위 전수 시험이 행마다 따로 잰다).
    expect(derivedRows.filter(({ derived }) => vesselViolations(derived.tokens).some((v) => v.startsWith("V3")))).toEqual([]);
  });

  it("톤 그릇은 중립 그릇과 목표(.03)만큼 갈린다: 57행 × 셋, 가드(.02)보다 반 넘는 여유다", () => {
    const gaps = derivedRows.flatMap(({ derived: { tokens } }) =>
      TONE_VESSELS.map(([vessel]) => oklabDistance(tokens.color[vessel], tokens.derived["muted-soft"]))
    );
    expect(gaps).toHaveLength(57 * 3);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(SIBLING_TARGET - 1e-4);
  });

  it("그릇은 한 평면에 선다: 중립 그릇(띠 끝)과 휘도 대비가 가드(1.05) 아래이고, 띠 밖으로 나가지 않는다", () => {
    for (const { row, derived } of derivedRows) {
      const { tokens, mode } = derived;
      const plane = tokens.derived["muted-soft"];
      const edge = luminance(plane);
      for (const role of ["ok-soft", "warn-soft", "danger-soft", "agent-soft"] as const) {
        const vessel = tokens.color[role];
        const y = luminance(vessel);
        const inside = mode === "light" ? y >= edge - 1e-6 : y <= edge + 1e-6;
        expect([row.id, row.mode, role, inside]).toEqual([row.id, row.mode, role, true]);
        // 한 평면: 그릇끼리는 명도가 아니라 색상·채도로 갈린다(첫 파티 「한 평면, 색상만 다르다」).
        expect([row.id, row.mode, role, contrast(vessel, plane) < VESSEL_MIN_CONTRAST]).toEqual([row.id, row.mode, role, true]);
      }
    }
  });

  it("그릇의 색상각은 그 색의 것이다: 톤 그릇은 톤과 15° 안, 에이전트 그릇은 에이전트와 15° 안", () => {
    for (const { row, derived } of derivedRows) {
      const c = derived.tokens.color;
      for (const [vessel, tone] of [...TONE_VESSELS, ["agent-soft", "agent"] as const]) {
        expect([row.id, row.mode, vessel, Math.round(hueGap(c[vessel], c[tone])) <= 15]).toEqual([row.id, row.mode, vessel, true]);
      }
    }
  });

  it("면이 이미 그 톤의 색조인 테마(red 다크)에서도 톤 그릇은 중립 그릇보다 덜 물들지 않는다: 위험 그릇이 면의 붉은 색조 위로 올라간다", () => {
    // 같은 색상각에서는 채도 차이가 거리의 전부다. 면의 색조(C .083)보다 옅게 만들어도 거리는 서지만 「위험 그릇이 중립 그릇보다 덜 붉은」
    // 모양이 된다: 그릇은 자기 톤 쪽으로 중립 그릇에서 나가 있어야 톤을 말한다.
    const { tokens } = deriveThemeMode(THEME_CATALOG.find((e) => e.id === "red")!.dark!);
    const plane = toOklch(tokens.derived["muted-soft"]);
    expect(plane.C).toBeGreaterThan(0.06);
    expect(Math.round(hueGap(tokens.color["danger-soft"], tokens.derived["muted-soft"]))).toBeLessThanOrEqual(15);
    expect(toOklch(tokens.color["danger-soft"]).C).toBeGreaterThan(plane.C + 0.02);
    // 색상각이 다른 톤(초록)은 면의 색조와 겹치지 않아서 면의 색조 위로 올릴 까닭이 없다.
    expect(toOklch(tokens.color["ok-soft"]).C).toBeLessThan(plane.C);
  });

  it("신호를 어떻게 골라도(네 프리셋 · 사람이 고른 hex) 선택 행 채움이 같은 규칙을 지킨다: 그릇이 그 위에서 살고 글자가 4.5다", () => {
    let accepted = 0;
    for (const row of ROWS) {
      for (const choice of [...SIGNAL_PRESET_IDS.map((preset) => ({ preset })), { custom: "#3b82f6" }, { custom: "#e11d48" }] as const) {
        const derived = deriveThemeMode(row.seed, { signal: choice });
        if (derived.signal.source === "choice") accepted++;
        expect([row.id, row.mode, JSON.stringify(choice), violations(derived)]).toEqual([row.id, row.mode, JSON.stringify(choice), []]);
      }
    }
    // 받아들여진 선택이 충분히 많아야 이 시험이 선택 경로를 잰 것이다(거절은 씨앗·기본·프리셋 경로로 물러나 같은 규칙을 지킨다).
    expect(accepted).toBeGreaterThan(150);
  });

  it("선택 행 채움은 면과 칩 그릇 사이에 앉는다: 면에서 1.05, 그릇에서 1.05 이상 떨어진다", () => {
    for (const { row, derived } of derivedRows) {
      const { tokens } = derived;
      const soft = tokens.color["signal-soft"];
      expect([row.id, row.mode, contrast(soft, tokens.color.surface) >= VESSEL_MIN_CONTRAST]).toEqual([row.id, row.mode, true]);
      expect([row.id, row.mode, contrast(soft, tokens.derived["muted-soft"]) >= VESSEL_MIN_CONTRAST]).toEqual([row.id, row.mode, true]);
    }
  });
});

describe("결정성과 순수성", () => {
  it("같은 씨앗은 같은 토큰을 낸다 (두 번 파생해도 같다)", () => {
    for (const row of ROWS) {
      expect(deriveThemeMode(row.seed, { adjust: true })).toEqual(deriveThemeMode({ ...row.seed }));
    }
  });

  it("씨앗 객체를 바꾸지 않는다", () => {
    const seed = { ...THEME_CATALOG[0].dark! };
    const before = JSON.stringify(seed);
    deriveThemeMode(seed);
    expect(JSON.stringify(seed)).toBe(before);
  });

  it("엔진 판은 비어 있지 않은 한 줄이다 (부트 캐시 키에 들어간다)", () => {
    expect(DERIVE_ENGINE_VERSION).toMatch(/^[A-Za-z0-9._-]+$/);
  });
});

describe("골든: 청사진 부록 C의 값과 한 글자까지 같은 곳과 달라진 곳", () => {
  const get = (id: string, mode: Mode) => deriveThemeMode(THEME_CATALOG.find((e) => e.id === id)![mode]!);

  it("github 라이트: Buzz 산수를 옮긴 면·글자 값이 프로토타입 골든과 같다", () => {
    const { tokens, pane } = get("github", "light");
    const c = tokens.color;
    expect(tokens.canvas[0]).toBe("#f6f6f6");
    expect(pane).toBe("#ffffff");
    expect(c.surface).toBe("#ffffff");
    expect(c["surface-muted"]).toBe("#f5f5f5");
    expect(c.ink).toBe("#24292e");
    // 프로토타입 골든은 `ink-muted` #68717b · `icon` #888f96 · `line-strong` #8c8e91이었다. 칩 그릇·눌린 행·옅은 채움 위
    // 4.5·3(H1·H-B)과 중립 채도 상한(H3)이 이 셋을 더 어둡고 덜 푸르게 옮겼다. 면(`surface`·`surface-muted`·바닥)과
    // `ink`·`line`은 그대로다.
    expect(c["ink-muted"]).toBe("#5d656f");
    expect(c.icon).toBe("#7b8188");
    expect(c.line).toBe("#e5e5e6");
    expect(c["line-strong"]).toBe("#7f8083");
    expect(contrast(c.ink, c.surface)).toBeCloseTo(14.67, 2);
    expect(contrast(c["ink-muted"], c.surface)).toBeCloseTo(5.9, 2);
    expect(contrast(c["ink-muted"], tokens.derived["muted-soft"])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c["ink-muted"], tokens.canvas[0])).toBeCloseTo(5.46, 2);
    expect(contrast(c["line-strong"], tokens.canvas[0])).toBeCloseTo(3.65, 2);
  });

  it("dracula 다크: 다크의 면은 판을 한 단씩 올린 값이다", () => {
    const { tokens, pane } = get("dracula", "dark");
    const c = tokens.color;
    expect(tokens.canvas[0]).toBe("#1c1d25");
    expect(pane).toBe("#282a36");
    expect(c.surface).toBe("#31333e");
    expect(c["surface-muted"]).toBe("#393b46");
    // 프로토타입 골든 #92a4d9: comment의 푸른 채도를 중립 상한(0.04)으로 눌렀다(H3). 면과 선은 그대로다.
    expect(c["ink-muted"]).toBe("#a9b2ca");
    expect(c.line).toBe("#474952");
  });

  it("nord 다크 단독: 신호는 테마의 씨앗(채도만 올려 중립과 갈랐다)이고 에이전트는 신호에 비켜 색상각을 돌렸다", () => {
    const derived = get("nord", "dark");
    // 씨앗 #88c0d0(C 0.07)은 선·아이콘과 0.047까지 가까워서 채도만 올렸다. 색상각은 씨앗 그대로의 청록이다.
    expect(derived.signal).toEqual({ source: "seed", boosted: true });
    expect(derived.tokens.color.signal).toBe("#75c3d8");
    expect(hueGap("#88c0d0", derived.tokens.color.signal)).toBeLessThan(6);
    expect(toOklch(derived.tokens.color.signal).C).toBeGreaterThan(toOklch("#88c0d0").C);
    expect(derived.notes.find((n) => n.role === "agent")?.rotated).toBeGreaterThan(0);
    const c = derived.tokens.color;
    expect(oklabDistance(c.agent, c.signal)).toBeGreaterThanOrEqual(SIGNAL_MIN_DISTANCE);
    expect(oklabDistance(c.agent, c["signal-text"])).toBeGreaterThanOrEqual(SIGNAL_MIN_DISTANCE);
  });

  it("catppuccin 라이트: 씨앗 ink(#4c4f69)가 `ink-muted`와 겹치지 않게 더 어두워졌다 (표면 위 7.06 → 9.37, 유리 하한 표가 바뀐다)", () => {
    const seed = THEME_CATALOG.find((e) => e.id === "catppuccin")!.light!;
    const { tokens } = get("catppuccin", "light");
    // 프로토타입은 이 행을 「불투명에서도 ink 7:1에 못 닿는 바탕」(유리 불가)으로 적었다(글자 7.06). 위계 규칙(H-C)이 `ink`를
    // 씨앗 너머로 밀어서 지금은 닿는다. 유리 하한(AP-3)은 이 토큰에서 다시 계산된다.
    expect(contrast(seed.fg, tokens.color.surface)).toBeCloseTo(7.06, 2);
    expect(contrast(tokens.color.ink, tokens.color.surface)).toBeGreaterThan(9);
    expect(toOklch(tokens.color.ink).L).toBeLessThan(toOklch(seed.fg).L);
  });
});

describe("신호: 씨앗 → 기본 → 네 프리셋 → 중립, 에이전트가 비킨다", () => {
  it("테마의 신호 씨앗이 받아들여지면 그 색에서 출발한다 (source seed, 채도를 올리지 않은 쪽)", () => {
    const seed = THEME_CATALOG.find((e) => e.id === "github")!.light!;
    const derived = deriveThemeMode(seed);
    expect(derived.signal).toEqual({ source: "seed" });
    expect(hueGap(seed.accent!, derived.tokens.color.signal)).toBeLessThan(8);
  });

  it("신호 씨앗이 위험색과 가까우면 기본 신호(새벽하늘의 주황)로 물러난다", () => {
    const derived = deriveThemeMode(THEME_CATALOG.find((e) => e.id === "red")!.dark!);
    expect(derived.signal).toEqual({ source: "default", seedRejection: "near-danger" });
  });

  it("기본 신호도 위험색에 걸리면 네 프리셋 가운데 처음 서는 것으로 물러난다 (synthwave-84 다크: 성운, 중립으로 접히지 않는다)", () => {
    const derived = deriveThemeMode(THEME_CATALOG.find((e) => e.id === "synthwave-84")!.dark!);
    expect(derived.signal).toEqual({
      source: "preset",
      preset: "seongun",
      seedRejection: "near-danger",
      defaultRejection: "near-danger",
    });
    const c = derived.tokens.color;
    // 예전에는 여기서 `signal-text`가 `ink`와 같은 색(거리 0)이었다(설계 리뷰 H2).
    expect(oklabDistance(c["signal-text"], c.ink)).toBeGreaterThan(0.1);
    expect(c.signal).not.toBe(c.ink);
    expect(violations(derived)).toEqual([]);
  });

  it("씨앗이 무채색이면(채도를 올려도 테마의 색이 못 된다) 중립 역할에 접히지 않고 기본·프리셋으로 물러난다 (min 라이트)", () => {
    const derived = deriveThemeMode(THEME_CATALOG.find((e) => e.id === "min")!.light!);
    // 예전에는 신호가 `line-strong`과 같은 회색(#8e8e8e, 거리 0)이었다(설계 리뷰 H2).
    expect(derived.signal.seedRejection).toBe("near-neutral");
    expect(derived.signal.source).not.toBe("seed");
    const c = derived.tokens.color;
    expect(oklabDistance(c.signal, c["line-strong"])).toBeGreaterThan(0.1);
    expect(toOklch(c.signal).C).toBeGreaterThan(0.08);
  });

  it("옅은 씨앗은 채도를 올려 받는다: 색상각은 씨앗 그대로이고 중립 역할과 0.06 넘게 갈린다 (tokyo-night 다크)", () => {
    const seed = THEME_CATALOG.find((e) => e.id === "tokyo-night")!.dark!;
    const derived = deriveThemeMode(seed);
    expect(derived.signal).toEqual({ source: "seed", boosted: true });
    const c = derived.tokens.color;
    expect(hueGap(seed.accent!, c.signal)).toBeLessThan(8);
    expect(toOklch(c.signal).C).toBeGreaterThan(toOklch(seed.accent!).C);
    expect(oklabDistance(c.signal, c["line-strong"])).toBeGreaterThanOrEqual(0.06);
  });

  it("사람이 고른 신호에는 중립과의 거리 규칙을 걸지 않는다 (직접 입력한 회색도 받는다)", () => {
    const seed = THEME_CATALOG.find((e) => e.id === "github")!.light!;
    const derived = deriveThemeMode(seed, { signal: { custom: "#8a8a8a" } });
    expect(derived.signal.source).toBe("choice");
  });

  it("사람이 프리셋을 고르면 받아들여지는 조합은 그 색에서 푼다 (source choice)", () => {
    const seed = THEME_CATALOG.find((e) => e.id === "nord")!.dark!;
    const derived = deriveThemeMode(seed, { signal: { preset: "hyeseong" } });
    expect(derived.signal).toEqual({ source: "choice" });
    expect(derived.tokens.color.signal).not.toBe(deriveThemeMode(seed).tokens.color.signal);
  });

  it("거절되는 조합(catppuccin-frappe 다크 × 홍염)은 이유를 알리고 테마의 신호로 물러난다 (AC 6)", () => {
    const seed = THEME_CATALOG.find((e) => e.id === "catppuccin-frappe")!.dark!;
    const chosen = deriveThemeMode(seed, { signal: { preset: "hongyeom" } });
    expect(chosen.signal.choiceRejection).toBe("near-danger");
    expect(chosen.signal.source).not.toBe("choice");
    expect(chosen.tokens.color.signal).toBe(deriveThemeMode(seed).tokens.color.signal);
    expect(violations(chosen)).toEqual([]);
  });

  it("사람이 고른 프리셋도 가리킨 행 위에서 읽힌다: signal-text 4.5, signal 3 (57행 × 받아들여지는 프리셋 전부)", () => {
    let checked = 0;
    const bad: string[] = [];
    for (const row of ROWS) {
      for (const preset of SIGNAL_PRESET_IDS) {
        const derived = deriveThemeMode(row.seed, { signal: { preset } });
        if (derived.signal.source !== "choice") continue;
        checked += 1;
        const { color: c, derived: d } = derived.tokens;
        if (contrast(c["signal-text"], d["surface-hover"]) < 4.5 - 1e-9) bad.push(`${row.id} ${row.mode} ${preset} signal-text`);
        if (contrast(c.signal, d["surface-hover"]) < 3 - 1e-9) bad.push(`${row.id} ${row.mode} ${preset} signal`);
      }
    }
    expect(checked).toBeGreaterThan(150); // 228조합 가운데 거절 43을 뺀 185
    expect(bad).toEqual([]);
  });

  it("직접 입력한 색도 같은 길이다: 도달할 수 있으면 받고 형식이 틀리면 거절 이유를 단다", () => {
    const seed = THEME_CATALOG.find((e) => e.id === "github")!.light!;
    const ok = deriveThemeMode(seed, { signal: { custom: "#7a3fd0" } });
    expect(ok.signal.source).toBe("choice");
    const bad = deriveThemeMode(seed, { signal: { custom: "purple" } });
    expect(bad.signal.choiceRejection).toBe("invalid-hex");
    expect(bad.signal.source).toBe("seed");
  });

  it("presetOutcomes는 같은 조합을 deriveThemeMode가 푼 것과 같게 말한다", () => {
    for (const row of ROWS) {
      const outcomes = presetOutcomes(row.seed);
      for (const preset of SIGNAL_PRESET_IDS) {
        const derived = deriveThemeMode(row.seed, { signal: { preset } });
        const outcome = outcomes[preset];
        if (outcome.ok) {
          expect([row.id, row.mode, preset, derived.signal.source]).toEqual([row.id, row.mode, preset, "choice"]);
          expect(derived.tokens.color.signal).toBe(outcome.signal);
          expect(derived.tokens.color["on-signal"]).toBe(outcome.onSignal);
        } else {
          expect([row.id, row.mode, preset, derived.signal.choiceRejection]).toEqual([row.id, row.mode, preset, outcome.reason]);
          expect(outcome.message.length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("프리셋 거절 통계: 에이전트가 양보하므로 거절은 전부 near-danger이고 홍염이 가장 많다 (57행 × 4프리셋 = 228)", () => {
    const reasons: Record<string, number> = {};
    const byPreset: Record<string, number> = {};
    for (const row of ROWS) {
      for (const [preset, outcome] of Object.entries(presetOutcomes(row.seed))) {
        if (outcome.ok) continue;
        reasons[outcome.reason] = (reasons[outcome.reason] ?? 0) + 1;
        byPreset[preset] = (byPreset[preset] ?? 0) + 1;
      }
    }
    expect(Object.keys(reasons)).toEqual(["near-danger"]);
    expect(byPreset.hongyeom).toBeGreaterThan(byPreset.seongun);
    expect(byPreset.hongyeom).toBeGreaterThan(byPreset.gamram ?? 0);
    // 구현 실측이다(테마 토큰 표 §8.5의 프로토타입 값은 합 39 · 홍염 26 · 성운 13이었다). 숫자가 움직이면 파생 산수가
    // 바뀐 것이니 고치는 사람이 알고 고친다. 혜성·감람은 한 곳도 거절되지 않는다.
    expect(reasons).toEqual({ "near-danger": 37 });
    expect(byPreset).toEqual({ hongyeom: 26, seongun: 11 });
  });

  it("agentYields가 켜진 풀이는 near-agent로 거절하지 않고, 꺼진 풀이는 거절한다", () => {
    const seed = THEME_CATALOG.find((e) => e.id === "nord")!.dark!;
    const derived = deriveThemeMode(seed);
    const tokens = { ...derived.tokens, color: { ...derived.tokens.color, agent: derived.tokens.color.signal } };
    const input = derived.tokens.color.signal;
    expect(resolveSignal(input, "dawnsky", "dark", tokens).ok).toBe(false);
    expect(resolveSignal(input, "dawnsky", "dark", tokens, { agentYields: true }).ok).toBe(true);
  });
});

describe("씨앗 합성 픽스처", () => {
  it("순백 바탕·순흑 글자 같은 극단 씨앗에서도 파생이 선다 (명도 범위가 [0.02, 1.0])", () => {
    const light = deriveThemeMode({ bg: "#ffffff", fg: "#000000" });
    expect(violations(light)).toEqual([]);
    const dark = deriveThemeMode({ bg: "#000000", fg: "#ffffff" });
    expect(violations(dark)).toEqual([]);
    expect(dark.mode).toBe("dark");
  });

  it("글자가 바탕과 거의 같아도 ink가 4.5를 넘게 옮겨진다", () => {
    const derived = deriveThemeMode({ bg: "#202020", fg: "#262626" });
    expect(contrast(derived.tokens.color.ink, derived.tokens.color.surface)).toBeGreaterThanOrEqual(4.5);
    expect(derived.notes.some((n) => n.role === "ink")).toBe(true);
  });

  it("어느 방향으로도 4.5:1에 닿지 못하는 중간 휘도 바탕은 던진다 (거절은 구문 오류와 도달 불가뿐)", () => {
    expect(() => deriveThemeMode({ bg: "#7f7f7f", fg: "#7f7f7f" })).toThrow(/no lightness reaches/);
  });

  it("씨앗이 형식이 틀리면 던진다", () => {
    expect(() => deriveThemeMode({ bg: "nope", fg: "#ffffff" } as ThemeSeed)).toThrow();
  });

  it("전체 파이프라인: 합성 테마 객체 → 씨앗 → 파생이 한 번에 서고, comment가 muted 글자의 출발점이다", () => {
    const seed = extractSeed({
      colors: { "editor.background": "#1b2b34", "editor.foreground": "#cdd3de", focusBorder: "#6699cc" },
      tokenColors: [{ scope: "comment", settings: { foreground: "#65737e" } }],
    })!;
    const derived = deriveThemeMode(seed);
    expect(violations(derived)).toEqual([]);
    expect(derived.tokens.color["ink-muted"]).not.toBe(derived.tokens.color.ink);
  });
});

describe("CSS 변수: 루트에 꽂는 한 벌", () => {
  const nord = deriveThemeMode(THEME_CATALOG.find((e) => e.id === "nord")!.dark!);
  const github = {
    light: deriveThemeMode(THEME_CATALOG.find((e) => e.id === "github")!.light!),
    dark: deriveThemeMode(THEME_CATALOG.find((e) => e.id === "github")!.dark!),
  };

  it("이름 집합은 첫 파티 생성 CSS의 이름 집합 + --pane이다 (띠는 카탈로그에 없다)", () => {
    expect(DERIVED_VAR_NAMES).toHaveLength(33);
    expect(Object.keys(deriveCssVars(github)).sort()).toEqual([...DERIVED_VAR_NAMES].sort());
    expect(Object.keys(deriveCssVars({ dark: nord })).sort()).toEqual([...DERIVED_VAR_NAMES].sort());
  });

  it("쌍 테마는 light-dark(라이트, 다크) 한 줄이고 단일 모드는 색 하나다", () => {
    const pair = deriveCssVars(github);
    expect(pair["--ink"]).toBe(`light-dark(${github.light.tokens.color.ink}, ${github.dark.tokens.color.ink})`);
    expect(pair["--pane"]).toBe(`light-dark(${github.light.pane}, ${github.dark.pane})`);
    const solo = deriveCssVars({ dark: nord });
    expect(solo["--ink"]).toBe(nord.tokens.color.ink);
    expect(solo["--glass"]).toBe(nord.tokens.glass);
    expect(Object.values(solo).some((v) => v.includes("light-dark"))).toBe(false);
  });

  it("모든 값이 부트 캐시 문법(색 하나 또는 light-dark 쌍)을 지킨다 — 하나라도 어기면 캐시가 통째로 버려진다", () => {
    for (const row of ROWS) {
      const parts = row.mode === "light" ? { light: deriveThemeMode(row.seed) } : { dark: deriveThemeMode(row.seed) };
      const vars = deriveCssVars(parts);
      const parsed = parseThemeCache(JSON.stringify({ key: `1|catalog:${row.id}|-`, vars }));
      expect([row.id, row.mode, parsed !== null]).toEqual([row.id, row.mode, true]);
    }
    for (const entry of THEME_CATALOG.filter((e) => e.light && e.dark)) {
      const vars = deriveCssVars({
        light: deriveThemeMode(entry.light!),
        dark: deriveThemeMode(entry.dark!),
      });
      expect([entry.id, parseThemeCache(JSON.stringify({ key: `1|catalog:${entry.id}|-`, vars })) !== null]).toEqual([entry.id, true]);
    }
  });

  it("값에 var()·중첩·세미콜론이 없다", () => {
    for (const value of Object.values(deriveCssVars(github))) {
      expect(value).not.toMatch(/var\(|;|\{|\}|url\(|"|'/);
    }
  });
});

describe("미리보기 타일 변수", () => {
  const derived = deriveThemeMode(THEME_CATALOG.find((e) => e.id === "github")!.dark!);

  it("열셋이고 이름이 TILE_VAR_NAMES와 같다", () => {
    const vars = tileVars(derived.tokens, derived.mode, derived.pane);
    expect(Object.keys(vars).sort()).toEqual([...TILE_VAR_NAMES].sort());
    expect(TILE_VAR_NAMES).toHaveLength(13);
  });

  it("파생 테마는 pane을 그대로, 첫 파티는 웹 셸 규칙(라이트 surface, 다크 canvas-mid)을 쓴다", () => {
    expect(tileVars(derived.tokens, "dark", derived.pane)["--pane"]).toBe(derived.pane);
    expect(tileVars(derived.tokens, "light")["--pane"]).toBe(derived.tokens.color.surface);
    expect(tileVars(derived.tokens, "dark")["--pane"]).toBe(derived.tokens.canvas[1]);
  });

  it("띠가 있는 테마는 --band · --on-band · --on-band-muted를 싣고, 띠가 없으면 싣지 않는다 (#6491)", () => {
    for (const mode of ["light", "dark"] as const) {
      const noeul = tileVars(THEMES.noeul[mode], mode);
      expect(noeul["--band"]).toBe(THEMES.noeul[mode].band!.band);
      expect(noeul["--on-band"]).toBe(THEMES.noeul[mode].band!["on-band"]);
      expect(noeul["--on-band-muted"]).toBe(THEMES.noeul[mode].band!["on-band-muted"]);

      const dawnsky = tileVars(THEMES.dawnsky[mode], mode);
      for (const name of TILE_BAND_VAR_NAMES) expect(name in dawnsky).toBe(false);
    }

    const withBand = deriveThemeMode(THEME_CATALOG.find((e) => e.id === "github")!.dark!, {
      shape: { band: "#1c2440" },
    });
    const bandTile = tileVars(withBand.tokens, "dark", withBand.pane);
    expect(bandTile["--band"]).toBe(withBand.tokens.band!.band);
    expect(bandTile["--on-band"]).toBe(withBand.tokens.band!["on-band"]);
    expect(bandTile["--on-band-muted"]).toBe(withBand.tokens.band!["on-band-muted"]);
  });
});
