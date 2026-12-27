import { afterEach, describe, expect, it, vi } from "vitest";
import koChannels from "../../i18n/catalogs/ko-KR/channels.json";
import { ApiError } from "../../lib/api";
import { formatFailureWithReason, NetworkError } from "../../lib/http";
import { createMessageService } from "../../i18n/service";
import { catalog as en } from "../../i18n/generated/en-US";
import { catalog as ko } from "../../i18n/generated/ko-KR";
import {
  CHANNEL_COPY_FAILURE_KEY,
  CHANNEL_COPY_GROUP_KEY,
  CHANNEL_COPY_ID_DONE_KEY,
  CHANNEL_COPY_ID_KEY,
  CHANNEL_COPY_NAME_DONE_KEY,
  CHANNEL_COPY_NAME_KEY,
  CHANNEL_COPY_UNAVAILABLE_KEY,
  CHANNEL_LEAVE_KEY,
  CHANNEL_MARK_READ_FAILURE_KEY,
  CHANNEL_MARK_READ_KEY,
  CHANNEL_MARK_UNREAD_BUSY_KEY,
  CHANNEL_MARK_UNREAD_FAILURE_KEY,
  CHANNEL_MARK_UNREAD_KEY,
  CHANNEL_MUTE_KEY,
  CHANNEL_NAME_MAX,
  CHANNEL_NAME_SERVER_REJECTED_KEY,
  CHANNEL_TOPIC_MAX,
  CHANNEL_TOPIC_VIEW_KEY,
  CHANNEL_UNMUTE_KEY,
  DM_CLOSE_KEY,
  canCreateChannel,
  canCreateChannelNow,
  canLeaveChannel,
  channelCopyIdKey,
  channelCopyNameKey,
  channelLeaveConfirmBodyKey,
  channelLeaveFailure,
  channelMenuAccessibleRef,
  channelMuteToggleKey,
  channelNameIssue,
  channelNameIssueKey,
  judgeChannelName,
  channelTopicIssue,
  createChannelFailure,
  dmCloseButtonRef,
  normalizeChannelName,
  normalizeChannelTopic,
} from "./model";
import { createMessageCopy } from "../../testkit";

// 낱말은 사전에 있다(#6045). 시험은 한국어 생성물로 풀어 같은 문장을 그대로 단정한다.
const koText = createMessageCopy({ messageLocale: "ko-KR", catalog: ko });
const refText = (ref: { key: string; values?: object }) => koText(ref.key as never, ref.values as never);

// The contract under test is the server's (ADR-0225 D1-D5). The rows live in one
// shared vectors file; the Rust server test and this one read the same bytes.

// This package has no Node typings (it runs in the phone and the browser), so the
// byte-level check loads Node's own modules by name at run time.
interface NodeBytes {
  toString(encoding: string): string;
  [index: number]: number;
  length: number;
}
interface NodeForThisTest {
  readFileSync(path: string): NodeBytes;
  createHash(algorithm: string): { update(bytes: NodeBytes): { digest(encoding: string): string } };
  fileURLToPath(url: URL): string;
}
const nodeModule = (name: string): Promise<NodeForThisTest> =>
  import(/* @vite-ignore */ name) as Promise<NodeForThisTest>;
const { readFileSync } = await nodeModule("node:fs");
const { createHash } = await nodeModule("node:crypto");
const { fileURLToPath } = await nodeModule("node:url");
const FIXTURE_PATH: string = fileURLToPath(
  // This file runs under vitest only; Metro never loads a core test, so the
  // bundler-only `import.meta` rule does not reach it.
  // eslint-disable-next-line no-restricted-syntax
  new URL("./__fixtures__/channel-name.vectors.json", (import.meta as unknown as { url: string }).url)
);

const MODEL_PATH: string = fileURLToPath(
  // eslint-disable-next-line no-restricted-syntax
  new URL("./model.ts", (import.meta as unknown as { url: string }).url)
);

