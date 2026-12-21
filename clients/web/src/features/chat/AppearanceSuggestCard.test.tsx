// @vitest-environment jsdom
// #7904 마11-3a: 꾸미기 값 변경 8명령의 읽기 전용 제안 카드(ADR-0186 C10-2·C10-3·C10-7, ADR-0229 R64·R65).
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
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
import { APPEARANCE_STORAGE_KEY, reloadAppearanceForTest } from "@/design/theme";
import { CommandSuggestSlot } from "@/features/timeline/commandSuggestSlot";
import { MessageRow, type MessageRowActions } from "@/features/timeline/MessageRow";
import { CommandSuggestion } from "./SettingsOpenCard";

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
beforeEach(() => { localStorage.clear(); reloadAppearanceForTest(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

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
describe("꾸미기 제안 카드 읽기 전용 (#7904)", () => {
  it("요청자는 현재·제안 값·사용 중·기기별 안내·clamp·차단·따라 바뀔 값을 보고 적용 단추 0개며 타인은 한 줄만 본다", () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ v: 2, theme: "noeul", scheme: "light", wallpaper: { kind: "image", rev: 1 } })); reloadAppearanceForTest();
    const r1 = renderRow(msg(env("appearance.theme", { theme: "graphite" })), HUMAN), card = r1.getByTestId("appearance-suggest");
    expect(card.getAttribute("data-viewer")).toBe("requester"); expect(card.textContent).toContain("노을띠"); expect(card.textContent).toContain("흑연");
    expect(card.textContent).toContain("지금 값과 제안 값만 보여 줘요. 설정에서 직접 바꿀 수 있어요."); expect(card.textContent).not.toContain("이 기기에만 바뀌어요"); expect(card.textContent).not.toContain("스푸핑"); expect(card.querySelectorAll("button")).toHaveLength(0); r1.unmount();
    const c1 = hex("9ecbff"), c2 = hex("112233"), c3 = hex("445566");
    for (const [cmd, args, testId, expected] of [
      ["appearance.scheme", { scheme: "light" }, "appearance-suggest-already", "이미 쓰고 있어요"],
      ["appearance.buttonShape", { radius: 0, clamp: "min" }, "appearance-suggest-clamp", "모서리는 0보다 작을 수 없어요."],
      ["appearance.wallpaper", { wallpaper: "slate" }, "appearance-suggest-blocked", "지금 내 사진을 배경으로 쓰고 있어요. 바꾸려면 설정에서 바꿔 주세요."],
      ["appearance.theme", { theme: "catalog:nord" }, "appearance-suggest-side-effect", "색 모드도 다크로 바뀌어요."],
      ["appearance.accent", { accent: "seongun" }, "appearance-suggest-proposed", "성운"],
      ["appearance.buttonColor", { button: "primary", color: c1 }, "appearance-suggest-proposed", c1],
      ["appearance.bubble", { bubbleMine: `linear:${c2}:${c3}:right`, bubbleCorner: "round" }, "appearance-suggest-proposed", `${c2} → ${c3}`],
    ] as const) {
      const r = renderRow(msg(env(cmd, args)), HUMAN);
      expect(r.getAllByTestId(testId).map((n) => n.textContent).join(" ")).toContain(expected);
      expect(r.getByTestId("appearance-suggest").querySelectorAll("button")).toHaveLength(0); r.unmount();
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
    const keys = [...Object.values(APPEARANCE_CHANGE_TITLE_KEYS), ...Object.values(APPEARANCE_SUGGEST_COPY), "timeline.appearanceCard.sideEffectScheme", "timeline.appearanceCard.photoProtected", "timeline.appearanceCard.radiusPx"];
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

  it("적용 단추가 없는 동안 일곱 언어 모두 적용을 암시하는 문구가 없고 기존 설정 열기는 그대로 동작한다 (#7991)", async () => {
    const applyImplyingByLocale = {
      "ko-KR": ["이 기기에만 바뀌", "기기마다 따로 적용"],
      "en-US": ["Applies only to this device", "Each device is set separately"],
      "ja-JP": ["この端末のみ変更", "端末ごとに適用"],
      "zh-Hans": ["仅更改此设备", "每台设备需单独应用"],
      "zh-Hant": ["僅變更此裝置", "每台裝置需個別套用"],
      "es-419": ["Solo cambia en este dispositivo", "Se aplica por separado"],
      "fr-FR": ["S’applique uniquement", "Chaque appareil est réglé séparément"],
    } as const;
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ v: 2, theme: "noeul", scheme: "light" })); reloadAppearanceForTest();
    for (const [loc, forbidden] of Object.entries(applyImplyingByLocale) as [keyof typeof applyImplyingByLocale, readonly string[]][]) {
      const appLocale = await localeFor(loc);
      const deviceScopeText = appLocale.service.formatMessage(APPEARANCE_SUGGEST_COPY.deviceScope);
      const readOnlyText = appLocale.service.formatMessage(APPEARANCE_SUGGEST_COPY.readOnlyNote);
      const r = renderRow(msg(env("appearance.theme", { theme: "graphite" })), HUMAN, appLocale);
      const card = r.getByTestId("appearance-suggest");
      const note = r.getByTestId("appearance-suggest-device-note");
      expect(card.querySelectorAll("button"), `${loc}:apply-buttons`).toHaveLength(0);
      expect(note.textContent, `${loc}:readOnlyNote`).toBe(readOnlyText);
      expect(card.textContent, `${loc}:no-deviceScope`).not.toContain(deviceScopeText);
      for (const phrase of forbidden) expect(card.textContent, `${loc}:no-apply-copy:${phrase}`).not.toContain(phrase);
      r.unmount();
    }
    const rSettings = renderRow(msg(env("settings.open", { section: "appearance" })), HUMAN, ko);
    expect(rSettings.queryByTestId("appearance-suggest")).toBeNull();
    expect(rSettings.getByTestId("settings-suggest").getAttribute("data-section")).toBe("appearance");
    fireEvent.click(rSettings.getByTestId("settings-suggest-open"));
    expect(rSettings.getByTestId("where").textContent).toBe("/settings?section=appearance");
    rSettings.unmount();
  });
});
