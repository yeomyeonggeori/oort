import { describe, expect, it } from "vitest";
import { loadMessageCatalog } from "../i18n";
import { COMMAND_SUGGEST_PROP_KEY, appearanceSuggestionEnvelope, commandSuggestCard, type AppearanceChangeCommandId } from "../features/timeline/commandSuggest";
import { makeDirectory } from "../features/workspace/directory";
import type { Message, RosterMember } from "../lib/api";
import { DEFAULT_APPEARANCE, appearanceValues, changeAppearance, type AppearanceV2, type WebAppearance } from "./appearance";
import { APPEARANCE_CHANGE_TITLE_KEYS, appearanceSuggestionPatch, evaluateAppearanceSuggestion, sampleFillStops, type AppearanceSuggestContext } from "./appearanceSuggestModel";
import { schemeForThemePick } from "./themeGallery";
import type { ThemeRef } from "./themeResolve";
import { THEMES } from "./themes";

const HUMAN = "019f9a01-0000-7000-8000-000000000101", OTHER = "019f9a01-0000-7000-8000-000000000102", AGENT = "019f9a01-0000-7000-8000-000000000401";
const mk = (id: string, kind: "human" | "agent", n: string) => ({ id, workspaceId: "w", kind, status: "active", displayName: n, handle: n, channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }) as RosterMember;
const dir = makeDirectory([mk(HUMAN, "human", "minsu"), mk(OTHER, "human", "haneul"), mk(AGENT, "agent", "hermes")]);
const msg = (envelope: unknown, over: Partial<Message> = {}) => ({ id: "m1", channelId: "c1", seq: 1, hlcTs: 0, hlcCount: 0, authorMemberId: AGENT, type: "text", body: "제안", state: "sent", createdAtMs: 0, props: envelope === undefined ? {} : { [COMMAND_SUGGEST_PROP_KEY]: envelope }, ...over }) as unknown as Message;
const freeze = <T>(v: T): T => { if (v && typeof v === "object") Object.values(v).forEach(freeze); return Object.freeze(v); };
const dev = (extra: object = {}) => freeze({ ...DEFAULT_APPEARANCE, ...extra } as AppearanceV2<string>);
const env = (command_id: string, args: unknown, extra: Record<string, unknown> = {}) => ({ v: 1, command_id, args, for_member_id: HUMAN, label: "스푸핑", ...extra });
const run = (command_id: string, args: unknown, d = dev(), viewer: string | null = HUMAN, ctx?: AppearanceSuggestContext) => { const e = appearanceSuggestionEnvelope(msg(env(command_id, args)), dir); return e ? evaluateAppearanceSuggestion(e, viewer ?? undefined, d, ctx) : null; };

