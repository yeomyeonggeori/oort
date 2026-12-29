import { describe, expect, it } from "vitest";
import type { Channel, RosterMember } from "../../lib/api";
import { catalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import { makeDirectory, memberFor } from "../workspace/directory";
import { agentTalkIds, dmRowSource, dmRowWords, foldAgentTalks, foldWantsNextPage } from "./agentTalks";
import { filterMailbox, serverEntry, taskEntry, type MailboxEntry } from "./mailbox";
import type { FeedItem } from "./model";
import { parseInboxItem } from "./serverInbox";
import { mailboxPlace } from "./source";

// 에이전트가 든 대화는 인박스에 한 줄 (#8126). 서버의 줄 모양에서 시작해 화면이 그리는 줄까지 잰다. 이름은 모두 지어낸 것이다.

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog });
const NOW = 1_800_000_000_000;
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const [SELF, YUN, MUN, COMETTO, HERMES] = [101, 102, 103, 301, 302].map(id) as [string, string, string, string, string];
const [TALK, WITH_YUN, TWO_AGENTS, WITH_TWO_PEOPLE, PEOPLE, ROOM] = [401, 402, 403, 404, 405, 201].map(id) as [string, string, string, string, string, string];

const member = (memberId: string, displayName: string, kind: "human" | "agent" = "human") =>
  ({ id: memberId, workspaceId: "w", kind, status: "active", displayName, handle: displayName, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }) as RosterMember;
const directory = makeDirectory([member(SELF, "정하윤"), member(YUN, "윤서"), member(MUN, "문태경"), member(COMETTO, "코메토", "agent"), member(HERMES, "헤르메스", "agent")]);
const dm = (channelId: string, memberIds: string[]): Channel => ({ id: channelId, workspaceId: "w", kind: "dm", muted: false, memberIds }) as Channel;
const channels: Channel[] = [
  dm(TALK, [SELF, COMETTO]),
  dm(WITH_YUN, [SELF, YUN, COMETTO]),
  dm(TWO_AGENTS, [SELF, COMETTO, HERMES]),
  dm(WITH_TWO_PEOPLE, [SELF, YUN, MUN, COMETTO]),
  dm(PEOPLE, [SELF, YUN]),
  { id: ROOM, workspaceId: "w", kind: "public", name: "포장", muted: false } as Channel,
];
const channelOf = (channelId: string) => channels.find((channel) => channel.id === channelId)!;
const talks = agentTalkIds(channels, directory);

let made = 0;
function row(channelId: string, author: string, seq: number, text: string, over: { kind?: string; reasons?: string[]; rootId?: string; readAt?: string; lastReadSeq?: number } = {}): MailboxEntry {
  const channel = channelOf(channelId);
  const kind = over.kind ?? "reply_to_me";
  const item = parseInboxItem({
    id: id(9000 + (made += 1)), kind, reasons: over.reasons ?? [kind, ...(channel.kind === "dm" ? ["dm"] : [])],
    channel: { id: channelId, name: channel.name ?? null, kind: channel.kind }, message: { id: id(7000 + made), seq, authorMemberId: author, preview: text, deleted: false },
    actorMemberId: author, createdAt: new Date(NOW - (1000 - seq) * 1000).toISOString(),
    ...(kind === "reply_to_me" ? { quotedMessage: { id: id(1), authorMemberId: SELF, preview: "부탁", deleted: false } } : {}),
    ...(over.rootId === undefined ? {} : { rootId: over.rootId }), ...(over.readAt === undefined ? {} : { readAt: over.readAt }),
  })!;
  return serverEntry(item, {
    formatMessage: ko, channelLabel: channel.kind === "dm" ? (memberFor(directory, channel.memberIds!.find((m) => m !== SELF)!)?.displayName ?? "") : `#${channel.name}`,
    place: mailboxPlace({ formatMessage: ko, channel, directory, selfMemberId: SELF }),
    actor: { name: memberFor(directory, author)!.displayName, isAgent: memberFor(directory, author)!.kind === "agent" }, nowMs: NOW,
    ...(over.lastReadSeq === undefined ? {} : { lastReadSeq: over.lastReadSeq }),
  });
}
const fold = (entries: readonly MailboxEntry[]) => foldAgentTalks(entries, talks, ko);
/** 코메토와 열 번 주고받은 뒤, 새것부터. */
const tenAnswers = (lastReadSeq?: number) => Array.from({ length: 10 }, (_, i) => row(TALK, COMETTO, 20 - i * 2, `답 ${10 - i}`, { lastReadSeq }));