/** sha256 of the vectors copy. The server side must assert the same value (or,
 *  better, that this file equals `docs/api/channel-name.vectors.json`). */
const VECTORS_SHA256 =
  "6e75fba45869ad1a9921561787441259dcbca4d0aacf456d1a65197f496a8861";

interface VectorCase {
  group: "kept" | "fixed" | "refused";
  note: string;
  input: string;
  verdict: "ok" | "required" | "tooLong" | "hidden" | "unsupported" | "edge";
  stored?: string;
}
const vectorBytes = readFileSync(FIXTURE_PATH);
const vectors = JSON.parse(vectorBytes.toString("utf8")) as {
  maxChars: number;
  cases: VectorCase[];
};

const label = (input: string) =>
  JSON.stringify(input).replace(/[^\x20-\x7e]/g, (c) =>
    c.codePointAt(0)! > 0xffff
      ? `\\u{${c.codePointAt(0)!.toString(16)}}`
      : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );

describe("shared vectors copy", () => {
  it("is the file the server reads: sha256 pinned, ASCII only", () => {
    expect(createHash("sha256").update(vectorBytes).digest("hex")).toBe(VECTORS_SHA256);
    let nonAscii = 0;
    for (let i = 0; i < vectorBytes.length; i += 1) if (vectorBytes[i]! > 0x7f) nonAscii += 1;
    expect(nonAscii).toBe(0);
  });

  it("carries the 57 rows and the 80 code point ceiling", () => {
    expect(vectors.cases).toHaveLength(57);
    expect(vectors.maxChars).toBe(CHANNEL_NAME_MAX);
  });
});

describe("judgeChannelName against the shared vectors", () => {
  it.each(vectors.cases.map((c, i) => [`${i + 1} ${c.verdict} ${label(c.input).slice(0, 48)}`, c] as const))(
    "%s",
    (_name, c) => {
      const judged = judgeChannelName(c.input);
      if (c.verdict === "ok") {
        expect(judged).toEqual({ ok: true, name: c.stored });
        // Running the stored value again must not change it.
        expect(normalizeChannelName(c.stored!)).toBe(c.stored);
        expect(channelNameIssue(c.input)).toBeNull();
      } else {
        expect(judged).toEqual({ ok: false, verdict: c.verdict });
        expect(channelNameIssue(c.input)).not.toBeNull();
      }
    }
  );
});

describe("normalizeChannelName", () => {
  it("stores what the server stores: trimmed, lowercased, blanks as hyphens", () => {
    expect(normalizeChannelName("  Release-Notes  ")).toBe("release-notes");
    expect(normalizeChannelName("Design Review")).toBe("design-review");
  });

  it("folds fullwidth first and blanks second: a fullwidth hyphen between blanks is one hyphen, not three", () => {
    expect(normalizeChannelName("a\u0020\uFF0D\u0020b")).toBe("a-b");
    expect(judgeChannelName("a\u0020\uFF0D\u0020b")).toEqual({ ok: true, name: "a-b" });
  });

  it("folds with the 25 White_Space code points of ADR-0225 D2, not the regex class", () => {
    const blanks = [
      0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680,
      ...Array.from({ length: 11 }, (_, i) => 0x2000 + i),
      0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
    ];
    expect(blanks).toHaveLength(25);
    for (const cp of blanks) {
      expect(normalizeChannelName(`a${String.fromCodePoint(cp)}b`), cp.toString(16)).toBe("a-b");
    }
    // U+FEFF is a format character, not a blank: it is refused as hidden, where
    // a regex whitespace class would have turned it into a hyphen.
    expect(judgeChannelName("a\uFEFFb")).toEqual({ ok: false, verdict: "hidden" });
    expect(normalizeChannelName("a\uFEFFb")).toBe("a\uFEFFb");
  });
});

