import { describe, expect, it } from "vitest";
import emojiCatalog from "../emoji/emojiCatalog.json";
import {
  CHANNEL_ICON_ALLOWED_TAG_FLAGS,
  CHANNEL_ICON_EMOJI_MAX_BYTES,
  CHANNEL_ICON_EXTENDED_PICTOGRAPHIC_RANGES,
  CHANNEL_ICON_FORBIDDEN_NAME_FAMILIES,
  CHANNEL_ICON_LOCK_EMOJI_CODEPOINTS,
  CHANNEL_ICON_LOCK_EMOJI_REJECT_LIST,
  CHANNEL_ICON_MAX_BYTES,
  CHANNEL_ICON_NAME_ALLOWLIST,
  CHANNEL_ICON_NAME_MAX_CHARS,
  CHANNEL_ICON_TONES,
  CHANNEL_ICON_UNICODE_VERSION,
  isExtendedPictographic,
  isValidChannelIconNameSyntax,
  judgeChannelIconEmoji,
  parseChannelIconValue,
  utf8ByteLength,
  type ChannelIconEmojiVerdict,
} from "./icon";

// The contract under test is the server's (ADR-0225 addendum 2026-11-30 I1-I3,
// #6548, #6599). The rows live in `docs/api/channel-icon.vectors.json`; the
// core fixture copy is verified byte-for-byte equal to that file and pinned by
// SHA-256 so the server and core tables cannot drift apart.

interface NodeBytes {
  toString(encoding: string): string;
  [index: number]: number;
  length: number;
}
interface NodeForThisTest {
  readFileSync(path: string): NodeBytes;
  createHash(algorithm: string): {
    update(bytes: NodeBytes): { digest(encoding: string): string };
  };
  fileURLToPath(url: URL): string;
}
const nodeModule = (name: string): Promise<NodeForThisTest> =>
  import(/* @vite-ignore */ name) as Promise<NodeForThisTest>;
const { readFileSync } = await nodeModule("node:fs");
const { createHash } = await nodeModule("node:crypto");
const { fileURLToPath } = await nodeModule("node:url");

const FIXTURE_PATH: string = fileURLToPath(
  // eslint-disable-next-line no-restricted-syntax
  new URL("./__fixtures__/channel-icon.vectors.json", (import.meta as unknown as { url: string }).url)
);
const DOCS_VECTORS_PATH: string = fileURLToPath(
  // eslint-disable-next-line no-restricted-syntax
  new URL("../../../../../docs/api/channel-icon.vectors.json", (import.meta as unknown as { url: string }).url)
);

/** SHA-256 of `docs/api/channel-icon.vectors.json` — also pinned by Rust `channel_icon_vectors.rs`. */
const VECTORS_SHA256 =
  "1c99c63233c16bf78dfc4adc147781e0760ff469b710a550f5672ad19b30a0bf";

interface EmojiVectorCase {
  group: "accepted" | "refused";
  note: string;
  input: string;
  verdict: "ok" | ChannelIconEmojiVerdict;
}

interface ChannelIconVectors {
  version: number;
  unicodeVersionOfExpectedValues: string;
  maxValueBytes: number;
  maxEmojiBytes: number;
  maxIconNameChars: number;
  iconTones: string[];
  iconNameAllowlist: string[];
  forbiddenIconNameFamilies: string[];
  lockEmojiCodePoints: string[];
  lockEmojiRejectList: string[];
  allowedTagFlags: string[];
  emojiCases: EmojiVectorCase[];
}

const fixtureBytes = readFileSync(FIXTURE_PATH);
const docsBytes = readFileSync(DOCS_VECTORS_PATH);
const vectors = JSON.parse(fixtureBytes.toString("utf8")) as ChannelIconVectors;

const escapeInput = (input: string) =>
  JSON.stringify(input).replace(/[^\x20-\x7e]/g, (c) =>
    c.codePointAt(0)! > 0xffff
      ? `\\u{${c.codePointAt(0)!.toString(16)}}`
      : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );

describe("shared channel-icon vectors copy", () => {
  it("is byte-identical to docs/api/channel-icon.vectors.json, SHA-256 pinned, and ASCII only", () => {
    const fixtureSha = createHash("sha256").update(fixtureBytes).digest("hex");
    const docsSha = createHash("sha256").update(docsBytes).digest("hex");
    expect(fixtureSha).toBe(VECTORS_SHA256);
    expect(docsSha).toBe(VECTORS_SHA256);
    expect(fixtureBytes.length).toBe(docsBytes.length);
    let nonAscii = 0;
    for (let i = 0; i < fixtureBytes.length; i += 1) {
      expect(fixtureBytes[i]).toBe(docsBytes[i]);
      if (fixtureBytes[i]! > 0x7f) nonAscii += 1;
    }
    expect(nonAscii).toBe(0);
  });

  it("matches every core constant, lookalike reject table, and allowed tag-flag table", () => {
    expect(vectors.maxValueBytes).toBe(CHANNEL_ICON_MAX_BYTES);
    expect(vectors.maxEmojiBytes).toBe(CHANNEL_ICON_EMOJI_MAX_BYTES);
    expect(vectors.maxIconNameChars).toBe(CHANNEL_ICON_NAME_MAX_CHARS);
    expect(vectors.unicodeVersionOfExpectedValues).toBe(CHANNEL_ICON_UNICODE_VERSION);

    expect(vectors.iconTones).toEqual([...CHANNEL_ICON_TONES]);
    expect(vectors.iconTones).toHaveLength(6);

    expect(vectors.iconNameAllowlist).toEqual([...CHANNEL_ICON_NAME_ALLOWLIST]);
    expect(vectors.forbiddenIconNameFamilies).toEqual([...CHANNEL_ICON_FORBIDDEN_NAME_FAMILIES]);
    for (const name of CHANNEL_ICON_NAME_ALLOWLIST) {
      const lowered = name.toLowerCase();
      for (const family of CHANNEL_ICON_FORBIDDEN_NAME_FAMILIES) {
        expect(lowered.includes(family)).toBe(false);
      }
    }

    const expectedCps = CHANNEL_ICON_LOCK_EMOJI_CODEPOINTS.map(
      (cp) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`
    );
    expect(vectors.lockEmojiCodePoints).toEqual(expectedCps);
    expect(vectors.lockEmojiCodePoints).toHaveLength(7);

    expect(vectors.lockEmojiRejectList).toEqual([...CHANNEL_ICON_LOCK_EMOJI_REJECT_LIST]);
    expect(vectors.lockEmojiRejectList).toHaveLength(14);

    expect(vectors.allowedTagFlags).toEqual([...CHANNEL_ICON_ALLOWED_TAG_FLAGS]);
    expect(vectors.allowedTagFlags).toHaveLength(3);
  });

  it("carries unique inputs and covers all refusal reasons", () => {
    expect(vectors.emojiCases).toHaveLength(107);
    const seen = new Set(vectors.emojiCases.map((c) => c.input));
    expect(seen.size).toBe(vectors.emojiCases.length);
    const accepted = vectors.emojiCases.filter((c) => c.group === "accepted").length;
    const refused = vectors.emojiCases.filter((c) => c.group === "refused").length;
    expect([accepted, refused]).toEqual([33, 74]);

    for (const reason of ["empty", "tooLong", "lockEmoji", "invalidSequence"] as const) {
      expect(vectors.emojiCases.some((c) => c.verdict === reason)).toBe(true);
    }
  });
});

describe("judgeChannelIconEmoji against the shared vectors", () => {
  it.each(
    vectors.emojiCases.map((c, i) => [
      `${i + 1} ${c.verdict} ${c.note} (${escapeInput(c.input).slice(0, 48)})`,
      c,
    ] as const)
  )("%s", (_label, c) => {
    const judged = judgeChannelIconEmoji(c.input);
    if (c.group === "accepted") {
      expect(c.verdict).toBe("ok");
      expect(judged).toEqual({ ok: true });
      expect(parseChannelIconValue({ kind: "emoji", value: c.input })).toEqual({
        kind: "emoji",
        value: c.input,
      });
    } else {
      expect(c.verdict).not.toBe("ok");
      expect(judged).toEqual({ ok: false, verdict: c.verdict });
      expect(parseChannelIconValue({ kind: "emoji", value: c.input })).toBeNull();
    }
  });

  it("refuses every lookalike reject list entry as lockEmoji and accepts every allowed tag flag", () => {
    for (const entry of CHANNEL_ICON_LOCK_EMOJI_REJECT_LIST) {
      expect(judgeChannelIconEmoji(entry), escapeInput(entry)).toEqual({
        ok: false,
        verdict: "lockEmoji",
      });
    }
    for (const flag of CHANNEL_ICON_ALLOWED_TAG_FLAGS) {
      expect(judgeChannelIconEmoji(flag), escapeInput(flag)).toEqual({ ok: true });
    }
  });
});

describe("Extended_Pictographic range table and emojiCatalog.json parity", () => {
  it("keeps Extended_Pictographic ranges strictly sorted, disjoint, and matching 2,848 scalars", () => {
    expect(CHANNEL_ICON_EXTENDED_PICTOGRAPHIC_RANGES).toHaveLength(156);
    let total = 0;
    for (let i = 0; i < CHANNEL_ICON_EXTENDED_PICTOGRAPHIC_RANGES.length; i += 1) {
      const [lo, hi] = CHANNEL_ICON_EXTENDED_PICTOGRAPHIC_RANGES[i]!;
      expect(lo).toBeLessThanOrEqual(hi);
      total += hi - lo + 1;
      expect(isExtendedPictographic(lo)).toBe(true);
      expect(isExtendedPictographic(hi)).toBe(true);
      if (lo > 0) expect(isExtendedPictographic(lo - 1)).toBe(false);
      expect(isExtendedPictographic(hi + 1)).toBe(false);
      if (i > 0) {
        const [, prevHi] = CHANNEL_ICON_EXTENDED_PICTOGRAPHIC_RANGES[i - 1]!;
        expect(prevHi + 1).toBeLessThan(lo);
      }
    }
    expect(total).toBe(2848);
  });

  it("agrees with every entry in emojiCatalog.json (7 lookalikes, 12 keycaps, 3 tag flags)", () => {
    const metadata = emojiCatalog.metadata as Record<string, unknown>;
    const keys = Object.keys(metadata);
    expect(keys.length).toBeGreaterThan(2000);

    const lockSet = new Set(CHANNEL_ICON_LOCK_EMOJI_CODEPOINTS);
    let accepted = 0;
    let refusedTooLong = 0;
    let refusedKeycap = 0;
    let refusedLock = 0;

    for (const emoji of keys) {
      const isTooLong = utf8ByteLength(emoji) > CHANNEL_ICON_EMOJI_MAX_BYTES;
      const isKeycap = emoji.includes("\u{20E3}");
      const isLock = Array.from(emoji).some((ch) => lockSet.has(ch.codePointAt(0)!));
      const judged = judgeChannelIconEmoji(emoji);
      if (judged.ok) {
        expect(isTooLong || isKeycap || isLock, escapeInput(emoji)).toBe(false);
        accepted += 1;
      } else if (judged.verdict === "tooLong") {
        expect(isTooLong, escapeInput(emoji)).toBe(true);
        refusedTooLong += 1;
      } else if (judged.verdict === "lockEmoji") {
        expect(isLock, escapeInput(emoji)).toBe(true);
        refusedLock += 1;
      } else if (judged.verdict === "invalidSequence") {
        expect(isKeycap, escapeInput(emoji)).toBe(true);
        refusedKeycap += 1;
      } else {
        throw new Error(`unexpected verdict ${judged.verdict} for ${escapeInput(emoji)}`);
      }
    }

    expect(accepted).toBeGreaterThan(2000);
    expect(refusedKeycap).toBe(12);
    expect(refusedLock).toBe(7);
    expect(refusedTooLong).toBeGreaterThan(0);

    for (const flag of CHANNEL_ICON_ALLOWED_TAG_FLAGS) {
      expect(Object.prototype.hasOwnProperty.call(metadata, flag)).toBe(true);
    }
  });
});

describe("parseChannelIconValue closed-set enforcement", () => {
  const validUuid = "01950000-0000-7000-8000-000000000001";

  it("accepts closed emoji and canonical UUID expression values and normalizes UUID case", () => {
    expect(parseChannelIconValue({ kind: "emoji", value: "\u{1F680}" })).toEqual({
      kind: "emoji",
      value: "\u{1F680}",
    });
    expect(parseChannelIconValue({ kind: "expression", id: validUuid.toUpperCase() })).toEqual({
      kind: "expression",
      id: validUuid,
    });
  });

  it("refuses lone surrogates, outside-closed-set values, and over-256-byte objects", () => {
    expect(judgeChannelIconEmoji("\ud83d")).toEqual({ ok: false, verdict: "invalidSequence" });
    expect(judgeChannelIconEmoji("\ude80")).toEqual({ ok: false, verdict: "invalidSequence" });

    const invalidValues: unknown[] = [
      null,
      "<svg onload=alert(1)/>",
      "https://evil.test/a.png",
      [],
      { kind: "svg", value: "<svg/>" },
      { kind: "emoji", value: "\u{1F680}", extra: true },
      { kind: "emoji", value: "\u{1F511}" },
      { kind: "emoji", value: "\u{1F5DD}\u{FE0F}" },
      { kind: "emoji", value: "\u{1F6E1}\u{FE0F}" },
      { kind: "emoji", value: "\u{1F3F4}\u{E0075}\u{E0073}\u{E0074}\u{E0078}\u{E007F}" },
      { kind: "icon", name: "rocket", tone: "signal" },
      { kind: "icon", name: "rocket", tone: "#FF0000" },
      { kind: "expression", id: "not-a-uuid" },
      { kind: "expression", id: validUuid.replace(/-/g, "") },
      { kind: "expression", id: `urn:uuid:${validUuid}` },
      { kind: "emoji", value: "a".repeat(260) },
    ];
    for (const val of invalidValues) {
      expect(parseChannelIconValue(val)).toBeNull();
    }
  });

  it("validates curated icon name syntax", () => {
    for (const ok of ["a", "rocket", "arrow-up-2", "a".repeat(40)]) {
      expect(isValidChannelIconNameSyntax(ok)).toBe(true);
    }
    for (const bad of ["", "-a", "a-", "a--b", "Rocket", "a_b", "../lock", "a".repeat(41)]) {
      expect(isValidChannelIconNameSyntax(bad)).toBe(false);
    }
  });
});
