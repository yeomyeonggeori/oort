import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { THEME_CATALOG } from "@momo/core/design/themeCatalog.generated";
import { deriveCatalogMode } from "@momo/core/design/deriveCatalog";
import { mixOklab } from "@momo/core/design/color";
import { AGENT_FACE_TONES } from "@momo/core/features/workspace/agentFace";
import { THEMES, THEME_IDS, type Mode } from "@momo/core/design/themes";
import {
  CHIP_VESSEL_MIN_CONTRAST,
  CHIP_VESSEL_MIN_DISTANCE,
  CHIP_VESSEL_MIN_SIBLING_DISTANCE,
  CHIP_VESSEL_SURFACES,
  CONTROL_SURFACES,
  FOREGROUNDS,
  PRESSED_DISTINCT_FROM,
  SURFACES,
  TONE_VESSELS,
  contrast,
  deltaE,
  foregroundHosts,
  hueGap,
} from "../tokens.contrast.test";

// =============================================================================
// 카탈로그 57 테마-모드가 **첫 파티의 닫힌 표**(`tokens.contrast.test.ts`: `SURFACES` 17면 · `FOREGROUNDS` · `CONTROL_SURFACES` ·
// `foregroundHosts`, 그리고 칩 그릇의 `CHIP_VESSEL_SURFACES` · `TONE_VESSELS` · 형제 거리 · 눌린 면의 `PRESSED_DISTINCT_FROM`)로 같은 계약을
// 지키는가 (AP-1b #4188, 설계 리뷰 2차 H-B · 3차 H-1). 이 파일은 표를 **복사하지 않고 가져온다**: core의 자(`derive.test.ts`의
// `bandViolations`·`vesselViolations`)가 자기 목록을 쓰면 첫 파티 표가 늘어도 카탈로그가 따라오지 않는다(README §5.5 ②). 3차 H-1은 2차의 이
// 시험이 글자 대비만 가져오고 그릇 표는 안 가져와서 톤 그릇이 중립 그릇으로 접힌 채 초록이었던 자리다.
//
// 첫 파티는 손으로 맞춘 여유로 이 계약의 일부를 못 지킨다(예: 흑연 라이트의 에이전트가 가리킨 행 위 4.43). 그래서 대조군은
// 「첫 파티가 지키는 만큼」이 아니라 「카탈로그 57행이 **전부** 지킨다」를 단정하고, 첫 파티의 잔량은 아래 표로 적는다.
// =============================================================================

const surfaceMap = (c: Record<string, string>, d: Record<string, string>, canvas: readonly string[], pane: string): Record<string, string> => ({
  surface: c.surface,
  "surface-muted": c["surface-muted"],
  sheet: c.sheet,
  pane,
  "canvas-top": canvas[0],
  "canvas-mid": canvas[1],
  "canvas-bottom": canvas[2],
  // 이행 별칭(tokens.css): `surface-raised` = `surface`, `surface-sidebar` = `sheet`, `accent-soft` = `surface-pressed`(고른 것, #8107).
  "surface-raised": c.surface,
  "surface-sidebar": c.sheet,
  "surface-hover": d["surface-hover"],
  "surface-pressed": d["surface-pressed"],
  "accent-soft": d["surface-pressed"],
  "signal-soft": c["signal-soft"],
  "agent-soft": c["agent-soft"],
  "muted-soft": d["muted-soft"],
  "ok-soft": c["ok-soft"],
  "warn-soft": c["warn-soft"],
  "danger-soft": c["danger-soft"],
});

interface Row {
  name: string;
  color: Record<string, string>;
  surfaces: Record<string, string>;
}

const CATALOG_ROWS: Row[] = THEME_CATALOG.flatMap((entry) =>
  (["light", "dark"] as const).flatMap((mode: Mode) => {
    if (!entry[mode]) return [];
    const derived = deriveCatalogMode(entry.id, mode, null)!;
    const color = derived.tokens.color as unknown as Record<string, string>;
    const d = derived.tokens.derived as unknown as Record<string, string>;
    return [{ name: `${entry.id} ${mode}`, color, surfaces: surfaceMap(color, d, derived.tokens.canvas, derived.pane) }];
  })
);