describe("channelNameIssue", () => {
  it("accepts a plain slug, digits, hyphen and underscore", () => {
    for (const name of ["general", "release-notes", "wave_a2", "a", "7"]) {
      expect(channelNameIssue(name), name).toBeNull();
    }
  });

  it("accepts names in other scripts and uppercase, because the server folds them", () => {
    expect(channelNameIssue("엔진")).toBeNull();
    expect(channelNameIssue("Release-Notes")).toBeNull();
    expect(channelNameIssue("with space")).toBeNull();
  });

  it("reports an empty or blank-only name as required", () => {
    expect(channelNameIssue("")).toBe("required");
    expect(channelNameIssue("   ")).toBe("required");
  });

  it("names punctuation as an illegal character", () => {
    for (const name of ["dot.name", "v1.2", "a!", "#general", "\u{1F680}launch"]) {
      expect(channelNameIssue(name), name).toBe("unsupportedCharacters");
    }
  });

  it("names invisible characters as invisible, not as illegal", () => {
    for (const name of ["a\u200Bb", "a\u200Db", "a\u202Eb", "\u3164", "a\uFE0F", "a\uE000b", "a\uFEFFb", "a\uD800b"]) {
      expect(channelNameIssue(name), label(name)).toBe("hiddenCharacters");
    }
  });

  it("tells the reasons in the server's order: characters before edges, length before invisible", () => {
    // `-!` has an edge separator AND an illegal character: the character sentence comes first.
    expect(channelNameIssue("-!")).toBe("unsupportedCharacters");
    // 81 zero-width spaces are too long AND invisible: the length comes first.
    expect(channelNameIssue("\u200B".repeat(81))).toBe("tooLong");
    expect(channelNameIssue("\u200B".repeat(80))).toBe("hiddenCharacters");
  });

  it("names a leading or trailing separator as what it is", () => {
    // Every one of these uses only legal characters, so the alphabet sentence
    // would have told the reader to use exactly what they had already used.
    for (const name of ["-release", "release-", "_ops", "ops-", "-", "__"]) {
      expect(channelNameIssue(name), name).toBe("edgeSeparator");
    }
  });

  it("counts a combining mark as part of the letter it leans on, never on a separator", () => {
    expect(channelNameIssue("e\u0301quipe")).toBeNull();
    expect(channelNameIssue("a-\u0301b")).toBe("unsupportedCharacters");
    expect(channelNameIssue("\u0301abc")).toBe("unsupportedCharacters");
  });

  it("measures length in code points, before shape, so the fixable problem is named first", () => {
    const rare = "\u{20BB7}"; // one code point, two UTF-16 units
    expect(rare.length).toBe(2);
    expect(channelNameIssue(rare.repeat(CHANNEL_NAME_MAX))).toBeNull();
    expect(channelNameIssue(rare.repeat(CHANNEL_NAME_MAX + 1))).toBe("tooLong");
    expect(channelNameIssue("a".repeat(CHANNEL_NAME_MAX))).toBeNull();
    expect(channelNameIssue("a".repeat(CHANNEL_NAME_MAX + 1))).toBe("tooLong");
    expect(channelNameIssue("한".repeat(CHANNEL_NAME_MAX))).toBeNull();
    // Too long AND illegal: still the length, matching the server's order.
    expect(channelNameIssue("!".repeat(CHANNEL_NAME_MAX + 1))).toBe("tooLong");
  });

  it("measures the folded name: blanks that fold away do not count", () => {
    expect(channelNameIssue(`  ${"a".repeat(CHANNEL_NAME_MAX)}  `)).toBeNull();
  });
});

