// @vitest-environment jsdom
// #7904 마11-3a: 꾸미기 값 변경 8명령의 읽기 전용 제안 카드(ADR-0186 C10-2·C10-3·C10-7, ADR-0229 R64·R65).
import { act, cleanup, fireEvent, render, waitFor, within, type RenderResult } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadMessageCatalog } from "@momo/core/i18n";
import * as api from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { COMMAND_SUGGEST_PROP_KEY } from "@momo/core/features/timeline/commandSuggest";
import { APPEARANCE_CHANGE_TITLE_KEYS, APPEARANCE_SUGGEST_COPY } from "@momo/core/design/appearanceSuggestModel";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { APPEARANCE_STORAGE_KEY, getAppearance, getEffectiveAppearance, isFollowingWorkspaceDefault, reloadAppearanceForTest, setWorkspaceDefaultAppearance, updateAppearance } from "@/design/theme";
import { closeAppliedBar, getAppliedUndo, getThemeTryOn, resetThemeTryOnForTest } from "@/design/themeTryOn";
import { revalidateAndApplyTryOn } from "@/features/settings/appearance/applyThemeFile";
import { CommandSuggestSlot } from "@/features/timeline/commandSuggestSlot";
import { MessageRow, type MessageRowActions } from "@/features/timeline/MessageRow";
import { CommandSuggestion } from "./SettingsOpenCard";

// 「읽던 자리보다 위인가」는 진짜 배치로만 잰다(`scrollHold.chromium.test.ts`). 여기서는 카드가 그 답을 쓰는 법만 본다.
const { foldInPlace } = vi.hoisted(() => ({ foldInPlace: vi.fn((_card: Element) => false) }));
vi.mock("@/features/timeline/scrollHold", async (original) => ({ ...(await original<typeof import("@/features/timeline/scrollHold")>()), foldInPlace }));