/** 첫 파티 6행이 그릇 규칙을 못 지키는 줄의 천장(측정 15: 흑연·노을띠의 선택 행·눌린 행 위 그릇). 줄어들기만 한다. */
const VESSEL_FIRST_PARTY_RESIDUE = 15;

const FIRST_PARTY_ROWS: Row[] = THEME_IDS.flatMap((id) =>
  (["light", "dark"] as const).map((mode: Mode) => {
    const t = THEMES[id][mode];
    const color = t.color as unknown as Record<string, string>;
    // 본문 판은 웹 셸의 값이다: 라이트 surface, 다크 canvas-mid.
    return {
      name: `${id} ${mode}`,
      color,
      surfaces: surfaceMap(color, t.derived as unknown as Record<string, string>, t.canvas, mode === "light" ? color.surface : t.canvas[1]),
    };
  })
);

/** 한 행이 닫힌 표를 어긴 곳(읽을 수 있는 줄). 비어 있으면 모두 지킨다. */
function misses(row: Row): string[] {
  const out: string[] = [];
  for (const fg of FOREGROUNDS) {
    for (const bg of foregroundHosts(fg)) {
      const ratio = Number(contrast(row.color[fg], row.surfaces[bg]).toFixed(2));
      if (ratio < 4.5) out.push(`${fg} on ${bg} ${ratio} < 4.5`);
    }
  }
  for (const bg of CONTROL_SURFACES) {
    const ratio = Number(contrast(row.color["line-strong"], row.surfaces[bg]).toFixed(2));
    if (ratio < 3) out.push(`line-strong on ${bg} ${ratio} < 3`);
  }
  return out;
}

describe("카탈로그는 첫 파티의 닫힌 표를 전수로 지킨다 (17면 · 전경 일곱 · 테두리 컨트롤 면)", () => {
  it("표가 카탈로그의 면 이름을 다 덮는다: 표에 있는데 카탈로그에 매핑이 없는 면은 없다", () => {
    for (const name of SURFACES) expect(CATALOG_ROWS[0].surfaces[name], name).toBeTruthy();
    // `signal-soft`는 칩의 그릇이라 본문 면 표에는 없다.
    expect(Object.keys(CATALOG_ROWS[0].surfaces).sort()).toEqual([...SURFACES, "signal-soft"].sort());
  });

  it("57행이 그대로다 (쌍 16 × 2 + 라이트 단독 1 + 다크 단독 24)", () => {
    expect(CATALOG_ROWS).toHaveLength(57);
  });

  it.each(CATALOG_ROWS.map((row) => [row.name, row] as const))("%s: 글자·톤 글자 4.5, 테두리 3을 첫 파티와 같은 면 위에서 지킨다", (_name, row) => {
    expect(misses(row)).toEqual([]);
  });

  it("ink·ink-muted는 17면 전부에서, 톤 글자는 첫 파티가 제외한 면(눌린 행·칩 그릇)에서도 지킨다: 첫 파티보다 강한 보장이다", () => {
    for (const row of CATALOG_ROWS) {
      for (const bg of SURFACES) {
        for (const fg of ["ink", "ink-muted"] as const) {
          expect(contrast(row.color[fg], row.surfaces[bg]), `${row.name} ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5 - 1e-9);
        }
      }
      for (const fg of ["signal-text", "agent", "ok", "warn", "danger"] as const) {
        for (const bg of ["surface-pressed", "muted-soft"]) {
          expect(contrast(row.color[fg], row.surfaces[bg]), `${row.name} ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5 - 1e-9);
        }
      }
    }
  });
});

