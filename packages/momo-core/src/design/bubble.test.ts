import { describe, expect, it } from "vitest";

import {
  BUBBLE_CORNER_IDS,
  BUBBLE_CORNER_RADII,
  BUBBLE_CORNER_RADIUS,
  BUBBLE_FLOOR_MIN_CONTRAST,
  BUBBLE_MINE_TOKEN_IDS,
  BUBBLE_OTHER_FLOOR_MIN_CONTRAST,
  BUBBLE_OTHER_MIN_DISTANCE,
  BUBBLE_OTHER_TOKEN_IDS,
  BUBBLE_TEXT_MIN_CONTRAST,
  DEFAULT_BUBBLE_RADIUS,
  bestBubbleInk,
  bubbleCornerIdForRadius,
  bubbleFlowAt,
  bubbleFlowFor,
  bubbleRadiusForCorner,
  hasCustomBubbleStyle,
  isBubbleCornerRadius,
  matchBubbleMineToken,
  matchBubbleOtherToken,
  matchBubbleToken,
  patchBubbleCorner,
  patchBubbleMine,
  patchBubbleOther,
  resetBubbleStyle,
  resolveBubbleMine,
  resolveBubbleOther,
  sanitizePhoneBubbleChoice,
  type BubbleMineContext,
  type BubbleMineTokenColors,
  type BubbleOtherTokenColors,
} from "./bubble";
import { contrast, fromOklch, oklabDistance, toOklab, toOklch } from "./color";
import { SIGNAL_PRESET_IDS, resolvePreset, resolveSignal } from "./signal";
import { MODES, THEME_IDS, THEMES, type Mode, type ThemeId } from "./themes";
import { DEFAULT_APPEARANCE, changeAppearance, serializeAppearance } from "./appearance";

