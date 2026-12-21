import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { loadCatalog, displayGlyph } from "@/features/emoji/catalog";
import { filterEmojis } from "@/features/emoji/search";
import { koreanFormatMessage } from "@/testing/koLocale";
import {
  channelCandidates,
  COMPOSER_CANDIDATE_LIMIT,
  COMPOSER_TRIGGER_SPECS,
  composerTriggerQueryAt,
  emojiCandidates,
  insertComposerCandidate,
  insertMention,
  isComposerCaretInCode,
  matchChannels,
  matchMembers,
  memberCandidates,
  mentionQueryAt,
} from "./composerAutocomplete";

// =============================================================================
// 한 파서·한 목록 기계·한 키보드 (#1930).
//
// buzz 는 `@`·`#`·`:` 를 세 파일(MentionAutocomplete / ChannelAutocomplete /
// EmojiAutocomplete)로 갈라 두었고, 그래서 앵커 규율이 세 벌이 됐다. 이 파일의
// 첫 describe 는 그 갈라짐이 여기서 재현되지 않는다는 것을 **구조로** 단정한다.
// =============================================================================

const SRC = fileURLToPath(new URL("../..", import.meta.url));

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = `${dir}/${entry}`;
    if (statSync(path).isDirectory()) {
      out.push(...sourceFiles(path));
      continue;
    }
    if (/\.tsx?$/.test(entry)) out.push(path);
  }
  return out;
}

const ALL_SOURCES = sourceFiles(SRC).filter(
  (path) => !/\.test\.tsx?$/.test(path)
);

const rel = (path: string) => path.slice(SRC.length);

const MACHINE = "/features/chat/composerAutocomplete.ts";

