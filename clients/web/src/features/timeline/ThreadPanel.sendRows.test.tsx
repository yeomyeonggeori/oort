// @vitest-environment jsdom

import { clearTyping, recordTyping, resetTyping } from "../chat/typingStore";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Channel, type Message } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import type { MessageRowActions } from "./MessageRow";

// =============================================================================
// 스레드 패널의 대기 · 실패 줄 (#6910, 보내기 시안 3판 W-10). 진짜 패널 · 진짜 입력창 · 진짜 대기 줄(`PendingRow`) · 진짜 세션 보내기 줄을
// 올리고 서버 호출만 손으로 연다. 확정된 답글의 행(`MessageRow`)만 가볍게 바꿔 낀다 - 재는 것은 대기 줄이다.
//   ① 보내면 입력창이 비고 답글이 대화와 같은 대기 줄(같은 부품)로 서며, 확정되면 줄이 빠지고 답글이 목록에 선다.
//   ② 답하려던 글이 없어지면(404) 연필: 입력창에 쓰던 글이 있으면 막히고, 비면 글이 스레드 입력창으로 돌아오고 줄이 빠진다.
//   ③ 패널을 닫았다 다시 열어도 기다리는 답글 · 실패한 답글이 그대로 선다.
// =============================================================================

const scheduledApi = vi.hoisted(() => ({
  listAllScheduledMessages: vi.fn(),
  createScheduledMessage: vi.fn(),
  updateScheduledMessage: vi.fn(),
  sendScheduledMessageNow: vi.fn(),
  deleteScheduledMessage: vi.fn(),
}));
vi.mock("@momo/core/features/scheduled/api", () => scheduledApi);

const api = vi.hoisted(() => ({
  listChannels: vi.fn(),
  fetchRoster: vi.fn(),
  sendThreadReply: vi.fn(),
  fetchThreadReplies: vi.fn(),
  markThreadRead: vi.fn(),
  fetchUnfurlPreview: vi.fn(),
  fetchUnfurlImage: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, ...api };
});
// 바닥 붙이기 손은 진짜 그대로 두고 「이제 바닥」 알림만 센다(#6923). jsdom 에는 배치가 없어 scrollTop 은 재지 않는다. 재는 것은 패널이
// **보낸 순간** 손에게 알리는가다. 진짜 엔진(WebKit · Chromium)에서 위를 읽다 보낸 답글이 서버가 답하기 전에 바닥에 닿는지의 숫자는
// `gates/gate-thread-hold.mjs`의 T9 장면이 잰다(#6930). 그 게이트는 PR CI가 아니라 검증 회차 · 밤 시험에서 돈다.
const holds = vi.hoisted(() => ({ bottom: 0 }));
vi.mock("./scrollHold", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./scrollHold")>();
  return {
    ...actual,
    holdScrollPosition: (...args: Parameters<typeof actual.holdScrollPosition>) => {
      const real = actual.holdScrollPosition(...args);
      return {
        ...real,
        expectBottom: () => {
          holds.bottom += 1;
          real.expectBottom();
        },
      };
    },
  };
});
vi.mock("./MessageRow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MessageRow")>();
  return {
    ...actual,
    MessageRow: ({ message }: { message: Message }) =>
      createElement("div", { "data-testid": "timeline-message", "data-message-id": message.id }, message.body),
  };
});

