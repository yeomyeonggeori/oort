import { describe, expect, it } from "vitest";
import type { RosterMember } from "../../lib/api";
import { catalog as en } from "../../i18n/generated/en-US";
import { catalog as es } from "../../i18n/generated/es-419";
import { catalog as fr } from "../../i18n/generated/fr-FR";
import { catalog as ja } from "../../i18n/generated/ja-JP";
import { catalog as ko } from "../../i18n/generated/ko-KR";
import { catalog as zhHans } from "../../i18n/generated/zh-Hans";
import { catalog as zhHant } from "../../i18n/generated/zh-Hant";
import { createMessageCopy } from "../../testkit/i18n";
import { makeDirectory } from "../workspace/directory";
import {
  inboxRequester,
  mailboxSource,
  mailboxSourceLine,
  type InboxRefAnswerFacts,
  type InboxRefStubRole,
} from "./source";

// =============================================================================
// 받은함 출처 줄의 꼬리 「· ○○ 님 요청」 (#7210, ADR-0226 D8 · 증보 E6, 시안 2 R6 · RC7).
// 판정(`inboxRequester`)과 문장(`mailboxSourceLine`의 셋째 인자)을 따로 잰다. 이름은 모두 가상 인물이다.
// =============================================================================

const SELF = "00000000-0000-7000-8000-000000000101";
const SEOYEON = "00000000-0000-7000-8000-000000000103";
const TWIN_A = "00000000-0000-7000-8000-000000000106";
const TWIN_B = "00000000-0000-7000-8000-000000000107";
const GONE = "00000000-0000-7000-8000-0000000009ff";
const DESIGN_CHANNEL = "00000000-0000-7000-8000-000000000202";
const REQUEST_MESSAGE = "00000000-0000-7000-8000-000000000601";
const REQUEST_EXCERPT = "버튼 문구는 시작하기로";

const copyKo = createMessageCopy({ messageLocale: "ko-KR", catalog: ko });
const copyEn = createMessageCopy({ messageLocale: "en-US" });

function member(id: string, name: string, handle = name): RosterMember {
  return {
    id,
    workspaceId: "w",
    kind: "human",
    status: "active",
    displayName: name,
    handle,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  } as RosterMember;
}

const directory = makeDirectory([
  member(SELF, "구민수"),
  member(SEOYEON, "이서연"),
  member(TWIN_A, "김인턴", "intern-kim"),
  member(TWIN_B, "김인턴", "kim-intern"),
]);

const ORIGIN_STUB: InboxRefStubRole = { role: "origin" };
const MENTION_STUB: InboxRefStubRole = { role: "mention" };
const originAnswer = (onBehalfOfMemberId: string | null | undefined): InboxRefAnswerFacts => ({
  role: "origin",
  ...(onBehalfOfMemberId === undefined ? {} : { onBehalfOfMemberId }),
});

const decide = (over: Partial<Parameters<typeof inboxRequester>[0]> = {}) =>
  inboxRequester({
    stubs: [ORIGIN_STUB],
    answers: [originAnswer(SEOYEON)],
    viewerIsGuest: false,
    selfMemberId: SELF,
    directory,
    ...over,
  });

const deploy = mailboxSource("mention", { kind: "channel", name: "배포" }, false);

describe("꼬리의 문장 — 지금 출처 줄 뒤에 낱말만", () => {
  it("시안 R6: 「#배포 · 이서연 님 요청」, 꼬리가 없으면 지금 줄 그대로", () => {
    expect(mailboxSourceLine(deploy, copyKo, decide())).toBe("#배포 · 이서연 님 요청");
    expect(mailboxSourceLine(deploy, copyKo, null)).toBe("#배포");
    expect(mailboxSourceLine(deploy, copyKo)).toBe("#배포");
  });

  it("스레드 · DM 출처에도 같은 자리 뒤에 붙고, 처리할 일 줄에는 붙지 않는다", () => {
    const named = decide();
    const thread = mailboxSource("thread", { kind: "channel", name: "배포" }, true);
    const dm = mailboxSource("dm", { kind: "dm", names: ["새벽봇"] }, false);
    expect(mailboxSourceLine(thread, copyKo, named)).toBe("스레드 · #배포 · 이서연 님 요청");
    expect(mailboxSourceLine(dm, copyKo, named)).toBe("DM · 새벽봇 · 이서연 님 요청");
    const task = mailboxSource("task", { kind: "channel", name: null }, false);
    expect(mailboxSourceLine(task, copyKo, named)).toBe("처리할 일 · 승인 요청");
  });

  it("요청한 사람이 나면 「내 요청」, 명부를 받은 뒤에도 없으면 「나간 멤버 요청」(명부 낱말과 같은 꼴)", () => {
    expect(decide({ answers: [originAnswer(SELF.toUpperCase())] })).toEqual({ kind: "self" });
    expect(mailboxSourceLine(deploy, copyKo, { kind: "self" })).toBe("#배포 · 내 요청");
    expect(decide({ answers: [originAnswer(GONE)] })).toEqual({ kind: "gone" });
    expect(mailboxSourceLine(deploy, copyKo, { kind: "gone" })).toBe("#배포 · 나간 멤버 요청");
    // 앱의 나간 멤버 낱말(`workspace.directory.goneMember`)과 같은 낱말을 쓴다 — 한 앱에서 두 이름으로 부르지 않는다.
    for (const copy of [copyKo, copyEn]) {
      const gone = copy("workspace.directory.goneMember").toLowerCase();
      expect(mailboxSourceLine(deploy, copy, { kind: "gone" }).toLowerCase()).toContain(gone);
    }
  });

  it("같은 이름이 둘이면 핸들까지 붙인다(이름만으로 두 사람을 한 이름으로 부르지 않는다)", () => {
    expect(decide({ answers: [originAnswer(TWIN_B)] })).toEqual({
      kind: "named",
      name: "김인턴 @kim-intern",
    });
  });

  it("명부를 아직 못 받았으면 꼬리를 세우지 않는다(「나간 멤버」라고 미리 부르지 않는다)", () => {
    expect(decide({ directory: makeDirectory([]) })).toBeNull();
  });
});

