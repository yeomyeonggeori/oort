import { describe, expect, it } from "vitest";
import { loadMessageCatalog } from "../i18n";
import { COMMAND_SUGGEST_PROP_KEY, appearanceSuggestionEnvelope, commandSuggestCard } from "../features/timeline/commandSuggest";
import { makeDirectory } from "../features/workspace/directory";
import type { Message, RosterMember } from "../lib/api";
import { DEFAULT_APPEARANCE, type AppearanceV2 } from "./appearance";
import { APPEARANCE_CHANGE_TITLE_KEYS, evaluateAppearanceSuggestion, sampleFillStops, type AppearanceSuggestContext } from "./appearanceSuggestModel";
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
    expect(run("appearance.theme", { theme: "catalog:nord" })).toMatchObject({ kind: "change", titleKey: APPEARANCE_CHANGE_TITLE_KEYS["appearance.theme"], sideEffects: [{ kind: "scheme", to: "dark" }], canApply: true });
    expect(run("appearance.scheme", { scheme: "system" }, dev({ theme: "catalog:nord", scheme: "dark" }))).toMatchObject({ sideEffects: [{ kind: "theme", to: "dawnsky" }], canApply: true });
    expect(run("appearance.accent", { accent: "seongun" })).toMatchObject({ canApply: true, items: [{ proposedLabel: { kind: "key", key: "settings.workspace.defaultAppearanceAccentSeongun" } }] });
    expect(run("appearance.display", { fontSize: "larger", density: "compact", threadLayout: "focus" })).toMatchObject({ canApply: true, items: [{ field: "fontSize" }, { field: "density" }, { field: "threadLayout" }] });
    expect(run("appearance.wallpaper", { wallpaper: "linear:#112233:#445566:right" }, dev({ glass: { on: true } }))).toMatchObject({ canApply: true, sideEffects: [{ kind: "glass", to: false }] });
    expect(run("appearance.wallpaper", { wallpaper: `attachment:${HUMAN}` })).toMatchObject({ canApply: true, items: [{ proposedLabel: { kind: "attachment", id: HUMAN } }] });
    expect(run("appearance.buttonColor", { button: "primary", color: "#112233" })).toMatchObject({ canApply: true, items: [{ proposed: "#112233" }] });
    expect(run("appearance.buttonShape", { radius: 0, clamp: "min" })).toMatchObject({ canApply: true, clamp: "min", items: [{ proposed: 0 }] });
    expect(run("appearance.bubble", { bubbleMine: "#1A3A5C", bubbleOther: "theme", bubbleCorner: "round" })).toMatchObject({ canApply: true, items: [{ proposed: "#1a3a5c" }, { proposed: "theme" }, { proposed: "round" }] });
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
    expect(run("appearance.buttonColor", { button: "primary", color: "linear:#0de49c:#db07fa:right" }, dev(), HUMAN, { tokens: dLight })).toMatchObject({ canApply: false, blockedReason: "unreachable" });
    expect(run("appearance.buttonColor", { button: "primary", color: "linear:#f8382e:#58198e:right" }, dev(), HUMAN, { tokens: dangerFill })).toMatchObject({ canApply: false, blockedReason: "near-danger" });
    expect(run("appearance.bubble", { bubbleMine: "linear:#0de49c:#db07fa:right" }, dev(), HUMAN, { tokens: dLight })).toMatchObject({ canApply: false, blockedReason: "unreachable" });
    expect(run("appearance.bubble", { bubbleMine: dLight.color["surface-muted"] }, dev(), HUMAN, { tokens: dLight })).toMatchObject({ canApply: false, blockedReason: "near-other" });
    expect(run("appearance.accent", { accent: "hongyeom" }, dev(), HUMAN, { tokens: { ...dLight, color: { ...dLight.color, danger: "#66002C" } } })).toMatchObject({ canApply: false, blockedReason: "near-danger" });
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
});
