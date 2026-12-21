// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { ResolvedMessageRef } from "@momo/core/features/timeline/originRef";
import * as api from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { MessageRow } from "./MessageRow";
import { isActiveOriginRefParticipant, useVisibleOriginRefs } from "./OriginRefLine";
vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));
const WS = "00000000-0000-7000-8000-000000000001", CH = "00000000-0000-7000-8000-000000000002", CH_PUB = "00000000-0000-7000-8000-000000000003", CH_PRIV = "00000000-0000-7000-8000-000000000004";
const CH_DM = "00000000-0000-7000-8000-000000000005", CH_ARCH = "00000000-0000-7000-8000-000000000006", ME = "00000000-0000-7000-8000-000000000101", PEER = "00000000-0000-7000-8000-000000000102";
const AGENT = "00000000-0000-7000-8000-000000000103", GONE = "00000000-0000-7000-8000-000000000109", STUB_ID = "00000000-0000-7000-8000-000000000201", STUB = { id: STUB_ID, role: "origin" as const, kind: "message" as const, ordinal: 0 };
const rm = (id: string, displayName: string, handle: string, extra: Partial<api.RosterMember> = {}): api.RosterMember => ({ id, workspaceId: WS, kind: "human", status: "active", displayName, handle, role: "member", channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...extra });
const dir = makeDirectory([rm(ME, "박서연", "seoyeon"), rm(PEER, "한지후", "jihu"), rm(AGENT, "루미", "lumi", { kind: "agent", ownerHumanId: ME })]);
const ch = (id: string, name: string, extra: Partial<api.Channel> = {}): api.Channel => ({ id, workspaceId: WS, kind: "public", name, muted: false, ...extra });
const channels = [ch(CH_PUB, "배포"), ch(CH_PRIV, "비공개방", { kind: "private" }), ch(CH_DM, "", { kind: "dm", memberIds: [ME, PEER] }), ch(CH_ARCH, "보관방", { archivedAtMs: 99 })];
const msg = (over: Partial<api.Message> = {}): api.Message => ({ id: "0199eeee-0000-7000-8000-000000000701", channelId: CH, seq: 10, hlcTs: 10, hlcCount: 0, authorMemberId: AGENT, type: "text", body: "완료했어요", state: "sent", createdAtMs: 10_000, ...over });
let root: Root | null = null, host: HTMLElement | null = null, ko: AppLocale, en: AppLocale;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return this.parentElement; } });
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }));
  ko = await koreanLocaleForTest();
  en = await createAppLocale({ readPreference: () => "en-US", writePreference: () => {}, readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }) }, { applyLang: () => {} });
});
afterEach(() => { if (root) act(() => root?.unmount()); root = null; host?.remove(); host = null; localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); });
const mount = (el: ReactElement, locale: AppLocale = ko, memberId = ME): HTMLElement => {
  const sess: SessionContextValue = { session: { accessToken: "a", refreshToken: "r", member: { id: memberId, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" }, realtimeWebSocketUrl: "wss://t" }, workspaceId: WS, realtime: null, connStatus: "connected", logout: () => {}, replaceSessionMember: () => {} };
  if (!host) { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); }
  act(() => root?.render(createElement(LocaleContext.Provider, { value: locale }, createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, createElement(SessionProvider, { value: sess }, createElement(OpenMemberProfileContext.Provider, { value: () => {} }, el)))))));
  return host;
};
const row = (over: Partial<api.Message>, opts: { startsGroup?: boolean; list?: api.Channel[]; locale?: AppLocale; guest?: boolean } = {}) =>
  mount(createElement(MessageRow, { message: msg(over), startsGroup: opts.startsGroup ?? true, directory: dir, channels: opts.list ?? channels, signalHandlers: opts.guest ? { viewerRole: "guest" } : undefined }), opts.locale);
const originLine = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-testid="origin-ref-line"]');