/** 한 행이 첫 파티의 칩 그릇 규칙을 어긴 곳(읽을 수 있는 줄). 비어 있으면 모두 지킨다. */
function vesselMisses(row: Row): string[] {
  const out: string[] = [];
  const S = row.surfaces;
  // 그릇은 자기가 서는 어떤 행 바탕 위에서도 살아남는다: 대비와 OKLab 거리, 두 자를 함께 (#1515).
  for (const [vessel, hosts] of CHIP_VESSEL_SURFACES) {
    for (const host of hosts) {
      const ratio = Number(contrast(S[vessel], S[host]).toFixed(3));
      const distance = Number(deltaE(S[vessel], S[host]).toFixed(4));
      if (ratio < CHIP_VESSEL_MIN_CONTRAST) out.push(`${vessel} on ${host} contrast ${ratio} < ${CHIP_VESSEL_MIN_CONTRAST}`);
      if (distance < CHIP_VESSEL_MIN_DISTANCE) out.push(`${vessel} on ${host} distance ${distance} < ${CHIP_VESSEL_MIN_DISTANCE}`);
    }
  }
  // 그릇은 상호작용 상태와 값을 나누지 않는다.
  for (const [vessel] of CHIP_VESSEL_SURFACES) {
    for (const state of ["surface-hover", "accent-soft", "surface-pressed"] as const) {
      if (S[vessel].toLowerCase() === S[state].toLowerCase()) out.push(`${vessel} shares a value with ${state}`);
    }
  }
  // 톤 그릇은 자기 톤의 색상 가족 안에 머물고(#1516), 나란히 서는 중립 그릇과 다른 재료다.
  for (const [vessel, tone] of TONE_VESSELS) {
    const gap = Math.round(hueGap(S[vessel], row.color[tone]));
    if (gap > 15) out.push(`${vessel} vs ${tone} hue gap ${gap} > 15`);
    const apart = Number(deltaE(S[vessel], S["muted-soft"]).toFixed(4));
    if (apart < CHIP_VESSEL_MIN_SIBLING_DISTANCE) out.push(`${vessel} vs muted-soft distance ${apart} < ${CHIP_VESSEL_MIN_SIBLING_DISTANCE}`);
  }
  // 눌린 행은 다른 모든 옅은 채움과 다른 재료다(#2000 B-1).
  for (const other of PRESSED_DISTINCT_FROM) {
    const distance = Number(deltaE(S["surface-pressed"], S[other]).toFixed(4));
    if (distance < 0.02) out.push(`surface-pressed vs ${other} distance ${distance} < 0.02`);
  }
  // 선택 행(`accent-soft`)은 가리킨 행과도 다른 재료다: 키보드 강조와 가리킴은 다른 단계다(`ComposerAutocompleteList.tsx`, design-review M-1).
  const hoverGap = Number(deltaE(S["accent-soft"], S["surface-hover"]).toFixed(4));
  if (hoverGap < CHIP_VESSEL_MIN_DISTANCE) out.push(`accent-soft vs surface-hover distance ${hoverGap} < ${CHIP_VESSEL_MIN_DISTANCE}`);
  return out;
}

describe("카탈로그는 첫 파티의 칩 그릇 규칙도 전수로 지킨다 (그릇 생존 · 상태와 값 분리 · 톤 색상 가족 · 형제 거리 · 눌린 면 재료)", () => {
  it.each(CATALOG_ROWS.map((row) => [row.name, row] as const))("%s: 그릇이 모든 행 바탕 위에서 살아남고 톤 그릇이 중립 그릇으로 접히지 않는다", (_name, row) => {
    expect(vesselMisses(row)).toEqual([]);
  });

  it("표가 그릇 다섯 줄(중립 · 톤 셋)과 톤 셋을 덮는다: 가져온 표가 비어 있어 모든 단정이 헛도는 일이 없다", () => {
    expect(CHIP_VESSEL_SURFACES.map(([vessel]) => vessel)).toEqual(["muted-soft", "ok-soft", "warn-soft", "danger-soft"]);
    expect(TONE_VESSELS.map(([vessel]) => vessel)).toEqual(["ok-soft", "warn-soft", "danger-soft"]);
    expect(PRESSED_DISTINCT_FROM.length).toBeGreaterThanOrEqual(9);
  });
});