describe("Unicode property patterns are built on first use (ADR-0225 D11)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const hasProperty = (s: string) => s.includes("\\p{");

  it("does not construct any property regex while the module loads, and builds them once, on first use", async () => {
    const RealRegExp = RegExp;
    const built: string[] = [];
    const Spy = new Proxy(RealRegExp, {
      construct(target, args: [string | RegExp, string?]) {
        built.push(String(args[0]));
        return new target(...args);
      },
    });
    vi.stubGlobal("RegExp", Spy);
    vi.resetModules();
    const mod = await import("./model");
    // Every property escape counts (letters, numbers, marks and the unseen set), not one of them.
    expect(built.filter(hasProperty)).toEqual([]);
    expect(mod.channelNameIssue("\uD55C\uAE00")).toBeNull();
    const afterFirst = built.filter(hasProperty);
    expect(afterFirst.length).toBeGreaterThanOrEqual(4);
    mod.channelNameIssue("another");
    expect(built.filter(hasProperty)).toEqual(afterFirst);
  });

  it("keeps no property regex literal in the module (a literal is built at load and no spy can see it)", () => {
    const source = readFileSync(MODEL_PATH).toString("utf8");
    expect(source).toContain('new RegExp("^\\\\p{L}$"');
    expect(source).not.toMatch(/(?<!\\)\\[pP]\{/);
  });
});

describe("an engine that cannot build property regexes (ADR-0225 D11, review M1)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function loadWithoutPropertyEscapes() {
    const RealRegExp = RegExp;
    const attempts: string[] = [];
    const Broken = new Proxy(RealRegExp, {
      construct(target, args: [string | RegExp, string?]) {
        if (String(args[0]).includes("\\p{")) {
          attempts.push(String(args[0]));
          throw new SyntaxError("Invalid property name");
        }
        return new target(...args);
      },
    });
    vi.stubGlobal("RegExp", Broken);
    vi.resetModules();
    return { mod: await import("./model"), attempts };
  }

  it("never throws while rendering: length and the hand list of invisible letters still answer, the rest is the server's", async () => {
    const { mod } = await loadWithoutPropertyEscapes();
    expect(() => mod.channelNameIssue("general")).not.toThrow();
    expect(mod.judgeChannelName("general")).toEqual({ ok: true, name: "general" });
    expect(mod.judgeChannelName("")).toEqual({ ok: false, verdict: "required" });
    expect(mod.judgeChannelName("a".repeat(81))).toEqual({ ok: false, verdict: "tooLong" });
    expect(mod.judgeChannelName("a\u3164b")).toEqual({ ok: false, verdict: "hidden" });
    // What only a category can tell apart is left to the server's 400.
    expect(mod.judgeChannelName("a.b")).toEqual({ ok: true, name: "a.b" });
    expect(mod.normalizeChannelName("Design Review")).toBe("design-review");
  });

  it("remembers that it cannot: one try, not one per keystroke", async () => {
    const { mod, attempts } = await loadWithoutPropertyEscapes();
    mod.channelNameIssue("a");
    const afterFirst = attempts.length;
    expect(afterFirst).toBeGreaterThan(0);
    mod.channelNameIssue("ab");
    mod.judgeChannelName("abc");
    expect(attempts).toHaveLength(afterFirst);
  });
});

describe("name rule sentences", () => {
  const ko = koChannels as Record<string, string>;
  const issues = [
    "required",
    "tooLong",
    "hiddenCharacters",
    "unsupportedCharacters",
    "edgeSeparator",
  ] as const;

  const channelNameIssueMessage = (issue: (typeof issues)[number]) =>
    ko[channelNameIssueKey(issue)].replace("{max, number}", String(CHANNEL_NAME_MAX));

  it("has a distinct dictionary key for every issue, and each key is in the Korean catalog", () => {
    for (const issue of issues) expect(ko[channelNameIssueKey(issue)], issue).toBeTruthy();
    expect(new Set(issues.map(channelNameIssueKey)).size).toBe(5);
  });

  it("says the length in the sentence: 80 is in it and no placeholder is left", () => {
    const text = channelNameIssueMessage("tooLong");
    expect(text).toContain(String(CHANNEL_NAME_MAX));
    expect(CHANNEL_NAME_MAX).toBe(80);
    expect(text).not.toContain("{");
    expect(text).toBe("채널 이름은 80자까지 쓸 수 있어요.");
  });

  it("gives the invisible-character sentence of ADR-0225 D13", () => {
    expect(channelNameIssueMessage("hiddenCharacters")).toBe(
      "보이지 않는 글자가 들어 있어요. 이름을 지우고 다시 적어 주세요."
    );
  });

  it("is not an apology and does not tell a Korean name to use English", () => {
    for (const issue of issues) {
      const message = channelNameIssueMessage(issue);
      expect(message).not.toMatch(/죄송|오류가 발생|영문/);
      expect(message).not.toMatch(/—|–/);
    }
  });

  it("does not answer an edge separator with the alphabet sentence", () => {
    // The regression this file exists to catch: `-release` was told to use
    // only the characters it was already using.
    const edge = channelNameIssueMessage("edgeSeparator");
    expect(edge).not.toBe(channelNameIssueMessage("unsupportedCharacters"));
    expect(edge).toContain("처음과 끝");
  });
});