describe("꾸미기 제안 카드 ① — 봉투·값·대상 판정 (#7814)", () => {
  it("5키 봉투만 받고 초과 키·초기화/안내·모르는 명령·사람 작성·본문 흉내는 null이다", () => {
    const valid = env("appearance.theme", { theme: "noeul" });
    expect(commandSuggestCard(msg(valid), dir)).toBeNull();
    expect(appearanceSuggestionEnvelope(msg(valid), dir)).toMatchObject({ kind: "appearance_suggest", commandId: "appearance.theme", forMemberId: HUMAN });
    expect(JSON.stringify(appearanceSuggestionEnvelope(msg(valid), dir))).not.toContain("스푸핑");
    for (const bad of [
      msg(env("appearance.theme", { theme: "noeul" }, { extra: 1 })), msg(env("appearance.theme", { theme: "noeul" }, { v: 2 })),
      msg(env("appearance.theme", { theme: "noeul" }, { label: "가".repeat(41) })), msg(env("appearance.theme", { theme: "noeul" }, { for_member_id: AGENT })),
      msg(env("appearance.reset", { target: "all" })), msg(env("appearance.guide", {})), msg(env("appearance.glass", { on: true })),
      msg(valid, { authorMemberId: HUMAN }), msg(undefined, { body: JSON.stringify({ [COMMAND_SUGGEST_PROP_KEY]: valid }) }),
    ]) expect(appearanceSuggestionEnvelope(bad, dir)).toBeNull();
  });

  it("8명령 유효 값과 잘못된 값을 가르고 사전 키로 제목·값 이름을 낸다", () => {
    const lightCtx: AppearanceSuggestContext = { systemMode: "light" };
    expect(run("appearance.theme", { theme: "catalog:nord" })).toMatchObject({ kind: "change", titleKey: APPEARANCE_CHANGE_TITLE_KEYS["appearance.theme"], sideEffects: [{ kind: "scheme", to: "dark" }], canApply: true });
    expect(run("appearance.scheme", { scheme: "system" }, dev({ theme: "catalog:nord", scheme: "dark" }))).toMatchObject({ sideEffects: [{ kind: "theme", to: "dawnsky" }], canApply: true });
    expect(run("appearance.accent", { accent: "seongun" }, dev(), HUMAN, lightCtx)).toMatchObject({ canApply: true, items: [{ proposedLabel: { kind: "key", key: "settings.workspace.defaultAppearanceAccentSeongun" } }] });
    expect(run("appearance.display", { fontSize: "larger", density: "compact", threadLayout: "focus" })).toMatchObject({ canApply: true, items: [{ field: "fontSize" }, { field: "density" }, { field: "threadLayout" }] });
    expect(run("appearance.wallpaper", { wallpaper: "linear:#112233:#445566:right" }, dev({ glass: { on: true } }), HUMAN, lightCtx)).toMatchObject({ canApply: true, sideEffects: [{ kind: "glass", to: false }] });
    expect(run("appearance.wallpaper", { wallpaper: `attachment:${HUMAN}` }, dev(), HUMAN, lightCtx)).toMatchObject({ canApply: true, items: [{ proposedLabel: { kind: "attachment", id: HUMAN } }] });
    expect(run("appearance.buttonColor", { button: "primary", color: "#112233" }, dev(), HUMAN, lightCtx)).toMatchObject({ canApply: true, items: [{ proposed: "#112233" }] });
    expect(run("appearance.buttonShape", { radius: 0, clamp: "min" })).toMatchObject({ canApply: true, clamp: "min", items: [{ proposed: 0 }] });
    expect(run("appearance.bubble", { bubbleMine: "#1A3A5C", bubbleOther: "theme", bubbleCorner: "round" }, dev(), HUMAN, lightCtx)).toMatchObject({ canApply: true, items: [{ proposed: "#1a3a5c" }, { proposed: "theme" }, { proposed: "round" }] });
    for (const [cmd, args] of [
      ["appearance.theme", { theme: "user:mine" }], ["appearance.scheme", { scheme: "sepia" }], ["appearance.accent", { accent: "#123456" }],
      ["appearance.display", {}], ["appearance.wallpaper", { wallpaper: "url(https://x)" }], ["appearance.buttonColor", { button: "danger", color: "#112233" }],
      ["appearance.buttonShape", { radius: 25 }], ["appearance.buttonShape", { radius: 12, clamp: "max" }], ["appearance.buttonShape", { shape: "pill", radius: 4 }],
      ["appearance.bubble", { layout: "row" }], ["appearance.bubble", { bubbleOther: "#112233" }],
    ] as const) expect(run(cmd, args), `${cmd}:${JSON.stringify(args)}`).toBeNull();
  });

  it("9점 대비·위험 거리·사진 보호·접근성·이미 사용 중과 타인 격리·불변성·7개 언어 사전을 지킨다", async () => {
    expect(sampleFillStops("linear:#0de49c:#db07fa:right")).toHaveLength(9);
    const dLight = THEMES.dawnsky.light, dangerFill = { ...dLight, derived: { ...dLight.derived, "danger-fill": "#be2c4f" } };
    expect(run("appearance.buttonColor", { button: "primary", color: "linear:#0de49c:#db07fa:right" }, dev(), HUMAN, { systemMode: "light", tokens: dLight })).toMatchObject({ canApply: false, blockedReason: "unreachable" });
    expect(run("appearance.buttonColor", { button: "primary", color: "linear:#f8382e:#58198e:right" }, dev(), HUMAN, { systemMode: "light", tokens: dangerFill })).toMatchObject({ canApply: false, blockedReason: "near-danger" });
    expect(run("appearance.bubble", { bubbleMine: "linear:#0de49c:#db07fa:right" }, dev(), HUMAN, { systemMode: "light", tokens: dLight })).toMatchObject({ canApply: false, blockedReason: "unreachable" });
    expect(run("appearance.bubble", { bubbleMine: dLight.color["surface-muted"] }, dev(), HUMAN, { systemMode: "light", tokens: dLight })).toMatchObject({ canApply: false, blockedReason: "near-other" });
    expect(run("appearance.accent", { accent: "hongyeom" }, dev(), HUMAN, { systemMode: "light", tokens: { ...dLight, color: { ...dLight.color, danger: "#66002C" } } })).toMatchObject({ canApply: false, blockedReason: "near-danger" });
    expect(run("appearance.wallpaper", { wallpaper: "slate" }, dev({ wallpaper: { kind: "image", rev: 1 } }))).toMatchObject({ canApply: false, blockedReason: "photo-protected" });
    expect(run("appearance.wallpaper", { wallpaper: "slate" }, dev(), HUMAN, { reduceTransparency: true })).toMatchObject({ canApply: false, blockedReason: "reduce-transparency" });
    expect(run("appearance.scheme", { scheme: "dark" }, dev({ scheme: "dark" }))).toMatchObject({ alreadyApplied: true, canApply: false });

    const targetDev = dev({ theme: "noeul", scheme: "dark" }), before = JSON.stringify(targetDev);
    const otherModel = run("appearance.theme", { theme: "graphite" }, targetDev, OTHER);
    expect(otherModel).toEqual({ kind: "other", commandId: "appearance.theme", titleKey: APPEARANCE_CHANGE_TITLE_KEYS["appearance.theme"] });
    expect(JSON.stringify(otherModel)).not.toContain("noeul");
    expect(run("appearance.theme", { theme: "graphite" }, targetDev, null)?.kind).toBe("other");
    expect(JSON.stringify(targetDev)).toBe(before);
    for (const locale of ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const) {
      const cat = await loadMessageCatalog(locale);
      for (const key of Object.values(APPEARANCE_CHANGE_TITLE_KEYS)) expect(Object.hasOwn(cat, key), `${locale}:${key}`).toBe(true);
    }
  });

  it("비-첫파티 테마 토큰 누락과 미확정 시스템 모드에서 색·배경 판정은 fail-closed로 잠그고 토큰·모드가 있으면 통과한다", () => {
    const darkTokens = THEMES.graphite.dark;
    const lockedCases: readonly [string, Record<string, unknown>, string][] = [
      ["appearance.buttonColor", { button: "primary", color: "#9ecbff" }, "unreachable"],
      ["appearance.bubble", { bubbleMine: "#9ecbff" }, "unreachable"],
      ["appearance.accent", { accent: "seongun" }, "unreachable"],
      ["appearance.wallpaper", { wallpaper: "slate" }, "unresolved"],
    ];

    // 음성 대조 1: catalog:* / user:* 테마에서 ctx.tokens를 생략하면 색·배경 4명령이 잠기고 비토큰 4명령은 열려 있다.
    for (const d of [
      dev({ theme: "catalog:nord", scheme: "system" }),
      dev({ theme: "catalog:solarized", scheme: "dark" }),
      dev({ theme: "user:mine", scheme: "dark" }),
    ]) {
      for (const [cmd, args, reason] of lockedCases) {
        expect(run(cmd, args, d), `${d.theme}:${cmd}`).toMatchObject({ canApply: false, blockedReason: reason });
      }
      expect(run("appearance.theme", { theme: "noeul" }, d)).toMatchObject({ canApply: true, blockedReason: null });
      expect(run("appearance.scheme", { scheme: "light" }, d)).toMatchObject({ canApply: true, blockedReason: null });
      expect(run("appearance.display", { density: "compact" }, d)).toMatchObject({ canApply: true, blockedReason: null });
      expect(run("appearance.buttonShape", { shape: "square" }, d)).toMatchObject({ canApply: true, blockedReason: null });
    }

    // 음성 대조 2: scheme="system" + 복수 모드 테마에서 mode·systemMode가 모두 없으면 임의로 light 가정하지 않고 잠근다.
    for (const [d, ctx] of [
      [dev({ theme: "dawnsky", scheme: "system" }), undefined],
      [dev({ theme: "dawnsky", scheme: "system" }), { tokens: THEMES.dawnsky.light }],
      [dev({ theme: "catalog:solarized", scheme: "system" }), { tokens: darkTokens }],
      [dev({ theme: "user:mine", scheme: "system" }), { tokens: darkTokens }],
    ] as const) {
      for (const [cmd, args, reason] of lockedCases) {
        expect(run(cmd, args, d, HUMAN, ctx), `unresolved-mode:${d.theme}:${cmd}`).toMatchObject({ canApply: false, blockedReason: reason });
      }
      expect(run("appearance.display", { density: "compact" }, d, HUMAN, ctx)).toMatchObject({ canApply: true, blockedReason: null });
      expect(run("appearance.buttonShape", { shape: "square" }, d, HUMAN, ctx)).toMatchObject({ canApply: true, blockedReason: null });
    }

    // 양성 대조: catalog:* / user:* 에 실제 ctx.tokens(와 필요 시 systemMode)를 넣으면 4명령이 실제 토큰 기준으로 판정·통과한다.
    for (const [d, ctx] of [
      [dev({ theme: "catalog:nord", scheme: "system" }), { tokens: darkTokens }],
      [dev({ theme: "catalog:solarized", scheme: "system" }), { systemMode: "dark" as const, tokens: darkTokens }],
      [dev({ theme: "user:mine", scheme: "dark" }), { tokens: darkTokens }],
      [dev({ theme: "user:mine", scheme: "system" }), { systemMode: "dark" as const, tokens: darkTokens }],
    ] as const) {
      for (const [cmd, args] of lockedCases) {
        expect(run(cmd, args, d, HUMAN, ctx), `positive:${d.theme}:${cmd}`).toMatchObject({ canApply: true, blockedReason: null });
      }
      // 새벽하늘 라이트에서는 통과하는 어두운 색(#112233)이 실제 다크 토큰에서는 거절됨을 함께 검증한다.
      expect(run("appearance.buttonColor", { button: "primary", color: "#112233" }, d, HUMAN, ctx)).toMatchObject({ canApply: false, blockedReason: "unreachable" });
    }
  });
});

