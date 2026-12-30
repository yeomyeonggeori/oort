// =============================================================================
// Messenger Map deterministic serializer, SHA-256, validator, and comparator
// (ADR-0230 D2, #6369).
//
// Pure TypeScript: zero platform APIs, zero UI, zero hardcoded copy.
// =============================================================================

import type {
  MessengerMapCategory,
  MessengerMapDiff,
  MessengerMapDocument,
  MessengerMapEntry,
  MessengerMapEntryDiff,
  MessengerMapIndexItem,
  MessengerMapPatternHit,
  MessengerMapTocCategory,
  MessengerMapValidateOptions,
  MessengerMapValidationCode,
  MessengerMapValidationIssue,
  MessengerMapValidationResult,
  RedactedMessengerMapPatternHit,
  RedactedMessengerMapValidationIssue,
} from "./types";

import { MESSENGER_MAP_SWITCHES } from "./switches";

const SAFE_MAP_PATH_RE = /^(?:commands|settings|tools|screens|help|news)(?:\/[A-Za-z0-9._-]+)+$/;

/**
 * Checks whether `path` is a closed in-map path (ADR-0230 D2-3).
 * Rejects OS paths, relative traversal (`..`, `.`), URLs, query strings, and control chars.
 */
export function isSafeMapPath(path: string): boolean {
  if (!SAFE_MAP_PATH_RE.test(path)) return false;
  const segments = path.split("/");
  return segments.every((segment) => segment !== "." && segment !== ".." && segment.length > 0);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deterministic JSON serialization with lexicographically sorted object keys.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pairs = keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(value[key])}`);
    return `{${pairs.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// ---- Pure TypeScript FIPS 180-4 SHA-256 (UTF-8) -----------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return Uint8Array.from(bytes);
}

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256Hex(input: string): string {
  const data = encodeUtf8(input);
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * Computes the canonical revision digest over the map's TOC categories, index items,
 * entries, registries, and unresolved sources.
 */
export function computeMapRevision(payload: {
  readonly schemaVersion: 1;
  readonly sourceType: "product_guide";
  readonly categories: readonly MessengerMapCategory[];
  readonly registries: MessengerMapDocument["registries"];
  readonly tocCategories: readonly MessengerMapTocCategory[];
  readonly indexItems: readonly MessengerMapIndexItem[];
  readonly entries: readonly MessengerMapEntry[];
  readonly unresolvedSources: MessengerMapDocument["unresolvedSources"];
}): string {
  return sha256Hex(canonicalJsonStringify(payload));
}

const KNOWN_SWITCHES: ReadonlySet<string> = new Set(MESSENGER_MAP_SWITCHES);

// ---- Validation (ADR-0230 D2 invariants) ------------------------------------

export function validateMessengerMap(
  doc: MessengerMapDocument,
  options: MessengerMapValidateOptions = {}
): MessengerMapValidationResult {
  const issues: MessengerMapValidationIssue[] = [];
  const push = (
    code: MessengerMapValidationCode,
    path: string | null,
    actual: string,
    location?: string
  ) => {
    issues.push(location ? { code, path, actual, location } : { code, path, actual });
  };

  if (doc.schemaVersion !== 1) {
    push("invalid_schema_version", null, String(doc.schemaVersion), "schemaVersion");
  }
  if (doc.sourceType !== "product_guide") {
    push("invalid_source_type", null, String(doc.sourceType), "sourceType");
  }

  const expectedRevision = computeMapRevision({
    schemaVersion: doc.schemaVersion,
    sourceType: doc.sourceType,
    categories: doc.categories,
    registries: doc.registries,
    tocCategories: doc.toc.categories,
    indexItems: doc.index.items,
    entries: doc.entries,
    unresolvedSources: doc.unresolvedSources,
  });

  if (doc.revision !== expectedRevision) {
    push("revision_mismatch", null, doc.revision, "revision");
  }
  if (doc.toc.revision !== doc.revision) {
    push("toc_revision_mismatch", null, doc.toc.revision, "toc.revision");
  }
  if (doc.index.revision !== doc.revision) {
    push("index_revision_mismatch", null, doc.index.revision, "index.revision");
  }

  const allowedFiles = options.allowedRegistryFiles;
  const entryByPath = new Map<string, MessengerMapEntry>();
  const countByCategory = new Map<MessengerMapCategory, number>();

  for (let entryIdx = 0; entryIdx < doc.entries.length; entryIdx += 1) {
    const entry = doc.entries[entryIdx];
    const entryPrefix = `entries[${entryIdx}]`;
    if (!isSafeMapPath(entry.path)) {
      push("unsafe_path", entry.path, entry.path, `${entryPrefix}.path`);
    }
    if (entryByPath.has(entry.path)) {
      push("duplicate_path", entry.path, entry.path, `${entryPrefix}.path`);
    }
    entryByPath.set(entry.path, entry);
    countByCategory.set(entry.category, (countByCategory.get(entry.category) ?? 0) + 1);

    if (entry.sources.length === 0) {
      push("missing_source", entry.path, "0", `${entryPrefix}.sources`);
    } else {
      for (let srcIdx = 0; srcIdx < entry.sources.length; srcIdx += 1) {
        const src = entry.sources[srcIdx];
        if (!src.file || !src.symbol) {
          push(
            "missing_source",
            entry.path,
            `${src.file}:${src.symbol}`,
            `${entryPrefix}.sources[${srcIdx}]`
          );
        } else if (allowedFiles && !allowedFiles.has(src.file)) {
          push(
            "unregistered_source_file",
            entry.path,
            src.file,
            `${entryPrefix}.sources[${srcIdx}].file`
          );
        }
      }
    }

    if (entry.status === "reserved" && entry.available) {
      push("reserved_marked_available", entry.path, "reserved", `${entryPrefix}.available`);
    }
    if (entry.status === "unavailable" && entry.available) {
      push("unavailable_marked_available", entry.path, "unavailable", `${entryPrefix}.available`);
    }
    if (entry.status === "live" && !entry.available) {
      push("live_marked_unavailable", entry.path, "live", `${entryPrefix}.available`);
    }

    if (entry.details.origin === "workspace_action") {
      if (
        entry.status === "live" &&
        entry.details.risk === "approval" &&
        (!entry.details.requiresApproval || !entry.details.requiredRole)
      ) {
        push("approval_condition_missing", entry.path, entry.details.risk, `${entryPrefix}.details`);
      }
      if (entry.status === "unavailable" && !entry.details.unavailableReason) {
        push(
          "approval_condition_missing",
          entry.path,
          "unavailable_reason",
          `${entryPrefix}.details`
        );
      }
    }

    if (entry.details.origin === "agent_port_tool") {
      if (
        entry.details.matrixVerified !== true ||
        !entry.details.matrixRowId ||
        entry.details.roles.length === 0 ||
        !entry.details.target ||
        !entry.details.approvalCondition
      ) {
        push("unverified_tool_entry", entry.path, entry.details.toolName, `${entryPrefix}.details`);
      }
    }
  }

  // Help and news (ADR-0230 증보 2026-12-30): a link leads somewhere, and a switch is one the server knows.
  for (let entryIdx = 0; entryIdx < doc.entries.length; entryIdx += 1) {
    const entry = doc.entries[entryIdx];
    const d = entry.details;
    if (d.origin === "help_topic") {
      for (const path of d.related) {
        if (!entryByPath.has(path)) {
          push("help_related_path_missing", entry.path, path, `entries[${entryIdx}].details.related`);
        }
      }
    }
    const requires =
      d.origin === "help_topic" ? d.requires : d.origin === "release_note" ? d.items.flatMap((item) => item.requires) : [];
    for (const name of requires) {
      if (!KNOWN_SWITCHES.has(name)) {
        push("unknown_switch", entry.path, name, `entries[${entryIdx}].details`);
      }
    }
  }

  // Permission matrix absence gate (ADR-0230 D1)
  if (options.expectPermissionMatrix === false) {
    const hasToolsCategory = doc.categories.includes("tools");
    const hasToolsToc = doc.toc.categories.some((item) => item.category === "tools");
    const hasToolsIndex = doc.index.items.some((item) => item.category === "tools");
    const hasToolsEntry = doc.entries.some((item) => item.category === "tools");
    if (hasToolsCategory || hasToolsToc || hasToolsIndex || hasToolsEntry) {
      push("tools_present_without_matrix", null, "tools", "categories");
    }
  }

  // TOC alignment
  const tocCategories = doc.toc.categories.map((item) => item.category);
  if (canonicalJsonStringify(tocCategories) !== canonicalJsonStringify(doc.categories)) {
    push("toc_category_mismatch", null, tocCategories.join(","), "toc.categories");
  }
  const actualCategories = [...countByCategory.keys()];
  const tocCategorySet = new Set(tocCategories);
  if (actualCategories.length !== tocCategorySet.size || actualCategories.some((cat) => !tocCategorySet.has(cat))) {
    push("toc_category_mismatch", null, actualCategories.join(","), "toc.categories");
  }
  for (let tocIdx = 0; tocIdx < doc.toc.categories.length; tocIdx += 1) {
    const item = doc.toc.categories[tocIdx];
    const actualCount = countByCategory.get(item.category) ?? 0;
    if (item.count !== actualCount) {
      push(
        "toc_count_mismatch",
        item.entryPoint,
        `${item.count}!=${actualCount}`,
        `toc.categories[${tocIdx}].count`
      );
    }
  }

  // Index <-> Entries alignment
  if (doc.index.items.length !== doc.entries.length) {
    push(
      "index_entries_mismatch",
      null,
      `${doc.index.items.length}!=${doc.entries.length}`,
      "index.items"
    );
  }
  const seenIndexPaths = new Set<string>();
  for (let indexIdx = 0; indexIdx < doc.index.items.length; indexIdx += 1) {
    const indexItem = doc.index.items[indexIdx];
    const indexPrefix = `index.items[${indexIdx}]`;
    if (!isSafeMapPath(indexItem.path)) {
      push("unsafe_path", indexItem.path, indexItem.path, `${indexPrefix}.path`);
    }
    if (seenIndexPaths.has(indexItem.path)) {
      push("duplicate_path", indexItem.path, indexItem.path, `${indexPrefix}.path`);
    }
    seenIndexPaths.add(indexItem.path);
    const entry = entryByPath.get(indexItem.path);
    if (!entry) {
      push("index_entries_mismatch", indexItem.path, "missing_entry", `${indexPrefix}.path`);
      continue;
    }
    if (
      indexItem.category !== entry.category ||
      indexItem.title !== entry.title ||
      indexItem.summary !== entry.summary ||
      indexItem.status !== entry.status ||
      indexItem.available !== entry.available
    ) {
      push("index_item_mismatch", indexItem.path, "field_mismatch", indexPrefix);
    }
  }
  for (let entryIdx = 0; entryIdx < doc.entries.length; entryIdx += 1) {
    const entry = doc.entries[entryIdx];
    if (!seenIndexPaths.has(entry.path)) {
      push("index_entries_mismatch", entry.path, "missing_index", `entries[${entryIdx}].path`);
    }
  }

  return {
    ok: issues.length === 0,
    issues,
  };
}

// ---- Bidirectional drift comparison (ADR-0230 threat model, AC2) ------------

const ENTRY_COMPARED_FIELDS = [
  "category",
  "id",
  "title",
  "summary",
  "status",
  "available",
  "sources",
  "details",
] as const;

export function compareMessengerMaps(
  expected: MessengerMapDocument,
  actual: MessengerMapDocument
): MessengerMapDiff {
  const expectedMap = new Map(expected.entries.map((entry) => [entry.path, entry]));
  const actualMap = new Map(actual.entries.map((entry) => [entry.path, entry]));

  const addedPaths: string[] = [];
  const removedPaths: string[] = [];
  const changedEntries: MessengerMapEntryDiff[] = [];

  for (const path of expectedMap.keys()) {
    if (!actualMap.has(path)) {
      removedPaths.push(path);
    }
  }
  for (const path of actualMap.keys()) {
    if (!expectedMap.has(path)) {
      addedPaths.push(path);
    }
  }

  for (const [path, expectedEntry] of expectedMap) {
    const actualEntry = actualMap.get(path);
    if (!actualEntry) continue;
    const fields: string[] = [];
    for (const field of ENTRY_COMPARED_FIELDS) {
      if (canonicalJsonStringify(expectedEntry[field]) !== canonicalJsonStringify(actualEntry[field])) {
        fields.push(field);
      }
    }
    if (fields.length > 0) {
      changedEntries.push({ path, fields });
    }
  }

  addedPaths.sort();
  removedPaths.sort();
  changedEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const revisionChanged = expected.revision !== actual.revision;
  const indexDrift = canonicalJsonStringify(expected.index) !== canonicalJsonStringify(actual.index);
  const tocDrift = canonicalJsonStringify(expected.toc) !== canonicalJsonStringify(actual.toc);
  const unresolvedDrift =
    canonicalJsonStringify(expected.unresolvedSources) !== canonicalJsonStringify(actual.unresolvedSources);
  const registriesDrift =
    canonicalJsonStringify(expected.registries) !== canonicalJsonStringify(actual.registries);

  const ok =
    !revisionChanged &&
    addedPaths.length === 0 &&
    removedPaths.length === 0 &&
    changedEntries.length === 0 &&
    !indexDrift &&
    !tocDrift &&
    !unresolvedDrift &&
    !registriesDrift;

  return {
    ok,
    revisionChanged,
    addedPaths,
    removedPaths,
    changedEntries,
    indexDrift,
    tocDrift,
    unresolvedDrift,
    registriesDrift,
  };
}

/**
 * Scans a serialized map document for any occurrence of synthetic forbidden
 * samples (secrets, member names, channel prose, runtime values). Case-insensitive.
 */
export function scanForForbiddenSamples(
  doc: MessengerMapDocument,
  samples: readonly string[]
): readonly string[] {
  const haystack = canonicalJsonStringify(doc).toLowerCase();
  const hits: string[] = [];
  for (const sample of samples) {
    if (!sample) continue;
    if (haystack.includes(sample.toLowerCase())) {
      hits.push(sample);
    }
  }
  return hits;
}

// Known gaps, left open on purpose (false positives would cost more than they
// catch; the map's own paths such as `commands/client/...` and API routes such
// as `/users/me` look the same): relative paths with no root, lowercase home
// shapes (`/users/...`), environment-variable shapes (`$HOME/...`,
// `%USERPROFILE%\...`), and editor address shapes (`vscode://file/...`). The
// map is built from fixed registries, so such values only appear if a registry
// entry itself carries them; `file://` and rooted OS paths are caught above.
const SUSPICIOUS_PATTERNS: readonly {
  readonly kind: MessengerMapPatternHit["kind"];
  readonly re: RegExp;
  readonly captureGroup?: 1;
}[] = [
  {
    kind: "absolute_path",
    captureGroup: 1,
    // Leading boundary avoids false positives on API/URL paths like `/api/v1/Users/x`
    // while catching file:// URIs, angle-bracketed paths, OS/FHS/macOS roots,
    // home shorthand (`~/`), Windows drive paths, and UNC shares.
    re: /(?:^|[\s"'`([{<>=:,;])((?:[Ff][Ii][Ll][Ee]:\/\/[^\s"'`)\]<>},;]+|(?:~\/|(?:\/Users|\/home|\/var|\/etc|\/tmp|\/private|\/Volumes|\/opt|\/root|\/usr|\/srv|\/mnt|\/proc|\/sys|\/run|\/dev|\/bin|\/sbin|\/lib|\/lib64|\/Applications|\/Library|\/System)\/|[A-Za-z]:\\|\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9.$_-]+)[^\s"'`)\]<>},;]*))/g,
  },
  {
    kind: "secret_prefix",
    re: /\b(?:sk-[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{8,}|xapp-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{16,}|A(?:K|S)IA[0-9A-Z]{16}|npm_[A-Za-z0-9]{16,}|oort_tok_[A-Za-z0-9_-]{6,}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})(?=$|[^A-Za-z0-9_-])/g,
  },
  {
    kind: "secret_prefix",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    kind: "email",
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
];

const SAFE_PATH_LABEL_RE = /^[A-Za-z0-9._:/-]{1,80}$/;
const SAFE_OBJECT_KEY_RE = /^[A-Za-z0-9_$-]{1,64}$/;
const SAFE_STRUCTURAL_LOCATION_RE = /^[A-Za-z0-9._[\]-]{1,120}$/;
const STRUCTURAL_INDEX_PREFIX_RE = /^(entries\[\d+\]|index\.items\[\d+\])(.*)$/;
const REDACT_PREFIX_MAX_CHARS = 3;

function hasSuspiciousPattern(text: string): boolean {
  for (const { re } of SUSPICIOUS_PATTERNS) {
    re.lastIndex = 0;
    if (re.exec(text) !== null) return true;
  }
  return false;
}

function isSafeDisplayMapPath(path: string): boolean {
  return isSafeMapPath(path) && path.length <= 80 && !hasSuspiciousPattern(path);
}

function safeItemLabel(item: unknown): string | null {
  if (!isPlainObject(item)) return null;
  const candidate =
    typeof item.id === "string"
      ? item.id
      : typeof item.path === "string"
        ? item.path
        : null;
  if (!candidate || !SAFE_PATH_LABEL_RE.test(candidate)) return null;
  if (hasSuspiciousPattern(candidate)) return null;
  return candidate;
}

function collectStringFields(
  value: unknown,
  fieldPath: string,
  out: Array<{ readonly path: string; readonly value: string }>
): void {
  if (typeof value === "string") {
    out.push({ path: fieldPath || "(document)", value });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      const label = safeItemLabel(item);
      const itemPath = label ? `${fieldPath}[${i}](${label})` : `${fieldPath}[${i}]`;
      collectStringFields(item, itemPath, out);
    }
    return;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const safeKey = SAFE_OBJECT_KEY_RE.test(key) && !hasSuspiciousPattern(key);
      const keySegment = safeKey ? key : `(key#${i})`;
      const childPath = fieldPath ? `${fieldPath}.${keySegment}` : keySegment;
      if (!safeKey) {
        out.push({ path: childPath, value: key });
      }
      collectStringFields(value[key], childPath, out);
    }
  }
}

/**
 * Redacts an arbitrary string to at most 3 leading characters and total
 * character length (shorter values always leave at least one character hidden).
 */
export function redactTextValue(value: string): {
  readonly prefix: string;
  readonly length: number;
} {
  const chars = Array.from(value);
  const length = chars.length;
  const prefixLen =
    length > REDACT_PREFIX_MAX_CHARS ? REDACT_PREFIX_MAX_CHARS : Math.max(0, length - 1);
  const prefix = chars.slice(0, prefixLen).join("");
  return { prefix, length };
}

/**
 * Redacts a suspicious-pattern hit so CLI/CI logs never echo the matched
 * value. Keeps kind, field path, at most 3 leading characters, and total
 * character length (shorter values always leave at least one character hidden).
 */
export function redactPatternHit(hit: MessengerMapPatternHit): RedactedMessengerMapPatternHit {
  const { prefix, length } = redactTextValue(hit.match);
  return {
    kind: hit.kind,
    path: hit.path,
    prefix,
    length,
  };
}

function safeValidationLocation(issue: MessengerMapValidationIssue): string {
  const structuralLoc =
    typeof issue.location === "string" &&
    SAFE_STRUCTURAL_LOCATION_RE.test(issue.location) &&
    !hasSuspiciousPattern(issue.location)
      ? issue.location
      : null;

  const safeLabel =
    issue.code !== "unsafe_path" && issue.path !== null && isSafeDisplayMapPath(issue.path)
      ? issue.path
      : null;

  if (structuralLoc) {
    if (safeLabel) {
      const match = STRUCTURAL_INDEX_PREFIX_RE.exec(structuralLoc);
      if (match) {
        return `${match[1]}(${safeLabel})${match[2]}`;
      }
    }
    return structuralLoc;
  }

  if (safeLabel) return safeLabel;
  if (issue.path === null) return "(document)";
  return "(redacted-path)";
}

/**
 * Redacts a validation issue so CLI/CI logs never echo raw unsafe paths,
 * unknown symbols, or arbitrary document values. Keeps code, safe structural
 * location, at most 3 leading characters, and total character length.
 */
export function redactValidationIssue(
  issue: MessengerMapValidationIssue
): RedactedMessengerMapValidationIssue {
  const { prefix, length } = redactTextValue(issue.actual);
  return {
    code: issue.code,
    path: safeValidationLocation(issue),
    prefix,
    length,
  };
}

function redactDiffPath(path: string): string {
  if (isSafeDisplayMapPath(path)) return path;
  const { prefix, length } = redactTextValue(path);
  return `${prefix}… (${length})`;
}

/**
 * Redacts any unsafe or suspicious map paths inside a diff before CLI logging.
 */
export function redactMessengerMapDiff(diff: MessengerMapDiff): MessengerMapDiff {
  return {
    ...diff,
    addedPaths: diff.addedPaths.map(redactDiffPath),
    removedPaths: diff.removedPaths.map(redactDiffPath),
    changedEntries: diff.changedEntries.map((entry) => ({
      ...entry,
      path: redactDiffPath(entry.path),
    })),
  };
}

/**
 * Pattern-based scan over all string values and unsafe object keys in a map
 * document for OS absolute paths, known secret/token prefixes, and emails.
 */
export function scanForSuspiciousPatterns(
  doc: MessengerMapDocument
): readonly MessengerMapPatternHit[] {
  const fields: Array<{ readonly path: string; readonly value: string }> = [];
  collectStringFields(doc, "", fields);
  const hits: MessengerMapPatternHit[] = [];
  for (const field of fields) {
    for (const { kind, re, captureGroup } of SUSPICIOUS_PATTERNS) {
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(field.value)) !== null) {
        const matched = captureGroup === 1 ? match[1] : match[0];
        if (matched) {
          hits.push({ kind, path: field.path, match: matched });
        }
      }
    }
  }
  return hits;
}
