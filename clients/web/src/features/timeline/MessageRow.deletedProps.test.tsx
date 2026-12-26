// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { Channel, Message, RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { LocaleContext } from "@/i18n/localeContext";
import type { AppLocale } from "@/i18n/localeStore";
import { MessageRow } from "./MessageRow";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

// 지운 글의 `props`를 서버가 닫힌 목록만 남기고 비운다 (ADR-0241 D7 ①, #8175. 서버의 목록은 `kept_props.rs`). 지운 줄이 그
// 칸을 읽어 그리는 것이 있으면, 비운 뒤에 다시 읽은 화면과 지운 순간의 화면이 달라진다.
const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000103";
const WORDS = "누군가 적은 말";

const member = (id: string, displayName: string, over: Partial<RosterMember> = {}): RosterMember => ({
  id, workspaceId: WS, kind: "human", status: "active", displayName, handle: displayName, role: "member",
  channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...over,
});
const directory = makeDirectory([member(ME, "박서연"), member(AGENT, "루미", { kind: "agent", ownerHumanId: ME })]);
const channels: Channel[] = [{ id: CH, workspaceId: WS, kind: "public", name: "배포", muted: false }];

const CARDS: [string, Message["type"], Record<string, unknown>, Record<string, unknown>][] = [
  ["완료 리포트", "text", { kind: "completion_report", title: WORDS, summary: WORDS, bullets: [WORDS] }, {}],
  ["승인 카드", "approval_request", { approval_id: WS, action: { id: "channel.create", rows: [{ label: "이름", value: WORDS }] }, summary: WORDS }, {}],
  ["도구 카드", "tool_call", { tool_name: WORDS, arguments: { text: WORDS }, output: WORDS }, {}],
  ["쓰던 답", "text", { "momo.stream": { streaming: true, rev: 3 } }, {}],
  ["부른 말이 붙은 답", "text", { source: "agent_worker.final_text.v0", source_attribution: { member_id: ME, excerpt: WORDS } }, { source: "agent_worker.final_text.v0" }],
  ["허들 기록", "system", { kind: "huddle", state: "ended", participant_ids: [ME] }, { kind: "huddle" }],
  ["부른 글", "text", { mention_member_ids: [AGENT], apps: [WORDS] }, { mention_member_ids: [AGENT] }],
];

let ko: AppLocale;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }));
  ko = await koreanLocaleForTest();
});

function drawn(type: Message["type"], props: Record<string, unknown>, state: Message["state"] = "deleted"): string {
  const message = {
    id: "0199eeee-0000-7000-8000-000000000701", channelId: CH, seq: 10, hlcTs: 10, hlcCount: 0, authorMemberId: AGENT, type, state,
    createdAtMs: 10_000, props, ...(state === "deleted" ? { deletedAtMs: 20_000 } : { body: "본문" }),
  } as Message;
  const session: SessionContextValue = {
    session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" }, realtimeWebSocketUrl: "wss://t" },
    workspaceId: WS, realtime: null, connStatus: "connected", logout: () => {}, replaceSessionMember: () => {},
  };
  const at = document.createElement("div");
  document.body.appendChild(at);
  const mounted = createRoot(at);
  act(() => mounted.render(
    createElement(LocaleContext.Provider, { value: ko },
      createElement(QueryClientProvider, { client: new QueryClient() },
        createElement(MemoryRouter, null,
          createElement(SessionProvider, { value: session },
            createElement(OpenMemberProfileContext.Provider, { value: () => {} },
              createElement(MessageRow, { message, startsGroup: true, directory, channels }))))))
  ));
  const html = at.innerHTML.replace(/_r_[a-z0-9]+_|:r[a-z0-9]+:/g, "ID");
  act(() => mounted.unmount());
  at.remove();
  return html;
}

describe("지운 글은 props가 비어도 그대로 그려진다 (#8175)", () => {
  it.each(CARDS)("%s", (_name, type, before, kept) => {
    const html = drawn(type, before);
    expect(html).toContain("삭제된 메시지");
    expect(html).not.toContain(WORDS);
    expect(drawn(type, kept)).toBe(html);
  });

  it("지우기 전에는 그 칸을 읽는다 (대조)", () => {
    const [, type, before, kept] = CARDS[0];
    expect(drawn(type, before, "sent")).not.toBe(drawn(type, kept, "sent"));
  });
});