describe("channelTopicIssue", () => {
  it("treats an empty topic as fine: it is optional", () => {
    expect(channelTopicIssue("")).toBeNull();
    expect(channelTopicIssue("   ")).toBeNull();
    expect(normalizeChannelTopic("  릴리스 노트  ")).toBe("릴리스 노트");
  });

  it("holds the server's 280 character ceiling", () => {
    expect(channelTopicIssue("가".repeat(CHANNEL_TOPIC_MAX))).toBeNull();
    expect(channelTopicIssue("가".repeat(CHANNEL_TOPIC_MAX + 1))).toBe("tooLong");
  });
});

describe("canCreateChannel", () => {
  it("follows requireWorkspaceAdmin", () => {
    expect(canCreateChannel("owner")).toBe(true);
    expect(canCreateChannel("admin")).toBe(true);
    expect(canCreateChannel("member")).toBe(false);
    expect(canCreateChannel("guest")).toBe(false);
  });

  it("lets the server decide when the roster did not report a role", () => {
    expect(canCreateChannel(undefined)).toBe(true);
  });
});

describe("canCreateChannelNow", () => {
  // R2 M5: an offer that is withdrawn a frame later is worse than a late one.
  it("offers nothing while the roster is still in flight", () => {
    expect(canCreateChannelNow(false, "owner")).toBe(false);
    expect(canCreateChannelNow(false, "member")).toBe(false);
    expect(canCreateChannelNow(false, undefined)).toBe(false);
  });

  it("answers as before once it has settled, roleless roster included", () => {
    expect(canCreateChannelNow(true, "owner")).toBe(true);
    expect(canCreateChannelNow(true, "admin")).toBe(true);
    expect(canCreateChannelNow(true, "member")).toBe(false);
    expect(canCreateChannelNow(true, undefined)).toBe(true);
  });
});

describe("createChannelFailure", () => {
  it("puts a duplicate name beside the name field", () => {
    const failure = createChannelFailure(new ApiError(409, "channel name already exists"));
    expect(failure.field).toBe("name");
    expect(failure.messageKey).toBe("channels.createFailure.duplicate");
  });

  it("answers a 400 with the dictionary key, never the server's English; it sits beside the name field too", () => {
    const failure = createChannelFailure(new ApiError(400, "channel name must use letters"));
    expect(failure).toEqual({ field: "name", messageKey: CHANNEL_NAME_SERVER_REJECTED_KEY });
  });

  it("gives every failure a dictionary key; permission, rate limit, network and the rest are form-level", () => {
    const cases: [string, unknown, string][] = [
      ["403", new ApiError(403, "forbidden"), "channels.createFailure.forbidden"],
      ["429", new ApiError(429, "slow down"), "channels.createFailure.rateLimited"],
      ["500", new ApiError(500, "boom"), "channels.createFailure.generic"],
      ["network", new NetworkError("timeout", 15_000), "channels.createFailure.network"],
      ["unknown", new Error("boom"), "channels.createFailure.generic"],
    ];
    for (const [label, error, key] of cases) {
      expect(createChannelFailure(error), label).toEqual({ field: null, messageKey: key });
    }
  });

  it("does not read the Korean catalog: no fallback sentence lives in the model", () => {
    const source = readFileSync(MODEL_PATH).toString("utf8");
    expect(source).not.toMatch(/i18n\/catalogs\/ko-KR/);
  });
});