const HUMAN = "019f9a01-0000-7000-8000-000000000101", OTHER = "019f9a01-0000-7000-8000-000000000102", AGENT = "019f9a01-0000-7000-8000-000000000401";
const mk = (id: string, kind: "human" | "agent", displayName: string, handle: string) => ({ id, workspaceId: "w", kind, status: "active", displayName, handle, channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }) as api.RosterMember;
const dir = makeDirectory([mk(HUMAN, "human", "한지후", "jh"), mk(OTHER, "human", "김하늘", "sky"), mk(AGENT, "agent", "hermes", "hermes")]);
const msg = (envelope: unknown, over: Partial<api.Message> = {}) => ({ id: "m1", channelId: "c1", seq: 1, hlcTs: 0, hlcCount: 0, authorMemberId: AGENT, type: "text", body: "제안 본문", state: "sent", createdAtMs: 0, props: envelope === undefined ? {} : { [COMMAND_SUGGEST_PROP_KEY]: envelope }, ...over }) as unknown as api.Message;
const env = (command_id: string, args: unknown, for_member_id = HUMAN) => ({ v: 1, command_id, args, for_member_id, label: "스푸핑" });
const acts = (myMemberId: string): MessageRowActions => ({ myMemberId, chips: [], onToggleReaction: vi.fn(), pinned: false, onTogglePin: vi.fn(), onEditMessage: vi.fn(), onDeleteMessage: vi.fn() });
const sess = (id: string): SessionContextValue => ({ session: { accessToken: "a", refreshToken: "r", member: { id, workspaceId: "w", kind: "human", displayName: "한지후", handle: "jh" }, realtimeWebSocketUrl: "wss://example.test/ws" }, workspaceId: "w", realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined });
const hex = (v: string) => ["#", v].join("");
let ko: AppLocale;
beforeAll(async () => { ko = await koreanLocale(); });
beforeEach(() => { localStorage.clear(); reloadAppearanceForTest(); resetThemeTryOnForTest(); });
afterEach(() => { cleanup(); foldInPlace.mockReset().mockReturnValue(false); resetThemeTryOnForTest(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.pathname + loc.search}</output>;
}
async function localeFor(loc: "ko-KR" | "en-US" | "ja-JP" | "zh-Hans" | "zh-Hant" | "es-419" | "fr-FR"): Promise<AppLocale> {
  const catalog = await loadMessageCatalog(loc);
  return createAppLocale({ readPreference: () => "ko-KR", writePreference: () => undefined, readDevice: () => ({ languages: [loc], timeZone: "Asia/Seoul" }) }, { pseudo: async () => ({ locale: loc, catalog }), applyLang: () => undefined });
}
function renderRow(message: api.Message, viewer: string | undefined, locale: AppLocale = ko) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (v: string | undefined) => <QueryClientProvider client={qc}><SessionProvider value={sess(v ?? OTHER)}><LocaleProvider locale={locale}><OpenMemberProfileContext.Provider value={() => undefined}><MemoryRouter initialEntries={["/c/general"]}><CommandSuggestSlot.Provider value={CommandSuggestion}><MessageRow message={message} startsGroup directory={dir} actions={v ? acts(v) : undefined} /></CommandSuggestSlot.Provider><Where /></MemoryRouter></OpenMemberProfileContext.Provider></LocaleProvider></SessionProvider></QueryClientProvider>;
  const res = render(tree(viewer)); return { ...res, rerenderViewer: (v: string | undefined) => res.rerender(tree(v)) };
}
describe("꾸미기 제안 카드 값과 까닭 (#7904)", () => {
  it("요청자는 현재·제안 값·사용 중·clamp·차단·따라 바뀔 값을 보고, 잠겼거나 웹이 저장할 수 없는 값에는 단추 0개며 타인은 한 줄만 본다", () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ v: 2, theme: "noeul", scheme: "light", wallpaper: { kind: "image", rev: 1 } })); reloadAppearanceForTest();
    const r1 = renderRow(msg(env("appearance.theme", { theme: "graphite" })), HUMAN), card = r1.getByTestId("appearance-suggest");
    expect(card.getAttribute("data-viewer")).toBe("requester"); expect(card.textContent).toContain("노을띠"); expect(card.textContent).toContain("흑연");
    expect(card.textContent).toContain("이 기기에만 바뀌어요."); expect(card.textContent).not.toContain("스푸핑"); expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["적용", "입어 보기"]); r1.unmount();
    const c1 = hex("9ecbff"), c2 = hex("112233"), c3 = hex("445566");
    for (const [cmd, args, testId, expected, buttons] of [
      ["appearance.scheme", { scheme: "light" }, "appearance-suggest-device-note", "색 모드 「라이트」를 쓰고 있어요", 0],
      ["appearance.buttonShape", { shape: "pill" }, "appearance-suggest-already", "이미 쓰고 있어요", 0],
      ["appearance.buttonShape", { radius: 0, clamp: "min" }, "appearance-suggest-clamp", "모서리는 0보다 작을 수 없어요.", 0],
      ["appearance.wallpaper", { wallpaper: "slate" }, "appearance-suggest-blocked", "지금 내 사진을 배경으로 쓰고 있어요. 바꾸려면 설정에서 바꿔 주세요.", 0],
      ["appearance.theme", { theme: "catalog:nord" }, "appearance-suggest-side-effect", "색 모드도 다크로 바뀌어요.", 2],
      ["appearance.accent", { accent: "seongun" }, "appearance-suggest-proposed", "성운", 2],
      ["appearance.buttonColor", { button: "primary", color: c1 }, "appearance-suggest-proposed", c1, 0],
      ["appearance.bubble", { bubbleMine: `linear:${c2}:${c3}:right`, bubbleCorner: "round" }, "appearance-suggest-proposed", `${c2} → ${c3}`, 0],
    ] as const) {
      const r = renderRow(msg(env(cmd, args)), HUMAN);
      expect(r.getAllByTestId(testId).map((n) => n.textContent).join(" ")).toContain(expected);
      expect(r.getByTestId("appearance-suggest").querySelectorAll("button"), `${cmd}:${JSON.stringify(args)}`).toHaveLength(buttons); r.unmount();
    }
    const rOther = renderRow(msg(env("appearance.theme", { theme: "graphite" })), OTHER), oc = rOther.getByTestId("appearance-suggest");
    expect(oc.getAttribute("data-viewer")).toBe("other"); expect(oc.querySelectorAll("button")).toHaveLength(0);
    expect(rOther.getByTestId("appearance-suggest-line").textContent).toContain("한지후에게 「테마 바꾸기」 카드를 제안했어요");
    expect(oc.textContent).not.toContain("노을띠");
  });

  it("차단 입력은 카드 0개이고 반복 열람·계정 전환 뒤 저장·내려받기 0회, 기존 제안 중복 0, 7개 언어 사전과 초점 보존을 지킨다", async () => {
    const valid = env("appearance.theme", { theme: "noeul" });
    for (const bad of [msg(undefined, { body: JSON.stringify({ [COMMAND_SUGGEST_PROP_KEY]: valid }) }), msg(env("appearance.glass", { on: true })), msg(env("appearance.buttonShape", { radius: 25 })), msg(valid, { state: "deleted" }), msg(env("appearance.guide", {})), msg(env("appearance.reset", { target: "all" }))]) {
      const r = renderRow(bad, HUMAN); expect(r.queryByTestId("appearance-suggest")).toBeNull(); r.unmount();
    }
    const setItem = vi.spyOn(Storage.prototype, "setItem"), fetchAtt = vi.spyOn(api, "fetchAttachmentContent");
    const r = renderRow(msg(env("appearance.wallpaper", { wallpaper: `attachment:${HUMAN}` })), HUMAN);
    expect(r.getByTestId("appearance-suggest").getAttribute("data-viewer")).toBe("requester");
    r.rerenderViewer(OTHER); expect(r.getByTestId("appearance-suggest").getAttribute("data-viewer")).toBe("other");
    r.rerenderViewer(HUMAN); expect(setItem).not.toHaveBeenCalled(); expect(fetchAtt).not.toHaveBeenCalled(); r.unmount();
    for (const [cmd, args, id] of [["settings.open", { section: "notifications" }, "settings-suggest"], ["work.request.open", { harness: "claude", prompt: "확인" }, "work-request-suggest"], ["ai.connect", { harness: "claude", scope: "mine" }, "ai-suggest"]] as const) {
      const r2 = renderRow(msg(env(cmd, args)), HUMAN); await waitFor(() => expect(r2.getAllByTestId(id)).toHaveLength(1));
      expect(r2.queryByTestId("appearance-suggest")).toBeNull(); r2.unmount();
    }
    const keys = [...Object.values(APPEARANCE_CHANGE_TITLE_KEYS), ...Object.values(APPEARANCE_SUGGEST_COPY), "timeline.appearanceCard.sideEffectScheme", "timeline.appearanceCard.photoProtected", "timeline.appearanceCard.radiusPx", "timeline.appearanceCard.using", "timeline.appearanceCard.fieldValue", "settings.thisSetting.tryOn", "settings.thisSetting.apply", "settings.thisSetting.revert", "settings.thisSetting.reverted", "attachments.themeCard.applied", "attachments.themeCard.tryingOnFoot"];
    for (const locale of ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const) {
      const cat = await loadMessageCatalog(locale); for (const k of keys) expect(Object.hasOwn(cat, k), `${locale}:${k}`).toBe(true);
    }
    const anchor = document.createElement("button"); document.body.appendChild(anchor); anchor.focus();
    const r3 = renderRow(msg(env("appearance.display", { fontSize: "larger", density: "compact" })), HUMAN);
    expect(r3.getByTestId("appearance-suggest")).toBeTruthy(); expect(document.activeElement).toBe(anchor); anchor.remove();
  });

  it("화살표는 사다리 크기(size-4)를 쓰고 지금·제안 딱지는 줄바꿈·축소하지 않으며 비-첫파티 테마 색 확인 중 상태를 실제 경로로 표시한다", () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ v: 2, theme: "catalog:nord", scheme: "dark" })); reloadAppearanceForTest();
    const r = renderRow(msg(env("appearance.accent", { accent: "seongun" })), HUMAN), card = r.getByTestId("appearance-suggest");
    expect(card.getAttribute("data-state")).toBe("loading");
    expect(r.getByTestId("appearance-suggest-loading").textContent).toContain("이 기기의 테마 색 확인 중");
    const arrow = card.querySelector('[data-testid="appearance-suggest-items"] svg');
    expect(arrow?.getAttribute("class")).toContain("size-4");
    expect(arrow?.getAttribute("class")).not.toContain("size-3.5");
    for (const id of ["appearance-suggest-current", "appearance-suggest-proposed"] as const) {
      const badge = card.querySelector(`[data-testid="${id}"] > span`);
      expect(badge?.className).toContain("shrink-0");
      expect(badge?.className).toContain("whitespace-nowrap");
    }
    r.unmount();
  });

  it("일곱 언어 모두 「이 기기에만」은 적용 단추가 선 카드만 말하고, 단추가 없는 카드는 설정으로 안내한다 (#7991 · #8095)", async () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ v: 2, theme: "noeul", scheme: "light" })); reloadAppearanceForTest();
    for (const loc of ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const) {
      const appLocale = await localeFor(loc);
      const deviceScopeText = appLocale.service.formatMessage(APPEARANCE_SUGGEST_COPY.deviceScope);
      const readOnlyText = appLocale.service.formatMessage(APPEARANCE_SUGGEST_COPY.readOnlyNote);
      for (const [cmd, args, buttons, text] of [["appearance.theme", { theme: "graphite" }, 2, deviceScopeText], ["appearance.buttonShape", { shape: "square" }, 0, readOnlyText]] as const) {
        const r = renderRow(msg(env(cmd, args)), HUMAN, appLocale);
        expect(r.getByTestId("appearance-suggest").querySelectorAll("button"), `${loc}:${cmd}:buttons`).toHaveLength(buttons);
        expect(r.getByTestId("appearance-suggest-device-note").textContent, `${loc}:${cmd}`).toBe(text);
        r.unmount();
      }
    }
    const rSettings = renderRow(msg(env("settings.open", { section: "appearance" })), HUMAN, ko);
    expect(rSettings.queryByTestId("appearance-suggest")).toBeNull();
    expect(rSettings.getByTestId("settings-suggest").getAttribute("data-section")).toBe("appearance");
    fireEvent.click(rSettings.getByTestId("settings-suggest-open"));
    expect(rSettings.getByTestId("where").textContent).toBe("/settings?section=appearance");
    rSettings.unmount();
  });
});