describe("에이전트가 든 대화는 한 줄 (#8126)", () => {
  it("코메토와 열 번 주고받아도 한 줄이고, 마지막 답과 안 읽은 수를 말한다", () => {
    const [only, ...rest] = fold(tenAnswers());
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ key: `dm:${TALK}`, kind: "dm", talk: true, preview: "답 10", seq: 20, unread: true, unreadCount: 10, typeLabel: "DM · 코메토" });
    // 인용한 내 글은 그 답 하나의 맥락이라 대화의 줄에는 남지 않는다.
    expect(only).not.toHaveProperty("quotedPreview");
  });

  it("사람이 함께 있든 에이전트가 여럿이든 대화마다 한 줄이고, 함께 있는 사람의 글도 그 줄이다", () => {
    const folded = fold([
      row(WITH_YUN, COMETTO, 9, "크기는 두 줄이면 넉넉해요.", { kind: "dm" }),
      row(TWO_AGENTS, HERMES, 8, "화요일이 가장 빨라요."),
      row(WITH_YUN, YUN, 7, "글씨는요?", { kind: "dm" }),
      row(WITH_TWO_PEOPLE, COMETTO, 6, "스물두 개를 권해요.", { kind: "dm" }),
      row(TWO_AGENTS, COMETTO, 5, "상자 값을 볼게요."),
      row(WITH_TWO_PEOPLE, MUN, 4, "스무 개면 될까요?", { kind: "dm" }),
    ]);
    expect(folded.map((entry) => [entry.key, entry.unreadCount])).toEqual([[`dm:${WITH_YUN}`, 2], [`dm:${TWO_AGENTS}`, 2], [`dm:${WITH_TWO_PEOPLE}`, 2]]);
  });

  it("사람끼리의 DM · 채널의 답 · 스레드의 답 · 승인은 저마다의 줄로 남는다", () => {
    const approval = taskEntry(ko, { key: "approval:a1", kind: "approval", approvalId: "a1", pending: true, channelId: TALK, channelLabel: "코메토", actor: "코메토", actorIsAgent: true, predicate: "작업 세션 종료 승인을 요청했어요", outcome: null, outcomeTone: "muted", tone: "warn", timeLabel: "", sortAtMs: NOW, reason: "" } as FeedItem, NOW)!;
    const kept = [
      approval,
      row(PEOPLE, YUN, 12, "리본은 제가 챙길게요.", { kind: "dm" }),
      row(TALK, COMETTO, 11, "카드는 맨 위에", { kind: "thread_reply", rootId: id(5) }),
      row(TALK, COMETTO, 10, "상자부터", { kind: "thread_reply", rootId: id(5) }),
      row(PEOPLE, YUN, 9, "사진 보냈어요.", { kind: "dm" }),
      row(ROOM, COMETTO, 8, "마흔여덟 개를 채웠어요."),
      row(ROOM, COMETTO, 7, "이어서 세고 있어요."),
    ];
    expect(fold([...kept, ...tenAnswers()]).slice(0, kept.length)).toEqual(kept);
    expect(fold([...kept, ...tenAnswers()])).toHaveLength(kept.length + 1);
  });

  it("줄은 그 대화의 가장 새 글의 자리에 서고, 새 답이 와도 같은 열쇠다", () => {
    const before = [row(PEOPLE, YUN, 21, "먼저 온 글", { kind: "dm" }), ...tenAnswers()];
    const after = [row(TALK, COMETTO, 22, "새 답"), ...before];
    expect(fold(before).map((entry) => entry.channelId)).toEqual([PEOPLE, TALK]);
    expect(fold(after).map((entry) => entry.channelId)).toEqual([TALK, PEOPLE]);
    expect(fold(after)[0]!.key).toBe(fold(before)[1]!.key);
  });

  it("읽음 위치가 마지막 답을 지나면 접힌 글이 모두 읽히고, 아직이면 남은 글만 센다", () => {
    expect(fold(tenAnswers(20))[0]).toMatchObject({ unread: false, unreadCount: 0 });
    expect(fold(tenAnswers(14))[0]).toMatchObject({ unread: true, unreadCount: 3 });
    // 읽음 위치를 올릴 자리가 접힌 글 가운데 가장 뒤다.
    expect(fold(tenAnswers())[0]!.seq).toBe(20);
  });

  it("접힌 글의 까닭을 모두 들고 있어서 답글 · 멘션 칸에서도 그 대화의 줄이 선다", () => {
    const folded = fold([row(TALK, COMETTO, 5, "끝났어요", { kind: "dm" }), row(TALK, COMETTO, 4, "@정하윤 확인해 주세요", { kind: "mention" }), row(TALK, COMETTO, 3, "답이에요")]);
    for (const tab of ["dm", "mention", "reply", "unread", "all"] as const) expect(filterMailbox(folded, tab)).toHaveLength(1);
    expect(filterMailbox(folded, "thread")).toEqual([]);
  });
});

