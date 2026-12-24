// 꾸미기 제안 카드 ① — 값 변경 8명령의 기기 값·대상 판정(ADR-0186 v10 C10-2·C10-3·C10-7, ADR-0229 R64·R65, #7814).
// 순수 함수이고 저장하지 않는다. 초기화·안내는 `appearanceCardModel`이 맡고 여기서는 제외한다.
import type { PlainMessageKey } from "../i18n/keys";
import { appearanceSuggestionViewer, type AppearanceChangeCommandId, type AppearanceSuggestionEnvelope } from "../features/timeline/commandSuggest";
import { DEFAULT_FONT_SIZE_ID, DEFAULT_THREAD_LAYOUT_ID, type AppearanceV2, type FontSizeId, type SchemeChoice, type ThreadLayoutId, type WebAppearance } from "./appearance";
import * as V from "./appearanceCommandValues";
import { BUBBLE_FLOOR_MIN_CONTRAST, BUBBLE_OTHER_MIN_DISTANCE, BUBBLE_TEXT_MIN_CONTRAST, bubbleCornerIdForRadius } from "./bubble";
import { DEFAULT_BUTTON_SHAPE, type ButtonShape } from "./buttonShape";
import type { DensityId } from "./density";
import { contrast, oklabDistance, parseHex } from "./color";
import { SIGNAL_PRESETS, resolveSignal, type SignalPresetId, type SignalRejection } from "./signal";
import { signalOfAccent } from "./rootStamp";
import { effectiveScheme, modesOf, splitThemeRef, themeMoveForScheme, type ModesLookup, type ThemeRef } from "./themeResolve";
import { DEFAULT_THEME_ID, NON_TEXT_MIN_CONTRAST, SIGNAL_MIN_DISTANCE, TEXT_MIN_CONTRAST, THEMES, isThemeId, type Mode, type ThemeId, type ThemeModeTokens } from "./themes";
import { WALLPAPER_OFF_COPY_KEYS, WALLPAPER_PRESET_LABEL_KEYS, WALLPAPER_SOLID_LABEL_KEYS, isPresetId, isSolidId, resolveWallpaper, wallpaperTokensOf, wallpaperTreatment, type WallpaperOffReason } from "./wallpaper";