describe("OriginRefLine (#7841)", () => {
  it("첫 글의 글쓴이(관리자) 아래 본문 위에만 한 줄을 두고, origin 없음·본문 모방·mention 전용은 0건이다", () => {
    const resolved: ResolvedMessageRef = { id: STUB_ID, role: "origin", kind: "message", state: "ready", onBehalfOfMemberId: PEER, channelId: CH_PUB, messageId: "m1", seq: 1 };
    const el = row({ refs: [STUB], resolvedRefs: [resolved] }), line = originLine(el)!;
    expect(line.textContent).toBe("한지후 님 요청·#배포");
    expect(line.textContent).not.toContain("↗");
    expect(line.querySelectorAll("button, a")).toHaveLength(0);
    expect(el.textContent).toContain("박서연 님이 관리");
    expect(line.textContent).not.toContain("관리");
    expect(Boolean(el.querySelector('[data-testid="row-time"]')!.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(line.compareDocumentPosition(el.querySelector("p")!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(originLine(row({ refs: [STUB], resolvedRefs: [resolved] }, { startsGroup: false }))).toBeNull();
    expect(originLine(row({ body: "한지후 님 요청 · ↗ #배포" }))).toBeNull();
    expect(originLine(row({ refs: [{ id: STUB_ID, role: "mention", kind: "message", ordinal: 1 }] }))).toBeNull();
  });
  it("D7 여섯 경우와 숨김 비공개 대화 경계, 키보드 초점·툴팁, 일곱 언어를 대조한다", () => {
    const base = (r: Partial<ResolvedMessageRef>): ResolvedMessageRef[] => [{ id: STUB_ID, role: "origin", kind: "message", state: "ready", onBehalfOfMemberId: PEER, channelId: CH_PUB, ...r }];
    const cases: Array<[Partial<ResolvedMessageRef>, string, { guest?: boolean }?]> = [
      [{ rootId: "r1" }, "한지후 님 요청·#배포 › 스레드"], [{ channelId: CH_DM }, "한지후 님 요청·한지후 님과의 대화"], [{ onBehalfOfMemberId: ME }, "내 요청·#배포"], [{ state: "deleted" }, "한지후 님 요청·지워진 글"],
      [{ onBehalfOfMemberId: GONE }, "나간 멤버 요청·#배포"], [{ onBehalfOfMemberId: undefined }, "요청으로 보낸 글·#배포"], [{ onBehalfOfMemberId: PEER }, "요청으로 보낸 글·#배포", { guest: true }], [{ channelId: CH_ARCH }, "한지후 님 요청·#보관방"],
    ];
    for (const [r, want, o] of cases) expect(originLine(row({ refs: [STUB], resolvedRefs: base(r) }, o))?.textContent).toBe(want);
    expect(originLine(row({ refs: [STUB], resolvedRefs: base({ channelId: CH_ARCH }) }, { list: [ch(CH_PUB, "배포")] }))?.getAttribute("data-state")).toBe("hidden");
    const hiddenEl = row({ refs: [STUB], resolvedRefs: base({ state: "hidden", channelId: CH_PRIV, excerpt: "비공개내용" }) }), hiddenLine = originLine(hiddenEl)!, note = hiddenEl.querySelector<HTMLElement>('[data-testid="origin-ref-hidden"]')!;
    expect(hiddenLine.getAttribute("data-state")).toBe("hidden");
    expect(hiddenLine.textContent).toBe("한지후 님 요청·볼 수 없는 대화");
    expect(hiddenLine.textContent).not.toMatch(/↗|비공개방|비공개내용/);
    expect(note.getAttribute("aria-label")).not.toMatch(/↗|비공개방|비공개내용/);
    expect(hiddenLine.querySelectorAll("button, a, svg")).toHaveLength(0);
    vi.spyOn(note, "matches").mockImplementation((s) => s === ":focus-visible");
    const avatar = hiddenEl.querySelector<HTMLElement>('[data-testid="row-avatar-profile"]')!;
    act(() => { avatar.focus(); avatar.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(note);
    expect(hiddenEl.querySelector('[data-testid="tooltip"]')?.textContent).toBe("이 대화의 멤버만 볼 수 있어요");
    expect(originLine(row({ refs: [STUB], resolvedRefs: base({ onBehalfOfMemberId: undefined }) }, { locale: en, list: [ch(CH_PUB, "deploy")] }))?.textContent).not.toMatch(/[가-힣]/);
    const keys = ["timeline.sentPlaces.hidden", "timeline.originRef.requestedBy", "timeline.originRef.requestedSelf", "timeline.originRef.requestedGone", "timeline.originRef.requestedAnonymous", "timeline.originRef.channelThread", "timeline.originRef.dm", "timeline.originRef.deleted", "timeline.originRef.hiddenHint"];
    for (const loc of ["ko-KR", "en-US", "es-419", "fr-FR", "ja-JP", "zh-Hans", "zh-Hant"]) {
      const cat = JSON.parse(readFileSync(resolve(__dirname, "../../../../../packages/momo-core/src/i18n/catalogs", loc, "timeline.json"), "utf8")) as Record<string, string>;
      for (const k of keys) expect(cat[k]?.trim().length, `${loc}:${k}`).toBeGreaterThan(0);
    }
  });
  it("누를 수 없는 출처 줄에는 ↗를 그리지 않고 요청자와 출처를 일반 글자로 남긴다 (#7990)", () => {
    const base = (r: Partial<ResolvedMessageRef>): ResolvedMessageRef[] => [{ id: STUB_ID, role: "origin", kind: "message", state: "ready", onBehalfOfMemberId: PEER, channelId: CH_PUB, messageId: "m1", seq: 1, ...r }];
    const variants: Array<[Partial<ResolvedMessageRef>, string, string, { locale?: AppLocale; list?: api.Channel[] }?]> = [
      [{}, "한지후 님 요청", "#배포"],
      [{ rootId: "r1" }, "한지후 님 요청", "#배포 › 스레드"],
      [{ channelId: CH_DM }, "한지후 님 요청", "한지후 님과의 대화"],
      [{ onBehalfOfMemberId: ME }, "내 요청", "#배포"],
      [{ onBehalfOfMemberId: undefined }, "Sent on request", "#deploy", { locale: en, list: [ch(CH_PUB, "deploy")] }],
    ];
    for (const [over, who, where, opts] of variants) {
      const line = originLine(row({ refs: [STUB], resolvedRefs: base(over) }, opts))!;
      expect(line.getAttribute("data-state")).toBe("ready");
      expect(line.querySelectorAll("button, a")).toHaveLength(0);
      expect(line.textContent).not.toContain("↗");
      expect(line.textContent).toContain(who);
      expect(line.querySelector('[data-testid="origin-ref-target"]')?.textContent).toBe(where);
    }
  });
  it("풀린 글 0회·중복 1회 호출, 지연/실패 자리 고정, 계정 전환·권한 회수 뒤 옛 응답 폐기와 영속 0건", async () => {
    const resolves: Array<(v: api.ResolveMessageRefsResponse) => void> = [], spy = vi.spyOn(api, "resolveVisibleOriginRefs").mockImplementation(() => new Promise((r) => { resolves.push(r); }));
    const resolvedMsg = msg({ id: "0199eeee-0000-7000-8000-000000000711", refs: [STUB], resolvedRefs: [{ id: STUB_ID, role: "origin", kind: "message", state: "ready", onBehalfOfMemberId: PEER, channelId: CH_PUB }] });
    const liveMsg = msg({ id: "0199eeee-0000-7000-8000-000000000712", refs: [STUB] });
    const Harness = ({ list, viewer, active = true }: { list: api.Message[]; viewer: string; active?: boolean }) => {
      const { resolved, failed } = useVisibleOriginRefs({ workspaceId: WS, messages: list, viewerMemberId: viewer, channels, active });
      return createElement(MessageRow, { message: list[0], startsGroup: true, directory: dir, channels, resolvedOriginRefs: resolved, originRefFailed: failed.has(list[0].id.toLowerCase()) });
    };
    mount(createElement(Harness, { list: [resolvedMsg], viewer: ME }));
    expect(spy).toHaveBeenCalledTimes(0);
    expect(originLine(mount(createElement(Harness, { list: [liveMsg, { ...liveMsg, id: liveMsg.id.toUpperCase() }], viewer: ME })))?.getAttribute("data-state")).toBe("pending");
    expect(spy).toHaveBeenCalledTimes(1); expect(spy.mock.calls[0][1]).toHaveLength(1);
    const stalePayload = { refs: { [liveMsg.id]: [{ id: STUB_ID, role: "origin" as const, kind: "message" as const, state: "ready" as const, onBehalfOfMemberId: ME, channelId: CH_PUB }] } };
    mount(createElement(Harness, { list: [liveMsg], viewer: PEER }));
    await act(async () => { resolves[0](stalePayload); await Promise.resolve(); });
    expect(originLine(host!)?.getAttribute("data-state")).toBe("pending");
    mount(createElement(Harness, { list: [liveMsg], viewer: PEER, active: false }));
    await act(async () => { resolves[1](stalePayload); await Promise.resolve(); });
    expect(originLine(host!)?.getAttribute("data-state")).toBe("pending");
    spy.mockRejectedValueOnce(new Error("net"));
    mount(createElement(Harness, { list: [msg({ id: "0199eeee-0000-7000-8000-000000000713", refs: [STUB] })], viewer: PEER, active: true }));
    await act(async () => { await Promise.resolve(); });
    expect(originLine(host!)?.getAttribute("data-state")).toBe("error");
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });
  it("isActiveOriginRefParticipant는 참여 중인 DM·채널은 열고 참여 종료·정지·에이전트·다른 공간은 닫는다", () => {
    const dmChan = ch(CH_DM, "", { kind: "dm", memberIds: [ME, PEER] });
    const pubChan = ch(CH_PUB, "배포");
    const me = rm(ME, "박서연", "seoyeon", { channelIds: [CH_PUB] });
    const sessionMember = { id: ME, workspaceId: WS, kind: "human" as const };
    // 참여 중인 DM은 roster.channelIds 갱신 전에도 memberIds + activeDms로 허용된다
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: dmChan, activeChannels: [pubChan], activeDms: [dmChan], viewerMember: me, sessionMember })).toBe(true);
    // 일반 채널은 activeChannels + roster.channelIds 모두 있어야 허용된다
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: pubChan, activeChannels: [pubChan], activeDms: [dmChan], viewerMember: me, sessionMember })).toBe(true);
    // 참여가 끝난 DM(목록 이탈 · memberIds 이탈 · channel null)은 닫힌다
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: dmChan, activeChannels: [pubChan], activeDms: [], viewerMember: me, sessionMember })).toBe(false);
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: { ...dmChan, memberIds: [PEER] }, activeChannels: [pubChan], activeDms: [dmChan], viewerMember: me, sessionMember })).toBe(false);
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: null, activeChannels: [pubChan], activeDms: [dmChan], viewerMember: me, sessionMember })).toBe(false);
    // 정지 · 에이전트 · 명부 로딩 중 · 보관 · 다른 워크스페이스는 닫힌다
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: dmChan, activeChannels: [pubChan], activeDms: [dmChan], viewerMember: { ...me, status: "suspended" }, sessionMember })).toBe(false);
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: dmChan, activeChannels: [pubChan], activeDms: [dmChan], viewerMember: { ...me, kind: "agent" }, sessionMember: { ...sessionMember, kind: "agent" } })).toBe(false);
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: dmChan, activeChannels: [pubChan], activeDms: [dmChan], viewerMember: me, sessionMember, directoryPending: true })).toBe(false);
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: { ...dmChan, archivedAtMs: 1 }, activeChannels: [pubChan], activeDms: [dmChan], viewerMember: me, sessionMember })).toBe(false);
    expect(isActiveOriginRefParticipant({ workspaceId: WS, channel: { ...dmChan, workspaceId: "00000000-0000-7000-8000-000000000099" }, activeChannels: [pubChan], activeDms: [dmChan], viewerMember: me, sessionMember })).toBe(false);
  });
});
