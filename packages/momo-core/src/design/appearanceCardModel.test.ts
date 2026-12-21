import { describe, expect, it } from "vitest";
import { loadMessageCatalog } from "../i18n";
import { DEFAULT_APPEARANCE, type AppearanceV2 } from "./appearance";
import { APPEARANCE_CARD_COPY as COPY, appearanceCardModel, appearanceResetTargets } from "./appearanceCardModel";
import { CUSTOMIZE_ITEM_IDS, CUSTOMIZE_MAP, type CustomizeItem } from "./customizeMap";
import { SIGNAL_PRESET_IDS } from "./signalIds";

// #7250: 안내 · 초기화 카드의 값은 보는 기기의 레코드와 꾸미기 지도에서만 나온다(ADR-0186 C10-4 · C10-17).
const PRESET = SIGNAL_PRESET_IDS[0];
function freeze<T>(value: T): T {
  if (value && typeof value === "object") Object.values(value).forEach(freeze);
  return Object.freeze(value);
}
const device = (extra: object) => freeze({ ...DEFAULT_APPEARANCE, marks: {}, ...extra } as AppearanceV2<string>);
const deviceA = device({
  scheme: "dark", theme: "catalog:nord", density: "compact", signal: { preset: PRESET },
  marks: { scheme: { source: "self", changedAtMs: 100 }, density: { source: "agent-card", changedAtMs: 300 }, signal: { source: "agent-card", changedAtMs: 200 } },
});
const deviceB = device({ scheme: "light", marks: { scheme: { source: "self", changedAtMs: 5 } } });
const photo = device({ wallpaper: { kind: "image", rev: 2 }, fontSize: "larger" });
/** 에이전트에게 색 모드 · 테마만 열린 지도(지금 트랙의 지도는 열린 항목이 0개라 빈 결과 길만 탄다). */
const OPEN_MAP = { ...CUSTOMIZE_MAP, theme: { ...CUSTOMIZE_MAP.theme, agent: "live" }, scheme: { ...CUSTOMIZE_MAP.scheme, agent: "live" } } as const;

const guide = (args: unknown, map?: typeof OPEN_MAP) =>
  appearanceCardModel({ commandId: "appearance.guide", args, viewer: "requester", device: deviceA, map });
const reset = (target: unknown, on = deviceA) => appearanceCardModel({ commandId: "appearance.reset", args: { target }, viewer: "requester", device: on });
const changed = (model: ReturnType<typeof reset>) => (model?.kind === "reset" ? model.changes.map((c) => c.item) : null);

describe("appearance.guide", () => {
  it("rows are exactly the map items open to agents, with this device's value; none open shows the empty line", () => {
    const live = CUSTOMIZE_ITEM_IDS.filter((id) => (CUSTOMIZE_MAP[id] as CustomizeItem).agent === "live");
    expect(guide({})).toMatchObject({ rows: live.map((item) => ({ item })), emptyKey: live.length ? null : COPY.guideEmpty });
    expect(guide(undefined, OPEN_MAP)).toEqual({
      kind: "guide", titleKey: COPY.guideTitle, emptyKey: null, footerKey: COPY.guideFooter,
      rows: [{ item: "scheme", anchor: "theme-choice", current: "dark" }, { item: "theme", anchor: "theme-style-row", current: "catalog:nord" }],
    });
  });

  it("takes no rows or current values from props: any argument means no card", () => {
    expect(guide({ rows: [{ item: "fontSans", current: "Comic Sans" }] }, OPEN_MAP)).toBeNull();
    expect(guide({ current: { theme: "x" } }, OPEN_MAP)).toBeNull();
  });
});