describe("입어 보기 · 적용 · 접힘 · 되돌리기 (#8095, 시안 C)", () => {
  const accent = (over: Partial<api.Message> = {}) => msg(env("appearance.accent", { accent: "seongun" }), over);
  const card = (r: RenderResult) => {
    const root = r.getByTestId("appearance-suggest");
    return {
      phase: root.getAttribute("data-phase"),
      folded: root.closest(".suggest-fold")!.hasAttribute("data-folded"),
      line: within(root).getByTestId("appearance-suggest-device-note").textContent,
      buttons: [...root.querySelectorAll("button")].map((b) => b.textContent),
      current: within(root).getByTestId("appearance-suggest-current").textContent,
    };
  };
  const press = async (r: RenderResult, id: "try-on" | "apply" | "stop" | "undo", init: MouseEventInit = { detail: 1 }) => {
    await act(async () => { fireEvent.click(r.getByTestId(`appearance-suggest-${id}`), init); });
  };
  const saveLook = (look: object) => { localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ v: 2, ...look })); reloadAppearanceForTest(); };
  const values = () => { const { marks: _marks, ...rest } = getAppearance(); return rest; };

  it("카드가 와서 그려지는 것만으로는 아무것도 바뀌지 않는다", async () => {
    saveLook({ theme: "graphite", scheme: "light" });
    const before = JSON.stringify(getAppearance()), setItem = vi.spyOn(Storage.prototype, "setItem"), fetchSpy = vi.fn(); vi.stubGlobal("fetch", fetchSpy);
    for (const [cmd, args] of [["appearance.accent", { accent: "seongun" }], ["appearance.theme", { theme: "noeul" }], ["appearance.scheme", { scheme: "dark" }], ["appearance.display", { fontSize: "larger" }], ["appearance.wallpaper", { wallpaper: "slate" }]] as const) {
      const r = renderRow(msg(env(cmd, args)), HUMAN); await act(async () => undefined);
      expect(card(r).phase, cmd).toBe("offer"); r.unmount();
    }
    expect(JSON.stringify(getAppearance())).toBe(before); expect(JSON.stringify(getEffectiveAppearance())).toBe(before);
    expect(setItem).not.toHaveBeenCalled(); expect(fetchSpy).not.toHaveBeenCalled(); expect(getThemeTryOn()).toBeNull();
  });

  it("적용하면 바로 접혀 1.6초 동안 결과를, 그 뒤 쓰는 값을 말하고, 되돌리면 이전 값으로 돌아와 다시 펴진다", async () => {
    saveLook({ theme: "graphite", scheme: "light", fontSize: "larger", bubble: { layout: "row" } });
    const before = values(), fetchSpy = vi.fn(); vi.stubGlobal("fetch", fetchSpy); vi.useFakeTimers();
    const r = renderRow(accent(), HUMAN);
    expect(card(r)).toMatchObject({ phase: "offer", folded: false, line: "이 기기에만 바뀌어요.", buttons: ["적용", "입어 보기"], current: "지금테마 기본" });
    r.getByTestId("appearance-suggest-apply").focus();
    await press(r, "apply");
    expect(card(r)).toMatchObject({ phase: "applied", folded: true, line: "적용했어요", buttons: ["되돌리기"], current: "이전테마 기본" });
    expect(document.activeElement).toBe(r.getByTestId("appearance-suggest-undo"));
    expect(values()).toEqual({ ...before, signal: { preset: "seongun" } });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!)).toMatchObject({ signal: { preset: "seongun" }, marks: { signal: { source: "agent-card" } } });
    act(() => { vi.advanceTimersByTime(1599); }); expect(card(r).line).toBe("적용했어요");
    act(() => { vi.advanceTimersByTime(1); }); expect(card(r)).toMatchObject({ folded: true, line: "성운을 쓰고 있어요", buttons: ["되돌리기"] });
    await press(r, "undo");
    expect(values()).toEqual(before);
    expect(card(r)).toMatchObject({ phase: "offer", folded: false, line: "원래 모양으로 되돌렸어요", buttons: ["적용", "입어 보기"], current: "지금테마 기본" });
    expect(document.activeElement).toBe(r.getByTestId("appearance-suggest-apply"));
    act(() => { vi.advanceTimersByTime(1600); }); expect(card(r).line).toBe("이 기기에만 바뀌어요.");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("입어 보기는 저장 없이 화면만 바꾸고, 그만두면 그대로 돌아오며, 입은 채 적용하면 저장하고 접힌다", async () => {
    saveLook({ theme: "graphite", scheme: "light" });
    const before = values(), setItem = vi.spyOn(Storage.prototype, "setItem"), r = renderRow(accent(), HUMAN);
    await press(r, "try-on");
    expect(card(r)).toMatchObject({ phase: "trying", folded: false, line: "입어 보는 중 · 10:00 남음 · 이 기기에만", buttons: ["되돌리기", "적용"], current: "지금테마 기본" });
    expect(getEffectiveAppearance().signal).toEqual({ preset: "seongun" }); expect(values()).toEqual(before); expect(getThemeTryOn()?.name).toBe("성운");
    await press(r, "stop");
    expect(getEffectiveAppearance()).toBe(getAppearance()); expect(card(r).phase).toBe("offer"); expect(setItem).not.toHaveBeenCalled();
    await press(r, "try-on"); await press(r, "apply");
    expect(getThemeTryOn()).toBeNull(); expect(values()).toEqual({ ...before, signal: { preset: "seongun" } }); expect(card(r)).toMatchObject({ folded: true, buttons: ["되돌리기"] });
  });

  it("다른 곳에서 모양을 바꾸면 접힌 줄도 사실대로 바뀌고, 돌아갈 직전 값이 없으면 「되돌리기」가 없다", async () => {
    saveLook({ theme: "graphite", scheme: "light" });
    const r = renderRow(accent(), HUMAN); await press(r, "apply");
    act(() => updateAppearance({ signal: { preset: "gamram" } }));
    expect(card(r)).toMatchObject({ phase: "offer", folded: false, buttons: ["적용", "입어 보기"], current: "지금감람" });
    act(() => updateAppearance({ signal: { preset: "seongun" } }));
    expect(card(r)).toMatchObject({ phase: "applied", folded: true, line: "성운을 쓰고 있어요", buttons: [] });
    act(() => updateAppearance({ signal: null })); await press(r, "apply"); expect(card(r).buttons).toEqual(["되돌리기"]);
    act(() => updateAppearance({ fontSize: "larger" }));
    expect(card(r), "강조색은 그대로라 접힌 채, 되돌리기만 물러난다").toMatchObject({ folded: true, line: "성운을 쓰고 있어요", buttons: [] });
    act(() => updateAppearance({ signal: null })); await press(r, "apply"); expect(card(r).buttons).toEqual(["되돌리기"]);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: APPEARANCE_STORAGE_KEY })); });
    expect(card(r).buttons, "다른 창이 바꾼 뒤에는 그 선택을 덮어쓰는 되돌리기를 두지 않는다").toEqual([]);
  });

  it("같은 글의 카드는 대화와 스레드에서 한 상태고, 화면 밖에 다녀와도 이어지며, 새로 고치면 쓰는 값만 남는다", async () => {
    saveLook({ theme: "graphite", scheme: "light" });
    const setup = () => ({ list: renderRow(accent(), HUMAN), thread: renderRow(accent(), HUMAN), other: renderRow(accent({ id: "m2" }), HUMAN) });
    const at = (r: RenderResult) => ({ ...r, ...within(r.container) }) as unknown as RenderResult;
    let rows = setup(); await press(at(rows.list), "apply");
    for (const r of [rows.list, rows.thread]) expect(card(at(r))).toMatchObject({ folded: true, line: "적용했어요", buttons: ["되돌리기"] });
    expect(card(at(rows.other)), "같은 값을 제안한 다른 글은 쓰는 값만 말한다").toMatchObject({ folded: true, line: "성운을 쓰고 있어요", buttons: [] });
    cleanup(); rows = setup();
    for (const r of [rows.list, rows.thread]) expect(card(at(r))).toMatchObject({ folded: true, line: "성운을 쓰고 있어요", buttons: ["되돌리기"] });
    await press(at(rows.thread), "undo");
    for (const r of [rows.list, rows.thread, rows.other]) expect(card(at(r))).toMatchObject({ phase: "offer", folded: false });
    await press(at(rows.thread), "apply"); cleanup(); resetThemeTryOnForTest(); reloadAppearanceForTest(); rows = setup();
    for (const r of [rows.list, rows.thread, rows.other]) expect(card(at(r))).toMatchObject({ folded: true, line: "성운을 쓰고 있어요", buttons: [] });
  });

  it("머리 알약의 「적용」도 같은 카드를 접고, 그 사이 잠긴 값은 카드와 알약 모두 저장 0건이다", async () => {
    saveLook({ theme: "graphite", scheme: "light" });
    const r = renderRow(accent(), HUMAN); await press(r, "try-on");
    await act(async () => { expect(await revalidateAndApplyTryOn(getThemeTryOn()!.source, true)).toEqual({ ok: true, savedId: null }); });
    expect(card(r)).toMatchObject({ folded: true, line: "적용했어요", buttons: ["되돌리기"] }); r.unmount();
    const w = renderRow(msg(env("appearance.wallpaper", { wallpaper: "slate" })), HUMAN); await press(w, "try-on");
    const source = getThemeTryOn()!.source, before = JSON.stringify(getAppearance());
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-transparency"), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
    await act(async () => { expect(await revalidateAndApplyTryOn(source, true)).toMatchObject({ ok: false }); });
    expect(JSON.stringify(getAppearance())).toBe(before);
    if (w.queryByTestId("appearance-suggest-apply")) await press(w, "apply");
    expect(JSON.stringify(getAppearance())).toBe(before);
    expect(w.getByTestId("appearance-suggest").getAttribute("data-phase")).toBe("trying");
  });

  // 다른 창의 저장. 그 소식(`storage`)은 이 창에 늦게 온다.
  const saveElsewhere = (look: object) => { const raw = JSON.stringify({ v: 2, ...look }); localStorage.setItem(APPEARANCE_STORAGE_KEY, raw); return raw; };
  const heard = () => act(() => { window.dispatchEvent(new StorageEvent("storage", { key: APPEARANCE_STORAGE_KEY })); });

  it("카드를 그린 뒤 다른 창이 모양을 바꿨으면 그 모양 위에 적용하고, 되돌리면 저장소가 누르기 직전과 글자까지 같다", async () => {
    saveLook({ theme: "graphite", scheme: "light" });
    const r = renderRow(accent(), HUMAN);
    const raw = saveElsewhere({ theme: "noeul", scheme: "dark", signal: { preset: "gamram" }, fontSize: "larger", marks: { theme: { at: 5, source: "self" } } });
    await press(r, "apply");
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!)).toMatchObject({ theme: "noeul", scheme: "dark", signal: { preset: "seongun" }, fontSize: "larger" });
    expect(card(r)).toMatchObject({ phase: "applied", buttons: ["되돌리기"], current: "이전감람" });
    await press(r, "undo");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(raw);
    expect(getAppearance()).toMatchObject({ theme: "noeul", signal: { preset: "gamram" }, fontSize: "larger" });
    expect(card(r)).toMatchObject({ phase: "offer", line: "원래 모양으로 되돌렸어요", current: "지금감람" });
    // 적용한 뒤 다른 창이 또 바꿨는데 소식이 아직 없다: 되돌리기는 그 선택을 지우지 않는다.
    await press(r, "apply");
    const later = saveElsewhere({ theme: "dawnsky", scheme: "light", signal: { preset: "hyeseong" } });
    await press(r, "undo");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(later);
    expect(card(r)).toMatchObject({ phase: "offer", line: "이 기기에만 바뀌어요.", buttons: ["적용", "입어 보기"], current: "지금혜성" });
  });

  it("그 사이 다른 창에서 내 사진이 배경으로 놓였으면 카드와 알약 모두 저장 0건이고, 까닭은 한 번만 말한다", async () => {
    const photo = { theme: "graphite", scheme: "light", wallpaper: { kind: "image", rev: 3 } }, blocked = "지금 내 사진을 배경으로 쓰고 있어요. 바꾸려면 설정에서 바꿔 주세요.";
    for (const from of ["card", "pill"] as const) {
      cleanup(); resetThemeTryOnForTest(); saveLook({ theme: "graphite", scheme: "light" });
      const r = renderRow(msg(env("appearance.wallpaper", { wallpaper: "slate" })), HUMAN);
      if (from === "pill") await press(r, "try-on");
      const raw = saveElsewhere(photo), setItem = vi.spyOn(Storage.prototype, "setItem");
      if (from === "card") await press(r, "apply");
      else {
        await act(async () => { expect(await revalidateAndApplyTryOn(getThemeTryOn()!.source, true)).toEqual({ ok: false, messageKey: "timeline.appearanceCard.photoProtected" }); });
        expect(getThemeTryOn(), "잠긴 까닭을 말할 알약이 먼저 사라지지 않는다").not.toBeNull();
      }
      expect(setItem, from).not.toHaveBeenCalled(); setItem.mockRestore();
      expect(localStorage.getItem(APPEARANCE_STORAGE_KEY), from).toBe(raw);
      expect(getAppliedUndo(), from).toBeNull();
      expect(r.getByTestId("appearance-suggest").textContent!.split(blocked), from).toHaveLength(2);
      if (from === "card") expect(card(r).buttons).toEqual([]);
    }
  });

  it("워크스페이스 기본을 따르던 기기는 적용하고 되돌린 뒤에도 계속 기본을 따른다", async () => {
    act(() => setWorkspaceDefaultAppearance("w", { theme: "graphite", accent: "gamram" }));
    const r = renderRow(accent(), HUMAN); expect(card(r).current).toBe("지금감람");
    await press(r, "apply"); expect(isFollowingWorkspaceDefault()).toBe(false); expect(card(r)).toMatchObject({ buttons: ["되돌리기"], current: "이전감람" });
    await press(r, "undo");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull(); expect(isFollowingWorkspaceDefault()).toBe(true);
    act(() => setWorkspaceDefaultAppearance("w", { theme: "noeul", accent: "hyeseong" }));
    expect(getAppearance()).toMatchObject({ theme: "noeul", signal: { preset: "hyeseong" } }); expect(card(r).current).toBe("지금혜성");
  });

  it("읽던 자리보다 위의 카드는 움직임 없이 바뀌고, 그 표식은 그때만 붙었다 떨어진다", async () => {
    saveLook({ theme: "graphite", scheme: "light" }); foldInPlace.mockReturnValue(true);
    const r = renderRow(accent(), HUMAN), fold = r.getByTestId("appearance-suggest").closest(".suggest-fold")!;
    expect(foldInPlace, "그려지는 것은 접힘이 아니다").not.toHaveBeenCalled(); expect(fold.hasAttribute("data-instant")).toBe(false);
    for (const id of ["apply", "undo"] as const) {
      foldInPlace.mockClear(); fireEvent.click(r.getByTestId(`appearance-suggest-${id}`), { detail: 1 }); await waitFor(() => expect(foldInPlace).toHaveBeenCalledWith(fold));
      expect(fold.hasAttribute("data-instant"), id).toBe(true);
      await waitFor(() => expect(fold.hasAttribute("data-instant"), id).toBe(false));
    }
    foldInPlace.mockReturnValue(false); await press(r, "apply");
    expect(fold.hasAttribute("data-folded")).toBe(true); expect(fold.hasAttribute("data-instant"), "보이는 카드는 움직이며 접힌다").toBe(false);
  });

  it("머리의 안내를 닫아도 카드의 「되돌리기」는 남는다", async () => {
    saveLook({ theme: "graphite", scheme: "light" });
    const r = renderRow(accent(), HUMAN); await press(r, "try-on");
    await act(async () => { await revalidateAndApplyTryOn(getThemeTryOn()!.source, true); });
    expect(getAppliedUndo()?.showBar).toBe(true); act(() => closeAppliedBar());
    expect(getAppliedUndo()?.showBar).toBe(false); expect(card(r).buttons).toEqual(["되돌리기"]);
    await press(r, "undo"); expect(getAppearance().signal).toBeNull();
  });

  it("다른 창이 모양을 바꿔 「되돌리기」가 사라지면 거기 있던 초점은 그 글의 줄로 간다", async () => {
    saveLook({ theme: "graphite", scheme: "light" });
    const r = renderRow(accent(), HUMAN), row = r.getByTestId("timeline-message");
    r.getByTestId("appearance-suggest-apply").focus(); await press(r, "apply"); expect(document.activeElement).toBe(r.getByTestId("appearance-suggest-undo"));
    heard();
    expect(card(r)).toMatchObject({ folded: true, buttons: [] });
    expect(document.activeElement).not.toBe(document.body); expect(row.contains(document.activeElement)).toBe(true);
    // 초점이 다른 곳에 있었으면 옮기지 않는다.
    act(() => updateAppearance({ signal: null })); await press(r, "apply");
    const elsewhere = document.body.appendChild(document.createElement("button")); elsewhere.focus(); heard();
    expect(card(r).buttons).toEqual([]); expect(document.activeElement).toBe(elsewhere); elsewhere.remove();
  });

  it("두 번 누름의 둘째와 누르고 있는 Enter는 그 자리에 새로 선 단추를 누르지 않는다", async () => {
    saveLook({ theme: "graphite", scheme: "light" });
    const r = renderRow(accent(), HUMAN); await press(r, "try-on"); await press(r, "apply", { detail: 2 });
    expect(card(r).phase).toBe("trying"); expect(getAppearance().signal).toBeNull();
    expect(fireEvent.keyDown(r.getByTestId("appearance-suggest-apply"), { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(r.getByTestId("appearance-suggest-apply"), { key: "Enter" })).toBe(true);
  });

  it("카탈로그 테마를 쓰는 기기에서도 강조색만 바뀌고 테마는 그대로다", async () => {
    saveLook({ theme: "catalog:nord", scheme: "dark" });
    const r = renderRow(msg(env("appearance.accent", { accent: "hyeseong" })), HUMAN);
    await waitFor(() => expect(card(r).buttons).toEqual(["적용", "입어 보기"])); await waitFor(() => expect(r.getByTestId("appearance-suggest-apply").hasAttribute("disabled")).toBe(false));
    await press(r, "apply"); await waitFor(() => expect(card(r).folded).toBe(true));
    expect(getAppearance()).toMatchObject({ theme: "catalog:nord", scheme: "dark", signal: { preset: "hyeseong" } });
    await press(r, "undo"); expect(getAppearance()).toMatchObject({ theme: "catalog:nord", scheme: "dark", signal: null });
  });
});
