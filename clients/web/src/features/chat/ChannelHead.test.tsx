// @vitest-environment jsdom
// 대화 머리의 얼굴과 글 (#8126 ④ A, ADR-0189 증보 10): 무엇이 서고, 무엇이 읽히고, 모를 때 아무것도 주장하지 않는가. 자리와 크기는
// `ChannelHead.browser.test.ts`가 실제 엔진에서 잰다.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { publishStarredChannels } from "@/features/sidebar/starredChannels";

const api = vi.hoisted(() => ({ fetchAgentLiveness: vi.fn() }));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@momo/core/lib/api")>()), ...api }));

import { ChannelHeadFlags, ChannelHeadMark, DmHeadNote, DmNameButton, GroupHeadNote } from "./ChannelHead";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const SEOYEON = "00000000-0000-7000-8000-000000000102";
const DOYUN = "00000000-0000-7000-8000-000000000103";
const HERMES = "00000000-0000-7000-8000-000000000301";
const MARU = "00000000-0000-7000-8000-000000000302";
const CH = "00000000-0000-7000-8000-000000000201";
const NOW = 1_800_000_000_000;

const member = (id: string, displayName: string, over: Partial<RosterMember> = {}): RosterMember =>
  ({ id, workspaceId: WS, kind: "human", status: "active", displayName, handle: id.slice(-4), channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over }) as RosterMember;
const seoyeon = (over: Partial<RosterMember> = {}) => member(SEOYEON, "이서연", over);
const hermes = member(HERMES, "헤르메스", { kind: "agent" });
const channel = (over: Partial<Channel>): Channel => ({ id: CH, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, SEOYEON], ...over }) as Channel;

let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});
beforeEach(() => {
  api.fetchAgentLiveness.mockImplementation(async (_ws: string, id: string) => ({ agentMemberId: id, state: "responsive", lastSignalAtMs: Date.now() - 120_000 }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.useRealTimers();
  act(() => publishStarredChannels([]));
});

const session = { session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" } }, workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined } as unknown as SessionContextValue;

async function render(...nodes: ReactElement[]): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root?.render(createElement(LocaleProvider, { locale: ko, children: createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, ...nodes)) }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return host;
}

const head = (peer: RosterMember | null, over: Partial<Channel> = {}, mayAct = true) => {
  const directory = makeDirectory([member(ME, "한지후", { online: true }), ...(peer ? [peer] : []), member(DOYUN, "박도윤", { online: true })]);
  const dm = channel({ memberIds: [ME, peer?.id ?? SEOYEON], ...over });
  const parts = [createElement(ChannelHeadMark, { key: "mark", channel: dm, directory, selfId: ME, mayAct, onOpenProfile: () => undefined })];
  if (peer) parts.push(createElement(DmHeadNote, { key: "note", member: peer, mayAct }) as never);
  return parts;
};
const q = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
/** 눈에 보이는 한 마디 · 숨은 글 · 점의 모양과 색. */
const read = (el: HTMLElement) => ({
  note: q(el, "channel-head-note")?.textContent ?? null,
  spoken: (q(el, "human-presence") ?? q(el, "agent-liveness"))?.textContent ?? null,
  dot: q(el, "head-peer-dot") && [q(el, "head-peer-dot")!.dataset.tone, q(el, "head-peer-dot")!.dataset.shape],
});

describe("1:1 머리의 일곱 상태: 글은 말이 필요할 때만 서고, 낭독에는 늘 있다", () => {
  it.each([
    ["온라인", { online: true }, { note: null, spoken: "온라인", dot: ["ok", "fill"] }],
    ["자리 비움", { online: true, presenceStatus: "away" }, { note: "자리 비움", spoken: "자리 비움", dot: ["warn", "moon"] }],
    ["방해 금지", { online: true, presenceStatus: "dnd" }, { note: "방해 금지", spoken: "방해 금지", dot: ["danger", "bar"] }],
    ["오프라인", { online: false }, { note: "오프라인", spoken: "오프라인", dot: ["muted", "fill"] }],
    ["상태 글(온라인)", { online: true, statusEmoji: "🍜", statusText: "점심 먹고 와요" }, { note: "🍜 점심 먹고 와요", spoken: "온라인", dot: ["ok", "fill"] }],
    ["상태 글이 자리 비움보다 먼저다", { online: true, presenceStatus: "away", statusText: "회의 중" }, { note: "회의 중", spoken: "자리 비움", dot: ["warn", "moon"] }],
    ["모름(접속 여부가 안 왔다)", {}, { note: null, spoken: null, dot: null }],
  ] as const)("%s", async (_name, over, want) => {
    const el = await render(...head(seoyeon(over as Partial<RosterMember>)));
    expect(read(el)).toEqual(want);
    // 얼굴은 늘 28이고, 점이 없으면 도려낸 자리도 없다.
    const face = el.querySelector<HTMLElement>('[data-head-icon="face"]');
    expect(face?.dataset.statusFace).toBe("28");
    expect(face?.hasAttribute("data-status-cut")).toBe(want.dot !== null);
    expect(q(el, "dm-avatar-face")?.classList.contains("size-head-face")).toBe(true);
  });

  it("보이는 상태 낱말은 낭독에서 빠져 두 번 읽히지 않고, 내가 쓴 상태 글은 그대로 읽힌다", async () => {
    let el = await render(...head(seoyeon({ online: false })));
    expect(q(el, "channel-head-note")?.getAttribute("aria-hidden")).toBe("true");
    act(() => root?.unmount());
    el.remove();
    el = await render(...head(seoyeon({ online: true, statusEmoji: "🍜", statusText: "점심 먹고 와요" })));
    const note = q(el, "channel-head-note");
    expect(note?.hasAttribute("aria-hidden")).toBe(false);
    expect(note?.querySelector("[aria-hidden]")?.textContent).toBe("🍜 ");
  });

  it("이모지만 고른 상태에는 낱말이 뒤에 붙고, 그 낱말은 두 번 읽히지 않는다. 온라인이면 이모지뿐이다", async () => {
    for (const [over, want, word] of [
      [{ online: true, presenceStatus: "dnd" }, "🎧 방해 금지", "방해 금지"],
      [{ online: false }, "🎧 오프라인", "오프라인"],
      [{ online: true }, "🎧", null],
    ] as const) {
      const el = await render(...head(seoyeon({ ...over, statusEmoji: "🎧" })));
      expect(read(el)).toMatchObject({ note: want, spoken: word ?? "온라인" });
      expect(q(el, "channel-head-note")?.querySelector("[aria-hidden]")?.textContent ?? null).toBe(word);
      act(() => root?.unmount());
      el.remove();
    }
  });

  it("방해 금지가 끝나는 순간 글과 점이 함께 온라인으로 돌아간다", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(createElement(LocaleProvider, { locale: ko, children: createElement(QueryClientProvider, { client: new QueryClient() }, createElement(SessionProvider, { value: session }, ...head(seoyeon({ online: true, presenceStatus: "dnd", dndUntilMs: NOW + 5_000 })))) })));
    expect(read(host).note).toBe("방해 금지");
    act(() => { vi.advanceTimersByTime(5_001); });
    expect(read(host)).toEqual({ note: null, spoken: "온라인", dot: ["ok", "fill"] });
  });
});