/** 시드 고정 의사난수(mulberry32) — 1,000개 무작위 색 시험이 매 실행 재현된다. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomHexColors(count: number, seed = 6591): string[] {
  const next = seededRandom(seed);
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const r = Math.floor(next() * 256);
    const g = Math.floor(next() * 256);
    const b = Math.floor(next() * 256);
    out.push(
      "#" +
        [r, g, b]
          .map((n) => n.toString(16).padStart(2, "0"))
          .join("")
          .toUpperCase()
    );
  }
  return out;
}

function themeBubbleContext(theme: ThemeId, mode: Mode): {
  floor: string;
  otherBg: string;
  inks: readonly [string, string];
  mineTokens: BubbleMineTokenColors;
  otherTokens: BubbleOtherTokenColors;
} {
  const t = THEMES[theme][mode];
  const floor = mode === "light" ? t.color.surface : t.canvas[1];
  const otherBg =
    contrast(t.color.surface, floor) > contrast(t.derived["surface-pressed"], floor)
      ? t.color.surface
      : t.derived["surface-pressed"];
  return {
    floor,
    otherBg,
    inks: [t.color.ink, t.color["on-primary"]],
    mineTokens: {
      agent: t.color.agent,
      ok: t.color.ok,
      warn: t.color.warn,
      danger: t.color.danger,
    },
    otherTokens: {
      agent: t.color["agent-soft"],
      ok: t.color["ok-soft"],
      warn: t.color["warn-soft"],
      signal: t.color["signal-soft"],
    },
  };
}

describe("bubble — 내 말풍선 1,000색 대비 판정 · 명도 보정 · 거절 (#6591)", () => {
  it("무작위 색 1,000개를 넣어도 통과한 결과 중 글자 대비 4.5:1 미만은 0건이다", () => {
    const colors = randomHexColors(1000, 6591);
    expect(colors).toHaveLength(1000);

    for (const theme of THEME_IDS) {
      for (const mode of MODES) {
        const ctx = themeBubbleContext(theme, mode);
        let acceptedAsIs = 0;
        let acceptedAdjusted = 0;
        let rejected = 0;
        const lowContrast: string[] = [];
        const tooCloseToOther: string[] = [];
        const invisibleOnFloor: string[] = [];

        for (const hex of colors) {
          const result = resolveBubbleMine(hex, ctx);
          if (result.ok) {
            if (result.adjusted) acceptedAdjusted += 1;
            else acceptedAsIs += 1;
            if (contrast(result.fg, result.bg) < BUBBLE_TEXT_MIN_CONTRAST) {
              lowContrast.push(`${hex}->${result.bg}/${result.fg}`);
            }
            if (oklabDistance(result.bg, ctx.otherBg) < BUBBLE_OTHER_MIN_DISTANCE) {
              tooCloseToOther.push(`${hex}->${result.bg}`);
            }
            if (contrast(result.bg, ctx.floor) < BUBBLE_FLOOR_MIN_CONTRAST) {
              invisibleOnFloor.push(`${hex}->${result.bg}`);
            }
          } else {
            rejected += 1;
            expect(["near-other", "unreachable"]).toContain(result.reason);
          }
        }

        // 핵심 불변식: 대비 4.5:1 미만 · 남 말풍선 미구별 · 바닥 미구별 전부 0건.
        expect(lowContrast).toEqual([]);
        expect(tooCloseToOther).toEqual([]);
        expect(invisibleOnFloor).toEqual([]);
        // 시험이 헛돌지 않게 그대로 통과와 명도 보정 갈래가 모두 실제로 밟혔음을 확인.
        expect(acceptedAsIs).toBeGreaterThan(100);
        expect(acceptedAdjusted).toBeGreaterThan(50);
        expect(acceptedAsIs + acceptedAdjusted + rejected).toBe(1000);
      }
    }
  });

  it("대비가 모자란 중간 명도 색은 OKLCH 명도를 옮겨 4.5:1 이상으로 맞춘다", () => {
    const ctx = themeBubbleContext("dawnsky", "light");
    const mid = "#7A7A7A";
    // 입력 자체는 어떤 잉크와도 4.5:1 미만임을 먼저 증명(대비 판정을 지우면 이 입력이 그대로 통과).
    expect(contrast(bestBubbleInk(mid, ctx.inks), mid)).toBeLessThan(BUBBLE_TEXT_MIN_CONTRAST);

    const res = resolveBubbleMine(mid, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.adjusted).toBe(true);
    expect(res.bg).not.toBe(mid.toLowerCase());
    expect(contrast(res.fg, res.bg)).toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN_CONTRAST);
  });

  it("어떤 명도에서도 4.5:1을 만들 수 없는 팔레트(중간 회색 잉크뿐)에서는 unreachable로 거절한다", () => {
    const broken: BubbleMineContext = {
      floor: "#F5F5F5",
      otherBg: "#E6E6E6",
      inks: ["#777777"],
    };
    const res = resolveBubbleMine("#2F5B8A", broken);
    expect(res).toEqual({ ok: false, reason: "unreachable" });
  });

  it("잘못된 hex 형식은 invalid-hex로 거절한다", () => {
    const ctx = themeBubbleContext("dawnsky", "light");
    for (const bad of ["", "red", "#fff", "#12345", "#12345678", "#GGGGGG"]) {
      expect(resolveBubbleMine(bad, ctx)).toEqual({ ok: false, reason: "invalid-hex" });
    }
  });
});

describe("bubble — 남 말풍선과 구별되지 않는 색은 거절한다 (경계 양쪽 단정)", () => {
  it("OKLab 거리 하한(BUBBLE_OTHER_MIN_DISTANCE) 바로 아래는 거절, 바로 위는 통과한다", () => {
    const ctx = themeBubbleContext("dawnsky", "dark");
    const base = toOklch(ctx.otherBg);
    let justInside: string | null = null;
    let justOutside: string | null = null;

    for (let step = 1; step <= 400; step += 1) {
      const candidate = fromOklch({ L: Math.min(0.95, base.L + step * 0.001), C: base.C, h: base.h });
      const dist = oklabDistance(candidate, ctx.otherBg);
      if (dist < BUBBLE_OTHER_MIN_DISTANCE) {
        justInside = candidate;
      } else if (!justOutside) {
        justOutside = candidate;
        break;
      }
    }

    expect(justInside).not.toBeNull();
    expect(justOutside).not.toBeNull();
    if (!justInside || !justOutside) return;

    expect(oklabDistance(justInside, ctx.otherBg)).toBeLessThan(BUBBLE_OTHER_MIN_DISTANCE);
    expect(oklabDistance(justInside, ctx.otherBg)).toBeGreaterThan(BUBBLE_OTHER_MIN_DISTANCE - 0.01);
    expect(oklabDistance(justOutside, ctx.otherBg)).toBeGreaterThanOrEqual(BUBBLE_OTHER_MIN_DISTANCE);
    expect(oklabDistance(justOutside, ctx.otherBg)).toBeLessThan(BUBBLE_OTHER_MIN_DISTANCE + 0.01);

    expect(resolveBubbleMine(justInside, ctx)).toEqual({ ok: false, reason: "near-other" });
    const passed = resolveBubbleMine(justOutside, ctx);
    expect(passed.ok).toBe(true);
    if (passed.ok) {
      expect(contrast(passed.fg, passed.bg)).toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN_CONTRAST);
      expect(oklabDistance(passed.bg, ctx.otherBg)).toBeGreaterThanOrEqual(BUBBLE_OTHER_MIN_DISTANCE);
    }
  });

  it("남 말풍선 색과 동일한 색은 라이트·다크 어느 테마에서도 near-other로 거절한다", () => {
    for (const theme of THEME_IDS) {
      for (const mode of MODES) {
        const ctx = themeBubbleContext(theme, mode);
        expect(resolveBubbleMine(ctx.otherBg, ctx)).toEqual({ ok: false, reason: "near-other" });
      }
    }
  });

  it("남 말풍선 옅은 면 토큰 네 개로 바꾼 뒤 그 색과 같은 색을 내 말풍선에 넣어도 거절한다", () => {
    for (const mode of MODES) {
      const base = themeBubbleContext("dawnsky", mode);
      for (const otherId of BUBBLE_OTHER_TOKEN_IDS) {
        const otherRes = resolveBubbleOther(base.otherTokens[otherId], {
          floor: base.floor,
          inks: base.inks,
        });
        expect(otherRes.ok).toBe(true);
        if (!otherRes.ok) continue;
        expect(resolveBubbleMine(otherRes.bg, { ...base, otherBg: otherRes.bg })).toEqual({
          ok: false,
          reason: "near-other",
        });
        const lab = toOklab(otherRes.bg);
        const slight = fromOklch({
          L: Math.max(0.2, Math.min(0.95, lab.L + 0.02)),
          C: Math.hypot(lab.a, lab.b),
          h: toOklch(otherRes.bg).h,
        });
        expect(oklabDistance(slight, otherRes.bg)).toBeLessThan(BUBBLE_OTHER_MIN_DISTANCE);
        expect(resolveBubbleMine(slight, { ...base, otherBg: otherRes.bg })).toEqual({
          ok: false,
          reason: "near-other",
        });
      }
    }
  });
});

describe("bubble — 테마 토큰 색(내 ②~⑤ · 남 ②~⑤) 전수 검증", () => {
  it("세 테마 × 두 모드 × 내 토큰 4종 × 남 5종(기본 + 옅은 면 4종) 모두 원색 그대로 통과한다", () => {
    expect(BUBBLE_MINE_TOKEN_IDS).toEqual(["agent", "ok", "warn", "danger"]);
    expect(BUBBLE_OTHER_TOKEN_IDS).toEqual(["agent", "ok", "warn", "signal"]);

    const bad: string[] = [];
    for (const theme of THEME_IDS) {
      for (const mode of MODES) {
        const base = themeBubbleContext(theme, mode);
        const otherCandidates: [string, string][] = [["default", base.otherBg]];

        for (const otherId of BUBBLE_OTHER_TOKEN_IDS) {
          const otherHex = base.otherTokens[otherId];
          const otherRes = resolveBubbleOther(otherHex, {
            floor: base.floor,
            inks: base.inks,
          });
          if (!otherRes.ok) {
            bad.push(`${theme}/${mode}/other:${otherId} rejected:${otherRes.reason}`);
            continue;
          }
          if (otherRes.adjusted) {
            bad.push(`${theme}/${mode}/other:${otherId} unexpectedly-adjusted`);
          }
          if (contrast(otherRes.fg, otherRes.bg) < BUBBLE_TEXT_MIN_CONTRAST) {
            bad.push(`${theme}/${mode}/other:${otherId} low-contrast`);
          }
          if (contrast(otherRes.bg, base.floor) < BUBBLE_OTHER_FLOOR_MIN_CONTRAST) {
            bad.push(`${theme}/${mode}/other:${otherId} low-floor`);
          }
          otherCandidates.push([otherId, otherRes.bg]);
        }

        for (const [otherName, otherBg] of otherCandidates) {
          for (const mineId of BUBBLE_MINE_TOKEN_IDS) {
            const mineRes = resolveBubbleMine(base.mineTokens[mineId], {
              floor: base.floor,
              otherBg,
              inks: base.inks,
            });
            if (!mineRes.ok) {
              bad.push(`${theme}/${mode}/mine:${mineId}/other:${otherName} rejected:${mineRes.reason}`);
            } else if (mineRes.adjusted) {
              bad.push(`${theme}/${mode}/mine:${mineId}/other:${otherName} unexpectedly-adjusted`);
            } else if (contrast(mineRes.fg, mineRes.bg) < BUBBLE_TEXT_MIN_CONTRAST) {
              bad.push(`${theme}/${mode}/mine:${mineId}/other:${otherName} low-contrast`);
            } else if (oklabDistance(mineRes.bg, otherBg) < BUBBLE_OTHER_MIN_DISTANCE) {
              bad.push(`${theme}/${mode}/mine:${mineId}/other:${otherName} near-other`);
            }
          }
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("어느 테마 · 모드에서 저장한 토큰 hex든 다른 모드 · 테마에서도 같은 토큰 id로 풀리고, 그 밖의 hex만 null이다", () => {
    for (const srcTheme of THEME_IDS) {
      for (const srcMode of MODES) {
        const src = themeBubbleContext(srcTheme, srcMode);
        for (const dstTheme of THEME_IDS) {
          for (const dstMode of MODES) {
            const dst = themeBubbleContext(dstTheme, dstMode);
            for (const id of BUBBLE_MINE_TOKEN_IDS) {
              const savedHex = src.mineTokens[id].toUpperCase();
              expect(matchBubbleToken("mine", savedHex, { current: dst.mineTokens })).toBe(id);
              expect(matchBubbleMineToken(savedHex.toLowerCase(), dst.mineTokens)).toBe(id);
            }
            for (const id of BUBBLE_OTHER_TOKEN_IDS) {
              const savedHex = src.otherTokens[id].toUpperCase();
              expect(matchBubbleToken("other", savedHex, { current: dst.otherTokens })).toBe(id);
              expect(matchBubbleOtherToken(savedHex.toLowerCase(), dst.otherTokens)).toBe(id);
            }
          }
        }
      }
    }

    const light = themeBubbleContext("dawnsky", "light");
    expect(matchBubbleToken("mine", "#7A4FA0", { current: light.mineTokens })).toBeNull();
    expect(matchBubbleMineToken("#7A4FA0", light.mineTokens)).toBeNull();
    expect(matchBubbleToken("other", "#7A4FA0", { current: light.otherTokens })).toBeNull();
    expect(matchBubbleOtherToken("#7A4FA0", light.otherTokens)).toBeNull();
  });

  it("강조색 프리셋과 직접 고른 강조색의 강조색 옅은 면(signal)도 모드 · 테마가 바뀌어도 signal 토큰으로 풀린다", () => {
    // 프리셋 강조색의 signal-soft는 어느 모드·테마로 옮겨도 signal로 읽힌다.
    for (const preset of SIGNAL_PRESET_IDS) {
      const lightRes = resolvePreset(preset, "dawnsky", "light");
      expect(lightRes.ok).toBe(true);
      if (!lightRes.ok) continue;
      const darkCtx = themeBubbleContext("graphite", "dark");
      expect(
        matchBubbleToken("other", lightRes.values["signal-soft"], {
          current: darkCtx.otherTokens,
          signal: { preset },
        })
      ).toBe("signal");
      expect(matchBubbleOtherToken(lightRes.values["signal-soft"], darkCtx.otherTokens)).toBe("signal");
    }

    // 직접 고른 강조색의 signal-soft는 두 모드 값을 함께 계산해 signal로 읽는다.
    const customSignal = { custom: "#7A4FA0" } as const;
    const lightCustom = resolveSignal(customSignal.custom, "dawnsky", "light");
    const darkCustom = resolveSignal(customSignal.custom, "dawnsky", "dark");
    expect(lightCustom.ok).toBe(true);
    expect(darkCustom.ok).toBe(true);
    if (!lightCustom.ok || !darkCustom.ok) return;

    const darkTokens: BubbleOtherTokenColors = {
      ...themeBubbleContext("dawnsky", "dark").otherTokens,
      signal: darkCustom.values["signal-soft"],
    };
    const lightTokens: BubbleOtherTokenColors = {
      ...themeBubbleContext("dawnsky", "light").otherTokens,
      signal: lightCustom.values["signal-soft"],
    };
    expect(
      matchBubbleToken("other", lightCustom.values["signal-soft"], {
        current: darkTokens,
        signal: customSignal,
      })
    ).toBe("signal");
    expect(
      matchBubbleOtherToken(darkCustom.values["signal-soft"], lightTokens, customSignal)
    ).toBe("signal");

    // 다른 테마로 바꿔도 같은 직접 고른 강조색의 옅은 면이면 signal로 풀린다.
    const graphiteDark = resolveSignal(customSignal.custom, "graphite", "dark");
    expect(graphiteDark.ok).toBe(true);
    if (!graphiteDark.ok) return;
    const graphiteDarkTokens: BubbleOtherTokenColors = {
      ...themeBubbleContext("graphite", "dark").otherTokens,
      signal: graphiteDark.values["signal-soft"],
    };
    expect(
      matchBubbleOtherToken(lightCustom.values["signal-soft"], graphiteDarkTokens, customSignal)
    ).toBe("signal");
  });
});

describe("bubble — 모서리 셋(22 · 18 · 8)과 저장 정규화", () => {
  it("모서리는 22 · 18 · 8 셋뿐이고 기본은 18(보통)이다", () => {
    expect(BUBBLE_CORNER_IDS).toEqual(["round", "regular", "square"]);
    expect(BUBBLE_CORNER_RADII).toEqual([22, 18, 8]);
    expect(DEFAULT_BUBBLE_RADIUS).toBe(18);
    expect(bubbleRadiusForCorner("round")).toBe(22);
    expect(bubbleRadiusForCorner("regular")).toBe(18);
    expect(bubbleRadiusForCorner("square")).toBe(8);
    expect(bubbleCornerIdForRadius(22)).toBe("round");
    expect(bubbleCornerIdForRadius(18)).toBe("regular");
    expect(bubbleCornerIdForRadius(8)).toBe("square");
    expect(bubbleCornerIdForRadius(undefined)).toBe("regular");
  });

  it("셋 밖의 어떤 숫자도 저장되지 않는다 (0건)", () => {
    for (const radius of BUBBLE_CORNER_RADII) {
      expect(isBubbleCornerRadius(radius)).toBe(true);
      expect(patchBubbleCorner(undefined, radius)).toEqual({ radius });
    }
    for (const invalid of [-1, 0, 4, 7, 9, 10, 14, 17, 19, 20, 21, 23, 24, 28, 29, 18.5, Number.NaN]) {
      expect(isBubbleCornerRadius(invalid)).toBe(false);
      expect(patchBubbleCorner(undefined, invalid)).toBeUndefined();
      expect(patchBubbleCorner({ radius: 22 }, invalid)).toEqual({ radius: 22 });
      expect(sanitizePhoneBubbleChoice({ radius: invalid })).toBeUndefined();
    }
  });

  it("「처음 값으로」 뒤에는 저장소에 말풍선 값 0개이고, 기존 layout:row가 있었다면 배치는 보존한다", () => {
    const light = themeBubbleContext("dawnsky", "light");
    let bubble = patchBubbleMine(undefined, light.mineTokens.agent);
    bubble = patchBubbleOther(bubble, light.otherTokens.agent);
    bubble = patchBubbleCorner(bubble, BUBBLE_CORNER_RADIUS.round);
    expect(hasCustomBubbleStyle(bubble)).toBe(true);

    const cleared = resetBubbleStyle(bubble);
    expect(cleared).toBeUndefined();
    expect(hasCustomBubbleStyle(cleared)).toBe(false);

    const stored = changeAppearance(DEFAULT_APPEARANCE, { bubble: cleared }, "self", 1000);
    expect(stored.bubble).toBeUndefined();
    expect(JSON.parse(serializeAppearance(stored))).not.toHaveProperty("bubble");

    // ADR-0186 C10-12 42: 배치 값이 있던 레코드는 색·모서리만 지워지고 배치는 보존된다.
    expect(resetBubbleStyle({ ...bubble, layout: "row" })).toEqual({ layout: "row" });
  });

  it("내 색·남 색·모서리를 바꿀 때 기존 layout:row가 있어도 건드리지 않는다", () => {
    const light = themeBubbleContext("dawnsky", "light");
    const start = { layout: "row" as const };
    const step1 = patchBubbleMine(start, light.mineTokens.agent);
    const step2 = patchBubbleOther(step1, light.otherTokens.agent);
    const step3 = patchBubbleCorner(step2, 8);
    expect(step3).toEqual({
      mine: { bg: light.mineTokens.agent.toUpperCase() },
      other: { bg: light.otherTokens.agent.toUpperCase() },
      radius: 8,
      layout: "row",
    });
  });
});

describe("내 말풍선의 색 흐름 (#8126)", () => {
  const cases = THEME_IDS.flatMap((theme) =>
    MODES.flatMap((mode) => [
      { name: `${theme} · ${mode} · 기본`, bg: THEMES[theme][mode].color.signal, fg: THEMES[theme][mode].color["on-signal"] },
      ...SIGNAL_PRESET_IDS.flatMap((preset) => {
        const solved = resolvePreset(preset, theme, mode);
        return solved.ok ? [{ name: `${theme} · ${mode} · ${preset}`, bg: solved.values.signal, fg: solved.values["on-signal"] }] : [];
      }),
    ])
  );

  it("모든 테마 · 모드 · 강조색에서 흐르고, 어느 높이에서도 글자가 4.5:1 이상이다", () => {
    expect(cases.length).toBeGreaterThan(THEME_IDS.length * MODES.length);
    const weak: string[] = [];
    for (const { name, bg, fg } of cases) {
      const flow = bubbleFlowFor(bg, fg);
      if (!flow) {
        weak.push(`${name}: 흐르지 않음`);
        continue;
      }
      expect(flow[2].toUpperCase(), name).toBe(bg.toUpperCase());
      for (let i = 0; i <= 40; i += 1) {
        const ratio = contrast(bubbleFlowAt(flow, i / 40), fg);
        if (ratio < BUBBLE_TEXT_MIN_CONTRAST) weak.push(`${name} ${i}/40: ${ratio.toFixed(2)}`);
      }
    }
    expect(weak).toEqual([]);
  });

  it("배경 사진 위에서 짙게 보정된 새벽하늘 신호색도 호박 쪽으로 흐른다 — 자주로 가지 않는다", () => {
    for (const bg of [THEMES.dawnsky.light.color.signal, "#8A2404"]) {
      const flow = bubbleFlowFor(bg, "#ffffff")!;
      expect(toOklch(flow[0]).h, bg).toBeGreaterThan(toOklch(bg).h);
      expect(toOklch(flow[0]).h, bg).toBeLessThan(90);
    }
  });

  it("글자를 읽을 수 없는 채움과 색이 아닌 값은 흐르지 않는다", () => {
    expect(bubbleFlowFor("#777777", "#808080")).toBeNull();
    expect(bubbleFlowFor("신호색", "#ffffff")).toBeNull();
  });
});
