// @vitest-environment jsdom

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { mentionEntry, serverEntry, type MailboxEntry } from "@momo/core/features/inbox/mailbox";
import { actorToken, runItem } from "@momo/core/features/inbox/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { LocaleContext } from "@/i18n/localeContext";
import { actorNamesIn } from "./actorNames";
import { FeedRow } from "./FeedRow";
import { MailboxList } from "./MailboxList";

// =============================================================================
// 받은함 에이전트 표시 이름 일치 (#7511 AC4): 공유 `actorToken` 과 웹 `actorNamesIn` 을
// 거친 줄과 낭독(`aria-label`) 모두 핸들이 아니라 표시 이름을 쓰고, 에이전트 표식과 명부 누락
// 대체 문구를 그대로 남긴다. 이름은 모두 가상 인물이다.
// =============================================================================

const BOT = "00000000-0000-7000-8000-000000000301";
const BLANK_BOT = "00000000-0000-7000-8000-000000000302";
const MISSING = "00000000-0000-7000-8000-000000000999";
const NOW = 1_700_000_000_000;

const directory = makeDirectory([
  {
    id: BOT,
    workspaceId: "w",
    kind: "agent",
    status: "active",
    displayName: "김인턴",
    handle: "kim-intern",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  } as RosterMember,
  {
    id: BLANK_BOT,
    workspaceId: "w",
    kind: "agent",
    status: "active",
    displayName: "   ",
    handle: "blank-bot",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  } as RosterMember,
]);

function renderList(
  entries: MailboxEntry[],
  locale?: Awaited<ReturnType<typeof koreanLocaleForTest>>,
): Document {
  const list$ = createElement(MailboxList, {
    entries,
    selectedKey: null,
    onSelect: () => undefined,
    directory,
  });
  const html = renderToStaticMarkup(
    locale === undefined ? list$ : createElement(LocaleContext.Provider, { value: locale }, list$),
  );
  return new DOMParser().parseFromString(html, "text/html");
}