describe("에이전트: 네모난 얼굴 + 점, 살아 있으면 글이 없다", () => {
  it("응답하는 에이전트는 점만 서고, 마지막 응답과 뜻은 낭독과 이름표가 말한다", async () => {
    const el = await render(...head(hermes));
    expect(read(el)).toMatchObject({ note: null, dot: ["ok", "fill"] });
    expect(q(el, "agent-liveness")?.textContent).toMatch(/^응답함 2분 전\. /);
    expect(q(el, "dm-avatar-face")?.classList.contains("rounded-agent-face")).toBe(true);
  });

  it("꺼졌거나 손이 필요하면 짧은 낱말이 선다. 경고색 점은 다시 깨울 수 있는 사람에게만이다", async () => {
    api.fetchAgentLiveness.mockImplementation(async (_ws: string, id: string) => ({ agentMemberId: id, state: "unresponsive", lastSignalAtMs: Date.now() - 3_600_000 }));
    let el = await render(...head(hermes));
    expect(read(el)).toMatchObject({ note: "응답 없음", dot: ["warn", "fill"] });
    act(() => root?.unmount());
    el.remove();
    el = await render(...head(hermes, {}, false));
    expect(read(el)).toMatchObject({ note: "응답 없음", dot: ["muted", "ring"] });
  });

  it("생존 판정이 오기 전에는 점도 글도 없다", async () => {
    api.fetchAgentLiveness.mockImplementation(() => new Promise(() => undefined));
    expect(read(await render(...head(hermes)))).toEqual({ note: null, spoken: null, dot: null });
  });
});