describe("대조군: 첫 파티 6행의 잔량 (카탈로그가 더 강하게 지킨다는 말이 근거를 갖게 한다)", () => {
  it("첫 파티는 이 표를 일부 못 지킨다(손으로 맞춘 값): 잔량 13줄, 모두 2.5 초과다 (천장은 줄어들기만 한다)", () => {
    const all = FIRST_PARTY_ROWS.flatMap((row) => misses(row).map((line) => `${row.name}: ${line}`));
    // 이 잔량은 이 PR이 만든 것이 아니고(첫 파티 값은 그대로), 카탈로그가 같은 표에서 0이라는 비교의 기준이다.
    expect(all.length).toBeGreaterThan(0);
    expect(all.length).toBeLessThanOrEqual(13);
    for (const line of all) {
      const ratio = Number(/(\d+\.\d+) < /.exec(line)![1]);
      expect(ratio, line).toBeGreaterThan(2.5);
    }
  });

  it("첫 파티의 그릇 규칙도 6행 전부는 못 지킨다(실제 시험은 새벽하늘 `:root`만 잰다): 잔량은 줄어들기만 하고, 새벽하늘 자신은 0이다", () => {
    const rest = FIRST_PARTY_ROWS.flatMap((row) => vesselMisses(row).map((line) => `${row.name}: ${line}`));
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.length).toBeLessThanOrEqual(VESSEL_FIRST_PARTY_RESIDUE);
    expect(FIRST_PARTY_ROWS.filter((row) => row.name.startsWith("dawnsky")).flatMap(vesselMisses)).toEqual([]);
  });
});

// =============================================================================
// 메시지 줄의 옅은 호버 면 (#4324). `tokens.css`의 `row-hover` 유틸은 `--surface-hover`를 `--row-hover-strength`만 섞는다.
// 57행 전부에서 그 면이 (1) 본문 판과 눈에 띄게 다르고 (2) 가리킨 행(`--surface-hover` 100%)보다 옅고 (3) 그 위 글자 대비가
// 살아 있어야 한다. 강도는 CSS에서 읽는다 — 시험이 자기 숫자를 들고 있으면 CSS를 바꿔도 초록이다.
// =============================================================================

const TOKENS_CSS = readFileSync(new URL("../tokens.css", import.meta.url), "utf8");
const FIND_MATCH = (() => {
  const source = readFileSync(new URL("../../features/search/findHighlight.tsx", import.meta.url), "utf8");
  const [, fill, ring] = /"rounded-sm bg-([a-z-]+) text-ink ring-1 ring-inset ring-([a-z-]+)"/.exec(source) ?? [];
  if (fill === undefined || ring === undefined) throw new Error("찾은 말의 채움과 테두리를 못 읽었다");
  return { fill, ring };
})();
const ROW_HOVER_STRENGTH = Number(/--row-hover-strength:\s*(\d+)%/.exec(TOKENS_CSS)?.[1] ?? "NaN") / 100;

// =============================================================================
// 앱 전체 다듬기 (#8107): 얼굴의 일곱 단 · 받은 말풍선 · 카드 화면의 바탕 · 고른 줄 · 「응답 필요」. 섞는 식은 CSS에서 읽는다.
// =============================================================================

/** CSS의 `light-dark(…)` · `color-mix(in oklab, …)` · `var()`를 그 줄의 역할 값으로 푼다. */
function painted(name: string, row: Row): string {
  const decl = new RegExp(`\\n  --${name}: ([^;]+);`).exec(TOKENS_CSS)?.[1];
  if (decl === undefined) throw new Error(`--${name} missing from tokens.css`);
  const split = (body: string): string[] => {
    const out = [""];
    let depth = 0;
    for (const ch of body) {
      if (ch === "(") depth += 1;
      if (ch === ")") depth -= 1;
      if (ch === "," && depth === 0) out.push("");
      else out[out.length - 1] += ch;
    }
    return out.map((part) => part.trim());
  };
  const solve = (raw: string): string => {
    const value = raw.trim();
    if (value.startsWith("#")) return value;
    const call = /^([a-z-]+)\((.*)\)$/s.exec(value);
    if (!call) throw new Error(`cannot read ${value}`);
    if (call[1] === "var") {
      const role = call[2].slice(2);
      return row.color[role] ?? row.surfaces[role] ?? painted(role, row);
    }
    const parts = split(call[2]);
    if (call[1] === "light-dark") return solve(parts[row.name.endsWith("light") ? 0 : 1]);
    const [, first, share] = /^(.*) (\d+)%$/.exec(parts[1])!;
    return mixOklab(solve(parts[2]), solve(first), Number(share) / 100);
  };
  return solve(decl);
}