describe("웹 받은함 에이전트 표시 이름 (#7511 AC4)", () => {
  it("서버 · 대체 경로 모두 줄과 aria-label 에 핸들이 아닌 표시 이름을 쓰고 에이전트 표식을 남긴다", async () => {
    const locale = await koreanLocaleForTest();
    const formatMessage = locale.service.formatMessage;
    const botActor = actorNamesIn(formatMessage, directory, BOT);
    expect(actorToken(botActor)).toBe("김인턴");

    const fromServer = serverEntry(
      {
        id: "srv-1",
        kind: "mention",
        reasons: ["mention"],
        channel: { id: "c1", name: "배포", kind: "public" },
        message: { id: "m1", seq: 4, authorMemberId: BOT, preview: "확인 부탁해요", deleted: false },
        actorMemberId: BOT,
        createdAtMs: NOW - 60_000,
        readAtMs: null,
      },
      {
        actor: botActor,
        channelLabel: "#배포",
        place: { kind: "channel", name: "배포" },
        nowMs: NOW,
        formatMessage,
      },
    );
    const fromFallback = mentionEntry(
      formatMessage,
      {
        id: "m2",
        channelId: "c1",
        seq: 5,
        hlcTs: 5,
        hlcCount: 0,
        authorMemberId: BOT,
        type: "text",
        body: "로그 올려뒀어요",
        state: "sent",
        createdAtMs: NOW - 120_000,
      },
      botActor,
      "#배포",
      NOW,
      { kind: "channel", name: "배포" },
    );

    const doc = renderList([fromServer, fromFallback], locale);
    const rows = Array.from(doc.querySelectorAll<HTMLElement>("[data-mailbox-row]"));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.textContent).toContain("김인턴");
      expect(row.textContent).not.toContain("@kim-intern");
      expect(row.getAttribute("aria-label")).toContain("김인턴");
      expect(row.getAttribute("aria-label")).not.toContain("@kim-intern");
      // 에이전트 표식(아바타와 안 읽은 줄 이름의 text-agent 색)은 그대로 남는다.
      const agentMarked = Array.from(row.querySelectorAll(".text-agent")).map(
        (node) => node.textContent,
      );
      expect(agentMarked).toContain("김인턴");
    }
  });

  it("주인은 데려온 에이전트에만 있다. 코메토에는 없다 (#8092)", async () => {
    const { service } = await koreanLocaleForTest();
    const seat = (id: string, over: Partial<RosterMember>) => ({ ...directory.members[0]!, id, ...over }) as RosterMember;
    const mine = makeDirectory([
      seat("owner", { kind: "human", displayName: "한지후", handle: "jihu" }),
      seat(BOT, { displayName: "뮤즈", ownerHumanId: "owner", executionPlace: "external_connection" }),
      seat(BLANK_BOT, { displayName: "코메토", ownerHumanId: "owner", defaultIdentity: true }),
    ]);
    const ownerOf = (id: string) => actorNamesIn(service.formatMessage, mine, id).ownerName;
    expect([ownerOf(BOT), ownerOf(BLANK_BOT), ownerOf("owner")]).toEqual(["한지후", undefined, undefined]);
  });

  it("표시 이름이 비어 있는 에이전트는 핸들로, 명부 누락 멤버는 대체 문구로 물러선다", async () => {
    const locale = await koreanLocaleForTest();
    const formatMessage = locale.service.formatMessage;
    const blankActor = actorNamesIn(formatMessage, directory, BLANK_BOT);
    const missingActor = actorNamesIn(formatMessage, directory, MISSING);
    const entries: MailboxEntry[] = [
      serverEntry(
        {
          id: "srv-blank",
          kind: "mention",
          reasons: ["mention"],
          channel: { id: "c1", name: "배포", kind: "public" },
          message: { id: "m3", seq: 6, authorMemberId: BLANK_BOT, preview: "빈 이름", deleted: false },
          actorMemberId: BLANK_BOT,
          createdAtMs: NOW - 60_000,
          readAtMs: null,
        },
        {
          actor: blankActor,
          channelLabel: "#배포",
          place: { kind: "channel", name: "배포" },
          nowMs: NOW,
          formatMessage,
        },
      ),
      serverEntry(
        {
          id: "srv-missing",
          kind: "mention",
          reasons: ["mention"],
          channel: { id: "c1", name: "배포", kind: "public" },
          message: { id: "m4", seq: 7, authorMemberId: MISSING, preview: "누락", deleted: false },
          actorMemberId: MISSING,
          createdAtMs: NOW - 60_000,
          readAtMs: null,
        },
        {
          actor: missingActor,
          channelLabel: "#배포",
          place: { kind: "channel", name: "배포" },
          nowMs: NOW,
          formatMessage,
        },
      ),
    ];

    const doc = renderList(entries, locale);
    const rows = Array.from(doc.querySelectorAll<HTMLElement>("[data-mailbox-row]"));
    expect(rows[0].textContent).toContain("@blank-bot");
    expect(rows[0].getAttribute("aria-label")).toContain("@blank-bot");
    expect(rows[1].textContent).toContain("나간 멤버");
    expect(rows[1].getAttribute("aria-label")).toContain("나간 멤버");
  });

  it("받은함 밖(/activity 가 공유하는 FeedRow · runItem)도 에이전트 표시 이름과 text-agent 색을 쓴다", async () => {
    const locale = await koreanLocaleForTest();
    const formatMessage = locale.service.formatMessage;
    const botActor = actorNamesIn(formatMessage, directory, BOT);
    const item = runItem(
      formatMessage,
      {
        id: "run-1",
        workspaceId: "w",
        channelId: "c1",
        agentMemberId: BOT,
        status: "succeeded",
        stepCount: 2,
        maxSteps: 5,
        createdAtMs: NOW - 60_000,
        startedAtMs: NOW - 60_000,
        finishedAtMs: NOW - 10_000,
        updatedAtMs: NOW - 10_000,
        input: { title: "로그 정리" },
      },
      botActor,
      "배포",
      NOW,
    );
    expect(item.actor).toBe("김인턴");

    const html = renderToStaticMarkup(
      createElement(
        LocaleContext.Provider,
        { value: locale },
        createElement(
          MemoryRouter,
          null,
          createElement("ul", null, createElement(FeedRow, { item })),
        ),
      ),
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    const row = doc.querySelector<HTMLElement>("[data-feed-row]");
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("김인턴");
    expect(row?.textContent).not.toContain("@kim-intern");
    const agentTokens = Array.from(row?.querySelectorAll(".text-agent") ?? []).map(
      (node) => node.textContent,
    );
    expect(agentTokens).toContain("김인턴");
  });
});