import { adoptSentAttachments, resetAttachmentDraftsForTest, surfaceKey } from "@/features/attachments/draftStore";
import { clearThreadDraft } from "@/features/chat/draftStore";
import { resetSchedulerDisabledForTest } from "@/features/scheduled/useScheduled";
import { getCurrentSlot } from "@/lib/session";
import { acquireSendLine, type SendLineHandle } from "./sendLine";
import { ThreadPanel } from "./ThreadPanel";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const CH = "00000000-0000-7000-8000-000000000201";
const ROOT_ID = "00000000-0000-7000-8000-000000000301";
const CHANNELS = [{ id: CH, workspaceId: WS, kind: "public", name: "일반", muted: false }] as unknown as Channel[];
const T0 = new Date("2026-12-12T10:00:00+09:00").getTime();
const ROOT = { id: ROOT_ID, channelId: CH, seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: ME, type: "text", body: "배포 순서", state: "sent", createdAtMs: T0 - 60_000 } as Message;

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let mounted: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient;
let shell: SendLineHandle | null = null;
/** 서버가 든 답글. 목록 읽기가 이것을 돌려준다. */
let serverReplies: Message[] = [];
/** 다음 답글 요청의 결과. 함수면 그 결과(약속)를 돌려준다. */
let reply: (body: string, clientMsgId: string) => Promise<Message> = async () => {
  throw new Error("unset");
};

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(T0);
  for (const fn of Object.values(scheduledApi)) fn.mockReset();
  for (const fn of Object.values(api)) fn.mockReset();
  scheduledApi.listAllScheduledMessages.mockResolvedValue([]);
  api.listChannels.mockResolvedValue(CHANNELS);
  api.fetchRoster.mockResolvedValue([]);
  api.markThreadRead.mockResolvedValue({});
  serverReplies = [];
  holds.bottom = 0;
  // 앞 시험이 이 기기에 남긴 「보내지 못한 글」이 다음 시험의 줄로 들어오지 않게(#6923).
  localStorage.clear();
  sessionStorage.clear();
  api.fetchThreadReplies.mockImplementation(async () => ({ messages: [...serverReplies] }));
  api.sendThreadReply.mockImplementation((_ws: string, _ch: string, _root: string, clientMsgId: string, body: string) => reply(body, clientMsgId));
  resetSchedulerDisabledForTest();
  resetAttachmentDraftsForTest();
  clearThreadDraft(WS, ROOT_ID);
  onlineManager.setOnline(true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  // 셸(`useSessionSendLine`)이 쥐는 세션의 줄: 패널이 내려가도 산다.
  shell = acquireSendLine({ workspaceId: WS, memberId: ME, slot: getCurrentSlot() });
});
afterEach(() => {
  if (mounted) act(() => mounted?.unmount());
  resetTyping();
  mounted = null;
  host?.remove();
  host = null;
  shell?.release();
  shell = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

const actions = {
  myMemberId: ME,
  onToggleReaction: async () => undefined,
  onTogglePin: async () => undefined,
  onEditMessage: async () => undefined,
  onDeleteMessage: async () => undefined,
} as unknown as Omit<MessageRowActions, "chips" | "pinned">;

function session(): SessionContextValue {
  return {
    session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" } },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
}

const writer = {
  id: ME.replace(/1$/, "2"), workspaceId: WS, kind: "human" as const, status: "active" as const,
  displayName: "윤서", handle: "yun", capabilities: [], channelIds: [CH], channelCount: 1,
  createdAtMs: T0, updatedAtMs: T0,
};
function tree(open: boolean) {
  return createElement(LocaleProvider, {
    locale: korean,
    children: createElement(
      QueryClientProvider,
      { client },
      createElement(
        MemoryRouter,
        null,
        createElement(
          SessionProvider,
          { value: session() },
          createElement(ThreadPanel, {
            workspaceId: WS,
            channelId: CH,
            root: open ? ROOT : null,
            directory: makeDirectory([writer]),
            channels: CHANNELS,
            actions,
            onClose: () => undefined,
          })
        )
      )
    ),
  });
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
async function render(open = true) {
  if (host === null) {
    host = document.createElement("div");
    document.body.append(host);
    mounted = createRoot(host);
  }
  await act(async () => {
    mounted?.render(tree(open));
  });
  await flush();
}
const all = (id: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`));
const one = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const textarea = () => one("thread-composer-input") as HTMLTextAreaElement;
async function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea(), value);
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function send(text: string) {
  await type(text);
  await act(async () => {
    one("thread-composer-send")?.click();
  });
  await flush();
}
const pendingIn = () => all("timeline-pending").filter((row) => row.closest('[data-testid="thread-panel"]') !== null);
const confirmed = (body: string, clientMsgId: string, seq: number): Message =>
  ({ id: `reply-${clientMsgId}`, channelId: CH, rootId: ROOT_ID, seq, hlcTs: seq, hlcCount: 0, authorMemberId: ME, type: "text", body, state: "sent", createdAtMs: Date.now() }) as Message;

describe("스레드 패널의 대기 · 실패 줄 (#6910 W-10)", () => {
  // 사보타주: `ThreadPanel.tsx`에서 `pendingReplies.map`으로 `PendingRow`를 그리는 블록을 빼면 이 시험이 RED 여야 한다.
  it("보내면 입력창이 비고 답글이 대화와 같은 대기 줄(같은 부품)로 서며, 1.5초에 시계 · 확정되면 줄이 빠지고 답글이 선다", async () => {
    let finish: () => void = () => undefined;
    reply = (body, clientMsgId) =>
      new Promise<Message>((resolve) => {
        finish = () => {
          const message = confirmed(body, clientMsgId, 2);
          serverReplies = [message];
          resolve(message);
        };
      });
    await render();
    await send("네, 2번은 내일 할게요");
    expect(textarea().value).toBe("");
    expect(one("thread-composer-error")).toBeNull();
    const [row] = pendingIn();
    expect(row).toBeDefined();
    expect(row?.hasAttribute("data-send-row")).toBe(true);
    expect(row?.textContent).toContain("네, 2번은 내일 할게요");
    expect(api.sendThreadReply).toHaveBeenCalledTimes(1);
    expect(api.sendThreadReply.mock.calls[0]?.[2]).toBe(ROOT_ID);
    await flush(1_600);
    expect(pendingIn()[0]?.getAttribute("data-send-state")).toBe("clock");
    expect(pendingIn()[0]?.querySelector('[data-testid="pending-slow"]')?.getAttribute("aria-label")).toBe("전송 중");
    await act(async () => finish());
    await flush();
    expect(pendingIn()).toHaveLength(0);
    expect(all("timeline-message").map((node) => node.textContent)).toContain("네, 2번은 내일 할게요");
  });

  // 사보타주: `ThreadPanel.tsx` `onPencil={onPencilReply}`를 빼면(거절된 글도 다시 보내기) 이 시험이 RED 여야 한다.
  it("답하려던 글이 없어지면(404) 연필: 쓰던 글이 있으면 막히고, 비면 누르는 순간 글이 스레드 입력창으로 돌아오고 줄이 빠진다", async () => {
    reply = async () => {
      throw new ApiError(404, "not found");
    };
    await render();
    await send("원글이 지워진 뒤의 답글");
    await flush(100);
    const row = pendingIn()[0];
    expect(row?.getAttribute("data-send-state")).toBe("rejected");
    expect(api.sendThreadReply).toHaveBeenCalledTimes(1);
    expect(one("pending-pencil")?.getAttribute("aria-label")).toBe("입력창으로");
    expect(one("pending-resend")).toBeNull();

    await type("쓰던 글");
    expect(one("pending-pencil")?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => one("pending-pencil")?.click());
    expect(textarea().value).toBe("쓰던 글");
    expect(pendingIn()).toHaveLength(1);

    await type("");
    await flush();
    expect(one("pending-pencil")?.hasAttribute("aria-disabled")).toBe(false);
    await act(async () => one("pending-pencil")?.click());
    await flush();
    expect(textarea().value).toBe("원글이 지워진 뒤의 답글");
    expect(pendingIn()).toHaveLength(0);
  });

  it("패널을 닫았다 다시 열어도 기다리는 답글 · 실패한 답글이 그대로 선다", async () => {
    reply = async (body) => {
      if (body === "거절될 답글") throw new ApiError(404, "not found");
      throw new NetworkError("unreachable", 15_000);
    };
    await render();
    await send("거절될 답글");
    await send("기다리는 답글");
    await flush(2_000);
    const before = pendingIn().map((row) => [row.textContent?.includes("기다리는") ? "wait" : "rejected", row.getAttribute("data-send-state")]);
    expect(before).toEqual([
      ["rejected", "rejected"],
      ["wait", expect.stringMatching(/^(clock|dots|offline)$/)],
    ]);
    await render(false);
    await flush(1_000);
    expect(one("thread-panel")).toBeNull();
    await render(true);
    await flush();
    const after = pendingIn().map((row) => row.getAttribute("data-client-msg-id"));
    expect(after).toHaveLength(2);
    expect(pendingIn()[0]?.getAttribute("data-send-state")).toBe("rejected");
    expect(pendingIn()[1]?.textContent).toContain("기다리는 답글");
  });
});

describe("보낸 순간 맨 아래 · 보낸 첨부 (#6923 — #6910 검수 후속)", () => {
  const FILE = { id: "0199cccc-0000-7000-8000-0000000000f1", name: "로그.txt", mime: "text/plain", sizeBytes: 12 };
  const tray = () => surfaceKey(WS, CH, ROOT_ID, getCurrentSlot());
  const repliesBox = () => one("thread-panel")?.querySelector<HTMLElement>("[data-message-scroll-container]") ?? null;
  /** 이 본문으로 나간 요청의 `[열쇠, 선택 값]`. */
  const requestsFor = (body: string) =>
    api.sendThreadReply.mock.calls
      .filter((call) => call[4] === body)
      .map((call) => [call[3] as string, (call[5] ?? {}) as Record<string, unknown>] as const);

  // 사보타주: `ThreadPanel.tsx`에서 `hasFreshSelfSend(...)`로 `selfSendTickRef`를 올리는 줄을 빼면(확정 때만 내려가면) 이 시험이 RED 여야 한다.
  it("위로 올려 둔 패널에서 보내면 서버가 답하기 전(메아리)에 맨 아래로 간다 - 되살린 행 · 다시 보내기로는 가지 않는다", async () => {
    serverReplies = Array.from({ length: 12 }, (_, index) => ({ ...confirmed(`앞 답글 ${index}`, `old-${index}`, index + 2), authorMemberId: "other" }) as Message);
    let finish: () => void = () => undefined;
    reply = (body, clientMsgId) =>
      new Promise<Message>((resolve) => {
        finish = () => resolve(confirmed(body, clientMsgId, 40));
      });
    await render();
    const box = repliesBox();
    expect(box).not.toBeNull();
    // 위를 읽는 중이다(jsdom 은 scrollTop 을 배치와 무관하게 들고 있다).
    if (box !== null) box.scrollTop = 0;
    expect(holds.bottom).toBe(0);
    await send("위에서 보낸 답글");
    expect(pendingIn()).toHaveLength(1);
    expect(api.sendThreadReply).toHaveBeenCalledTimes(1);
    // 아직 서버가 답하지 않았다: 확정 때의 따라가기(`onReplySent`)가 아니라 메아리가 내린 것이다.
    expect(holds.bottom).toBe(1);
    await flush(2_000);
    expect(holds.bottom).toBe(1);

    // 닫았다 다시 열면 기다리는 행이 되살아나지만 방금 보낸 것이 아니다: 스레드는 맨 위에서 열린다.
    await render(false);
    await render(true);
    await flush(100);
    expect(pendingIn()).toHaveLength(1);
    expect(holds.bottom).toBe(1);
    await act(async () => finish());
    await flush();
  });

  it("실패한 답글을 다시 보내도(같은 열쇠) 새 메아리가 아니라 맨 아래로 끌지 않는다", async () => {
    let attempts = 0;
    reply = async () => {
      attempts += 1;
      throw new ApiError(500, "boom");
    };
    await render();
    await send("실패할 답글");
    await flush(20_000);
    const afterFirst = holds.bottom;
    expect(afterFirst).toBe(1);
    expect(pendingIn()[0]?.getAttribute("data-send-state")).toBe("failed");
    const before = attempts;
    await act(async () => one("pending-resend")?.click());
    await flush();
    expect(attempts).toBeGreaterThan(before);
    expect(holds.bottom).toBe(afterFirst);
  });

  // #6930(#6923 검수 M3): 위 시험은 다시 보내기가 20초 뒤라 3초 신선도 조건만으로도 초록일 수 있다. 이 시험은 곧바로 실패하는 오류(알 수
  // 없는 오류 - 다시 보낼 수 있는 실패)로 1초 안에 실패시키고 다시 보낸다: 다시 보내는 그 순간 행은 「보내는 중 · 3초 안」이라 시간
  // 조건은 통과하고, 맨 아래로 끌지 않게 막는 것은 같은 열쇠 판정(`seen.ids`)뿐이다.
  it("3초 안에 실패한 답글을 곧바로 다시 보내도(같은 열쇠 · 보내는 중 · 3초 안) 맨 아래로 끌지 않는다", async () => {
    let attempts = 0;
    reply = (_body, _clientMsgId) => {
      attempts += 1;
      // 첫 시도는 곧바로 실패(알 수 없는 오류), 다시 보낸 시도는 서버가 답하지 않은 채 머문다(보내는 중).
      if (attempts === 1) return Promise.reject(new Error("boom"));
      return new Promise<Message>(() => undefined);
    };
    await render();
    await send("곧바로 실패할 답글");
    await flush(100);
    expect(pendingIn()[0]?.getAttribute("data-status")).toBe("failed");
    const afterFirst = holds.bottom;
    expect(afterFirst).toBe(1);
    await act(async () => one("pending-resend")?.click());
    await flush();
    expect(attempts).toBe(2);
    // 장면이 섰는가: 다시 보낸 행은 보내는 중이고 보낸 지 3초가 안 됐다(시간 조건으로는 막히지 않는다).
    expect(pendingIn()[0]?.getAttribute("data-status")).toBe("sending");
    expect(Date.now() - T0).toBeLessThan(3_000);
    expect(holds.bottom).toBe(afterFirst);
    await flush(1_000);
    expect(holds.bottom).toBe(afterFirst);
  });

  // 사보타주: `ThreadComposer.tsx` 보낼 때의 `takeSent(trayKey);` 줄을 빼면 이 시험이 RED 여야 한다(다시 연 입력창이 같은 첨부를 또 싣는다).
  it("스레드 패널 길: 첨부를 붙여 보내고 10초 뒤 패널을 닫았다 다시 열어 보내도 같은 첨부가 두 번 나가지 않는다", async () => {
    expect(adoptSentAttachments(tray(), [FILE])).toBe(true);
    let down = true;
    reply = async (body, clientMsgId) => {
      if (down) throw new NetworkError("unreachable", 15_000);
      const message = confirmed(body, clientMsgId, 2 + serverReplies.length);
      serverReplies = [...serverReplies, message];
      return message;
    };
    await render();
    await send("파일을 붙인 답글");
    await flush(10_500);
    expect(pendingIn()).toHaveLength(1);
    await render(false);
    down = false;
    await flush(20_000);
    const first = requestsFor("파일을 붙인 답글");
    expect(first.length).toBeGreaterThan(0);
    expect(first.at(-1)?.[1]).toMatchObject({ attachmentIds: [FILE.id] });
    expect(new Set(first.map(([key]) => key)).size).toBe(1);

    await render(true);
    expect(pendingIn()).toHaveLength(0);
    await send("다시 연 뒤의 답글");
    await flush();
    const after = requestsFor("다시 연 뒤의 답글");
    expect(after).toHaveLength(1);
    expect(Object.keys(after[0]?.[1] ?? {})).not.toContain("attachmentIds");
    expect(api.sendThreadReply.mock.calls.filter((call) => (call[5] as { attachmentIds?: string[] } | undefined)?.attachmentIds?.includes(FILE.id))).toHaveLength(first.length);
  });

  // 사보타주: `rejectedToComposer.ts` `returnRejectedReplyToThreadComposer`의 `row.attachments ?? []`를 `[]`로 바꾸면 이 시험이 RED 여야 한다.
  it("연필로 돌린 거절된 답글은 첨부도 그 스레드의 입력창으로 돌아와, 다시 보내면 같은 첨부가 실린다", async () => {
    expect(adoptSentAttachments(tray(), [FILE])).toBe(true);
    let gone = true;
    reply = async (body, clientMsgId) => {
      if (gone) throw new ApiError(404, "not found");
      return confirmed(body, clientMsgId, 3);
    };
    await render();
    await send("첨부를 단 답글");
    await flush(100);
    expect(pendingIn()[0]?.getAttribute("data-send-state")).toBe("rejected");
    expect(requestsFor("첨부를 단 답글")[0]?.[1]).toMatchObject({ attachmentIds: [FILE.id] });
    await act(async () => one("pending-pencil")?.click());
    await flush();
    expect(pendingIn()).toHaveLength(0);
    expect(textarea().value).toBe("첨부를 단 답글");
    gone = false;
    await act(async () => {
      one("thread-composer-send")?.click();
    });
    await flush();
    const requests = requestsFor("첨부를 단 답글");
    expect(requests).toHaveLength(2);
    expect(requests[1]?.[0]).not.toBe(requests[0]?.[0]);
    expect(requests[1]?.[1]).toMatchObject({ attachmentIds: [FILE.id] });
  });
});

it("스레드도 신호가 먼저 끊겨도 같은 칸에 답글을 받고 본문 낭독을 되풀이하지 않는다", async () => {
  await render();
  act(() => recordTyping({
    type: "ephemeral.typing", v: 1, ts: T0,
    payload: { workspace_id: WS, channel_id: CH, member_id: writer.id, expires_at: T0 + 6000 },
  }));
  const slot = one("typing-row")?.closest("[data-typing-slot]");
  expect(slot).toBeTruthy();
  expect(one("typing-announcement")).toBeNull();
  act(() => clearTyping(CH, writer.id, T0 + 10));
  serverReplies = [{ ...ROOT, rootId: ROOT_ID, id: "reply", authorMemberId: writer.id, seq: 2, createdAtMs: T0 + 10 }];
  await act(async () => { await client.invalidateQueries({ queryKey: ["thread"] }); });
  await flush(20);
  expect(one("typing-row")).toBeNull();
  expect(all("timeline-message").at(-1)?.closest("[data-typing-slot]")).toBe(slot);
});

it("어제 실패한 답글이 오늘 글 밑에 남아도 날짜는 오늘 한 번만 선다", async () => {
  reply = async () => { throw new ApiError(404, "not found"); };
  await render();
  await send("다시 확인할게요");
  expect(pendingIn()).toHaveLength(1);
  const today = T0 + 86400000;
  vi.setSystemTime(today);
  serverReplies = [{ ...ROOT, rootId: ROOT_ID, id: "today", authorMemberId: writer.id, seq: 2, createdAtMs: today }];
  await act(async () => { await client.invalidateQueries({ queryKey: ["thread"] }); });
  await flush(20);
  act(() => recordTyping({ type: "ephemeral.typing", v: 1, ts: today + 10,
    payload: { workspace_id: WS, channel_id: CH, member_id: writer.id, expires_at: today + 6000 } }));
  expect(pendingIn()).toHaveLength(1);
  expect(one("typing-row")).toBeTruthy();
  expect(all("day-divider")).toHaveLength(1);
});