describe("appearance.reset", () => {
  it("takes its targets from the map: three ranges, items with a record field, and the cards holding them", () => {
    expect(appearanceResetTargets()).toEqual([
      "all", "last", "agentChanges",
      "scheme", "theme", "accent", "glass", "prominentActive", "wallpaper", "wallpaperMotion", "sidebarColor",
      "fontSans", "fontMono", "fontSize", "density", "threadLayout", "bubble", "color", "backdrop", "font", "display",
    ]);
  });

  it("computes item, group, all, last and agentChanges on this device; an unknown target is no card", () => {
    expect(reset("scheme")).toMatchObject({ canApply: true, emptyKey: null, changes: [{ item: "scheme", from: "dark", to: "system" }] });
    expect(changed(reset("color"))).toEqual(["scheme", "theme", "accent"]);
    expect(changed(reset("all"))).toEqual(["scheme", "theme", "accent", "density"]);
    expect(changed(reset("last"))).toEqual(["density"]);
    expect(changed(reset("agentChanges"))).toEqual(["accent", "density"]);
    for (const bad of ["glassy", "glassOpacity", "user:mine", 3]) expect(reset(bad), String(bad)).toBeNull();
    expect(appearanceCardModel({ commandId: "appearance.reset", args: { target: "all", x: 1 }, viewer: "requester", device: deviceA })).toBeNull();
    expect(appearanceCardModel({ commandId: "appearance.glass", args: {}, viewer: "requester", device: deviceA })).toBeNull();
  });

  it("cannot apply without a record or a value to change", () => {
    for (const target of ["last", "agentChanges", "all", "theme"]) {
      expect(reset(target, device({})), target).toMatchObject({ changes: [], canApply: false, emptyKey: COPY.resetEmpty });
    }
  });

  it("uses each device's own values", () => {
    expect(reset("scheme", deviceA)).toMatchObject({ changes: [{ from: "dark" }] });
    expect(reset("scheme", deviceB)).toMatchObject({ changes: [{ from: "light" }] });
    expect(changed(reset("last", deviceB))).toEqual(["scheme"]);
    // 한 번의 변경(같은 시각)이 바꾼 칸 셋은 `last`로 함께 돌아가고, 더 이른 칸은 남는다.
    const oneChange = { source: "agent-card", changedAtMs: 500 };
    const three = device({ scheme: "dark", theme: "catalog:nord", density: "compact", signal: { preset: PRESET },
      marks: { scheme: oneChange, theme: oneChange, density: oneChange, signal: { source: "self", changedAtMs: 100 } } });
    expect(changed(reset("last", three))).toEqual(["scheme", "theme", "density"]);
    const fontOnly = device({ fontSans: "Inter", marks: { fontSans: { source: "self", changedAtMs: 9 } } });
    for (const target of ["all", "font", "last"]) expect(reset(target, fontOnly), target).toMatchObject({ canApply: true, changes: [{ item: "fontSans" }] });
  });

  it("keeps this device's photo out of the changes and says so", () => {
    for (const target of ["all", "backdrop", "wallpaper"]) {
      expect(changed(reset(target, photo)), target).not.toContain("wallpaper");
      expect(reset(target, photo), target).toMatchObject({ photoKeptKey: COPY.keptPhoto });
    }
    expect(reset("backdrop", photo)).toMatchObject({ canApply: false, emptyKey: COPY.resetEmpty });
    expect(changed(reset("all", photo))).toEqual(["fontSize"]);
    expect(reset("display", photo)).toMatchObject({ photoKeptKey: null });
  });
});

describe("viewers, purity and copy", () => {
  it("shows other members only the title, with no device value", () => {
    for (const [commandId, args] of [["appearance.guide", {}], ["appearance.reset", { target: "all" }]] as const) {
      const model = appearanceCardModel({ commandId, args, viewer: "other", device: deviceA, map: OPEN_MAP });
      expect(Object.keys(model ?? {}).sort(), commandId).toEqual(["kind", "titleKey"]);
      for (const value of ["nord", "dark", "compact", PRESET]) expect(JSON.stringify(model)).not.toContain(value);
    }
  });

  it("never writes its inputs", () => {
    const before = JSON.stringify([deviceA, photo]);
    for (const target of appearanceResetTargets()) [deviceA, photo].forEach((on) => reset(target, on));
    expect(JSON.stringify([deviceA, photo])).toBe(before);
  });

  it("has every key it hands out in all seven catalogs", async () => {
    for (const locale of ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const) {
      const catalog = await loadMessageCatalog(locale);
      for (const key of Object.values(COPY)) expect(Object.hasOwn(catalog, key), `${locale} ${key}`).toBe(true);
    }
  });
});