export const APPEARANCE_CHANGE_TITLE_KEYS = {
  "appearance.theme": "timeline.appearanceCard.themeTitle", "appearance.scheme": "timeline.appearanceCard.schemeTitle",
  "appearance.accent": "timeline.appearanceCard.accentTitle", "appearance.display": "timeline.appearanceCard.displayTitle",
  "appearance.wallpaper": "timeline.appearanceCard.wallpaperTitle", "appearance.buttonColor": "timeline.appearanceCard.buttonColorTitle",
  "appearance.buttonShape": "timeline.appearanceCard.buttonShapeTitle", "appearance.bubble": "timeline.appearanceCard.bubbleTitle",
} as const satisfies Record<AppearanceChangeCommandId, PlainMessageKey>;
export const APPEARANCE_FIELD_LABEL_KEYS = {
  theme: "settings.themeCard.styleLabel", scheme: "settings.themeCard.modeLabel", accent: "settings.myTheme.roleSignal", fontSize: "settings.appearanceD.fontSizeLabel",
  density: "settings.appearanceD.densityLabel", threadLayout: "settings.appearance.threadLayoutLabel", wallpaper: "settings.appearance.wallpaperLabel", buttonColor: "timeline.appearanceCard.buttonColorTitle",
  buttonShape: "settings.buttonShape.label", bubbleMine: "settings.bubble.mineLabel", bubbleOther: "settings.bubble.otherLabel", bubbleCorner: "settings.bubble.cornerLabel",
} as const satisfies Record<AppearanceChangeField, PlainMessageKey>;
export const APPEARANCE_SUGGEST_COPY = {
  previous: "timeline.appearanceCard.previous", current: "timeline.appearanceCard.current", proposed: "timeline.appearanceCard.proposed", alreadyApplied: "timeline.appearanceCard.alreadyApplied", deviceScope: "timeline.appearanceCard.deviceScope", readOnlyNote: "timeline.appearanceCard.readOnlyNote",
  clampMin: "timeline.appearanceCard.clampMin", clampMax: "timeline.appearanceCard.clampMax", sideEffectTheme: "timeline.appearanceCard.sideEffectTheme", sideEffectGlass: "timeline.appearanceCard.sideEffectGlass",
  loading: "timeline.appearanceCard.loading", chatImage: "timeline.appearanceCard.chatImage",
} as const satisfies Record<string, PlainMessageKey>;
const VALUE_KEYS: Readonly<Record<string, Readonly<Record<string, PlainMessageKey>>>> = {
  theme: { dawnsky: "settings.workspace.defaultAppearanceThemeDawnsky", graphite: "settings.workspace.defaultAppearanceThemeGraphite", noeul: "settings.workspace.defaultAppearanceThemeNoeul" },
  scheme: { system: "settings.themeCard.modeSystem", light: "settings.themeCard.modeLight", dark: "settings.themeCard.modeDark" },
  accent: { dawn: "settings.workspace.defaultAppearanceAccentDefault", seongun: "settings.workspace.defaultAppearanceAccentSeongun", hongyeom: "settings.workspace.defaultAppearanceAccentHongyeom", hyeseong: "settings.workspace.defaultAppearanceAccentHyeseong", gamram: "settings.workspace.defaultAppearanceAccentGamram" },
  fontSize: { smaller: "settings.appearanceD.fontSizeSmaller", default: "settings.appearanceD.fontSizeDefault", larger: "settings.appearanceD.fontSizeLarger" },
  density: { compact: "settings.appearanceD.densityCompact", comfortable: "settings.appearanceD.densityComfortable", spacious: "settings.appearanceD.densitySpacious" },
  threadLayout: { split: "settings.appearance.threadLayoutSplit", focus: "settings.appearance.threadLayoutFocus" },
  wallpaper: { none: "settings.appearance.wallpaperNone", image: "settings.appearance.wallpaperPhoto", ...WALLPAPER_SOLID_LABEL_KEYS, ...WALLPAPER_PRESET_LABEL_KEYS },
  buttonColor: { default: "settings.themeCard.accentDefault" }, buttonShape: { pill: "settings.buttonShape.pill", rounded: "settings.buttonShape.rounded", square: "settings.buttonShape.square" },
  bubbleMine: { theme: "settings.bubble.followTheme" }, bubbleOther: { theme: "settings.bubble.followTheme" }, bubbleCorner: { round: "settings.bubble.cornerRound", regular: "settings.bubble.cornerRegular", square: "settings.bubble.cornerSquare" },
};
const SIGNAL_REJECT_KEYS = { "invalid-hex": "settings.myTheme.reasonInvalidHex", unreachable: "settings.myTheme.reasonUnreachable", "near-agent": "settings.myTheme.reasonNearAgent", "near-danger": "settings.myTheme.reasonNearDanger" } as const satisfies Record<SignalRejection, PlainMessageKey>;

export type AppearanceValueLabel = { kind: "key"; key: PlainMessageKey } | { kind: "catalogTheme"; id: string } | { kind: "userTheme"; id: string } | { kind: "color"; value: string } | { kind: "radius"; px: number } | { kind: "attachment"; id: string };
export type AppearanceChangeField = "theme" | "scheme" | "accent" | "fontSize" | "density" | "threadLayout" | "wallpaper" | "buttonColor" | "buttonShape" | "bubbleMine" | "bubbleOther" | "bubbleCorner";
export interface AppearanceChangeItem { field: AppearanceChangeField; current: string | number; proposed: string | number; currentLabel: AppearanceValueLabel; proposedLabel: AppearanceValueLabel; alreadyApplied: boolean }
export type AppearanceSideEffect = { kind: "scheme"; to: Mode } | { kind: "theme"; to: ThemeId } | { kind: "glass"; to: false };
export type AppearanceBlockReason = "photo-protected" | "near-danger" | "near-agent" | "near-other" | "unreachable" | WallpaperOffReason;
export type AppearanceSuggestModel =
  | { kind: "other"; commandId: AppearanceChangeCommandId; titleKey: PlainMessageKey }
  | { kind: "change"; commandId: AppearanceChangeCommandId; titleKey: PlainMessageKey; items: AppearanceChangeItem[]; sideEffects: AppearanceSideEffect[]; clamp: "min" | "max" | null; alreadyApplied: boolean; canApply: boolean; blockedReason: AppearanceBlockReason | null; blockedReasonKey: PlainMessageKey | null };