describe("앱 전체 다듬기의 색은 63 테마 · 모드 모두에서 글자 4.5를 넘는다 (#8107)", () => {
  const TONES = ["signal-text", "agent", "ok", "warn", "danger"] as const;
  it.each([...FIRST_PARTY_ROWS, ...CATALOG_ROWS].map((row) => [row.name, row] as const))("%s", (_name, row) => {
    const out: string[] = [];
    const need = (what: string, fg: string, bg: string, min = 4.5) => {
      const ratio = Number(contrast(fg, bg).toFixed(2));
      if (ratio < min) out.push(`${what} ${ratio} < ${min}`);
    };
    for (let n = 1; n <= AGENT_FACE_TONES; n += 1) need(`얼굴 ${n}단`, painted(`on-agent-tone-${n}`, row), painted(`agent-tone-${n}`, row));
    const selected = painted("selected", row);
    for (const bg of ["bubble-other", "ground"]) for (const fg of ["ink", "ink-muted", ...TONES]) need(`${fg} on ${bg}`, row.color[fg], painted(bg, row));
    for (const fg of ["ink", "ink-muted"]) need(`${fg} on 고른 줄`, row.color[fg], selected);
    for (const fg of TONES) for (const bg of [selected, row.surfaces["muted-soft"]]) need(`${fg} on 고른 줄(누름 포함)`, painted(`selected-${fg}`, row), bg);
    need("입력 테두리 on 고른 줄", painted("selected-line-strong", row), selected, 3);
    for (const bg of ["surface", "pane", "surface-hover", "signal-soft"]) need(`응답 필요 on ${bg}`, row.color["signal-text"], row.surfaces[bg]);
    // 「응답 필요」 칩의 그릇은 명도가 아니라 색상으로 줄과 갈린다(톤 그릇의 대비 1.05 대신 OKLab 거리만 잰다).
    for (const host of ["surface", "surface-hover", "accent-soft"]) if (deltaE(row.surfaces["signal-soft"], row.surfaces[host]) < 0.02) out.push(`응답 필요 칩이 ${host}에 녹는다`);
    // 받은 말풍선은 대화 판에서, 말풍선 안의 카드 면은 말풍선에서 갈린다.
    for (const host of ["pane", "surface"]) if (deltaE(painted("bubble-other", row), row.surfaces[host]) < 0.02) out.push(`말풍선이 ${host}에 녹는다`);
    // 대화 안 찾기: 지금 서 있지 않은 결과(#8219). 옅은 채움은 말풍선에 묻히므로 테두리가 짚는다. 두 색은 컴포넌트에서 읽는다.
    for (const bg of ["bubble-other", "pane"]) need(`찾은 말의 테두리 on ${bg}`, row.color[FIND_MATCH.ring], row.surfaces[bg] ?? painted(bg, row), 3);
    need("ink on 찾은 말", row.color.ink, row.surfaces[FIND_MATCH.fill]);
    expect(out).toEqual([]);
  });
});