describe("맨 앞의 그림: 방마다 하나", () => {
  const mark = (over: Partial<Channel>, members: RosterMember[] = [member(ME, "한지후", { online: true }), seoyeon({ online: true }), member(DOYUN, "박도윤"), hermes]) =>
    createElement(ChannelHeadMark, { channel: channel(over), directory: makeDirectory(members), selfId: ME, mayAct: true, onOpenProfile: (id: string) => void profiles.push(id) });
  const profiles: string[] = [];

  it("채널은 #, 비공개 채널은 자물쇠다", async () => {
    let el = await render(mark({ kind: "public", memberIds: undefined }));
    expect(el.querySelector('[data-head-icon=""] svg')?.getAttribute("class")).toContain("lucide-hash");
    act(() => root?.unmount());
    el.remove();
    el = await render(mark({ kind: "private", memberIds: undefined }));
    expect(el.querySelector('[data-head-icon=""] svg')?.getAttribute("class")).toContain("lucide-lock");
  });

  const pair = (el: HTMLElement) => [...el.querySelectorAll('[data-head-icon="faces"] > [data-testid="dm-avatar-face"]')].map((face) => [face.textContent, face.getAttribute("data-face-size")]);

  it("여럿은 나를 뺀 앞의 **사람** 둘이 이름 차례 그대로 겹치고, 점은 없다. 에이전트는 얼굴이 아니라 이름표다", async () => {
    const el = await render(mark({ memberIds: [SEOYEON, ME, HERMES, DOYUN] }));
    expect(pair(el)).toEqual([["이", "24"], ["박", "24"]]);
    expect(q(el, "head-peer-dot")).toBeNull();
    expect(q(el, "dm-face-profile")).toBeNull();
  });

  it("사람 하나와 에이전트 여럿이면 그 사람의 얼굴 28과 점이고, 누르면 그 사람의 프로필이다(#8126)", async () => {
    const el = await render(mark({ memberIds: [HERMES, ME, SEOYEON, MARU] }, [member(ME, "한지후"), seoyeon({ online: true }), hermes, member(MARU, "마루", { kind: "agent" })]));
    expect(q(el, "dm-avatar-face")?.textContent).toBe("이");
    expect(q(el, "head-peer-dot")?.dataset.tone).toBe("ok");
    expect(pair(el)).toEqual([]);
    const face = q(el, "dm-face-profile");
    expect(face?.getAttribute("aria-label")).toBe("이서연 프로필 열기");
    act(() => face?.click());
    expect(profiles).toEqual([SEOYEON]);
  });

  it("사람이 나뿐이면 지금처럼 에이전트들의 얼굴이고, 나간 사람은 지어내지 않은 얼굴이다", async () => {
    let el = await render(mark({ memberIds: [HERMES, ME, MARU] }, [member(ME, "한지후"), hermes, member(MARU, "마루", { kind: "agent" })]));
    expect(pair(el)).toEqual([["헤", "24"], ["마", "24"]]);
    act(() => root?.unmount());
    el.remove();
    el = await render(mark({ memberIds: [HERMES, ME, DOYUN] }, [member(ME, "한지후"), hermes]));
    expect(q(el, "dm-avatar-default")).not.toBeNull();
    expect(q(el, "dm-face-profile")).toBeNull();
  });

  it("나 혼자인 대화는 내 얼굴이고, 점은 이 창의 연결이다", async () => {
    const el = await render(mark({ memberIds: [ME] }, [member(ME, "한지후", { online: false })]));
    expect(q(el, "dm-avatar-face")?.textContent).toBe("한");
    expect(q(el, "head-peer-dot")?.dataset.tone).toBe("ok");
  });

  it("명부가 아직 안 왔거나 나간 상대면 이름을 지어내지 않은 얼굴이 같은 자리에 서고 점이 없다", async () => {
    const el = await render(mark({}, []));
    expect(q(el, "dm-avatar-default")).not.toBeNull();
    expect(q(el, "head-peer-dot")).toBeNull();
    expect(el.querySelector<HTMLElement>('[data-head-icon="face"]')?.dataset.statusFace).toBe("28");
  });
});

describe("이름 바로 옆과 이름 단추", () => {
  it("고정 → 알림 끔 차례로 서고, 사이드바가 그리는 고정을 그 자리에서 따라간다", async () => {
    const el = await render(createElement(ChannelHeadFlags, { channel: channel({ kind: "public", muted: true }) }));
    const flags = () => [...el.querySelectorAll(".channel-head-flag")].map((flag) => [flag.getAttribute("title"), flag.textContent]);
    expect(flags()).toEqual([["알림 꺼짐", "알림 꺼짐"]]);
    act(() => publishStarredChannels([CH.toUpperCase()]));
    expect(flags()).toEqual([["고정됨", "고정됨"], ["알림 꺼짐", "알림 꺼짐"]]);
    act(() => publishStarredChannels([]));
    expect(flags()).toHaveLength(1);
  });

  it("이름 단추를 누르면 프로필이 열리고, 올리면 전체 이름과 상태가 한 줄로 뜬다", async () => {
    const opened: string[] = [];
    const peer = seoyeon({ online: true, statusEmoji: "🍜", statusText: "점심 먹고 와요" });
    const el = await render(createElement(DmNameButton, { peer, label: "이서연 @seoyeon", mayAct: true, onOpen: (anchor: HTMLElement) => void opened.push(anchor.tagName), children: "이서연" }));
    const button = q(el, "dm-profile-trigger");
    expect(button?.getAttribute("title")).toBe("이서연 @seoyeon · 온라인 · 🍜 점심 먹고 와요");
    expect(button?.getAttribute("aria-label")).toBe("이서연 @seoyeon 프로필 열기");
    act(() => button?.click());
    expect(opened).toEqual(["BUTTON"]);
  });

  it("여럿은 「N명」이 한 마디다", async () => {
    expect(q(await render(createElement(GroupHeadNote, { count: 3 })), "channel-head-note")?.textContent).toBe("3명");
  });
});