// 검수 피드백 #3 — 채널 헤더 메뉴. 낱말과 「어떤 항목이 서는가」의 규칙이 정본이다.

describe("channelMuteToggleKey", () => {
  it("makes the word the state: 켜져 있으면 「끄기」, 꺼져 있으면 「켜기」", () => {
    expect(koText(channelMuteToggleKey(false))).toBe(koText(CHANNEL_MUTE_KEY));
    expect(koText(channelMuteToggleKey(true))).toBe(koText(CHANNEL_UNMUTE_KEY));
    // 두 낱말이 뒤바뀌지 않는다: 껐다 켰다가 같은 글자면 항목이 상태를 잃는다.
    expect(koText(CHANNEL_MUTE_KEY)).not.toBe(koText(CHANNEL_UNMUTE_KEY));
  });
});

describe("canLeaveChannel", () => {
  it("offers leaving every public and private channel, whatever the role (#5778 — the self route)", () => {
    // 본인 나가기(`…/members/me`)는 사람이면 역할을 보지 않는다(2026-11-14 로컬 스택: 멤버·게스트 200).
    expect(canLeaveChannel("public")).toBe(true);
    expect(canLeaveChannel("private")).toBe(true);
  });

  it("never offers it on a DM, which the server refuses with 403", () => {
    expect(canLeaveChannel("dm")).toBe(false);
  });
});

describe("channelLeaveFailure", () => {
  const messages = createMessageService({ messageLocale: "ko-KR", catalog: ko });
  const say = (error: unknown) => {
    const failure = channelLeaveFailure(error);
    return formatFailureWithReason(messages.formatMessage, failure);
  };

  it("does not send a member to an admin: leaving is their own route", () => {
    const failure = channelLeaveFailure(new ApiError(403, "forbidden"));
    expect(failure.key).toBe("timeline.channelLeave.errorForbidden");
    expect(say(new ApiError(403, "forbidden"))).not.toMatch(/관리자|forbidden/);
  });

  it("reads a 404 as 'already not a member', which includes an archived channel", () => {
    expect(channelLeaveFailure(new ApiError(404, "not found")).key).toBe("timeline.channelLeave.errorNotFound");
    expect(say(new ApiError(404, "not found"))).toContain("이미");
  });

  it("reuses the transport's measured copy when nothing answered, and never apologises", () => {
    expect(say(new NetworkError("timeout", 15_000))).toContain("15초");
    const generic = say(new Error("boom"));
    expect(generic).toContain("다시 시도");
    expect(generic).not.toMatch(/죄송/);
  });
});