const channel = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
/** `fg`를 불투명도 `alpha`로 `bg` 위에 얹은 색(sRGB 합성, 브라우저의 투명 위 `color-mix` + 위 칠과 같다). */
function over(fg: string, bg: string, alpha: number): string {
  const mixed = [0, 1, 2].map((i) => Math.round(channel(fg, i) * alpha + channel(bg, i) * (1 - alpha)));
  return `#${mixed.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * 옅은 호버 면과 본문 판의 거리(OKLab) 범위. 본문 판 57행을 실측한 값은 0.0239~0.0360이고(2026-10-25), 하한은 그보다 조금
 * 아래(사람이 가려낼 수 있는 단계: 첫 파티의 상태 채움 하한이 0.02), 상한은 「튀지 않는다」(가리킨 행 100%의 최소 0.0479 아래).
 */
const ROW_HOVER_MIN_DISTANCE = 0.02;
const ROW_HOVER_MAX_DISTANCE = 0.045;

describe("옅은 줄 호버 면은 57행 모두에서 보이되 튀지 않는다 (#4324)", () => {
  it("강도를 CSS에서 읽었다(0 초과 1 미만)", () => {
    expect(ROW_HOVER_STRENGTH).toBeGreaterThan(0);
    expect(ROW_HOVER_STRENGTH).toBeLessThan(1);
  });

  it.each(CATALOG_ROWS.map((row) => [row.name, row] as const))("%s: 본문 판 위에서 보이고, 가리킨 행보다 옅고, 글자 대비 4.5를 지킨다", (_name, row) => {
    const S = row.surfaces;
    const out: string[] = [];
    // 줄이 서는 바닥은 본문 판이다(타임라인·스레드 패널 `bg-pane`, 인박스 목록). 카드 면(`surface`) 위의 줄은 없다.
    for (const host of ["pane"] as const) {
      const soft = over(S["surface-hover"], S[host], ROW_HOVER_STRENGTH);
      const seen = Number(deltaE(S[host], soft).toFixed(4));
      const full = Number(deltaE(S[host], S["surface-hover"]).toFixed(4));
      if (seen < ROW_HOVER_MIN_DISTANCE) out.push(`${host} 위 옅은 호버 거리 ${seen} < ${ROW_HOVER_MIN_DISTANCE}`);
      if (seen > ROW_HOVER_MAX_DISTANCE) out.push(`${host} 위 옅은 호버 거리 ${seen} > ${ROW_HOVER_MAX_DISTANCE} (튄다)`);
      if (seen >= full) out.push(`${host} 위 옅은 호버 ${seen}가 가리킨 행 ${full}보다 옅지 않다`);
      for (const fg of ["ink", "ink-muted"] as const) {
        const ratio = Number(contrast(row.color[fg], soft).toFixed(2));
        if (ratio < 4.5) out.push(`${fg} on 옅은 호버(${host}) ${ratio} < 4.5`);
      }
    }
    expect(out).toEqual([]);
  });

  it("사보타주: 강도 100%면 가리킨 행과 같아져 「옅다」 단정이 붉다(자가 점검)", () => {
    const row = CATALOG_ROWS[0];
    const full = over(row.surfaces["surface-hover"], row.surfaces.pane, 1);
    expect(deltaE(row.surfaces.pane, full)).toBeCloseTo(deltaE(row.surfaces.pane, row.surfaces["surface-hover"]), 6);
    const weak = over(row.surfaces["surface-hover"], row.surfaces.pane, 0.02);
    expect(deltaE(row.surfaces.pane, weak)).toBeLessThan(ROW_HOVER_MIN_DISTANCE);
  });
});

// =============================================================================
// 인용 카드의 그릇 (#5421, 디자인 검수 6a 웹 M1). 카드(`quote-card` 유틸)의 쉬는 면 `--surface-muted`는 라이트에서 줄 호버 면
// (`--surface-hover` 50%) 바로 옆에 떨어져 가리키거나 키보드로 서면 그릇이 행 채움에 녹았다(대비 1.035 · OKLab 0.012). 그 순간 카드가 입는 면은
// **CSS 에서 읽는다** — 시험이 자기 토큰 이름을 들고 있으면 CSS 를 바꿔도 초록이다. 두 자는 정본 §2.2 「그릇의 생존」(대비 ≥ 1.05 그리고 OKLab ≥ 0.02).
// 카드 위 글자(머리 `--ink-muted` · 본문 `--ink`)는 그 면 위에서도 본문 AA 4.5를 지킨다.
// =============================================================================

const QUOTE_CARD_CSS = /@utility quote-card \{([\s\S]*?)\n\}/.exec(TOKENS_CSS)?.[1] ?? "";
const quoteCardToken = (selector: string): string | undefined =>
  new RegExp(`${selector}\\s*&\\s*\\{\\s*background-color:\\s*var\\(--([a-z-]+)\\)`).exec(QUOTE_CARD_CSS)?.[1];
const QUOTE_CARD_REST = /^\s*background-color:\s*var\(--([a-z-]+)\)/m.exec(QUOTE_CARD_CSS)?.[1];
const QUOTE_CARD_HOVER = quoteCardToken("\\.row-hover:hover:not\\(:active\\)");
const QUOTE_CARD_FOCUS = quoteCardToken("\\.row-hover:focus-visible:not\\(:active\\)");
const CARD_MIN_CONTRAST = 1.05;
const CARD_MIN_DISTANCE = 0.02;

describe("인용 카드 그릇은 줄 호버·초점 면 위에서도 §2.2 두 자를 넘는다 (#5421)", () => {
  it("CSS 에서 쉬는 면과 호버·초점 면의 토큰을 읽었고, 호버 면이 쉬는 면과 다르며 호버·초점이 같은 면이다", () => {
    expect(QUOTE_CARD_REST).toBe("surface-muted");
    expect(QUOTE_CARD_HOVER).toBeDefined();
    expect(QUOTE_CARD_FOCUS).toBe(QUOTE_CARD_HOVER);
    expect(QUOTE_CARD_HOVER).not.toBe(QUOTE_CARD_REST);
  });

  it.each([...FIRST_PARTY_ROWS, ...CATALOG_ROWS].map((row) => [row.name, row] as const))("%s: 호버·초점 줄 면 위에서 카드가 두 자를 넘고 글자 대비 4.5를 지킨다", (_name, row) => {
    const S = row.surfaces;
    const out: string[] = [];
    const rowFace = over(S["surface-hover"], S.pane, ROW_HOVER_STRENGTH);
    for (const [state, token] of [["호버", QUOTE_CARD_HOVER], ["초점", QUOTE_CARD_FOCUS]] as const) {
      const card = S[token ?? ""];
      if (card === undefined) {
        out.push(`${state}: 표에 없는 토큰 ${token}`);
        continue;
      }
      const ratio = Number(contrast(card, rowFace).toFixed(3));
      const distance = Number(deltaE(card, rowFace).toFixed(4));
      if (ratio < CARD_MIN_CONTRAST) out.push(`${state}: 카드 ${token} ↔ 줄 면 대비 ${ratio} < ${CARD_MIN_CONTRAST}`);
      if (distance < CARD_MIN_DISTANCE) out.push(`${state}: 카드 ${token} ↔ 줄 면 OKLab ${distance} < ${CARD_MIN_DISTANCE}`);
      for (const fg of ["ink", "ink-muted"] as const) {
        const text = Number(contrast(row.color[fg], card).toFixed(2));
        if (text < 4.5) out.push(`${state}: ${fg} on 카드 ${text} < 4.5`);
      }
    }
    expect(out).toEqual([]);
  });

  it("사보타주: 카드가 쉬는 면 그대로면 dawnsky 라이트에서 줄 호버 면에 녹는다(1.035 · 0.012) — 단정이 실제 문제를 잰다(자가 점검)", () => {
    const light = FIRST_PARTY_ROWS.find((row) => row.name === "dawnsky light")!;
    const S = light.surfaces;
    const rowFace = over(S["surface-hover"], S.pane, ROW_HOVER_STRENGTH);
    const rest = S[QUOTE_CARD_REST ?? ""];
    expect(contrast(rest, rowFace)).toBeLessThan(CARD_MIN_CONTRAST);
    expect(deltaE(rest, rowFace)).toBeLessThan(CARD_MIN_DISTANCE);
    // 그리고 호버 면은 넘는다.
    const hover = S[QUOTE_CARD_HOVER ?? ""];
    expect(contrast(hover, rowFace)).toBeGreaterThanOrEqual(CARD_MIN_CONTRAST);
    expect(deltaE(hover, rowFace)).toBeGreaterThanOrEqual(CARD_MIN_DISTANCE);
  });

  it("두 상태 규칙이 `row-hover` 와 같은 조건이다 — 호버는 (hover: hover)만, 둘 다 눌림(:active)에서 물러난다", () => {
    expect(QUOTE_CARD_CSS).toMatch(/@media \(hover: hover\) \{\s*\.row-hover:hover:not\(:active\) &/);
    expect(QUOTE_CARD_CSS).toMatch(/\.row-hover:focus-visible:not\(:active\) &/);
    // 줄의 호버·초점 유틸이 같은 두 조건을 쓴다(한쪽이 바뀌면 카드가 따라오지 못해 이 단정이 붉다).
    const rowHover = /@utility row-hover \{([\s\S]*?)\n\}/.exec(TOKENS_CSS)?.[1] ?? "";
    expect(rowHover).toMatch(/@media \(hover: hover\) \{\s*&:hover:not\(:active\)/);
    expect(rowHover).toMatch(/&:focus-visible:not\(:active\)/);
  });
});

// =============================================================================
// 줄 착지 면 (#4324 결정 2). `landed-surface` 유틸 = `--warn-soft` 바탕 + `--warn`을 OKLab으로 N% 섞은 1px 테두리(폰 #4300의
// `warnSurface`·`warnBorder`와 같은 말). 57행 전부에서 (1) 그 위 글자 대비가 4.5 이상이고 (2) 테두리가 바탕과 눈에 띄게 다르며
// (3) 착지 면이 본문 판과 눈에 띄게 다르다. 섞는 비율은 CSS에서 읽는다 — 시험이 자기 숫자를 들고 있으면 CSS를 바꿔도 초록이다.
// =============================================================================

const LANDED_BORDER_MIX = Number(/@utility landed-surface[\s\S]*?color-mix\(in oklab,\s*var\(--warn-soft\),\s*var\(--warn\)\s+(\d+)%\)/.exec(TOKENS_CSS)?.[1] ?? "NaN") / 100;
const LANDED_BORDER_MIN_DISTANCE = 0.04;
const LANDED_FACE_MIN_DISTANCE = 0.02;

describe("줄 착지 면은 57행 모두에서 읽히고 보인다 (#4324)", () => {
  it("테두리 섞는 비율을 CSS에서 읽었다(0 초과 1 미만)", () => {
    expect(LANDED_BORDER_MIX).toBeGreaterThan(0);
    expect(LANDED_BORDER_MIX).toBeLessThan(1);
  });

  it.each(CATALOG_ROWS.map((row) => [row.name, row] as const))("%s: 글자 대비 4.5, 테두리·면이 눈에 띈다", (_name, row) => {
    const S = row.surfaces;
    const out: string[] = [];
    const face = S["warn-soft"];
    const border = mixOklab(face, row.color.warn, LANDED_BORDER_MIX);
    for (const fg of ["ink", "ink-muted"] as const) {
      const ratio = Number(contrast(row.color[fg], face).toFixed(2));
      if (ratio < 4.5) out.push(`${fg} on 착지 면 ${ratio} < 4.5`);
    }
    const edge = Number(deltaE(face, border).toFixed(4));
    if (edge < LANDED_BORDER_MIN_DISTANCE) out.push(`테두리-면 거리 ${edge} < ${LANDED_BORDER_MIN_DISTANCE}`);
    const seen = Number(deltaE(S.pane, face).toFixed(4));
    if (seen < LANDED_FACE_MIN_DISTANCE) out.push(`본문 판-착지 면 거리 ${seen} < ${LANDED_FACE_MIN_DISTANCE}`);
    expect(out).toEqual([]);
  });

  it("사보타주: 테두리를 0%로 섞으면 면과 같아져 「테두리가 보인다」 단정이 붉다(자가 점검)", () => {
    const row = CATALOG_ROWS[0];
    const none = mixOklab(row.surfaces["warn-soft"], row.color.warn, 0);
    expect(deltaE(row.surfaces["warn-soft"], none)).toBeLessThan(LANDED_BORDER_MIN_DISTANCE);
  });
});
