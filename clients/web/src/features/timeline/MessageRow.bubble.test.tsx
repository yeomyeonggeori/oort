// @vitest-environment jsdom
// 웹 말풍선 ①(시안 D-2): 목록이 넣은 말풍선 자리대로 행이 서는지 본다. 자리가 없으면 줄 꼴 그대로다.

import { AttachmentList } from "./lazyRowCards";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import type { BubbleView } from "./bubbleRows";
import { EditRequestContext } from "./editRequest";
import { MessageRow } from "./MessageRow";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const PEER = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000301";
const koLocale = await koreanLocale();
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => AttachmentList.preload());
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

const person = (id: string, name: string): RosterMember => ({
  id, workspaceId: WS, kind: "human", status: "active", displayName: name, handle: name, role: "member", channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 1, updatedAtMs: 1,
});

const session: SessionContextValue = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "나", handle: "me" }, realtimeWebSocketUrl: "wss://example.test/ws" },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};

const opened: string[] = [];
/** 다음 `mount`의 반응 칩(#6974). 시험마다 비운다. */
let rowChips: { emoji: string; count: number; mine: boolean; memberIds: string[] }[] = [];
afterEach(() => {
  rowChips = [];
});
function mount(author: string, bubble?: BubbleView, extra: Partial<Message> = {}, editing = false, withActions = editing): HTMLElement {
  const message: Message = { id: "0199eeee-0000-7000-8000-000000000501", channelId: CH, seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: author, type: "text", body: "배포 노트 초안", state: "sent", createdAtMs: 1000, ...extra };
  const agent: RosterMember = { ...person(AGENT, "루미"), kind: "agent" };
  const actions = { myMemberId: ME, chips: rowChips, pinned: false, onToggleReaction: async () => undefined, onTogglePin: async () => undefined, onEditMessage: async () => undefined, onDeleteMessage: async () => undefined };
  const plainRow = createElement(MessageRow, { message, startsGroup: true, bubble, directory: makeDirectory([person(ME, "나"), person(PEER, "상대"), agent]), ...(withActions ? { actions } : {}) });
  // 고치는 중: 입력칸의 ↑ 요청 길(`EditRequestContext`)로 이 행의 편집기를 연다.
  const row = editing ? createElement(EditRequestContext.Provider, { value: { request: { messageId: message.id, nonce: 1 }, consume: () => undefined, finished: () => undefined } }, plainRow) : plainRow;
  const client = new QueryClient();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(LocaleProvider, { locale: koLocale, children: createElement(SessionProvider, { value: session },
    createElement(OpenMemberProfileContext.Provider, { value: (id: string) => void opened.push(id) }, createElement(QueryClientProvider, { client }, row))) })));
  return host;
}