describe("제안을 모양 기록에 얹는 값 (#8095, ADR-0186 C10-3 4 · 9)", () => {
  const lookup = (ref: string) => (ref === "catalog:nord" ? (["dark"] as const) : (["light", "dark"] as const));
  const saved: Record<string, WebAppearance> = {
    기본: { ...DEFAULT_APPEARANCE },
    "내 테마 + 직접 고른 색": { ...DEFAULT_APPEARANCE, theme: "user:mine" as ThemeRef, scheme: "light", signal: { custom: "#123456" }, fontSize: "larger", overrides: { light: { band: "#AABBCC" } } },
    "대화 뒤 배경 + 유리": { ...DEFAULT_APPEARANCE, wallpaper: { kind: "solid", id: "rose", behindConversation: true }, glass: { on: true, opacity: 80 } },
    "줄 보기 말풍선": { ...DEFAULT_APPEARANCE, bubble: { mine: { bg: "#112233" }, layout: "row" }, density: "compact" },
  };
  const cases: readonly [AppearanceChangeCommandId, Record<string, unknown>, readonly string[]][] = [
    ["appearance.theme", { theme: "graphite" }, ["theme"]],
    ["appearance.theme", { theme: "catalog:nord" }, ["theme", "scheme"]],
    ["appearance.scheme", { scheme: "dark" }, ["scheme"]],
    ["appearance.accent", { accent: "seongun" }, ["signal"]],
    ["appearance.accent", { accent: "dawn" }, ["signal"]],
    ["appearance.display", { fontSize: "smaller", density: "spacious", threadLayout: "focus" }, ["fontSize", "density", "threadLayout"]],
    ["appearance.display", { fontSize: "default" }, ["fontSize"]],
    ["appearance.wallpaper", { wallpaper: "slate" }, ["wallpaper"]],
    ["appearance.wallpaper", { wallpaper: "saebyeok" }, ["wallpaper"]],
    ["appearance.wallpaper", { wallpaper: "none" }, ["wallpaper"]],
  ];

  it("얹은 뒤 다시 판정하면 이미 쓰는 값이고, 카드가 말한 칸만 바뀐다", () => {
    for (const [name, before] of Object.entries(saved)) for (const [cmd, args, fields] of cases) {
      const where = `${name}:${cmd}:${JSON.stringify(args)}`;
      const judge = (device: WebAppearance) => evaluateAppearanceSuggestion({ commandId: cmd, args, forMemberId: HUMAN }, HUMAN, device, { systemMode: "light", tokens: THEMES.dawnsky.light, modesLookup: lookup as never });
      const model = judge(before);
      if (model?.kind !== "change") throw new Error(where);
      const patch = appearanceSuggestionPatch(model, before);
      expect(patch, where).not.toBeNull();
      const after = changeAppearance(before, patch!, "agent-card", 1);
      expect(judge(after), where).toMatchObject({ alreadyApplied: true });
      const was = appearanceValues(before), now = appearanceValues(after);
      const touched = Object.keys({ ...was, ...now }).filter((k) => JSON.stringify(was[k as "theme"]) !== JSON.stringify(now[k as "theme"]));
      expect(touched.filter((k) => !fields.includes(k)), where).toEqual([]);
      expect(after.bubble, where).toEqual(before.bubble);
      expect(after.glass, where).toEqual(before.glass);
      if (after.wallpaper && before.wallpaper) expect(after.wallpaper.behindConversation, where).toBe(true);
    }
  });

  it("「시스템」으로 옮기느라 테마가 따라 바뀌면 그 테마까지, 한 모드 테마는 색 모드까지 함께 얹는다", () => {
    const nord: WebAppearance = { ...DEFAULT_APPEARANCE, theme: "catalog:nord", scheme: "dark" };
    const toSystem = evaluateAppearanceSuggestion({ commandId: "appearance.scheme", args: { scheme: "system" }, forMemberId: HUMAN }, HUMAN, nord, { systemMode: "light", modesLookup: lookup as never });
    expect(toSystem?.kind === "change" && toSystem.sideEffects).toEqual([{ kind: "theme", to: "dawnsky" }]);
    expect(toSystem?.kind === "change" && appearanceSuggestionPatch(toSystem, nord)).toEqual({ scheme: "system", theme: "dawnsky" });
    const toNord = evaluateAppearanceSuggestion({ commandId: "appearance.theme", args: { theme: "catalog:nord" }, forMemberId: HUMAN }, HUMAN, DEFAULT_APPEARANCE, { systemMode: "light", modesLookup: lookup as never });
    expect(toNord?.kind === "change" && appearanceSuggestionPatch(toNord, DEFAULT_APPEARANCE)).toEqual({ theme: "catalog:nord", scheme: schemeForThemePick("system", "catalog:nord", lookup as never).scheme });
  });

  it("웹이 저장하거나 그릴 자리가 없는 값이 한 칸이라도 있으면 묶음 전체가 null이다", () => {
    for (const [cmd, args] of [
      ["appearance.buttonColor", { button: "primary", color: "#112233" }], ["appearance.buttonShape", { shape: "square" }], ["appearance.buttonShape", { radius: 4 }],
      ["appearance.bubble", { bubbleMine: "#1A3A5C" }], ["appearance.bubble", { bubbleCorner: "round" }],
      ["appearance.wallpaper", { wallpaper: "linear:#112233:#445566:right" }], ["appearance.wallpaper", { wallpaper: `attachment:${HUMAN}` }],
    ] as const) {
      const model = evaluateAppearanceSuggestion({ commandId: cmd, args, forMemberId: HUMAN }, HUMAN, DEFAULT_APPEARANCE, { systemMode: "light", tokens: THEMES.dawnsky.light });
      expect(model?.kind === "change" && appearanceSuggestionPatch(model, DEFAULT_APPEARANCE), `${cmd}:${JSON.stringify(args)}`).toBeNull();
    }
  });
});
