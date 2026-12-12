// =============================================================================
// Closed channel icon rules and shared tables (ADR-0225 addendum 2026-11-30
// I1-I3, #6548, #6599).
//
// Pure TypeScript mirror of `server-rust/crates/momo-messaging/src/channel_icon.rs`.
// The single source of truth is `docs/api/channel-icon.vectors.json`;
// `__fixtures__/channel-icon.vectors.json` is this package's byte-identical copy
// and `icon.test.ts` verifies both byte parity and every vector row.
//
// Zero platform APIs, zero UI, and zero runtime dependencies so web, desktop,
// and React Native (Hermes) run the exact same tables regardless of engine
// Unicode version.
// =============================================================================

/** Maximum UTF-8 byte length of one compact channel icon JSON object (ADR-0225 I1, I3). */
export const CHANNEL_ICON_MAX_BYTES = 256;

/** Maximum UTF-8 byte length of one emoji sequence in `{"kind":"emoji","value":...}`. */
export const CHANNEL_ICON_EMOJI_MAX_BYTES = 32;

/** Maximum ASCII character length of a curated icon name in `{"kind":"icon","name":...}`. */
export const CHANNEL_ICON_NAME_MAX_CHARS = 40;

/** The six theme color roles accepted by `{"kind":"icon","tone":...}` (ADR-0225 I1). */
export const CHANNEL_ICON_TONES = [
  "default",
  "signal",
  "agent",
  "ok",
  "warn",
  "danger",
] as const;

export type ChannelIconTone = (typeof CHANNEL_ICON_TONES)[number];

/** Curated icon name allowlist shared with the personal sidebar icon set (#4260).
 *  Empty until that set lands; lock/shield/key family names are never admitted. */
export const CHANNEL_ICON_NAME_ALLOWLIST: readonly string[] = [];

/** Icon name families permanently excluded from `CHANNEL_ICON_NAME_ALLOWLIST`. */
export const CHANNEL_ICON_FORBIDDEN_NAME_FAMILIES = [
  "lock",
  "unlock",
  "padlock",
  "shield",
  "key",
] as const;

/** Lock / key / shield lookalike emoji base code points refused in any sequence
 *  (bare, VS16, or ZWJ-joined) so a public channel cannot masquerade as private
 *  or security-marked (ADR-0225 I1, #6548, #6599). Sorted ascending. */
export const CHANNEL_ICON_LOCK_EMOJI_CODEPOINTS: readonly number[] = [
  0x1f50f, // lock with ink pen
  0x1f510, // closed lock with key
  0x1f511, // key
  0x1f512, // locked
  0x1f513, // unlocked
  0x1f5dd, // old key
  0x1f6e1, // shield
];

const LOCK_EMOJI_CODEPOINT_SET = new Set<number>(CHANNEL_ICON_LOCK_EMOJI_CODEPOINTS);

/** Exact closed lock / key / shield lookalike reject list (7 base + 7 VS16 = 14),
 *  byte-for-byte equal to `docs/api/channel-icon.vectors.json`. */
export const CHANNEL_ICON_LOCK_EMOJI_REJECT_LIST: readonly string[] = [
  "\u{1F512}",
  "\u{1F512}\u{FE0F}",
  "\u{1F510}",
  "\u{1F510}\u{FE0F}",
  "\u{1F50F}",
  "\u{1F50F}\u{FE0F}",
  "\u{1F513}",
  "\u{1F513}\u{FE0F}",
  "\u{1F511}",
  "\u{1F511}\u{FE0F}",
  "\u{1F5DD}",
  "\u{1F5DD}\u{FE0F}",
  "\u{1F6E1}",
  "\u{1F6E1}\u{FE0F}",
];

/** Closed 3-item set of accepted Black Flag subdivision tag sequences
 *  (England `gbeng`, Scotland `gbsct`, Wales `gbwls`; ADR-0225 I1, #6599).
 *  Every other tag sequence (including uppercase, punctuation, or space tags)
 *  is refused to close invisible-text smuggling. */
export const CHANNEL_ICON_ALLOWED_TAG_FLAGS: readonly string[] = [
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", // England (gbeng)
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}", // Scotland (gbsct)
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}", // Wales (gbwls)
];