describe("channelLeaveConfirmBodyKey", () => {
  const messages = createMessageService({ messageLocale: "ko-KR", catalog: ko });

  it("names the channel and the only way back today: an owner or admin adds you", () => {
    const body = messages.formatMessage(channelLeaveConfirmBodyKey("public", undefined, "member"), { name: "release-2026-08" });
    expect(body).toContain("release-2026-08");
    expect(body).toContain("관리자");
    // 채널 둘러보기·스스로 참여는 아직 없다(결정 문서 단계): 약속하지 않는다.
    expect(body).not.toMatch(/찾아|둘러보|스스로/);
  });

  it("tells a private channel's leaver that re-entry needs an invitation and that the last one out archives it", () => {
    expect(channelLeaveConfirmBodyKey("private", undefined, "member")).toBe("timeline.channelLeave.bodyPrivate");
    const body = messages.formatMessage(channelLeaveConfirmBodyKey("private", undefined, "member"), { name: "design-room" });
    expect(body).toContain("초대");
    expect(body).toContain("보관");
  });

  it("falls back to the public sentence when the kind is unknown", () => {
    expect(channelLeaveConfirmBodyKey(undefined, undefined, "member")).toBe("timeline.channelLeave.bodyPublic");
  });

  // ADR-0224: 켜진 공개 채널만 둘러보기로 돌아온다. 꺼졌거나 표시를 모르는(옛 서버) 공개 채널, 비공개 채널은 그 길을 약속하지 않는다.
  // 둘러보기는 게스트에게 없다. 켜진 공개 채널이어도 게스트와 역할을 모르는 사람에게는 관리자의 추가만 말한다.
  it.each([
    ["public", true, "member", "timeline.channelLeave.bodyPublicBrowse"],
    ["public", true, "owner", "timeline.channelLeave.bodyPublicBrowse"],
    ["public", true, "guest", "timeline.channelLeave.bodyPublic"],
    ["public", true, undefined, "timeline.channelLeave.bodyPublic"],
    ["public", false, "member", "timeline.channelLeave.bodyPublic"],
    ["public", undefined, "member", "timeline.channelLeave.bodyPublic"],
    ["private", true, "member", "timeline.channelLeave.bodyPrivate"],
  ] as const)("kind %s with browseListed %s for %s says %s", (kind, browseListed, role, key) => {
    expect(channelLeaveConfirmBodyKey(kind, browseListed, role)).toBe(key);
  });

  it("promises the channel browser only in the sentence for a listed public channel", () => {
    const listed = messages.formatMessage(channelLeaveConfirmBodyKey("public", true, "member"), { name: "release-2026-08" });
    expect(listed).toContain("release-2026-08");
    expect(listed).toContain("채널 둘러보기");
    expect(listed).not.toContain("관리자");
  });
});

describe("channel header menu labels", () => {
  it("keeps the action words distinct", () => {
    const words = new Set([
      koText(CHANNEL_MUTE_KEY),
      koText(CHANNEL_UNMUTE_KEY),
      koText(CHANNEL_LEAVE_KEY),
      koText(CHANNEL_TOPIC_VIEW_KEY),
    ]);
    expect(words.size).toBe(4);
  });

  it("names the topic item as view, because there is no topic PATCH", () => {
    expect(koText(CHANNEL_TOPIC_VIEW_KEY)).toBe("주제 보기");
  });
});

// ---- BT-1 (#1929): 행에서 채널을 조작하는 낱말 -------------------------------

describe("channelCopyNameKey", () => {
  it("낱말이 상태다: 복사 전과 후가 다른 문장이다", () => {
    expect(koText(channelCopyNameKey(false))).toBe(koText(CHANNEL_COPY_NAME_KEY));
    expect(koText(channelCopyNameKey(true))).toBe(koText(CHANNEL_COPY_NAME_DONE_KEY));
    expect(koText(CHANNEL_COPY_NAME_KEY)).not.toBe(koText(CHANNEL_COPY_NAME_DONE_KEY));
  });

  it("동사구다: 메뉴의 형제 항목들과 같은 꼴", () => {
    // 「메시지 복사하기」·「링크 복사하기」·「채널 나가기」와 같은 결.
    expect(koText(CHANNEL_COPY_NAME_KEY).endsWith("하기")).toBe(true);
  });
});

describe("복사·읽음 실패 문장", () => {
  it("클립보드가 없을 때와 쓰기가 실패했을 때를 갈라 말한다", () => {
    // 다시 눌러도 같은 경우에 「다시」라고 말하면 거짓말이 된다.
    expect(koText(CHANNEL_COPY_UNAVAILABLE_KEY)).not.toContain("다시");
    expect(koText(CHANNEL_COPY_FAILURE_KEY)).toContain("다시");
    expect(koText(CHANNEL_COPY_UNAVAILABLE_KEY)).not.toBe(koText(CHANNEL_COPY_FAILURE_KEY));
  });

  it("읽음 실패는 그 자리에서 다음 행동을 준다", () => {
    expect(koText(CHANNEL_MARK_READ_FAILURE_KEY)).toContain("다시 시도");
  });
});

