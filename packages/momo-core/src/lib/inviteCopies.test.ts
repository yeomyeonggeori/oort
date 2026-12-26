import { describe, expect, it } from "vitest";
import { catalog as enCatalog } from "../i18n/generated/en-US";
import { catalog as koCatalog } from "../i18n/generated/ko-KR";
import { dmEntry, mentionEntry } from "../features/inbox/mailbox";
import { mentionItem } from "../features/inbox/model";
import { pinExcerpt } from "../features/timeline/pins";
import { quoteDraftFor, resolveQuote } from "../features/timeline/quote";
import { createMessageCopy } from "../testkit";
import { readInviteShapes } from "../testkit/inviteShapes";
import type { Message } from "./api";

// 화면이 원문에서 사본을 만드는 자리마다 초대 코드가 0인가 (ADR-0243 D12 · I-6). 알림은 `notifications/model.test.ts`가 본다.
// 한 자리의 가리기만 빼도 그 자리의 시험이 빨개진다.

const shapes = await readInviteShapes();
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
const NOW = 1_800_000_000_000;
const JIAN = { name: "지안", isAgent: false };

const message = (body: string): Message => ({
  id: "0199aaaa-0000-7000-8000-000000000001",
  channelId: "00000000-0000-7000-8000-000000000401",
  seq: 8,
  hlcTs: NOW,
  hlcCount: 0,
  authorMemberId: "00000000-0000-7000-8000-000000000102",
  type: "text",
  state: "sent",
  body,
  createdAtMs: NOW - 60_000,
});

type Copy = (body: string, say?: typeof ko) => string | undefined;
const lines = (block: ReturnType<typeof resolveQuote> | undefined) =>
  block?.kind === "ready" ? block.lines.join("\n") : undefined;

const COPIES: Record<string, Copy> = {
  "실시간으로 온 인용": (body, say = ko) =>
    lines(resolveQuote(say, { replyToId: "m" }, () => message(body))),
  "서버가 풀어 준 인용(가리기를 모르는 옛 서버)": (body, say = ko) =>
    lines(resolveQuote(say, { replyToId: "m", replyTo: { id: "m", seq: 8, authorMemberId: "a", type: "text", state: "sent", body } })),
  "답장을 쓸 때 거는 인용": (body, say = ko) => lines(quoteDraftFor(say, message(body))?.block),
  "받은함의 DM": (body, say = ko) =>
    dmEntry({
      formatMessage: say,
      channelId: message(body).channelId,
      channelLabel: "지안",
      place: { kind: "dm", names: ["지안"] },
      readState: undefined,
      messages: [message(body)],
      selfMemberId: "00000000-0000-7000-8000-000000000101",
      actorFor: () => JIAN,
      nowMs: NOW,
    })?.preview,
  "받은함의 멘션": (body, say = ko) =>
    mentionEntry(say, message(body), JIAN, "일반", NOW, { kind: "channel", name: "일반" }).preview,
  "활동의 멘션": (body, say = ko) => mentionItem(say, message(body), JIAN, "일반", NOW).detail,
  "고정한 글 목록": (body, say = ko) => pinExcerpt(say, body, 1_000).text,
};

describe.each(Object.entries(COPIES))("%s", (_, copyOf) => {
  it("어떤 모양의 초대든 사본에 코드가 한 조각도 없다", () => {
    for (const { name, code, text } of shapes.masked) {
      for (const said of [text, `${code} 이 코드로 ${text}`]) {
        const copy = copyOf(said);
        expect(copy, name).toBeTruthy();
        for (let at = 0; at + 6 <= code.length; at += 1) expect(copy, name).not.toContain(code.slice(at, at + 6));
      }
    }
  });

  it("초대가 있던 자리를 말하고, 나머지 글은 그대로다", () => {
    const link = `https://oort.example/join?code=${shapes.codes[1]}`;
    expect(copyOf(`여기로 들어오세요 ${link} 기다릴게요`)).toBe("여기로 들어오세요 [초대 링크] 기다릴게요");
    expect(copyOf(link, en)).toBe("[Invite link]");
    for (const { name, text } of shapes.kept) expect(copyOf(text), name).toBe(text);
  });
});