describe("트리거 파서는 하나다 (#1930)", () => {
  it("네 트리거가 한 표에서만 정의된다 (`/`는 #2942 GC-1의 네 번째 줄)", () => {
    expect(COMPOSER_TRIGGER_SPECS.map((spec) => spec.char)).toEqual([
      "@",
      "#",
      ":",
      "/",
    ]);
    expect(COMPOSER_TRIGGER_SPECS.map((spec) => spec.kind)).toEqual([
      "mention",
      "channel",
      "emoji",
      "command",
    ]);
    // 맨 앞 앵커는 `/`만 갖는다. 셋은 예전 규칙(줄 시작이거나 공백 뒤) 그대로다.
    expect(
      COMPOSER_TRIGGER_SPECS.filter((spec) => spec.anchor === "message-start").map(
        (spec) => spec.char
      )
    ).toEqual(["/"]);
  });

  it("트리거 세 글자와 앵커 규율을 함께 아는 파일이 하나뿐이다", () => {
    // 자동완성 파서의 지문: 세 트리거 글자를 **함께** 알고, 「줄 시작이거나 공백
    // 뒤에서만 연다」는 앵커 시험(`!/\s/.test(...)`)을 한다. 둘 다 하는 파일이
    // 둘이 되는 순간 buzz 처럼 규율이 갈라진 것이다. (URL authority 를 쪼개느라
    // `lastIndexOf("@")` 를 쓰는 파일들은 앵커 시험을 하지 않으므로 지문이 아니다.)
    const parsers = ALL_SOURCES.filter((path) => {
      const source = readFileSync(path, "utf8");
      const knowsTriggers = ['"@"', '"#"', '":"'].every((literal) =>
        source.includes(literal)
      );
      return knowsTriggers && source.includes("!/\\s/.test(");
    }).map(rel);
    expect(parsers).toEqual([MACHINE]);
  });

  it("트리거 표도 파서도 한 번만 선언된다", () => {
    const declaring = (needle: string) =>
      ALL_SOURCES.filter((path) =>
        readFileSync(path, "utf8").includes(needle)
      ).map(rel);
    expect(declaring("export const COMPOSER_TRIGGER_SPECS")).toEqual([MACHINE]);
    expect(declaring("export function composerTriggerQueryAt")).toEqual([MACHINE]);
  });

  it("소비자는 앵커 규율을 다시 쓰지 않는다", () => {
    const consumers = ALL_SOURCES.filter(
      (path) =>
        rel(path) !== MACHINE &&
        /from "(\.\/|@\/features\/chat\/)composerAutocomplete"/.test(
          readFileSync(path, "utf8")
        )
    );
    expect(consumers.length).toBeGreaterThan(0);
    for (const path of consumers) {
      expect(readFileSync(path, "utf8"), rel(path)).not.toContain("!/\\s/.test(");
    }
  });

  it("트리거별 자동완성 파일이 따로 생기지 않는다", () => {
    expect(
      ALL_SOURCES.map(rel).filter((path) =>
        /(Mention|Channel|Emoji)Autocomplete/.test(path)
      )
    ).toEqual([]);
  });

  it("멘션 질의는 같은 기계에서 갈라진다", () => {
    const machine = readFileSync(`${SRC}${MACHINE}`, "utf8");
    expect(machine).toMatch(
      /export function mentionQueryAt[\s\S]{0,320}composerTriggerQueryAt\(/
    );
  });

  it("두 컴포저가 같은 훅·같은 목록 컴포넌트를 소비한다", () => {
    for (const path of [
      `${SRC}/features/chat/Composer.tsx`,
      `${SRC}/features/timeline/ThreadComposer.tsx`,
    ]) {
      const source = readFileSync(path, "utf8");
      expect(source).toContain("useComposerAutocomplete");
      expect(source).toContain("<ComposerAutocompleteList");
      expect(source).not.toContain("useMentionAutocomplete");
    }
  });
});

// -----------------------------------------------------------------------------
// `@` 회귀 0. 아래 표는 #1930 이전 `mentionQueryAt` 이 내던 값 그대로다.
// -----------------------------------------------------------------------------

describe("멘션 문법은 한 글자도 바뀌지 않는다", () => {
  it.each([
    ["줄 시작", "@her", 4, { start: 0, text: "her" }],
    ["공백 뒤", "배포 전에 @her", "배포 전에 @her".length, { start: 6, text: "her" }],
    ["빈 질의", "hi @", 4, { start: 3, text: "" }],
    ["트리거 한 글자", "@", 1, { start: 0, text: "" }],
    ["여러 멘션 중 마지막", "@a @b", 5, { start: 3, text: "b" }],
  ])("%s 는 질의를 연다", (_name, value, caret, expected) => {
    expect(mentionQueryAt(value, caret as number)).toEqual(expected);
  });

  it.each([
    ["비공백 뒤 @", "person@example.com", 18],
    ["질의 안 공백", "@a b", 4],
    ["캐럿이 0", "@her", 0],
    ["트리거 없음", "안녕하세요", 5],
  ])("%s 는 질의가 아니다", (_name, value, caret) => {
    expect(mentionQueryAt(value, caret)).toBeNull();
  });

  it("앵커에 실패한 트리거 글자는 평범한 본문이라 뒤로 계속 훑는다", () => {
    // `:` 는 핸들 문자가 아니지만 질의 텍스트로는 지나갈 수 있어야 한다.
    // 여기서 멈추면 `@hermes:` 를 치는 순간 열려 있던 멘션 목록이 사라진다.
    expect(mentionQueryAt("@hermes:", 8)).toEqual({ start: 0, text: "hermes:" });
    expect(composerTriggerQueryAt("@hermes:", 8)).toEqual({
      kind: "mention",
      start: 0,
      text: "hermes:",
    });
  });

  it("멘션 후보와 삽입 직렬화가 그대로다", () => {
    const members: RosterMember[] = [
      member("m1", "hermes", "헤르메스"),
      member("m2", "intern", "김인턴"),
      member("m3", "gone", "떠난사람", "suspended"),
    ];
    expect(matchMembers(members, "her").map((m) => m.handle)).toEqual(["hermes"]);
    expect(matchMembers(members, "").map((m) => m.handle)).toEqual([
      "hermes",
      "intern",
    ]);
    const value = "배포 전에 @her 확인";
    const caret = "배포 전에 @her".length;
    const query = mentionQueryAt(value, caret);
    expect(insertMention(value, caret, query!, "hermes")).toEqual({
      value: "배포 전에 @hermes  확인",
      caret: "배포 전에 @hermes ".length,
    });
    const [row] = memberCandidates(koreanFormatMessage, members, "her");
    expect(row).toMatchObject({
      kind: "mention",
      id: "m1",
      lead: "@hermes",
      hint: "헤르메스",
      insert: "@hermes ",
    });
  });
});

// -----------------------------------------------------------------------------
// `#` 채널
// -----------------------------------------------------------------------------

const LONG_NAME = "2026-하반기-릴리스-준비-회고-및-후속-작업";

const CHANNELS: Channel[] = [
  channel("c1", "general"),
  channel("c2", "엔진"),
  channel("c3", "release-notes"),
  channel("c4", LONG_NAME),
  { ...channel("c5", "옛채널"), archivedAtMs: 1 },
  { ...channel("c6", undefined), kind: "dm", dmKey: "k" },
  { ...channel("c7", "김인턴작업"), kind: "private" },
];

describe("`#` 채널 자동완성 (#1930)", () => {
  it("`#` 는 멘션과 같은 앵커 규율로 열린다", () => {
    expect(composerTriggerQueryAt("#gen", 4)).toEqual({
      kind: "channel",
      start: 0,
      text: "gen",
    });
    expect(composerTriggerQueryAt("배포는 #엔진", "배포는 #엔진".length)).toEqual({
      kind: "channel",
      start: 4,
      text: "엔진",
    });
    expect(composerTriggerQueryAt("issue#1930", 10)).toBeNull();
    expect(composerTriggerQueryAt("#gen eral", 9)).toBeNull();
  });

  it("보관된 채널과 DM 은 후보가 아니다", () => {
    expect(matchChannels(CHANNELS, "").map((c) => c.name)).toEqual([
      "general",
      "엔진",
      "release-notes",
      LONG_NAME,
      // 비공개 방은 내가 든 방이므로 후보다(#1930 M-2).
      "김인턴작업",
    ]);
    expect(matchChannels(CHANNELS, "옛채널")).toEqual([]);
  });

  // ADR-0225 D12: 「디자인」을 치는 입력기의 중간 상태에서도 줄이 남는다.
  it.each(["ㄷ", "디", "딪", "디ㅈ", "디자", "디장", "디자이", "디자인"])(
    "한글 조합 중 `%s` 에서도 「디자인」 채널이 남고, 무관한 「디저트」는 `디자`부터 빠진다",
    (query) => {
      const hangul = ["디자인", "디저트"].map(
        (name, i) => ({ ...CHANNELS[0], id: `h${i}`, name }) as Channel
      );
      const names = matchChannels(hangul, query).map((c) => c.name);
      expect(names).toContain("디자인");
      expect(names.includes("디저트")).toBe(["ㄷ", "디", "딪", "디ㅈ"].includes(query));
    }
  );

  it("글자 그대로 맞은 줄이 느슨하게만 맞은 줄보다 늘 앞이다: `복` → 「복지」가 「보고」 앞", () => {
    const rows = ["보고", "복지"].map((name, i) => ({ ...CHANNELS[0], id: `o${i}`, name }) as Channel);
    expect(matchChannels(rows, "복").map((c) => c.name)).toEqual(["복지", "보고"]);
  });

  it("6줄 한도에서 느슨한 줄이 글자 그대로 맞은 줄을 밀어내지 않는다", () => {
    const names = ["공지", "공유", "공부", "공시", "공구", "공방", "회고"];
    const rows = names.map((name, i) => ({ ...CHANNELS[0], id: `p${i}`, name }) as Channel);
    // `고`: 「회고」만 글자 그대로, 나머지는 `공…` 느슨. 「회고」가 6줄 안에 앞서 선다.
    const top = matchChannels(rows, "고").map((c) => c.name);
    expect(top).toHaveLength(6);
    expect(top[0]).toBe("회고");
  });

  it("언어를 주면 같은 등급끼리 화면 언어·숫자 값 차례로 센다", () => {
    const rows = ["sprint-10", "sprint-2", "sprint-1"].map((name, i) => ({ ...CHANNELS[0], id: `q${i}`, name }) as Channel);
    expect(matchChannels(rows, "sprint", undefined, "ko-KR").map((c) => c.name)).toEqual(["sprint-1", "sprint-2", "sprint-10"]);
    expect(matchChannels(rows, "sprint").map((c) => c.name)).toEqual(["sprint-10", "sprint-2", "sprint-1"]);
  });

  it("대소문자를 가리지 않고 부분 일치로 좁힌다", () => {
    expect(matchChannels(CHANNELS, "RELEASE").map((c) => c.name)).toEqual([
      "release-notes",
    ]);
    expect(matchChannels(CHANNELS, "notes").map((c) => c.name)).toEqual([
      "release-notes",
    ]);
  });

  it("긴 채널 이름도 자르지 않고 그대로 넣는다", () => {
    const [row] = channelCandidates(CHANNELS, "회고");
    expect(row).toMatchObject({
      kind: "channel",
      id: "c4",
      lead: `#${LONG_NAME}`,
      insert: `#${LONG_NAME} `,
    });
    const value = "다음은 #회고";
    const caret = value.length;
    const query = composerTriggerQueryAt(value, caret)!;
    expect(insertComposerCandidate(value, caret, query.start, row.insert)).toEqual({
      value: `다음은 #${LONG_NAME} `,
      caret: `다음은 #${LONG_NAME} `.length,
    });
  });

  it("비공개 방은 후보로 남고 격을 글리프로 말한다 (M-2)", () => {
    const [row] = channelCandidates(CHANNELS, "김인턴");
    expect(row).toMatchObject({
      kind: "channel",
      id: "c7",
      // `#이름` 은 공개 방의 표기다. 사이드바·⌘K 가 그 자리에 자물쇠를 그린다.
      lead: "김인턴작업",
      mark: "private-channel",
      // 삽입은 두 격이 같다(v1 은 평문이다).
      insert: "#김인턴작업 ",
    });
    const [open] = channelCandidates(CHANNELS, "release");
    expect(open.lead).toBe("#release-notes");
    expect(open.mark).toBeUndefined();
  });

  it("후보 수는 멘션과 같은 한 상한을 쓴다", () => {
    const many = Array.from({ length: 20 }, (_, index) =>
      channel(`x${index}`, `채널${index}`)
    );
    expect(matchChannels(many, "채널")).toHaveLength(COMPOSER_CANDIDATE_LIMIT);
  });
});

// -----------------------------------------------------------------------------
// `:` 이모지
// -----------------------------------------------------------------------------

describe("`:` 이모지 자동완성 (#1930)", () => {
  it("콜론 뒤 2자부터 발동한다", () => {
    expect(composerTriggerQueryAt(":", 1)).toBeNull();
    expect(composerTriggerQueryAt(":t", 2)).toBeNull();
    expect(composerTriggerQueryAt(":th", 3)).toEqual({
      kind: "emoji",
      start: 0,
      text: "th",
    });
  });

  it("후보와 순위가 피커의 검색 결과와 같다", async () => {
    const catalog = await loadCatalog();
    for (const query of ["th", "thumbsup", "hand"]) {
      expect(emojiCandidates(catalog, query, 0).map((row) => row.lead)).toEqual(
        filterEmojis(catalog, query)
          .slice(0, COMPOSER_CANDIDATE_LIMIT)
          .map((entry) => displayGlyph(entry, 0))
      );
    }
    const [first] = emojiCandidates(catalog, "thumbsup", 0);
    expect(first.insert).toBe("👍️ ");
    expect(first.base).toBe("👍️");
  });

  it("스킨톤은 삽입 글리프에만 반영되고 빈도 신원은 기준 글리프다", async () => {
    const catalog = await loadCatalog();
    const [row] = emojiCandidates(catalog, "thumbsup", 3);
    expect(row.lead).toBe("👍🏽");
    expect(row.insert).toBe("👍🏽 ");
    expect(row.base).toBe("👍️");
  });

  it("흐린 자리는 지금 친 글자가 맞춘 숏코드를 보인다", async () => {
    const catalog = await loadCatalog();
    const [thumb] = emojiCandidates(catalog, "thumbsup", 0);
    expect(thumb.hint).toBe(":thumbsup:");
    // 카탈로그의 첫 숏코드는 `+1` 이다. 그것을 그대로 쓰면 `:thumbsup` 을 친
    // 사람이 `:+1:` 이라고 적힌 줄을 보게 된다.
    expect(thumb.hint).not.toBe(":+1:");
  });

  it("이름·키워드로 걸린 줄은 흐린 자리에 그 이름과 키워드를 적는다 (N-3)", async () => {
    const catalog = await loadCatalog();
    const hints = new Map(
      emojiCandidates(catalog, "thu", 0).map((row) => [row.id, row.hint])
    );
    // 순위가 서고도 남는 두 줄. 앞 판은 여기에 첫 숏코드를 적어서
    // `:flag-lt:`·`:zap:` 라고만 말했고, 그 줄이 왜 거기 있는지는 화면 어디에도
    // 없었다.
    expect(hints.get("🇱🇹")).toBe("flag: Lithuania");
    expect(hints.get("⚡️")).toBe("thunder");
    // 숏코드로 걸린 줄은 그대로 숏코드다.
    expect(hints.get("👍️")).toBe(":thumbsup:");
  });

  it("첫 줄은 숏코드로 걸린 줄이다 (H-1 정본 순위 소비)", async () => {
    const catalog = await loadCatalog();
    const [first] = emojiCandidates(catalog, "thu", 0);
    expect(first.id).toBe("👍️");
    expect(first.hint).toBe(":thumbsup:");
  });

  it("긴 질의도 규칙을 통과한다", async () => {
    const catalog = await loadCatalog();
    expect(emojiCandidates(catalog, "thumbsupthumbsup", 0)).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// 코드 서식 안 억제
// -----------------------------------------------------------------------------

describe("코드 서식 안에서는 셋 다 열리지 않는다 (#1930)", () => {
  it.each([
    ["멘션", "`@her"],
    ["채널", "`#gen"],
    ["이모지", "`:thu"],
  ])("닫히지 않은 인라인 코드 안의 %s", (_name, value) => {
    expect(composerTriggerQueryAt(value, value.length)).toBeNull();
  });

  it.each([
    ["멘션", "```\n@her"],
    ["채널", "```\n#gen"],
    ["이모지", "```\n:thu"],
  ])("코드블록 안의 %s", (_name, value) => {
    expect(composerTriggerQueryAt(value, value.length)).toBeNull();
  });

  it("닫힌 인라인 코드 **뒤** 는 억제하지 않는다", () => {
    const value = "`npm run build` @her";
    expect(composerTriggerQueryAt(value, value.length)).toEqual({
      kind: "mention",
      start: 16,
      text: "her",
    });
  });

  it("닫힌 코드블록 **뒤** 는 억제하지 않는다", () => {
    const value = "```\nnpm run build\n```\n@her";
    expect(composerTriggerQueryAt(value, value.length)).toEqual({
      kind: "mention",
      start: 22,
      text: "her",
    });
  });

  it("억제 판정은 트리거 자리를 본다", () => {
    expect(isComposerCaretInCode("`@her", 1)).toBe(true);
    expect(isComposerCaretInCode("`npm run build` @her", 16)).toBe(false);
    expect(isComposerCaretInCode("```\n@her", 4)).toBe(true);
  });
});

function member(
  id: string,
  handle: string,
  displayName: string,
  status: RosterMember["status"] = "active"
): RosterMember {
  return {
    id,
    workspaceId: "w1",
    kind: "human",
    status,
    displayName,
    handle,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function channel(id: string, name: string | undefined): Channel {
  return {
    id,
    workspaceId: "w1",
    kind: "public",
    name,
    muted: false,
  };
}

// ADR-0201 증보 v2 H2-8 (#3893): 도우미 별칭이 자동완성에 「oort 도우미 · @오르트」로 뜬다.
describe("도우미 별칭 후보", () => {
  const helper: RosterMember = {
    ...member("m-helper", "oort-helper", "oort 도우미"),
    kind: "agent",
    aliases: ["oort", "오르트", "claude"],
  };
  const others = [
    member("m-1", "kim-oo", "김우영"),
    member("m-2", "haneul", "김하늘"),
  ];

  it("별칭이 없는 서버에서는 #1930 이전과 한 글자도 다르지 않다", () => {
    const plain = { ...helper, aliases: undefined };
    const rows = memberCandidates(koreanFormatMessage, [...others, plain], "oo");
    expect(rows.map((row) => [row.lead, row.hint, row.insert])).toEqual([
      ["@kim-oo", "김우영", "@kim-oo "],
      ["@oort-helper", "oort 도우미", "@oort-helper "],
    ]);
    expect(memberCandidates(koreanFormatMessage, [...others, plain], "오르")).toEqual([]);
  });

  it("@오르 를 치면 도우미가 뜨고, 넣는 글자는 멘션 문법이 읽는 @oort 다", () => {
    const rows = memberCandidates(koreanFormatMessage, [...others, helper], "오르");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "m-helper",
      lead: "@oort",
      hint: "oort 도우미 · @오르트",
      insert: "@oort ",
    });
    // 아바타를 그릴 명부 행이 그대로 실린다.
    expect(rows[0].member?.id).toBe("m-helper");
  });

  it("별칭이 맞춘 멤버가 앞에 온다", () => {
    const rows = memberCandidates(koreanFormatMessage, [...others, helper], "oo");
    expect(rows.map((row) => row.lead)).toEqual(["@oort", "@kim-oo"]);
  });

  it("@cla 는 등록된 claude 별칭으로 도우미를 찾는다", () => {
    const rows = matchMembers([...others, helper], "cla");
    expect(rows.map((row) => row.id)).toEqual(["m-helper"]);
  });
});