// ---- design-review #1937 R1: 진행 낱말과 DM 낱말 -----------------------------

describe("channelMenuAccessibleRef", () => {
  it("DM 을 「채널」이라 부르지 않는다", () => {
    expect(refText(channelMenuAccessibleRef("이도현", true))).toBe(
      "이도현 다이렉트 메시지 메뉴"
    );
    expect(refText(channelMenuAccessibleRef("이도현", true))).not.toContain("채널");
  });

  it("채널은 채널이라 부른다", () => {
    expect(refText(channelMenuAccessibleRef("general", false))).toBe("general 채널 메뉴");
  });
});

// ---- #3963: 복사 무리 · 읽지 않음으로 표시 · DM 닫기 --------------------------

describe("channelCopyIdKey", () => {
  it("낱말이 상태다: 복사 전과 후가 다른 문장이다", () => {
    expect(koText(channelCopyIdKey(false))).toBe(koText(CHANNEL_COPY_ID_KEY));
    expect(koText(channelCopyIdKey(true))).toBe(koText(CHANNEL_COPY_ID_DONE_KEY));
    expect(koText(CHANNEL_COPY_ID_KEY)).not.toBe(koText(CHANNEL_COPY_ID_DONE_KEY));
  });

  it("이름 복사와 같은 결의 동사구다", () => {
    expect(koText(CHANNEL_COPY_ID_KEY).endsWith("복사하기")).toBe(true);
    expect(koText(CHANNEL_COPY_NAME_KEY).endsWith("복사하기")).toBe(true);
    expect(koText(CHANNEL_COPY_GROUP_KEY)).toBe("복사");
  });
});

describe("읽음 · 안 읽음으로 · DM 닫기 낱말", () => {
  it("웹 옆 메뉴와 폰 대화 메뉴가 같은 말이다 (#8126 3번)", () => {
    expect([koText(CHANNEL_MARK_READ_KEY), koText(CHANNEL_MARK_UNREAD_KEY)]).toEqual(["읽음", "안 읽음으로"]);
    for (const catalog of [ko, en]) {
      expect(catalog[CHANNEL_MARK_READ_KEY]).toEqual(catalog["mobile.home.toRead"]);
      expect(catalog[CHANNEL_MARK_UNREAD_KEY]).toEqual(catalog["mobile.home.toUnread"]);
    }
    expect(koText(CHANNEL_MARK_UNREAD_BUSY_KEY)).not.toBe(koText(CHANNEL_MARK_UNREAD_KEY));
  });

  it("진행 낱말은 「명사 + 중」이다(프리플라이트 분류 11 이 재는 축)", () => {
    expect(koText(CHANNEL_MARK_UNREAD_BUSY_KEY)).not.toMatch(/하는 중$/);
    expect(koText(CHANNEL_MARK_UNREAD_BUSY_KEY).endsWith("중")).toBe(true);
  });

  it("실패 문장은 그 자리에서 다음 행동을 준다", () => {
    expect(koText(CHANNEL_MARK_UNREAD_FAILURE_KEY)).toContain("다시 시도");
  });

  it("DM 숨기기는 삭제도 나가기도 아니라 목록에서 숨기는 것이라고 말한다", () => {
    expect(koText(DM_CLOSE_KEY)).toBe("목록에서 숨기기");
    expect(koText(DM_CLOSE_KEY)).not.toContain("삭제");
    expect(koText(DM_CLOSE_KEY)).not.toContain("닫");
    expect(koText(DM_CLOSE_KEY)).not.toContain("나가기");
  });

  it("호버 X 의 이름은 어느 대화인지 말한다(행의 링크 이름 꼴: 이름, 뜻)", () => {
    expect(refText(dmCloseButtonRef("이도현"))).toBe("이도현, 목록에서 숨기기");
    expect(refText(dmCloseButtonRef("하윤의 Claude"))).toBe("하윤의 Claude, 목록에서 숨기기");
  });
});
