// @vitest-environment jsdom

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import type { MailboxEntry } from "@momo/core/features/inbox/mailbox";
import { mailboxSource, type InboxRequester } from "@momo/core/features/inbox/source";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { LocaleContext } from "@/i18n/localeContext";
import { MailboxList } from "./MailboxList";

// =============================================================================
// 받은함 줄 꼬리 「· ○○ 님 요청」 (#7210, 시안 2 R6). 진짜 `MailboxList`를 서버 렌더해서, 꼬리가 지금 출처 줄
// (`data-testid="mailbox-row-source"`)의 같은 요소 · 같은 클래스 안에 낱말로만 붙고 낭독 이름도 같은 문장을
// 읽는지 잰다. 줄 높이 · 자리 이동 0px는 `MailboxList.source.browser.test.ts`가 실제 엔진으로 잰다.
// 이름은 모두 가상 인물이다.
// =============================================================================

const BOT = "00000000-0000-7000-8000-000000000301";

const directory = makeDirectory([
  {
    id: BOT,
    workspaceId: "w",
    kind: "agent",
    status: "active",
    displayName: "루미",
    handle: "lumi",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  } as RosterMember,
]);

function entry(requester?: InboxRequester | null): MailboxEntry {
  return {
    key: "inbox:1",
    kind: "mention",
    channelId: "c",
    channelLabel: "배포",
    typeLabel: "",
    source: mailboxSource("mention", { kind: "channel", name: "배포" }, false),
    actor: "@lumi",
    actorMemberId: BOT,
    actorIsAgent: true,
    preview: "@park 금요일 배포 전에 온보딩 화면 시안이 바뀌었어요.",
    atMs: 0,
    timeLabel: "오전 10:12",
    unread: true,
    unreadCount: 0,
    reason: "r",
    ...(requester === undefined ? {} : { requester }),
  };
}

function render(list: MailboxEntry[], locale?: Awaited<ReturnType<typeof koreanLocaleForTest>>): Document {
  const list$ = createElement(MailboxList, {
    entries: list,
    selectedKey: null,
    onSelect: () => undefined,
    directory,
  });
  const html = renderToStaticMarkup(
    locale === undefined ? list$ : createElement(LocaleContext.Provider, { value: locale }, list$)
  );
  return new DOMParser().parseFromString(html, "text/html");
}

const sourceOf = (doc: Document) =>
  doc.querySelector('[data-testid="mailbox-row-source"]') as HTMLElement;
const rowOf = (doc: Document) => doc.querySelector("[data-mailbox-row]") as HTMLElement;

describe("받은함 줄 꼬리 (#7210)", () => {
  it("꼬리는 지금 출처 줄의 같은 요소 · 같은 클래스에 낱말로만 붙고, 낭독 이름도 같은 문장을 읽는다", async () => {
    const locale = await koreanLocaleForTest();
    const before = render([entry()], locale);
    const after = render([entry({ kind: "named", name: "한서연" })], locale);
    expect(sourceOf(before).textContent).toBe("#배포");
    expect(sourceOf(after).textContent).toBe("#배포 · 한서연 님 요청");
    // 자리 · 글자 크기 · 높이는 그대로: 같은 요소, 같은 클래스, 그 안에 다른 요소 없음
    expect(sourceOf(after).className).toBe(sourceOf(before).className);
    expect(sourceOf(after).children).toHaveLength(0);
    expect(rowOf(after).getAttribute("aria-label")).toContain("#배포 · 한서연 님 요청");
    // 미리보기 · 이름 줄에는 아무것도 붙지 않는다
    expect(rowOf(after).textContent?.match(/님 요청/g)).toHaveLength(1);
  });

  it("꼬리가 없거나(null) 결정을 기다리는 줄이면 꼬리가 없다. 그 줄은 「응답 필요」라고 보이고 읽힌다(#8107)", async () => {
    const locale = await koreanLocaleForTest();
    expect(sourceOf(render([entry(null)], locale)).textContent).toBe("#배포");
    const task = { ...entry({ kind: "named", name: "한서연" }), kind: "task" as const, source: mailboxSource("task", { kind: "channel", name: null }, false) };
    const row = render([task], locale);
    expect(sourceOf(row).textContent).toBe("응답 필요");
    expect(rowOf(row).getAttribute("aria-label")).toContain("응답 필요");
  });

  it("영어 화면의 꼬리에는 한글이 0글자", () => {
    const doc = render([
      { ...entry({ kind: "self" }), source: mailboxSource("mention", { kind: "channel", name: "deploy" }, false) },
    ]);
    expect(sourceOf(doc).textContent).toBe("#deploy · Your request");
    expect(sourceOf(doc).textContent).not.toMatch(/[\u3131-\u318e\uac00-\ud7a3]/);
  });
});