const ALLOWED_TAG_FLAG_SET = new Set<string>(CHANNEL_ICON_ALLOWED_TAG_FLAGS);
const LOCK_EMOJI_REJECT_SET = new Set<string>(CHANNEL_ICON_LOCK_EMOJI_REJECT_LIST);
const ICON_TONE_SET = new Set<string>(CHANNEL_ICON_TONES);
const ICON_ALLOWLIST_SET = new Set<string>(CHANNEL_ICON_NAME_ALLOWLIST);

/** Unicode version of `CHANNEL_ICON_EXTENDED_PICTOGRAPHIC_RANGES`. */
export const CHANNEL_ICON_UNICODE_VERSION = "17.0.0";

/** Unicode 17.0.0 `Extended_Pictographic` inclusive scalar ranges (156 merged
 *  ranges, 2,848 code points — identical to Rust `channel_icon.rs`). */
export const CHANNEL_ICON_EXTENDED_PICTOGRAPHIC_RANGES: readonly (readonly [number, number])[] = [
  [0x00a9, 0x00a9],
  [0x00ae, 0x00ae],
  [0x203c, 0x203c],
  [0x2049, 0x2049],
  [0x2122, 0x2122],
  [0x2139, 0x2139],
  [0x2194, 0x2199],
  [0x21a9, 0x21aa],
  [0x231a, 0x231b],
  [0x2328, 0x2328],
  [0x23cf, 0x23cf],
  [0x23e9, 0x23f3],
  [0x23f8, 0x23fa],
  [0x24c2, 0x24c2],
  [0x25aa, 0x25ab],
  [0x25b6, 0x25b6],
  [0x25c0, 0x25c0],
  [0x25fb, 0x25fe],
  [0x2600, 0x2604],
  [0x260e, 0x260e],
  [0x2611, 0x2611],
  [0x2614, 0x2615],
  [0x2618, 0x2618],
  [0x261d, 0x261d],
  [0x2620, 0x2620],
  [0x2622, 0x2623],
  [0x2626, 0x2626],
  [0x262a, 0x262a],
  [0x262e, 0x262f],
  [0x2638, 0x263a],
  [0x2640, 0x2640],
  [0x2642, 0x2642],
  [0x2648, 0x2653],
  [0x265f, 0x2660],
  [0x2663, 0x2663],
  [0x2665, 0x2666],
  [0x2668, 0x2668],
  [0x267b, 0x267b],
  [0x267e, 0x267f],
  [0x2692, 0x2697],
  [0x2699, 0x2699],
  [0x269b, 0x269c],
  [0x26a0, 0x26a1],
  [0x26a7, 0x26a7],
  [0x26aa, 0x26ab],
  [0x26b0, 0x26b1],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26c8, 0x26c8],
  [0x26ce, 0x26cf],
  [0x26d1, 0x26d1],
  [0x26d3, 0x26d4],
  [0x26e9, 0x26ea],
  [0x26f0, 0x26f5],
  [0x26f7, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2702, 0x2702],
  [0x2705, 0x2705],
  [0x2708, 0x270d],
  [0x270f, 0x270f],
  [0x2712, 0x2712],
  [0x2714, 0x2714],
  [0x2716, 0x2716],
  [0x271d, 0x271d],
  [0x2721, 0x2721],
  [0x2728, 0x2728],
  [0x2733, 0x2734],
  [0x2744, 0x2744],
  [0x2747, 0x2747],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2763, 0x2764],
  [0x2795, 0x2797],
  [0x27a1, 0x27a1],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2934, 0x2935],
  [0x2b05, 0x2b07],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x3030, 0x3030],
  [0x303d, 0x303d],
  [0x3297, 0x3297],
  [0x3299, 0x3299],
  [0x1f004, 0x1f004],
  [0x1f02c, 0x1f02f],
  [0x1f094, 0x1f09f],
  [0x1f0af, 0x1f0b0],
  [0x1f0c0, 0x1f0c0],
  [0x1f0cf, 0x1f0d0],
  [0x1f0f6, 0x1f0ff],
  [0x1f170, 0x1f171],
  [0x1f17e, 0x1f17f],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f1ae, 0x1f1e5],
  [0x1f201, 0x1f20f],
  [0x1f21a, 0x1f21a],
  [0x1f22f, 0x1f22f],
  [0x1f232, 0x1f23a],
  [0x1f23c, 0x1f23f],
  [0x1f249, 0x1f25f],
  [0x1f266, 0x1f321],
  [0x1f324, 0x1f393],
  [0x1f396, 0x1f397],
  [0x1f399, 0x1f39b],
  [0x1f39e, 0x1f3f0],
  [0x1f3f3, 0x1f3f5],
  [0x1f3f7, 0x1f3fa],
  [0x1f400, 0x1f4fd],
  [0x1f4ff, 0x1f53d],
  [0x1f549, 0x1f54e],
  [0x1f550, 0x1f567],
  [0x1f56f, 0x1f570],
  [0x1f573, 0x1f57a],
  [0x1f587, 0x1f587],
  [0x1f58a, 0x1f58d],
  [0x1f590, 0x1f590],
  [0x1f595, 0x1f596],
  [0x1f5a4, 0x1f5a5],
  [0x1f5a8, 0x1f5a8],
  [0x1f5b1, 0x1f5b2],
  [0x1f5bc, 0x1f5bc],
  [0x1f5c2, 0x1f5c4],
  [0x1f5d1, 0x1f5d3],
  [0x1f5dc, 0x1f5de],
  [0x1f5e1, 0x1f5e1],
  [0x1f5e3, 0x1f5e3],
  [0x1f5e8, 0x1f5e8],
  [0x1f5ef, 0x1f5ef],
  [0x1f5f3, 0x1f5f3],
  [0x1f5fa, 0x1f64f],
  [0x1f680, 0x1f6c5],
  [0x1f6cb, 0x1f6d2],
  [0x1f6d5, 0x1f6e5],
  [0x1f6e9, 0x1f6e9],
  [0x1f6eb, 0x1f6f0],
  [0x1f6f3, 0x1f6ff],
  [0x1f7da, 0x1f7ff],
  [0x1f80c, 0x1f80f],
  [0x1f848, 0x1f84f],
  [0x1f85a, 0x1f85f],
  [0x1f888, 0x1f88f],
  [0x1f8ae, 0x1f8af],
  [0x1f8bc, 0x1f8bf],
  [0x1f8c2, 0x1f8cf],
  [0x1f8d9, 0x1f8ff],
  [0x1f90c, 0x1f93a],
  [0x1f93c, 0x1f945],
  [0x1f947, 0x1f9ff],
  [0x1fa58, 0x1fa5f],
  [0x1fa6e, 0x1faff],
  [0x1fc00, 0x1fffd],
];