describe("대화의 줄이 말하는 것 (#8126)", () => {
  const words = (entry: MailboxEntry) => dmRowWords({ entry, channel: channelOf(entry.channelId), directory, selfMemberId: SELF, formatMessage: ko });

  it("1:1은 이름과 「DM」이고, 이름이 두 번 서지 않는다", () => {
    const [entry] = fold([row(TALK, COMETTO, 3, "답이에요")]);
    expect(words(entry!)).toEqual({ title: "코메토", agents: [], spoken: "코메토", preview: "답이에요" });
    expect(dmRowSource(ko)).toBe("DM");
  });

  it("사람이 든 대화는 그 사람의 이름 뒤에 에이전트가 대표 얼굴과 수로 서고, 누가 쓴 글인지는 미리보기가 말한다", () => {
    const [entry] = fold([row(WITH_YUN, COMETTO, 3, "눈사람 쪽이 여백이 넓어요.", { kind: "dm" })]);
    const said = words(entry!);
    expect(said).toMatchObject({ title: "윤서", spoken: "윤서, 코메토 함께", preview: "코메토: 눈사람 쪽이 여백이 넓어요." });
    expect(said.agents.map((agent) => agent.id)).toEqual([COMETTO]);
  });

  it("사람이 나뿐이면 나와 에이전트 수로 표시한다", () => {
    const [entry] = fold([row(TWO_AGENTS, HERMES, 3, "화요일이 가장 빨라요.")]);
    expect(words(entry!)).toMatchObject({ title: "나", spoken: "나, 코메토, 헤르메스 함께", preview: "헤르메스: 화요일이 가장 빨라요." });
  });
});

describe("접힌 쪽 뒤의 글 (#8126)", () => {
  it("한 쪽이 통째로 한 대화면 이어 읽고, 줄이 찼거나 다섯 쪽을 읽었거나 접힌 것이 없으면 멈춘다", () => {
    expect(foldWantsNextPage({ rows: 1, pages: 1 }, true)).toBe(true);
    expect(foldWantsNextPage({ rows: 0, pages: 4 }, true)).toBe(true);
    expect(foldWantsNextPage({ rows: 10, pages: 1 }, true)).toBe(false);
    expect(foldWantsNextPage({ rows: 1, pages: 5 }, true)).toBe(false);
    expect(foldWantsNextPage({ rows: 1, pages: 1 }, false)).toBe(false);
  });
});