describe("꼬리가 서는 조건 — 출처 자리표 · 풀기 읽기 답 · 읽는 사람", () => {
  it("게스트가 읽으면 답에 대신한 사람 id가 실려 와도 꼬리 0", () => {
    // 양성 대조: 같은 입력에서 게스트가 아니면 이름이 선다.
    expect(decide({ viewerIsGuest: false })).toEqual({ kind: "named", name: "이서연" });
    expect(decide({ viewerIsGuest: true })).toBeNull();
    expect(decide({ viewerIsGuest: true, answers: [originAnswer(SELF)] })).toBeNull();
  });

  it("대신한 사람 id가 오지 않으면(빈 값 · null · 칸 없음) 꼬리 0", () => {
    expect(decide({ answers: [originAnswer(undefined)] })).toBeNull();
    expect(decide({ answers: [originAnswer(null)] })).toBeNull();
    expect(decide({ answers: [originAnswer("  ")] })).toBeNull();
  });

  it("출처 자리표가 없는 줄에는 꼬리 0 — 답에 id가 있어도", () => {
    expect(decide({ stubs: undefined })).toBeNull();
    expect(decide({ stubs: [] })).toBeNull();
    expect(decide({ stubs: [MENTION_STUB] })).toBeNull();
    expect(decide({ stubs: [MENTION_STUB, ORIGIN_STUB] })).toEqual({ kind: "named", name: "이서연" });
  });

  it("이름은 풀기 읽기 답의 출처 줄에서만 — 자리표나 받은함 항목이 실어 온 id는 읽지 않는다", () => {
    const stubWithId = { role: "origin", onBehalfOfMemberId: SEOYEON } as InboxRefStubRole;
    // 답이 아직 안 왔다(풀기 전) · 답이 왔는데 그 글의 줄이 없다
    expect(decide({ stubs: [stubWithId], answers: undefined })).toBeNull();
    expect(decide({ stubs: [stubWithId], answers: [] })).toBeNull();
    // 출처가 아닌 줄(고른 참조)의 id는 요청한 사람이 아니다
    const mentionWithId = { role: "mention", onBehalfOfMemberId: SEOYEON } as InboxRefAnswerFacts;
    expect(decide({ answers: [mentionWithId] })).toBeNull();
  });

  it("「볼 수 없음」 답이 요청한 자리 · 글 · 발췌를 잘못 실어 와도 꼬리에는 이름만 선다", () => {
    const leaky = {
      role: "origin",
      state: "hidden",
      onBehalfOfMemberId: SEOYEON,
      channelId: DESIGN_CHANNEL,
      messageId: REQUEST_MESSAGE,
      excerpt: REQUEST_EXCERPT,
      authorMemberId: SEOYEON,
    } as InboxRefAnswerFacts;
    const requester = decide({ answers: [leaky] });
    expect(requester).toStrictEqual({ kind: "named", name: "이서연" });
    for (const copy of [copyKo, copyEn]) {
      const text = mailboxSourceLine(deploy, copy, requester);
      for (const leaked of [DESIGN_CHANNEL, REQUEST_MESSAGE, REQUEST_EXCERPT, "디자인", "hidden"]) {
        expect(text).not.toContain(leaked);
      }
    }
    expect(JSON.stringify(requester)).not.toMatch(/0601|0202|버튼/);
  });
});

describe("일곱 언어", () => {
  const catalogs = { "ko-KR": ko, "en-US": en, "ja-JP": ja, "zh-Hans": zhHans, "zh-Hant": zhHant, "es-419": es, "fr-FR": fr };

  it("세 문장 모두 일곱 사전에 있고(영어로 떨어지지 않음) 자리와 이름을 그대로 싣는다", () => {
    for (const [locale, catalog] of Object.entries(catalogs)) {
      for (const key of ["inbox.source.requested", "inbox.source.requestedSelf", "inbox.source.requestedGone"]) {
        expect(Object.keys(catalog), `${locale} ${key}`).toContain(key);
      }
      const copy = createMessageCopy({ messageLocale: locale as "ko-KR", catalog });
      const place = mailboxSource("mention", { kind: "channel", name: "deploy" }, false);
      expect(mailboxSourceLine(place, copy, { kind: "named", name: "Ana" })).toMatch(/^#deploy .*Ana/);
      expect(mailboxSourceLine(place, copy, { kind: "self" })).toMatch(/^#deploy \S/);
      expect(mailboxSourceLine(place, copy, { kind: "gone" })).toMatch(/^#deploy \S/);
    }
  });

  it("영어 화면의 꼬리에는 한글이 0글자", () => {
    const place = mailboxSource("mention", { kind: "channel", name: "deploy" }, false);
    for (const requester of [{ kind: "named", name: "Ana" }, { kind: "self" }, { kind: "gone" }] as const) {
      expect(mailboxSourceLine(place, copyEn, requester)).not.toMatch(/[\u3131-\u318e\uac00-\ud7a3]/);
    }
    expect(mailboxSourceLine(place, copyEn, { kind: "named", name: "Ana" })).toBe("#deploy · Requested by Ana");
  });
});