export interface ChannelIconEmoji {
  kind: "emoji";
  value: string;
}

export interface ChannelIconPreset {
  kind: "icon";
  name: string;
  tone: ChannelIconTone;
}

export interface ChannelIconExpression {
  kind: "expression";
  id: string;
}

export type ChannelIcon =
  | ChannelIconEmoji
  | ChannelIconPreset
  | ChannelIconExpression;

export type ChannelIconEmojiVerdict =
  | "empty"
  | "tooLong"
  | "lockEmoji"
  | "invalidSequence";

export type ChannelIconEmojiJudgement =
  | { ok: true }
  | { ok: false; verdict: ChannelIconEmojiVerdict };

const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const CANONICAL_UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Measure UTF-8 byte length of a JS string without platform encoders. */
export function utf8ByteLength(raw: string): number {
  let bytes = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Decode a JS string into Unicode scalar values, returning `null` on lone surrogates. */
function decodeUnicodeScalars(raw: string): number[] | null {
  const cps: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= raw.length) return null;
      const next = raw.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return null;
      cps.push(((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000);
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return null;
    } else {
      cps.push(code);
    }
  }
  return cps;
}

/** Whether Unicode scalar value `cp` has `Extended_Pictographic=Yes` (Unicode 17.0.0). */
export function isExtendedPictographic(cp: number): boolean {
  let lo = 0;
  let hi = CHANNEL_ICON_EXTENDED_PICTOGRAPHIC_RANGES.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const range = CHANNEL_ICON_EXTENDED_PICTOGRAPHIC_RANGES[mid]!;
    if (cp < range[0]) {
      hi = mid - 1;
    } else if (cp > range[1]) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

function isSkinToneModifier(cp: number): boolean {
  return cp >= 0x1f3fb && cp <= 0x1f3ff;
}

function isValidEmojiSequence(raw: string, cps: readonly number[]): boolean {
  if (cps.length === 0) return false;
  const first = cps[0]!;

  // Form 1: Regional Indicator pair (exactly two RIs).
  if (isRegionalIndicator(first)) {
    return cps.length === 2 && isRegionalIndicator(cps[1]!);
  }

  // Form 2: Closed 3-item subdivision tag flags (England, Scotland, Wales only).
  if (ALLOWED_TAG_FLAG_SET.has(raw)) {
    return true;
  }

  // Form 3: Core / modifier / ZWJ sequence: `elem (ZWJ elem)*`.
  let i = 0;
  for (;;) {
    if (i >= cps.length) return false; // trailing ZWJ
    const base = cps[i]!;
    if (!isExtendedPictographic(base)) return false;
    i += 1;
    if (i < cps.length) {
      const next = cps[i]!;
      if (next === VS16 || isSkinToneModifier(next)) {
        i += 1;
      }
    }
    if (i === cps.length) return true;
    if (cps[i] === ZWJ) {
      i += 1;
      continue;
    }
    return false;
  }
}

/** Judge whether `raw` is one valid, non-lookalike channel icon emoji sequence
 *  (ADR-0225 I1, #6548, #6599). Mirrors `judge_channel_icon_emoji` in Rust. */
export function judgeChannelIconEmoji(raw: string): ChannelIconEmojiJudgement {
  if (raw.length === 0) {
    return { ok: false, verdict: "empty" };
  }
  if (utf8ByteLength(raw) > CHANNEL_ICON_EMOJI_MAX_BYTES) {
    return { ok: false, verdict: "tooLong" };
  }
  const cps = decodeUnicodeScalars(raw);
  if (cps === null || !isValidEmojiSequence(raw, cps)) {
    return { ok: false, verdict: "invalidSequence" };
  }
  if (
    LOCK_EMOJI_REJECT_SET.has(raw) ||
    cps.some((cp) => LOCK_EMOJI_CODEPOINT_SET.has(cp))
  ) {
    return { ok: false, verdict: "lockEmoji" };
  }
  return { ok: true };
}

/** Syntax fence for curated icon names: lowercase ASCII letters, digits, and
 *  internal single hyphens, 1..=40 characters (ADR-0225 I1). */
export function isValidChannelIconNameSyntax(raw: string): boolean {
  if (raw.length === 0 || raw.length > CHANNEL_ICON_NAME_MAX_CHARS) {
    return false;
  }
  const isAlnum = (code: number) =>
    (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
  if (!isAlnum(raw.charCodeAt(0)) || !isAlnum(raw.charCodeAt(raw.length - 1))) {
    return false;
  }
  let prevHyphen = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x2d) {
      if (prevHyphen) return false;
      prevHyphen = true;
    } else if (isAlnum(code)) {
      prevHyphen = false;
    } else {
      return false;
    }
  }
  return true;
}