export interface AppearanceSuggestContext {
  mode?: Mode; systemMode?: Mode; tokens?: ThemeModeTokens | null; modesLookup?: ModesLookup; agentYields?: boolean;
  reduceTransparency?: boolean; increaseContrast?: boolean; buttonColor?: string; buttonShape?: ButtonShape | number; bubbleOtherBg?: string; bubbleFloor?: string;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/, GRAD_RE = /^linear:(#[0-9a-fA-F]{6}):(#[0-9a-fA-F]{6}):(right|down)$/, ATT_RE = /^attachment:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const has = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);
const keysIn = (o: Record<string, unknown>, allow: readonly string[]) => Object.keys(o).every((k) => allow.includes(k));
const matchLow = (re: RegExp, v: unknown) => (typeof v === "string" && re.test(v) ? v.toLowerCase() : null);

/** 단색(1점) 또는 두 색 sRGB 선형 보간 9점(0/8~8/8, ADR-0186 C10-2). */
export function sampleFillStops(fill: string): string[] {
  const m = GRAD_RE.exec(fill);
  if (!m) return [fill];
  const a = parseHex(m[1])!, b = parseHex(m[2])!, h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return Array.from({ length: 9 }, (_, i) => { const t = i / 8; return `#${h(a[0] + (b[0] - a[0]) * t)}${h(a[1] + (b[1] - a[1]) * t)}${h(a[2] + (b[2] - a[2]) * t)}`; });
}

function parseChangeArgs(commandId: AppearanceChangeCommandId, a: Record<string, unknown>): { values: Partial<Record<AppearanceChangeField, string | number>>; clamp: "min" | "max" | null } | null {
  const one = (f: AppearanceChangeField, v: string | number | null, clamp: "min" | "max" | null = null) => (v === null ? null : { values: { [f]: v }, clamp });
  if (commandId === "appearance.theme") return one("theme", keysIn(a, ["theme"]) && has(V.APPEARANCE_THEME_IDS, a.theme) ? a.theme : null);
  if (commandId === "appearance.scheme") return one("scheme", keysIn(a, ["scheme"]) && has(V.APPEARANCE_SCHEME_IDS, a.scheme) ? a.scheme : null);
  if (commandId === "appearance.accent") return one("accent", keysIn(a, ["accent"]) && has(V.APPEARANCE_ACCENT_IDS, a.accent) ? a.accent : null);
  if (commandId === "appearance.wallpaper") return one("wallpaper", keysIn(a, ["wallpaper"]) ? (has(V.APPEARANCE_WALLPAPER_IDS, a.wallpaper) ? a.wallpaper : matchLow(GRAD_RE, a.wallpaper) ?? matchLow(ATT_RE, a.wallpaper)) : null);
  if (commandId === "appearance.buttonColor") return one("buttonColor", keysIn(a, ["button", "color"]) && has(V.APPEARANCE_BUTTON_SLOTS, a.button) ? (a.color === "default" ? "default" : matchLow(HEX_RE, a.color) ?? matchLow(GRAD_RE, a.color)) : null);
  if (commandId === "appearance.buttonShape") {
    if (!keysIn(a, ["shape", "radius", "clamp"])) return null;
    if ("shape" in a && !("radius" in a) && !("clamp" in a) && has(V.APPEARANCE_BUTTON_SHAPES, a.shape)) return one("buttonShape", a.shape);
    if (!("shape" in a) && typeof a.radius === "number" && Number.isInteger(a.radius) && a.radius >= V.APPEARANCE_BUTTON_RADIUS_MIN && a.radius <= V.APPEARANCE_BUTTON_RADIUS_MAX) {
      if (!("clamp" in a)) return one("buttonShape", a.radius);
      if ((a.clamp === "min" && a.radius === V.APPEARANCE_BUTTON_RADIUS_MIN) || (a.clamp === "max" && a.radius === V.APPEARANCE_BUTTON_RADIUS_MAX)) return one("buttonShape", a.radius, a.clamp);
    }
    return null;
  }
  const specs: readonly [AppearanceChangeField, (v: unknown) => string | null][] = commandId === "appearance.display"
    ? [["fontSize", (v) => (has(V.APPEARANCE_FONT_SIZES, v) ? v : null)], ["density", (v) => (has(V.APPEARANCE_DENSITIES, v) ? v : null)], ["threadLayout", (v) => (has(V.APPEARANCE_THREAD_LAYOUTS, v) ? v : null)]]
    : [["bubbleMine", (v) => (v === "theme" ? "theme" : matchLow(HEX_RE, v) ?? matchLow(GRAD_RE, v))], ["bubbleOther", (v) => (has(V.APPEARANCE_BUBBLE_OTHER_VALUES, v) ? v : null)], ["bubbleCorner", (v) => (has(V.APPEARANCE_BUBBLE_CORNERS, v) ? v : null)]];
  if (!keysIn(a, specs.map(([k]) => k))) return null;
  const values: Partial<Record<AppearanceChangeField, string>> = {};
  for (const [k, parse] of specs) if (k in a) { const ok = parse(a[k]); if (!ok) return null; values[k] = ok; }
  return Object.keys(values).length ? { values, clamp: null } : null;
}

function labelFor(f: AppearanceChangeField, v: string | number): AppearanceValueLabel {
  if (typeof v === "number") return { kind: "radius", px: v };
  if (VALUE_KEYS[f]?.[v]) return { kind: "key", key: VALUE_KEYS[f][v] };
  if (f === "theme") { const p = splitThemeRef(v); return p?.namespace === "catalog" ? { kind: "catalogTheme", id: p.id } : { kind: "userTheme", id: p?.id ?? v }; }
  return v.startsWith("attachment:") ? { kind: "attachment", id: v.slice(11) } : { kind: "color", value: v };
}

function checkColor(kind: "button" | "bubble", fill: string, device: AppearanceV2<string>, tokens: ThemeModeTokens | null, ctx: AppearanceSuggestContext): [AppearanceBlockReason, PlainMessageKey] | null {
  if (fill === "default" || fill === "theme") return null;
  const unreachKey = kind === "button" ? "settings.myTheme.reasonUnreachable" : "settings.bubble.rejectUnreachable";
  if (!tokens) return ["unreachable", unreachKey];
  const pts = sampleFillStops(fill), inks = [tokens.color["on-primary"], tokens.color.ink], surface = tokens.color.surface;
  if (kind === "button") {
    const danger = tokens.derived["danger-fill"], minSurface = Math.max(contrast(danger, surface), contrast(tokens.color["surface-muted"], surface));
    if (pts.some((p) => oklabDistance(p, danger) < SIGNAL_MIN_DISTANCE)) return ["near-danger", "settings.myTheme.reasonNearDanger"];
    return inks.some((ink) => pts.every((p) => contrast(ink, p) >= TEXT_MIN_CONTRAST)) && pts.every((p) => [surface, ...tokens.canvas].every((h) => contrast(p, h) >= NON_TEXT_MIN_CONTRAST) && contrast(p, surface) > minSurface) ? null : ["unreachable", unreachKey];
  }
  const otherBg = ctx.bubbleOtherBg ?? device.bubble?.other?.bg ?? tokens.color["surface-muted"], floor = ctx.bubbleFloor ?? surface;
  if (pts.some((p) => oklabDistance(p, otherBg) < BUBBLE_OTHER_MIN_DISTANCE)) return ["near-other", "settings.bubble.rejectNearOther"];
  return inks.some((ink) => pts.every((p) => contrast(ink, p) >= BUBBLE_TEXT_MIN_CONTRAST)) && pts.every((p) => contrast(p, floor) >= BUBBLE_FLOOR_MIN_CONTRAST) ? null : ["unreachable", unreachKey];
}

/** 꾸미기 값 변경 8명령의 기기 판정·미리보기 모델. 모르는 명령/값은 `null`, 타인은 `{kind:"other", commandId, titleKey}`뿐. */
export function evaluateAppearanceSuggestion(
  envelope: Pick<AppearanceSuggestionEnvelope, "commandId" | "args" | "forMemberId">,
  viewerMemberId: string | undefined, device: AppearanceV2<string>, ctx: AppearanceSuggestContext = {},
): AppearanceSuggestModel | null {
  if (!(envelope.commandId in APPEARANCE_CHANGE_TITLE_KEYS)) return null;
  const parsed = parseChangeArgs(envelope.commandId, envelope.args);
  if (!parsed) return null;
  const titleKey = APPEARANCE_CHANGE_TITLE_KEYS[envelope.commandId];
  if (appearanceSuggestionViewer(envelope, viewerMemberId) !== "requester") return { kind: "other", commandId: envelope.commandId, titleKey };
  const mode = ctx.mode ?? effectiveScheme(device.scheme, modesOf(device.theme as ThemeRef, ctx.modesLookup)) ?? ctx.systemMode ?? null;
  const tokens = mode === null ? null : ctx.tokens !== undefined ? ctx.tokens : isThemeId(device.theme) ? THEMES[device.theme][mode] : null;
  const curOf: Record<AppearanceChangeField, string | number> = {
    theme: device.theme, scheme: device.scheme, accent: device.signal === null ? "dawn" : "preset" in device.signal ? device.signal.preset : device.signal.custom.toLowerCase(),
    fontSize: device.fontSize ?? DEFAULT_FONT_SIZE_ID, density: device.density, threadLayout: device.threadLayout ?? DEFAULT_THREAD_LAYOUT_ID,
    wallpaper: device.wallpaper === undefined ? "none" : device.wallpaper.kind === "image" ? "image" : device.wallpaper.id ?? "none",
    buttonColor: (ctx.buttonColor ?? "default").toLowerCase(), buttonShape: ctx.buttonShape ?? DEFAULT_BUTTON_SHAPE,
    bubbleMine: device.bubble?.mine?.bg?.toLowerCase() ?? "theme", bubbleOther: device.bubble?.other?.bg?.toLowerCase() ?? "theme", bubbleCorner: bubbleCornerIdForRadius(device.bubble?.radius),
  };
  const items = (Object.entries(parsed.values) as [AppearanceChangeField, string | number][]).map(([field, proposed]) => ({ field, current: curOf[field], proposed, currentLabel: labelFor(field, curOf[field]), proposedLabel: labelFor(field, proposed), alreadyApplied: curOf[field] === proposed }));
  const sideEffects: AppearanceSideEffect[] = [];
  let blocked: [AppearanceBlockReason, PlainMessageKey] | null = null;
  if (parsed.values.theme !== undefined) { const m = modesOf(parsed.values.theme as ThemeRef, ctx.modesLookup); if (m.length === 1 && device.scheme !== m[0]) sideEffects.push({ kind: "scheme", to: m[0] }); }
  else if (parsed.values.scheme !== undefined) { const move = themeMoveForScheme(device.theme as ThemeRef, parsed.values.scheme as SchemeChoice, ctx.modesLookup); if (move) sideEffects.push({ kind: "theme", to: move.to as ThemeId }); }
  else if (parsed.values.accent !== undefined && parsed.values.accent !== "dawn") {
    const res = mode !== null && tokens ? resolveSignal(SIGNAL_PRESETS[parsed.values.accent as SignalPresetId][mode], isThemeId(device.theme) ? device.theme : DEFAULT_THEME_ID, mode, tokens, { agentYields: ctx.agentYields ?? !isThemeId(device.theme) }) : null;
    if (!res) blocked = ["unreachable", "settings.myTheme.reasonUnreachable"]; else if (!res.ok) blocked = [res.reason === "invalid-hex" ? "unreachable" : res.reason, SIGNAL_REJECT_KEYS[res.reason]];
  } else if (parsed.values.wallpaper !== undefined) {
    if (device.wallpaper?.kind === "image") blocked = ["photo-protected", "timeline.appearanceCard.photoProtected"];
    else if (parsed.values.wallpaper !== "none") {
      const d = resolveWallpaper({ ref: { kind: "solid", id: "slate" }, verdict: mode !== null && tokens ? wallpaperTreatment(wallpaperTokensOf(tokens), mode).verdict : null, reduceTransparency: ctx.reduceTransparency ?? false, increaseContrast: ctx.increaseContrast ?? false, photoReady: true });
      if (!d.live && d.reason) blocked = [d.reason, WALLPAPER_OFF_COPY_KEYS[d.reason]];
      if (device.glass?.on) sideEffects.push({ kind: "glass", to: false });
    }
  } else if (parsed.values.buttonColor !== undefined) blocked = checkColor("button", String(parsed.values.buttonColor), device, tokens, ctx);
  else if (parsed.values.bubbleMine !== undefined) blocked = checkColor("bubble", String(parsed.values.bubbleMine), device, tokens, ctx);
  const alreadyApplied = items.every((i) => i.alreadyApplied);
  return { kind: "change", commandId: envelope.commandId, titleKey, items, sideEffects, clamp: parsed.clamp, alreadyApplied, canApply: !alreadyApplied && blocked === null, blockedReason: blocked?.[0] ?? null, blockedReasonKey: blocked?.[1] ?? null };
}

/** 제안을 적용할 때 모양 기록에 얹는 칸. */
export type AppearanceSuggestPatch = Partial<Pick<WebAppearance, "theme" | "scheme" | "signal" | "fontSize" | "density" | "threadLayout" | "wallpaper">>;

/**
 * 제안을 이 기기의 모양 기록에 얹을 값(#8095, ADR-0186 C10-3 4 · 9). 카드가 말한 항목과 따라 바뀌는 값만 든다.
 * 웹이 저장하거나 그릴 자리가 없는 값(단추 색 · 단추 모양 · 말풍선 색과 모서리 · 두 색 배경 · 대화의 그림)이 한 칸이라도 있으면
 * 묶음 전체가 `null`이고, 부르는 쪽은 단추를 두지 않는다. 유리는 배경화면이 있으면 스스로 잠기므로(결정 9) 저장값을 건드리지 않는다.
 */
export function appearanceSuggestionPatch(
  model: Pick<Extract<AppearanceSuggestModel, { kind: "change" }>, "items" | "sideEffects">,
  device: Pick<WebAppearance, "wallpaper">,
): AppearanceSuggestPatch | null {
  const patch: AppearanceSuggestPatch = {};
  for (const { field, proposed } of model.items) {
    if (field === "theme") patch.theme = proposed as ThemeRef;
    else if (field === "scheme") patch.scheme = proposed as SchemeChoice;
    else if (field === "accent") patch.signal = signalOfAccent(proposed);
    else if (field === "fontSize") patch.fontSize = proposed as FontSizeId;
    else if (field === "density") patch.density = proposed as DensityId;
    else if (field === "threadLayout") patch.threadLayout = proposed as ThreadLayoutId;
    else if (field === "wallpaper" && proposed === "none") patch.wallpaper = undefined;
    else if (field === "wallpaper" && (isSolidId(proposed) || isPresetId(proposed)))
      patch.wallpaper = { kind: isSolidId(proposed) ? "solid" : "preset", id: proposed, ...(device.wallpaper?.behindConversation ? { behindConversation: true } : {}) };
    else return null;
  }
  for (const effect of model.sideEffects) {
    if (effect.kind === "scheme") patch.scheme = effect.to;
    else if (effect.kind === "theme") patch.theme = effect.to;
  }
  return patch;
}