const view = (over: Partial<BubbleView>): BubbleView => ({ side: "other", shape: "last", joins: ["tl"], showTime: true, showName: false, avatarSize: 36, flush: false, ...over });
const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`);

describe("웹 말풍선 ① 행 (시안 D-2 · C-1b)", () => {
  it("받은 글: 묶음 마지막 말풍선 옆 사진, 이름 줄 · 줄 꼴 머리 · 거터 없음, 맞닿는 모서리와 시각", () => {
    const el = mount(PEER, view({}));
    const row = q(el, "timeline-message");
    expect(row?.getAttribute("data-bubble-side")).toBe("other");
    expect(row?.getAttribute("data-bubble-shape")).toBe("last");
    expect(row?.classList.contains("row-hover")).toBe(true);
    expect(q(el, "bubble-time")?.classList.contains("text-meta")).toBe(true);
    expect(q(el, "bubble-shape")?.getAttribute("data-bubble-join")).toBe("tl");
    expect(q(el, "bubble-shape")?.textContent).toContain("배포 노트 초안");
    expect(q(el, "bubble-avatar")).not.toBeNull();
    expect(q(el, "row-avatar")).toBeNull();
    expect(q(el, "row-time")).toBeNull();
    expect(q(el, "bubble-name")).toBeNull();
    expect(q(el, "bubble-time")?.hasAttribute("data-shown")).toBe(true);
  });

  it("사진은 코어가 준 자리에만, 시각은 DOM에 남되 같은 분의 끝에서만 보인다", () => {
    const el = mount(PEER, view({ shape: "first", joins: ["bl"], avatarSize: 0, showTime: false }));
    expect(q(el, "bubble-line")?.querySelector(".bubble-avatar")).not.toBeNull();
    expect(q(el, "bubble-avatar")).toBeNull();
    expect(q(el, "bubble-time")?.hasAttribute("data-shown")).toBe(false);
  });

  it("내 글은 오른쪽이고 사진 칸이 없다", () => {
    const el = mount(ME, view({ side: "mine", joins: ["tr", "br"], avatarSize: 0 }));
    expect(q(el, "timeline-message")?.getAttribute("data-bubble-side")).toBe("mine");
    expect(q(el, "bubble-line")?.querySelector(".bubble-avatar")).toBeNull();
    expect(q(el, "bubble-shape")?.getAttribute("data-bubble-join")).toBe("tr br");
  });

  it("본문 없는 글(첨부만 등)은 빈 말풍선을 세우지 않는다 (#6937 검수 M1)", () => {
    const el = mount(PEER, view({}), { body: "" });    expect(q(el, "timeline-message")?.getAttribute("data-bubble-side")).toBe("other");
    expect(q(el, "bubble-shape")).toBeNull();
  });

  it("채널 이름 줄: 에이전트 표지(낭독 낱말)가 이름 줄에 서고, 구분 줄 아래 첫 말풍선은 위 여백 0 표지를 단다 (시안 D-3b)", () => {
    const el = mount(AGENT, view({ shape: "first", showName: true, flush: true }));
    expect(q(el, "bubble-name")?.textContent).toContain("루미");
    expect(q(el, "bubble-name")?.textContent).not.toContain("@");
    expect(q(el, "bubble-name")?.querySelector(".sr-only")?.textContent).toBe(koreanFormatMessage("timeline.message.agentSuffix"));
    expect(q(el, "row-agent-sr")).toBeNull();
    expect(q(el, "timeline-message")?.hasAttribute("data-bubble-flush")).toBe(true);
  });

  it("답글 · 수정됨 꼬리 줄은 글 시작 선 표지(bubble-tail)를 달고, 넓은 카드 행은 content 표지를 단다 (시안 D-3b)", () => {
    expect(q(mount(PEER, view({}), { state: "edited" }), "message-meta")?.classList.contains("bubble-tail")).toBe(true);
    act(() => root?.unmount());
    host?.remove();
    expect(q(mount(PEER, view({ content: "fullCard" })), "timeline-message")?.getAttribute("data-bubble-content")).toBe("fullCard");
  });

  it("고치는 중인 편집 칸은 내 말풍선(색 다시 묶기) 밖에 선다 (#6937 검수 M2)", () => {
    const el = mount(ME, view({ side: "mine", avatarSize: 0 }), {}, true);
    expect(q(el, "message-editor")).not.toBeNull();
    expect(q(el, "message-editor")?.closest(".bubble-shape")).toBeNull();
  });

  it("자리가 없으면 줄 꼴 그대로다", () => {
    const el = mount(PEER);
    expect(q(el, "timeline-message")?.hasAttribute("data-bubble-side")).toBe(false);
    expect(q(el, "bubble-line")).toBeNull();
    expect(q(el, "row-avatar")).not.toBeNull();
    expect(q(el, "row-time")).not.toBeNull();
  });
});

describe("웹 말풍선 ③ 행 (#6966 · 시안 D-3b)", () => {
  it("사진 누름은 줄 꼴과 같은 프로필 열기다(같은 낭독 이름)", () => {
    opened.length = 0;
    const el = mount(PEER, view({}));
    const button = q(el, "bubble-avatar-profile") as HTMLButtonElement;
    expect(button.getAttribute("aria-label")).toBe(koreanFormatMessage("timeline.message.openProfile", { name: "상대 @상대" }));
    act(() => button.click());
    expect(opened).toEqual([PEER]);
  });

  it("올렸을 때의 막대는 말풍선 닻에 서고 내 말풍선의 색 다시 묶기(.bubble-shape) 밖이다", () => {
    const el = mount(ME, view({ side: "mine", avatarSize: 0 }), {}, false, true);
    act(() => q(el, "bubble-shape")?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    const bar = q(el, "message-hover-toolbar");
    expect(bar?.parentElement?.hasAttribute("data-bubble-anchor")).toBe(true);
    expect(bar?.closest(".bubble-shape")).toBeNull();
  });

  it("받은 묶음이 첨부만 있는 글로 끝나면 바탕 없는 덩어리 옆에 사진 36 · 시각이 선다 (#6949 검수 M-2)", () => {
    const attachments = [{ id: "f1", name: "견적.pdf", mime: "application/pdf", sizeBytes: 9000 }] as Message["attachments"];
    const el = mount(PEER, view({}), { body: "", attachments });
    expect(q(el, "bubble-shape")).toBeNull();
    expect(q(el, "bubble-bare")?.closest("[data-testid=\"bubble-line\"]")?.querySelector("[data-testid=\"bubble-avatar\"]")).not.toBeNull();
    expect(q(el, "bubble-time")?.hasAttribute("data-shown")).toBe(true);
  });

  it("키보드: 사진 단추에서 → 를 누르면 행 로빙이 말풍선 닻의 막대 항목으로 간다", () => {
    // jsdom 은 배치가 없어 `offsetParent` 가 늘 null 이다: 로빙 구성원이 보이는 것으로 둔다.
    const visible = vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockReturnValue(document.body);
    const el = mount(PEER, view({}), {}, false, true);
    const avatar = q(el, "bubble-avatar-profile") as HTMLButtonElement;
    act(() => avatar.focus());
    act(() => avatar.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(document.activeElement?.closest("[role=\"toolbar\"]")?.parentElement?.hasAttribute("data-bubble-anchor")).toBe(true);
    visible.mockRestore();
  });
});

describe("웹 반응 알약 행 (#6974 · 시안 R-1 · R-4)", () => {
  it("말풍선이 서는 행: 알약 줄은 말풍선 닻 안(막대 다음)에 하나만 서고, 행이 「알약 있음」 표지를 단다", () => {
    rowChips = [{ emoji: "👍", count: 2, mine: false, memberIds: [PEER, ME] }];
    const el = mount(PEER, view({}), {}, false, true);
    const rx = el.querySelectorAll("[data-testid=\"reaction-chips\"]");
    expect(rx).toHaveLength(1);
    expect(rx[0].parentElement?.hasAttribute("data-bubble-anchor")).toBe(true);
    expect(rx[0].closest(".bubble-shape")).toBeNull();
    expect(rx[0].querySelector("[data-testid=\"reaction-chip\"]")?.classList.contains("reaction-pill")).toBe(true);
    // 반응할 수 있는 행이어도 알약 줄에는 더하기 단추가 없다(시안 R-1 · R-4: 막대 · 길게 누름이 그 길).
    expect(rx[0].querySelector("[data-testid=\"reaction-add\"]")).toBeNull();
    expect(q(el, "timeline-message")?.hasAttribute("data-bubble-rx")).toBe(true);
  });

  it("줄 꼴 행(R-4): 칩은 닻 밖 꼬리 아래, 알약이 아닌 칩이고 표지가 없다", () => {
    rowChips = [{ emoji: "👍", count: 2, mine: false, memberIds: [PEER, ME] }];
    const el = mount(PEER, undefined, {}, false, true);
    const rx = q(el, "reaction-chips");
    expect(rx?.closest("[data-bubble-anchor]")).toBeNull();
    expect(rx?.querySelector("[data-testid=\"reaction-chip\"]")?.classList.contains("reaction-pill")).toBe(false);
    expect(q(el, "timeline-message")?.hasAttribute("data-bubble-rx")).toBe(false);
  });

  it("글 + 첨부(A-4): 글 말풍선의 보낸 쪽 아래가 맞닿고, 사진 36 · 시각 · 알약은 맨 아래 첨부 덩어리에 한 번만 선다", () => {
    rowChips = [{ emoji: "👍", count: 2, mine: false, memberIds: [PEER, ME] }];
    const attachments = [{ id: "f1", name: "견적.pdf", mime: "application/pdf", sizeBytes: 9000 }] as Message["attachments"];
    const el = mount(PEER, view({}), { attachments }, false, true);
    const text = q(el, "bubble-shape") as HTMLElement;
    expect(text.dataset.bubbleJoin?.split(" ").sort()).toEqual(["bl", "tl"]);
    const textLine = text.closest("[data-testid=\"bubble-line\"]") as HTMLElement;
    const bareLine = q(el, "bubble-bare")?.closest("[data-testid=\"bubble-line\"]") as HTMLElement;
    expect(textLine.querySelector("[data-testid=\"bubble-time\"], [data-testid=\"bubble-avatar\"], [data-testid=\"reaction-chips\"]")).toBeNull();
    expect(bareLine.querySelectorAll("[data-testid=\"bubble-time\"]")).toHaveLength(1);
    expect(bareLine.querySelector("[data-testid=\"bubble-avatar\"]")).not.toBeNull();
    const rx = el.querySelectorAll("[data-testid=\"reaction-chips\"]");
    expect(rx).toHaveLength(1);
    expect(rx[0].parentElement?.contains(q(el, "bubble-bare"))).toBe(true);
    expect(q(el, "attachment-card")?.classList.contains("bubble-att-file")).toBe(true);
    expect(q(el, "timeline-message")?.hasAttribute("data-bubble-rx")).toBe(true);
  });

  it("첨부만 있는 글 + 반응: 알약은 바탕 없는 첨부 덩어리에 한 번만 서고, 꼬리 아래 칩 줄은 서지 않으며, 행이 「알약 있음」 표지를 단다", () => {
    rowChips = [{ emoji: "👍", count: 2, mine: false, memberIds: [PEER, ME] }];
    const attachments = [{ id: "f1", name: "견적.pdf", mime: "application/pdf", sizeBytes: 9000 }] as Message["attachments"];
    const el = mount(PEER, view({}), { body: "", attachments }, false, true);
    expect(q(el, "bubble-shape")).toBeNull();
    const bare = q(el, "bubble-bare");
    expect(bare).not.toBeNull();
    const rx = el.querySelectorAll("[data-testid=\"reaction-chips\"]");
    expect(rx).toHaveLength(1);
    expect(rx[0].parentElement?.hasAttribute("data-bubble-anchor")).toBe(true);
    expect(rx[0].parentElement?.contains(bare)).toBe(true);
    expect(rx[0].querySelector("[data-testid=\"reaction-chip\"]")?.classList.contains("reaction-pill")).toBe(true);
    expect(q(el, "timeline-message")?.hasAttribute("data-bubble-rx")).toBe(true);
  });

  it("본문 없는 넓은 카드 행은 첨부 덩어리를 세우지 않고 칩 줄을 지킨다", () => {
    rowChips = [{ emoji: "👍", count: 2, mine: false, memberIds: [PEER, ME] }];
    const attachments = [{ id: "f1", name: "견적.pdf", mime: "application/pdf", sizeBytes: 9000 }] as Message["attachments"];
    const el = mount(PEER, view({ content: "fullCard" }), { body: "", attachments }, false, true);
    expect(el.querySelectorAll("[data-testid=\"reaction-chips\"]")).toHaveLength(1);
    expect(q(el, "attachment-card")?.classList.contains("bubble-att-file")).toBe(false);
  });

  it("바로 위 글에 알약이 달렸으면 표지(위 14)를 단다", () => {
    expect(q(mount(PEER, view({ afterReactions: true })), "timeline-message")?.hasAttribute("data-bubble-after-reactions")).toBe(true);
  });
});