export function isChannelIconTone(raw: string): raw is ChannelIconTone {
  return ICON_TONE_SET.has(raw);
}

/** Validate and parse a closed channel icon value. Returns `null` for any value
 *  outside the closed set, mirroring Rust `decode_channel_icon_column`. */
export function parseChannelIconValue(raw: unknown): ChannelIcon | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return null;
  }
  if (utf8ByteLength(serialized) > CHANNEL_ICON_MAX_BYTES) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  const kind = record.kind;
  if (typeof kind !== "string") {
    return null;
  }

  let parsed: ChannelIcon;
  if (kind === "emoji") {
    if (keys.length !== 2 || typeof record.value !== "string") {
      return null;
    }
    if (!judgeChannelIconEmoji(record.value).ok) {
      return null;
    }
    parsed = { kind: "emoji", value: record.value };
  } else if (kind === "icon") {
    if (
      keys.length !== 3 ||
      typeof record.name !== "string" ||
      typeof record.tone !== "string"
    ) {
      return null;
    }
    if (
      !isValidChannelIconNameSyntax(record.name) ||
      !isChannelIconTone(record.tone) ||
      !ICON_ALLOWLIST_SET.has(record.name)
    ) {
      return null;
    }
    parsed = { kind: "icon", name: record.name, tone: record.tone };
  } else if (kind === "expression") {
    if (keys.length !== 2 || typeof record.id !== "string") {
      return null;
    }
    if (!CANONICAL_UUID_RE.test(record.id)) {
      return null;
    }
    parsed = { kind: "expression", id: record.id.toLowerCase() };
  } else {
    return null;
  }

  if (utf8ByteLength(JSON.stringify(parsed)) > CHANNEL_ICON_MAX_BYTES) {
    return null;
  }
  return parsed;
}
