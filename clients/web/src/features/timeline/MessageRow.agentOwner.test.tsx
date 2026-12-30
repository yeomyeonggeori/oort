// @vitest-environment jsdom
// 글 위의 「○○ 님이 관리」는 사람이 데려온 비서에만 선다(#8126). 팀이 함께 쓰는 에이전트에는 주인이 뜻이 없다. 줄 꼴과 말풍선이 같다.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import type { BubbleView } from "./bubbleRows";
import { MessageRow } from "./MessageRow";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const AGENT = "00000000-0000-7000-8000-000000000301";
const koLocale = await koreanLocale();
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener: () => undefined, removeEventListener: () => undefined }));
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const member = (id: string, displayName: string, over: Partial<RosterMember> = {}): RosterMember => ({
  id, workspaceId: WS, kind: "human", status: "active", displayName, handle: displayName, channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...over,
});
const session: SessionContextValue = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "윤서", handle: "yunseo" }, realtimeWebSocketUrl: "wss://example.test/ws" },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};
const bubble: BubbleView = { side: "other", shape: "first", joins: [], showTime: true, showName: true, avatarSize: 36, flush: false };

function words(over: Partial<RosterMember>, asBubble: boolean): string {
  const message: Message = { id: "0199eeee-0000-7000-8000-000000000501", channelId: CH, seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: AGENT, type: "text", body: "정리했어요", state: "sent", createdAtMs: 1000 };
  const directory = makeDirectory([member(ME, "윤서"), member(AGENT, "비서", { kind: "agent", ownerHumanId: ME, owner: { id: ME, displayName: "윤서" }, ...over })]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(LocaleProvider, { locale: koLocale, children: createElement(SessionProvider, { value: session },
    createElement(OpenMemberProfileContext.Provider, { value: () => undefined }, createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(MessageRow, { message, startsGroup: true, directory, ...(asBubble ? { bubble } : {}) })))) })));
  return host.textContent ?? "";
}

it.each([["줄 꼴", false], ["말풍선", true]])("%s: 데려온 비서는 주인을 말하고, 팀이 함께 쓰는 에이전트는 말하지 않는다", (_name, asBubble) => {
  const cases: [string, Partial<RosterMember>, boolean][] = [
    ["코메토", { displayName: "코메토", defaultIdentity: true, brain: "instance_default", executionPlace: "shared_runner" }, false],
    ["우리 서버가 돌리는 팀 에이전트", { brain: "team_key", executionPlace: "shared_runner", classification: "team", classificationStatus: "classified" }, false],
    ["같은 서버의 Hermes", { brain: "team_key", executionPlace: "same_server", classification: "team", classificationStatus: "classified" }, false],
    ["데려온 비서", { brain: "external", executionPlace: "external_connection" }, true],
    ["내 구독", { brain: "subscription", executionPlace: "local_machine", callableBy: "owner_only" }, true],
    ["도는 자리를 모르는 옛 서버", {}, true],
  ];
  for (const [name, over, owned] of cases) {
    const said = words(over, asBubble);
    expect(said, name).toContain("정리했어요");
    // 에이전트라는 낱말은 귀에 그대로 남는다. 빠지는 것은 주인뿐이다.
    expect(said, name).toContain("에이전트");
    expect(said.includes("윤서 님이 관리"), name).toBe(owned);
    act(() => root?.unmount());
    host?.remove();
  }
});
