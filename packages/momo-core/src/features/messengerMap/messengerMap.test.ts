import { describe, expect, it } from "vitest";
import {
  CUSTOMIZE_ITEM_IDS,
  CUSTOMIZE_MAP,
  acceptsCustomizeValue,
  appearancePlace,
} from "../../design/customizeMap";
import { AI_EXTERNAL_ROWS, AI_HUB_SECTIONS } from "../ai/aiHubModel";
import {
  AGENT_SUGGESTABLE_COMMANDS,
  KNOWN_COMMAND_IDS,
  agentRoutingCommands,
  slashCommands,
} from "../commands/registry";
import { DEFAULT_PHONE_DELAY_SECS, PHONE_DELAY_OPTIONS } from "../settings/notificationPrefs";
import committedMapJson from "./generated/messengerMap.json";
import { buildMessengerMap } from "./builder";
import type { ExtractedRegistries, MessengerMapDocument } from "./types";
import {
  canonicalJsonStringify,
  compareMessengerMaps,
  isSafeMapPath,
  redactMessengerMapDiff,
  redactPatternHit,
  redactValidationIssue,
  scanForForbiddenSamples,
  scanForSuspiciousPatterns,
  sha256Hex,
  validateMessengerMap,
} from "./verify";

// Load Node built-ins dynamically in Vitest only (same pattern as timeline/cardLedger.test.ts).
const nodeModule = <T>(name: string) => import(/* @vite-ignore */ name) as Promise<T>;
const { spawnSync } = await nodeModule<{
  spawnSync(
    cmd: string,
    args: string[],
    options: { cwd?: string; encoding: "utf8"; env?: Record<string, string> }
  ): { status: number | null; stdout: string; stderr: string };
}>("node:child_process");
const { createHash } = await nodeModule<{
  createHash(alg: string): {
    update(data: string, encoding: "utf8"): { digest(encoding: "hex"): string };
  };
}>("node:crypto");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = await nodeModule<{
  existsSync(path: string): boolean;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  mkdtempSync(prefix: string): string;
  readFileSync(path: string, encoding: "utf8"): string;
  rmSync(path: string, options: { recursive: boolean; force: boolean }): void;
  symlinkSync(target: string, path: string): void;
  writeFileSync(path: string, data: string, encoding: "utf8"): void;
}>("node:fs");
const { tmpdir } = await nodeModule<{ tmpdir(): string }>("node:os");
const { dirname, join, resolve } = await nodeModule<{
  dirname(path: string): string;
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
}>("node:path");
const { pathToFileURL } = await nodeModule<{ pathToFileURL(path: string): URL }>("node:url");

function findRepoRoot(): string {
  let dir = resolve(".");
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, "packages/momo-core/package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Cannot locate repository root");
}

const REPO_ROOT = findRepoRoot();
const EXTRACTOR_PATH = join(REPO_ROOT, "packages/momo-core/scripts/lib/messengerMapExtractor.mjs");
const CLI_PATH = join(REPO_ROOT, "packages/momo-core/scripts/generate-messenger-map.mjs");
const COMMITTED_PATH = join(
  REPO_ROOT,
  "packages/momo-core/src/features/messengerMap/generated/messengerMap.json"
);

interface ExtractorModule {
  ALLOWED_REGISTRY_FILE_SET: ReadonlySet<string>;
  REGISTRY_FILES: Record<string, string>;
  countRustArrayElementsIndependent(source: string, constName: string): number;
  countTsArrayElementsIndependent(source: string, constName: string): number;
  extractAllRegistries(options?: {
    repoRoot?: string;
    fileOverrides?: Record<string, string>;
    permissionMatrixPath?: string | null;
    permissionMatrixOverride?: string | null;
  }): ExtractedRegistries;
  generateMessengerMap(options?: {
    repoRoot?: string;
    fileOverrides?: Record<string, string>;
    permissionMatrixPath?: string | null;
    permissionMatrixOverride?: string | null;
  }): {
    document: MessengerMapDocument;
    extracted: ExtractedRegistries;
    validation: ReturnType<typeof validateMessengerMap>;
    suspiciousPatterns: ReturnType<typeof scanForSuspiciousPatterns>;
    counts: Record<string, number>;
    json: string;
  };
  verifyIndependentCounts(args: {
    read: (relPath: string) => string;
    document: MessengerMapDocument;
    hasPermissionMatrix?: boolean;
    extracted?: ExtractedRegistries | null;
  }): {
    ok: boolean;
    issues: string[];
    counts: Record<string, number>;
  };
  verifySourcesExistInFiles(
    document: MessengerMapDocument,
    read: (relPath: string) => string,
    permissionMatrix?: ExtractedRegistries["permissionMatrix"]
  ): {
    ok: boolean;
    issues: string[];
  };
}

const extractor = (await import(/* @vite-ignore */ pathToFileURL(EXTRACTOR_PATH).href)) as ExtractorModule;
const COMMITTED_MAP = committedMapJson as unknown as MessengerMapDocument;

describe("Messenger Map primitives (SHA-256, canonical JSON, safe in-map paths)", () => {
  it("matches Node crypto SHA-256 on ASCII, Korean, and emoji inputs", () => {
    for (const sample of ["", "oort-messenger-map", "메신저 지도 · 명령 · 설정", "🚀✨"]) {
      const expected = createHash("sha256").update(sample, "utf8").digest("hex");
      expect(sha256Hex(sample), sample).toBe(expected);
    }
  });

  it("produces identical canonical JSON regardless of object key order", () => {
    const a = { b: 1, a: { y: true, x: [3, 2, 1] } };
    const b = { a: { x: [3, 2, 1], y: true }, b: 1 };
    expect(canonicalJsonStringify(a)).toBe(canonicalJsonStringify(b));
  });

  it("allows only closed in-map paths and rejects OS paths, traversal, and URLs", () => {
    const valid = [
      "commands/client/nav.inbox",
      "commands/action/invite.create",
      "settings/customize/theme",
      "settings/notifications/phoneDelaySecs",
      "tools/agent-port/oort_ping",
      "screens/ai/external/apps",
    ];
    for (const path of valid) {
      expect(isSafeMapPath(path), path).toBe(true);
    }

    const invalid = [
      "",
      "/",
      "/etc/passwd",
      "../etc/passwd",
      "commands/../secrets",
      "commands/./nav.inbox",
      "https://evil.example/guide",
      "file:///etc/hosts",
      "unknown/item",
      "commands/client/has space",
      "commands/client/id?query=1",
      "commands",
    ];
    for (const path of invalid) {
      expect(isSafeMapPath(path), path).toBe(false);
    }
  });
});

describe("AC 1: deterministic output, verified sources, zero unsourced descriptions", () => {
  it("generates byte-identical maps across two runs from the same registries", () => {
    const first = extractor.generateMessengerMap({ repoRoot: REPO_ROOT });
    const second = extractor.generateMessengerMap({ repoRoot: REPO_ROOT });

    expect(first.validation.ok).toBe(true);
    expect(second.validation.ok).toBe(true);
    expect(first.document.revision).toBe(second.document.revision);
    expect(first.json).toBe(second.json);
    expect(compareMessengerMaps(first.document, second.document).ok).toBe(true);

    // Pure TS builder produces the exact same revision and document even if extracted inputs arrive reversed
    const reversedInput: ExtractedRegistries = {
      ...first.extracted,
      registries: [...first.extracted.registries].reverse(),
      clientCommands: [...first.extracted.clientCommands].reverse(),
      workspaceActions: [...first.extracted.workspaceActions].reverse(),
      customizeSettings: [...first.extracted.customizeSettings].reverse(),
      screens: [...first.extracted.screens].reverse(),
    };
    const rebuilt = buildMessengerMap(reversedInput);
    expect(rebuilt.revision).toBe(first.document.revision);
    expect(compareMessengerMaps(first.document, rebuilt).ok).toBe(true);
  });

  it("matches the committed map byte-for-byte and passes the CLI --check gate", () => {
    const fresh = extractor.generateMessengerMap({ repoRoot: REPO_ROOT });
    const committedBytes = readFileSync(COMMITTED_PATH, "utf8");

    expect(committedBytes).toBe(fresh.json);
    expect(compareMessengerMaps(fresh.document, COMMITTED_MAP).ok).toBe(true);
    expect(
      validateMessengerMap(COMMITTED_MAP, {
        expectPermissionMatrix: false,
        allowedRegistryFiles: extractor.ALLOWED_REGISTRY_FILE_SET,
      }).ok
    ).toBe(true);

    const cli = spawnSync("node", [CLI_PATH, "--check"], {
      cwd: join(REPO_ROOT, "packages/momo-core"),
      encoding: "utf8",
    });
    expect(cli.status, cli.stderr).toBe(0);

    // Negative control: CLI --check must exit non-zero against a stale map file
    const staleDir = mkdtempSync(join(tmpdir(), "oort-map-stale-"));
    try {
      const stalePath = join(staleDir, "stale.json");
      const staleDoc: MessengerMapDocument = {
        ...COMMITTED_MAP,
        entries: COMMITTED_MAP.entries.map((entry, idx) =>
          idx === 0 ? { ...entry, title: "옛 제목" } : entry
        ),
      };
      writeFileSync(stalePath, `${JSON.stringify(staleDoc, null, 2)}\n`, "utf8");
      const staleCli = spawnSync("node", [CLI_PATH, "--check", "--out", stalePath], {
        cwd: join(REPO_ROOT, "packages/momo-core"),
        encoding: "utf8",
      });
      expect(staleCli.status).toBe(1);
      expect(staleCli.stderr).toContain("DRIFT");
    } finally {
      rmSync(staleDir, { recursive: true, force: true });
    }
  });

  it("verifies every public entry points to an existing source file and symbol without line numbers (0 unsourced)", () => {
    expect(COMMITTED_MAP.entries.length).toBeGreaterThan(0);
    const readRepoFile = (relPath: string): string => readFileSync(join(REPO_ROOT, relPath), "utf8");

    for (const entry of COMMITTED_MAP.entries) {
      expect(entry.sources.length, entry.path).toBeGreaterThan(0);
      for (const src of entry.sources) {
        expect(extractor.ALLOWED_REGISTRY_FILE_SET.has(src.file), `${entry.path} -> ${src.file}`).toBe(true);
        expect(src.symbol.trim().length, `${entry.path} empty symbol`).toBeGreaterThan(0);
        expect("line" in src, `${entry.path} must not embed line number`).toBe(false);
      }
    }

    const symbolCheck = extractor.verifySourcesExistInFiles(COMMITTED_MAP, readRepoFile);
    expect(symbolCheck.ok, symbolCheck.issues.join("\n")).toBe(true);

    // Negative control: forging a nonexistent symbol in an allowed file must fail verification
    const forgedSymbolDoc: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) =>
        idx === 0
          ? {
              ...entry,
              sources: [
                {
                  file: extractor.REGISTRY_FILES.serverActions,
                  symbol: "ACTIONS:nonexistent.phantom.action",
                },
              ],
            }
          : entry
      ),
    };
    const forgedCheck = extractor.verifySourcesExistInFiles(forgedSymbolDoc, readRepoFile);
    expect(forgedCheck.ok).toBe(false);
    expect(forgedCheck.issues.some((msg) => msg.includes("nonexistent.phantom.action"))).toBe(true);
  });

  it("matches @momo/core runtime registries 1:1 (commands, customizeMap, notifications, AI hub)", () => {
    const clientEntries = COMMITTED_MAP.entries.filter((e) => e.details.origin === "client_command");
    expect(new Set(clientEntries.map((e) => e.id))).toEqual(new Set(KNOWN_COMMAND_IDS));

    const suggestableInMap = clientEntries
      .filter((e) => e.details.origin === "client_command" && e.details.agentSuggestable)
      .map((e) => e.id);
    expect(new Set(suggestableInMap)).toEqual(new Set(AGENT_SUGGESTABLE_COMMANDS.map((c) => c.id)));

    const slashInRuntime = slashCommands();
    for (const cmd of slashInRuntime) {
      const entry = clientEntries.find((e) => e.id === cmd.id);
      expect(entry, cmd.id).toBeDefined();
      if (entry && entry.details.origin === "client_command") {
        expect(entry.details.slash?.name).toBe(cmd.slash?.name);
        expect(entry.details.slash?.aliases).toEqual(cmd.slash?.aliases);
        expect(entry.details.slash?.args.map((a) => a.value)).toEqual(
          cmd.slash?.args.map((a) => a.value)
        );
      }
    }

    const customizeEntries = COMMITTED_MAP.entries.filter((e) => e.details.origin === "customize_map");
    expect(new Set(customizeEntries.map((e) => e.id))).toEqual(new Set(CUSTOMIZE_ITEM_IDS));
    for (const id of CUSTOMIZE_ITEM_IDS) {
      const runtimeItem = CUSTOMIZE_MAP[id];
      const mapEntry = customizeEntries.find((e) => e.id === id);
      expect(mapEntry, id).toBeDefined();
      if (!mapEntry || mapEntry.details.origin !== "customize_map") continue;
      expect(mapEntry.status, id).toBe(runtimeItem.status);
      expect(mapEntry.available, id).toBe(runtimeItem.status === "live");
      expect(mapEntry.details.section, id).toBe(runtimeItem.settings);
      expect(mapEntry.details.card, id).toBe(appearancePlace(id)?.card ?? null);
      expect(mapEntry.details.scope, id).toEqual(runtimeItem.scope);
      expect(mapEntry.details.agent, id).toBe(runtimeItem.agent);

      // Every choice option listed in the map must be accepted by acceptsCustomizeValue
      if (mapEntry.details.shape?.kind === "choice" && "shape" in runtimeItem && runtimeItem.shape) {
        for (const opt of mapEntry.details.shape.options) {
          expect(acceptsCustomizeValue(runtimeItem.shape, opt, "outside"), `${id}:${opt}`).toBe(true);
        }
      }
      if (mapEntry.details.shape?.kind === "themeRef" && "shape" in runtimeItem && runtimeItem.shape) {
        for (const tid of [
          ...mapEntry.details.shape.firstPartyIds,
          ...mapEntry.details.shape.catalogIds,
        ]) {
          expect(acceptsCustomizeValue(runtimeItem.shape, tid, "outside"), `${id}:${tid}`).toBe(true);
        }
      }
    }

    const notifEntry = COMMITTED_MAP.entries.find((e) => e.path === "settings/notifications/phoneDelaySecs");
    expect(notifEntry).toBeDefined();
    if (notifEntry && notifEntry.details.origin === "notification_prefs") {
      expect(notifEntry.details.shape.options).toEqual([...PHONE_DELAY_OPTIONS]);
      expect(notifEntry.details.defaultValue).toBe(DEFAULT_PHONE_DELAY_SECS);
    }

    const aiSectionPaths = new Set(
      COMMITTED_MAP.entries
        .filter((e) => e.details.origin === "ai_hub")
        .map((e) => e.details.origin === "ai_hub" ? e.details.route : null)
    );
    expect(aiSectionPaths).toEqual(new Set(AI_HUB_SECTIONS.map((s) => s.path)));

    const aiExternalRoutes = new Set(
      COMMITTED_MAP.entries
        .filter((e) => e.details.origin === "ai_external")
        .map((e) => (e.details.origin === "ai_external" ? e.details.route : null))
    );
    expect(aiExternalRoutes).toEqual(
      new Set(AI_EXTERNAL_ROWS.filter((r) => r.path !== null).map((r) => r.path))
    );
  });
});

describe("AC 2: drift detection on registry mutation, recovery after rebuild, and invariant guards", () => {
  it("fails against stale map when a client command title changes and passes after regeneration", () => {
    const file = extractor.REGISTRY_FILES.commandsRegistry;
    const original = readFileSync(join(REPO_ROOT, file), "utf8");
    const mutated = original.replace('title: "인박스",', 'title: "받은편지함",');
    expect(mutated).not.toBe(original);

    const updated = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: { [file]: mutated },
    });
    expect(updated.validation.ok).toBe(true);

    const staleDiff = compareMessengerMaps(updated.document, COMMITTED_MAP);
    expect(staleDiff.ok).toBe(false);
    expect(staleDiff.revisionChanged).toBe(true);
    expect(staleDiff.changedEntries.some((c) => c.path === "commands/client/nav.inbox")).toBe(true);

    // Regenerated map matches the updated registry
    const regenerated = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: { [file]: mutated },
    });
    expect(compareMessengerMaps(updated.document, regenerated.document).ok).toBe(true);
  });

  it("fails against stale map when a command is removed and reports removedPaths", () => {
    const file = extractor.REGISTRY_FILES.commandsRegistry;
    const original = readFileSync(join(REPO_ROOT, file), "utf8");
    const targetBlock = `  {\n    id: "nav.drafts",\n    title: "초안",\n    titleKey: "drafts.nav.label",\n    group: "navigate",\n    kind: "navigate",\n    keywords: ["drafts"],\n    icon: "drafts",\n    testId: "switcher-drafts",\n    available: (env) => env.showDrafts,\n    run: navigateTo("/drafts", "초안"),\n  },`;
    expect(original.includes(targetBlock)).toBe(true);
    const mutated = original.replace(targetBlock, "");

    const updated = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: { [file]: mutated },
    });
    expect(updated.validation.ok).toBe(true);

    const diff = compareMessengerMaps(updated.document, COMMITTED_MAP);
    expect(diff.ok).toBe(false);
    expect(diff.addedPaths).toContain("commands/client/nav.drafts");
    expect(compareMessengerMaps(COMMITTED_MAP, updated.document).removedPaths).toContain(
      "commands/client/nav.drafts"
    );
  });

  it("fails against stale map when a server workspace action role changes", () => {
    const file = extractor.REGISTRY_FILES.serverActions;
    const original = readFileSync(join(REPO_ROOT, file), "utf8");
    const target =
      'id: ACTION_INVITE_CREATE,\n        title: "팀원 초대 링크 만들기",\n        summary: "역할과 사용 횟수, 만료를 정해 초대 링크를 하나 만들어요.",\n        risk: Risk::Approval,\n        required_role: RequiredRole::Admin,';
    const replacement =
      'id: ACTION_INVITE_CREATE,\n        title: "팀원 초대 링크 만들기",\n        summary: "역할과 사용 횟수, 만료를 정해 초대 링크를 하나 만들어요.",\n        risk: Risk::Approval,\n        required_role: RequiredRole::WorkspaceOperator,';
    expect(original.includes(target)).toBe(true);

    const updated = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: { [file]: original.replace(target, replacement) },
    });
    expect(updated.validation.ok).toBe(true);

    const diff = compareMessengerMaps(updated.document, COMMITTED_MAP);
    expect(diff.ok).toBe(false);
    expect(diff.changedEntries.some((c) => c.path === "commands/action/invite.create")).toBe(true);
  });

  it("fails against stale map when a customize setting option or notification option changes", () => {
    const densityFile = extractor.REGISTRY_FILES.density;
    const densityOriginal = readFileSync(join(REPO_ROOT, densityFile), "utf8");
    const densityMutated = densityOriginal.replace(
      '["compact", "comfortable", "spacious"]',
      '["compact", "comfortable", "spacious", "ultra"]'
    );
    expect(densityMutated).not.toBe(densityOriginal);

    const densityUpdated = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: { [densityFile]: densityMutated },
    });
    const densityDiff = compareMessengerMaps(densityUpdated.document, COMMITTED_MAP);
    expect(densityDiff.ok).toBe(false);
    expect(densityDiff.changedEntries.some((c) => c.path === "settings/customize/density")).toBe(true);

    const notifFile = extractor.REGISTRY_FILES.notificationPrefs;
    const notifOriginal = readFileSync(join(REPO_ROOT, notifFile), "utf8");
    const notifMutated = notifOriginal.replace("[0, 60, 300]", "[0, 60, 180, 300]");
    expect(notifMutated).not.toBe(notifOriginal);

    const notifUpdated = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: { [notifFile]: notifMutated },
    });
    const notifDiff = compareMessengerMaps(notifUpdated.document, COMMITTED_MAP);
    expect(notifDiff.ok).toBe(false);
    expect(
      notifDiff.changedEntries.some((c) => c.path === "settings/notifications/phoneDelaySecs")
    ).toBe(true);
  });

  it("fails against stale map when a screen label changes in settingsNav", () => {
    const file = extractor.REGISTRY_FILES.settingsNav;
    const original = readFileSync(join(REPO_ROOT, file), "utf8");
    const mutated = original.replace(
      '{ id: "appearance", labelKey: "settings.navD.sectionAppearance",',
      '{ id: "appearance", label: "꾸미기",'
    );
    expect(mutated).not.toBe(original);

    const updated = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: { [file]: mutated },
    });
    const diff = compareMessengerMaps(updated.document, COMMITTED_MAP);
    expect(diff.ok).toBe(false);
    expect(diff.changedEntries.some((c) => c.path === "screens/settings/appearance")).toBe(true);
  });

  it("rejects reserved settings marked available, mixed index/body revisions, unsourced entries, and unsafe paths", () => {
    // 1. Reserved setting marked available
    const forgedReserved: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry) =>
        entry.path === "settings/customize/bubble" ? { ...entry, available: true } : entry
      ),
    };
    const reservedCheck = validateMessengerMap(forgedReserved);
    expect(reservedCheck.ok).toBe(false);
    expect(reservedCheck.issues.some((i) => i.code === "reserved_marked_available")).toBe(true);

    // 2. Index revision stale while body is current
    const staleIndexRev: MessengerMapDocument = {
      ...COMMITTED_MAP,
      index: {
        ...COMMITTED_MAP.index,
        revision: "0".repeat(64),
      },
    };
    const indexRevCheck = validateMessengerMap(staleIndexRev);
    expect(indexRevCheck.ok).toBe(false);
    expect(indexRevCheck.issues.some((i) => i.code === "index_revision_mismatch")).toBe(true);

    // 3. Body entry mutated while index keeps old title
    const staleBodyOnly: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) =>
        idx === 0 ? { ...entry, title: "다른 제목" } : entry
      ),
    };
    const bodyCheck = validateMessengerMap(staleBodyOnly);
    expect(bodyCheck.ok).toBe(false);
    expect(bodyCheck.issues.some((i) => i.code === "index_item_mismatch")).toBe(true);
    expect(bodyCheck.issues.some((i) => i.code === "revision_mismatch")).toBe(true);

    // 4. Entry with zero sources
    const unsourced: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) =>
        idx === 0 ? { ...entry, sources: [] } : entry
      ),
    };
    const unsourcedCheck = validateMessengerMap(unsourced);
    expect(unsourcedCheck.ok).toBe(false);
    expect(unsourcedCheck.issues.some((i) => i.code === "missing_source")).toBe(true);

    // 5. Entry with unregistered source file
    const foreignSource: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) =>
        idx === 0
          ? { ...entry, sources: [{ file: "docs/handwritten-guide.md", symbol: "manual" }] }
          : entry
      ),
    };
    const foreignCheck = validateMessengerMap(foreignSource, {
      allowedRegistryFiles: extractor.ALLOWED_REGISTRY_FILE_SET,
    });
    expect(foreignCheck.ok).toBe(false);
    expect(foreignCheck.issues.some((i) => i.code === "unregistered_source_file")).toBe(true);

    // 6. Unsafe path outside map namespace
    const unsafePathDoc: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) =>
        idx === 0 ? { ...entry, path: "../etc/passwd" } : entry
      ),
    };
    const unsafeCheck = validateMessengerMap(unsafePathDoc);
    expect(unsafeCheck.ok).toBe(false);
    expect(unsafeCheck.issues.some((i) => i.code === "unsafe_path")).toBe(true);
  });
});

describe("ADR-0230 D1 permission matrix boundary (tools category)", () => {
  it("omits tools from categories, TOC, index, and entries when ADR-0229 matrix is absent", () => {
    expect(COMMITTED_MAP.categories).not.toContain("tools");
    expect(COMMITTED_MAP.toc.categories.some((c) => c.category === "tools")).toBe(false);
    expect(COMMITTED_MAP.index.items.some((i) => i.category === "tools")).toBe(false);
    expect(COMMITTED_MAP.entries.some((e) => e.category === "tools")).toBe(false);
    expect(
      COMMITTED_MAP.unresolvedSources.some(
        (u) => u.category === "tools" && u.reason === "permission_matrix_missing"
      )
    ).toBe(true);

    // Negative control: injecting a tools entry when expectPermissionMatrix is false must fail
    const injectedTools: MessengerMapDocument = {
      ...COMMITTED_MAP,
      categories: [...COMMITTED_MAP.categories, "tools"],
    };
    const check = validateMessengerMap(injectedTools, { expectPermissionMatrix: false });
    expect(check.ok).toBe(false);
    expect(check.issues.some((i) => i.code === "tools_present_without_matrix")).toBe(true);
  });

  it("includes only verified rows matching TOOL_CATALOG when a permission matrix exists, and catches permission drift", () => {
    const matrixFile = "docs/permissions/matrix.fixture.json";
    const matrixPayload = {
      schemaVersion: 1,
      rows: [
        {
          id: "perm.conversation.read",
          toolName: "oort_conversation_read",
          roles: ["owner", "admin", "member", "guest"],
          target: "approved_channel",
          approvalCondition: "none_read_only",
          verified: true,
          line: 10,
        },
        {
          id: "perm.action.propose",
          toolName: "oort_action_propose",
          roles: ["owner", "admin"],
          target: "workspace_action",
          approvalCondition: "human_approval_card_required",
          verified: true,
          line: 20,
        },
        {
          id: "perm.message.post.unverified",
          toolName: "oort_message_post",
          roles: ["owner", "admin", "member"],
          target: "approved_channel",
          approvalCondition: "none",
          verified: false,
          line: 30,
        },
        {
          id: "perm.ghost.tool",
          toolName: "oort_nonexistent_tool",
          roles: ["owner"],
          target: "workspace",
          approvalCondition: "none",
          verified: true,
          line: 40,
        },
      ],
    };

    const withMatrix = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      permissionMatrixPath: matrixFile,
      permissionMatrixOverride: JSON.stringify(matrixPayload),
    });

    expect(withMatrix.validation.ok).toBe(true);
    expect(withMatrix.document.categories).toContain("tools");
    expect(withMatrix.document.toc.categories.find((c) => c.category === "tools")?.count).toBe(2);

    const toolEntries = withMatrix.document.entries.filter((e) => e.category === "tools");
    expect(toolEntries.map((e) => e.id)).toEqual(["oort_action_propose", "oort_conversation_read"]);

    const readTool = toolEntries.find((e) => e.id === "oort_conversation_read");
    expect(readTool?.details.origin).toBe("agent_port_tool");
    if (readTool && readTool.details.origin === "agent_port_tool") {
      expect(readTool.details.requiredScope).toBe("messages:read");
      expect(readTool.details.roles).toEqual(["owner", "admin", "member", "guest"]);
      expect(readTool.details.approvalCondition).toBe("none_read_only");
      expect(readTool.details.matrixRowId).toBe("perm.conversation.read");
    }

    // Unverified and ghost rows are excluded from map entries and recorded in unresolvedSources
    expect(toolEntries.some((e) => e.id === "oort_message_post")).toBe(false);
    expect(toolEntries.some((e) => e.id === "oort_nonexistent_tool")).toBe(false);
    expect(
      withMatrix.document.unresolvedSources.some(
        (u) =>
          u.id === "tools.unverified.perm.message.post.unverified" &&
          u.reason === "permission_matrix_row_unverified"
      )
    ).toBe(true);
    expect(
      withMatrix.document.unresolvedSources.some(
        (u) =>
          u.id === "tools.unknown.perm.ghost.tool" &&
          u.reason === "permission_matrix_tool_not_in_catalog"
      )
    ).toBe(true);

    // Narrowing a role in the permission matrix must fail drift comparison against previous map
    const narrowedPayload = {
      ...matrixPayload,
      rows: matrixPayload.rows.map((row) =>
        row.id === "perm.conversation.read" ? { ...row, roles: ["owner", "admin"] } : row
      ),
    };
    const narrowed = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      permissionMatrixPath: matrixFile,
      permissionMatrixOverride: JSON.stringify(narrowedPayload),
    });
    const drift = compareMessengerMaps(narrowed.document, withMatrix.document);
    expect(drift.ok).toBe(false);
    expect(
      drift.changedEntries.some((c) => c.path === "tools/agent-port/oort_conversation_read")
    ).toBe(true);
  });
});

describe("AC 3: fixed product guide only — zero leakage of synthetic secrets, users, spaces, chats, or runtime values", () => {
  it("excludes all synthetic private/dynamic samples from TOC, index, entries, and unresolvedSources", () => {
    const syntheticSamples = [
      glue("sk-sy", "nth-s", "ecret", "-key-", "99481234"),
      "oort_tok_synth_bearer_99481",
      "synth-member-alpha-99481",
      "synth_handle_99481",
      "synth-workspace-private-99481",
      "synth-channel-confidential-99481",
      "synth-conversation-message-99481",
      "user:synth-personal-theme-99481",
      "SynthInstalledFont99481",
      "/Users/synth99481/private-wallpaper.png",
    ];

    // Dynamic per-agent commands exist in runtime helper, never in static map
    const dynamicCommands = agentRoutingCommands([
      {
        id: "synth-agent-99481",
        displayName: "synth-member-alpha-99481",
        handle: "synth_handle_99481",
      },
    ]);
    expect(dynamicCommands).toHaveLength(1);

    // Place synthetic secret/conversation/setting files in a temp dir and inject env vars
    const scratchDir = mkdtempSync(join(tmpdir(), "oort-map-synth-"));
    try {
      writeFileSync(
        join(scratchDir, ".env"),
        `OORT_SYNTH_API_KEY=${syntheticSamples[0]}\nOORT_SYNTH_TOKEN=${syntheticSamples[1]}\n`,
        "utf8"
      );
      writeFileSync(
        join(scratchDir, "workspace-state.json"),
        JSON.stringify({
          member: syntheticSamples[2],
          handle: syntheticSamples[3],
          workspace: syntheticSamples[4],
          channel: syntheticSamples[5],
          message: syntheticSamples[6],
          theme: syntheticSamples[7],
          font: syntheticSamples[8],
          wallpaper: syntheticSamples[9],
        }),
        "utf8"
      );

      const cli = spawnSync("node", [CLI_PATH, "--stdout"], {
        cwd: scratchDir,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
          OORT_SYNTH_SECRET: syntheticSamples[0],
          OORT_SYNTH_MEMBER: syntheticSamples[2],
          OORT_SYNTH_CHANNEL: syntheticSamples[5],
          OORT_SYNTH_MESSAGE: syntheticSamples[6],
          OORT_SYNTH_THEME: syntheticSamples[7],
        },
      });
      expect(cli.status, cli.stderr).toBe(0);
      const generatedFromPollutedEnv = JSON.parse(cli.stdout) as MessengerMapDocument;

      // Exact match with clean committed map
      expect(cli.stdout).toBe(readFileSync(COMMITTED_PATH, "utf8"));
      expect(compareMessengerMaps(COMMITTED_MAP, generatedFromPollutedEnv).ok).toBe(true);

      // Zero synthetic samples present anywhere in the output
      expect(scanForForbiddenSamples(generatedFromPollutedEnv, syntheticSamples)).toEqual([]);

      // Positive control: scanner catches a sample if injected
      const contaminated: MessengerMapDocument = {
        ...generatedFromPollutedEnv,
        entries: generatedFromPollutedEnv.entries.map((entry, idx) =>
          idx === 0 ? { ...entry, summary: `${entry.summary} ${syntheticSamples[0]}` } : entry
        ),
      };
      expect(scanForForbiddenSamples(contaminated, syntheticSamples)).toEqual([syntheticSamples[0]]);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it("passes pattern-based secret, absolute-path, and email scan on committed map and catches injected patterns (M2)", () => {
    expect(scanForSuspiciousPatterns(COMMITTED_MAP)).toEqual([]);

    const injected: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) => {
        if (idx === 0) return { ...entry, summary: "/Users/alice/private/photo.png" };
        if (idx === 1) return { ...entry, summary: glue("token ", "sk-li", "ve-98", "76543", "210ab", "cdef") };
        if (idx === 2) return { ...entry, summary: "contact alice@example.com" };
        return entry;
      }),
    };
    const hits = scanForSuspiciousPatterns(injected);
    expect(hits.map((h) => h.kind)).toEqual(["absolute_path", "secret_prefix", "email"]);
  });
});

describe("H1: line-number stability and skipping tools.rs when permission matrix is absent", () => {
  it("keeps map bytes and revision identical when unrelated comments or blank lines shift line numbers", () => {
    const actionsFile = extractor.REGISTRY_FILES.serverActions;
    const commandsFile = extractor.REGISTRY_FILES.commandsRegistry;
    const settingsFile = extractor.REGISTRY_FILES.settingsNav;

    const actionsOrig = readFileSync(join(REPO_ROOT, actionsFile), "utf8");
    const commandsOrig = readFileSync(join(REPO_ROOT, commandsFile), "utf8");
    const settingsOrig = readFileSync(join(REPO_ROOT, settingsFile), "utf8");
    const committedBytes = readFileSync(COMMITTED_PATH, "utf8");

    const shifted = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: {
        [actionsFile]: `// unrelated engine comment\n/* nested /* block */ comment */\n${actionsOrig}`,
        [commandsFile]: `\n${commandsOrig}`,
        [settingsFile]: `\n// unrelated web comment\n${settingsOrig}`,
      },
    });

    expect(shifted.validation.ok).toBe(true);
    expect(shifted.document.revision).toBe(COMMITTED_MAP.revision);
    expect(shifted.json).toBe(committedBytes);
    expect(compareMessengerMaps(COMMITTED_MAP, shifted.document).ok).toBe(true);

    // Real semantic change alongside the same line shift must still fail comparison
    const semanticWithShift = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: {
        [actionsFile]: `// unrelated engine comment\n${actionsOrig.replace(
          'required_role: RequiredRole::Admin,',
          'required_role: RequiredRole::WorkspaceOperator,'
        )}`,
        [commandsFile]: `\n${commandsOrig}`,
      },
    });
    expect(compareMessengerMaps(COMMITTED_MAP, semanticWithShift.document).ok).toBe(false);
  });

  it("never reads tools.rs when permission matrix is absent, and still parses it when matrix is present", () => {
    const toolsFile = extractor.REGISTRY_FILES.agentPortTools;
    let toolsReadCount = 0;
    const guardedOverrides: Record<string, string> = {};
    Object.defineProperty(guardedOverrides, toolsFile, {
      enumerable: true,
      get() {
        toolsReadCount += 1;
        throw new Error("tools.rs must not be read when permission matrix is absent");
      },
    });

    const withoutMatrix = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: guardedOverrides,
    });
    expect(toolsReadCount).toBe(0);
    expect(withoutMatrix.validation.ok).toBe(true);
    expect(withoutMatrix.json).toBe(readFileSync(COMMITTED_PATH, "utf8"));

    // Corrupted tools.rs must not break builds without a permission matrix
    const withBrokenToolsNoMatrix = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: { [toolsFile]: "NOT VALID RUST {{{ TOOL_CATALOG" },
    });
    expect(withBrokenToolsNoMatrix.validation.ok).toBe(true);

    // Once a permission matrix is supplied, broken tools.rs must fail loudly
    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [toolsFile]: "NOT VALID RUST {{{ TOOL_CATALOG" },
        permissionMatrixPath: "docs/permissions/matrix.fixture.json",
        permissionMatrixOverride: JSON.stringify({ schemaVersion: 1, rows: [] }),
      })
    ).toThrow(/TOOL_CATALOG/);
  });

  it("rejects --permission-matrix disk paths outside the repository root (L1)", () => {
    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        permissionMatrixPath: "../outside-repo-matrix.json",
      })
    ).toThrow(/inside repository root/);
  });
});

describe("H2: strict extraction (zero silent drops, zero raw enum leaks) and independent count cross-check", () => {
  it("throws when a settingsNav entry uses an unresolved imported constant for id", () => {
    const file = extractor.REGISTRY_FILES.settingsNav;
    const original = readFileSync(join(REPO_ROOT, file), "utf8");
    const mutated = `import { IMPORTED_APPEARANCE_ID } from "./externalIds";\n${original.replace(
      '{ id: "appearance", labelKey: "settings.navD.sectionAppearance",',
      '{ id: IMPORTED_APPEARANCE_ID, labelKey: "settings.navD.sectionAppearance",'
    )}`;
    expect(mutated).not.toBe(original);

    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [file]: mutated },
      })
    ).toThrow(/settingsNav\.ts.*SETTINGS_SECTIONS/);
  });

  it("throws when an ACTIONS element changes struct notation instead of silently dropping it", () => {
    const file = extractor.REGISTRY_FILES.serverActions;
    const original = readFileSync(join(REPO_ROOT, file), "utf8");
    const marker = "pub const ACTIONS: &[WorkspaceAction] = &[\n    WorkspaceAction {";
    expect(original.includes(marker)).toBe(true);

    const pathQualified = original.replace(
      marker,
      "pub const ACTIONS: &[WorkspaceAction] = &[\n    self::WorkspaceAction {"
    );
    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [file]: pathQualified },
      })
    ).toThrow(/actions\.rs.*ACTIONS/);

    const renamedStruct = original.replace(
      marker,
      "pub const ACTIONS: &[WorkspaceAction] = &[\n    ActionSpec {"
    );
    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [file]: renamedStruct },
      })
    ).toThrow(/actions\.rs.*ACTIONS/);
  });

  it("throws on unknown or wrapped Rust enum values instead of emitting raw expressions", () => {
    const file = extractor.REGISTRY_FILES.serverActions;
    const original = readFileSync(join(REPO_ROOT, file), "utf8");

    const wrappedRole = original.replace(
      "required_role: RequiredRole::Admin,",
      "required_role: role(RequiredRole::Admin),"
    );
    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [file]: wrappedRole },
      })
    ).toThrow(/Unknown RequiredRole value.*role\(RequiredRole::Admin\)/);

    const unknownRisk = original.replace("risk: Risk::Approval,", "risk: Risk::UnknownLevel,");
    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [file]: unknownRisk },
      })
    ).toThrow(/Unknown Risk value.*Risk::UnknownLevel/);

    const unknownProposer = original.replace(
      "proposers: Proposers::Any,",
      "proposers: Proposers::GuestsOnly,"
    );
    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [file]: unknownProposer },
      })
    ).toThrow(/Unknown Proposers value.*Proposers::GuestsOnly/);
  });

  it("throws when STATIC_COMMANDS wraps an entry in a helper call", () => {
    const file = extractor.REGISTRY_FILES.commandsRegistry;
    const original = readFileSync(join(REPO_ROOT, file), "utf8");
    const targetBlock = `  {\n    id: "nav.drafts",\n    title: "초안",\n    titleKey: "drafts.nav.label",\n    group: "navigate",\n    kind: "navigate",\n    keywords: ["drafts"],\n    icon: "drafts",\n    testId: "switcher-drafts",\n    available: (env) => env.showDrafts,\n    run: navigateTo("/drafts", "초안"),\n  },`;
    expect(original.includes(targetBlock)).toBe(true);
    const mutated = original.replace(targetBlock, `  wrapCommand(${targetBlock.slice(0, -1)}),`);

    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [file]: mutated },
      })
    ).toThrow(/STATIC_COMMANDS/);
  });

  it("independently cross-checks top-level counts for ACTIONS, DECLARED_NOT_EXECUTABLE, and SETTINGS_SECTIONS", () => {
    const readRepoFile = (relPath: string): string => readFileSync(join(REPO_ROOT, relPath), "utf8");
    const check = extractor.verifyIndependentCounts({
      read: readRepoFile,
      document: COMMITTED_MAP,
      hasPermissionMatrix: false,
    });
    expect(check.ok, check.issues.join("\n")).toBe(true);
    expect(check.counts.actionsExpected).toBe(check.counts.liveActionsActual);
    expect(check.counts.declaredExpected).toBe(check.counts.declaredActionsActual);
    expect(check.counts.settingsExpected).toBe(check.counts.settingsScreensActual);
    expect(
      check.counts.coveredSettingsCount +
        check.counts.unresolvedSettingsCount +
        check.counts.settingsLinkCount
    ).toBe(check.counts.settingsExpected);

    // Negative control 1: dropping one live action from the map must fail the independent count check
    const missingLiveAction: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.filter((e) => e.path !== "commands/action/invite.create"),
    };
    const liveDropCheck = extractor.verifyIndependentCounts({
      read: readRepoFile,
      document: missingLiveAction,
      hasPermissionMatrix: false,
    });
    expect(liveDropCheck.ok).toBe(false);
    expect(liveDropCheck.issues.some((i) => i.includes("ACTIONS count mismatch"))).toBe(true);

    // Negative control 2: dropping one DECLARED_NOT_EXECUTABLE action must fail
    const missingDeclared: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.filter((e) => e.path !== "commands/action/webhook.create"),
    };
    const declaredDropCheck = extractor.verifyIndependentCounts({
      read: readRepoFile,
      document: missingDeclared,
      hasPermissionMatrix: false,
    });
    expect(declaredDropCheck.ok).toBe(false);
    expect(declaredDropCheck.issues.some((i) => i.includes("DECLARED_NOT_EXECUTABLE count mismatch"))).toBe(true);

    // Negative control 3: dropping one SETTINGS_SECTIONS screen must fail
    const missingSettingsScreen: MessengerMapDocument = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.filter((e) => e.path !== "screens/settings/appearance"),
    };
    const settingsDropCheck = extractor.verifyIndependentCounts({
      read: readRepoFile,
      document: missingSettingsScreen,
      hasPermissionMatrix: false,
    });
    expect(settingsDropCheck.ok).toBe(false);
    expect(settingsDropCheck.issues.some((i) => i.includes("SETTINGS_SECTIONS"))).toBe(true);
  });
});

// 훑기 시험의 가짜 값은 조각을 이어 붙여 만든다 — 소스에 키 꼴 글자가 통째로 서지 않게(저장소 비밀 값 훑기와 부딪치지 않게).
const glue = (...parts: string[]): string => parts.join("");

describe("#6464 follow-up: scoped symbol check, CLI suspicious scan, symlink containment, and TS arrow-type counter", () => {
  it("rejects source symbols that appear only in comments, outside the container, or in another container", () => {
    const readRepoFile = (relPath: string): string => readFileSync(join(REPO_ROOT, relPath), "utf8");
    const withOverrides = (overrides: Record<string, string>) => (relPath: string) =>
      Object.prototype.hasOwnProperty.call(overrides, relPath) ? overrides[relPath] : readRepoFile(relPath);

    const replaceFirstSource = (file: string, symbol: string): MessengerMapDocument => ({
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) =>
        idx === 0 ? { ...entry, sources: [{ file, symbol }] } : entry
      ),
    });

    // 1. Rust comment-only symbol inside ACTIONS container must fail
    const actionsFile = extractor.REGISTRY_FILES.serverActions;
    const actionsOrig = readRepoFile(actionsFile);
    const actionsWithComment = actionsOrig.replace(
      "pub const ACTIONS: &[WorkspaceAction] = &[",
      'pub const ACTIONS: &[WorkspaceAction] = &[\n    // WorkspaceAction { id: "phantom.comment.action" },'
    );
    expect(actionsWithComment).not.toBe(actionsOrig);
    const rustCommentCheck = extractor.verifySourcesExistInFiles(
      replaceFirstSource(actionsFile, "ACTIONS:phantom.comment.action"),
      withOverrides({ [actionsFile]: actionsWithComment })
    );
    expect(rustCommentCheck.ok).toBe(false);

    // 2. Rust const declared outside ACTIONS (host.session.open is declared at top of actions.rs but not in ACTIONS)
    expect(actionsOrig).toContain('pub const ACTION_HOST_SESSION_OPEN: &str = "host.session.open";');
    const rustOutsideCheck = extractor.verifySourcesExistInFiles(
      replaceFirstSource(actionsFile, "ACTIONS:host.session.open"),
      readRepoFile
    );
    expect(rustOutsideCheck.ok).toBe(false);

    // 3. Rust symbol living in DECLARED_NOT_EXECUTABLE must not pass under ACTIONS
    const rustWrongContainerCheck = extractor.verifySourcesExistInFiles(
      replaceFirstSource(actionsFile, "ACTIONS:webhook.create"),
      readRepoFile
    );
    expect(rustWrongContainerCheck.ok).toBe(false);

    // 4. TS CUSTOMIZE_MAP comment-only key and nested property key must fail
    const customizeFile = extractor.REGISTRY_FILES.customizeMap;
    const customizeOrig = readRepoFile(customizeFile);
    const customizeWithComment = customizeOrig.replace(
      "export const CUSTOMIZE_MAP = {",
      'export const CUSTOMIZE_MAP = {\n  // phantomKey: { status: "live" },'
    );
    const customizeCommentCheck = extractor.verifySourcesExistInFiles(
      replaceFirstSource(customizeFile, "CUSTOMIZE_MAP.phantomKey"),
      withOverrides({ [customizeFile]: customizeWithComment })
    );
    expect(customizeCommentCheck.ok).toBe(false);

    const customizeNestedKeyCheck = extractor.verifySourcesExistInFiles(
      replaceFirstSource(customizeFile, "CUSTOMIZE_MAP.kind"),
      readRepoFile
    );
    expect(customizeNestedKeyCheck.ok).toBe(false);

    // 5. TS STATIC_COMMANDS comment-only member must fail
    const commandsFile = extractor.REGISTRY_FILES.commandsRegistry;
    const commandsOrig = readRepoFile(commandsFile);
    const commandsWithComment = commandsOrig.replace(
      "const STATIC_COMMANDS: readonly StaticCommand[] = [",
      'const STATIC_COMMANDS: readonly StaticCommand[] = [\n  // { id: "nav.phantom.comment" },'
    );
    const commandsCommentCheck = extractor.verifySourcesExistInFiles(
      replaceFirstSource(commandsFile, "STATIC_COMMANDS:nav.phantom.comment"),
      withOverrides({ [commandsFile]: commandsWithComment })
    );
    expect(commandsCommentCheck.ok).toBe(false);

    // 6. TS SETTINGS_SECTIONS member commented out inside array (while const updatesRow still exists outside) must fail
    const settingsFile = extractor.REGISTRY_FILES.settingsNav;
    const settingsOrig = readRepoFile(settingsFile);
    const settingsCommentedRow = settingsOrig.replace("  updatesRow,\n", "  // updatesRow,\n");
    expect(settingsCommentedRow).not.toBe(settingsOrig);
    const settingsCheck = extractor.verifySourcesExistInFiles(
      COMMITTED_MAP,
      withOverrides({ [settingsFile]: settingsCommentedRow })
    );
    expect(settingsCheck.ok).toBe(false);
    expect(settingsCheck.issues.some((msg) => msg.includes("updates"))).toBe(true);

    // 7. TS AI_HUB_SECTIONS entry commented out (while "accounts" still appears in AI_HUB_FROM_SETTINGS) must fail
    const aiHubFile = extractor.REGISTRY_FILES.aiHubModel;
    const aiHubOrig = readRepoFile(aiHubFile);
    const aiHubAccountsLine =
      '  { id: "accounts", path: "/ai/accounts", glossaryId: "myAiAccount", keywords: ["구독", "로그인", "claude", "codex", "api 키"] },';
    expect(aiHubOrig).toContain(aiHubAccountsLine);
    const aiHubCommented = aiHubOrig.replace(aiHubAccountsLine, `  // ${aiHubAccountsLine.trim()}`);
    const aiHubCheck = extractor.verifySourcesExistInFiles(
      COMMITTED_MAP,
      withOverrides({ [aiHubFile]: aiHubCommented })
    );
    expect(aiHubCheck.ok).toBe(false);
    expect(aiHubCheck.issues.some((msg) => msg.includes("accounts"))).toBe(true);

    // 8. Standalone const symbol surviving only in a comment must fail
    const notifFile = extractor.REGISTRY_FILES.notificationPrefs;
    const notifOrig = readRepoFile(notifFile);
    const notifCommented = notifOrig.replace(
      "export const PHONE_DELAY_OPTIONS = [0, 60, 300] as const;",
      "// export const PHONE_DELAY_OPTIONS = [0, 60, 300] as const;\nexport const OTHER_DELAY_OPTIONS = [0, 60, 300] as const;"
    );
    const notifCheck = extractor.verifySourcesExistInFiles(
      COMMITTED_MAP,
      withOverrides({ [notifFile]: notifCommented })
    );
    expect(notifCheck.ok).toBe(false);
    expect(notifCheck.issues.some((msg) => msg.includes("PHONE_DELAY_OPTIONS"))).toBe(true);
  });

  it("fails map generation when a grounded symbol survives only inside a comment", () => {
    // 1. Moving nav.ai.${section.id} into a comment inside STATIC_COMMANDS must fail generateMessengerMap
    const commandsFile = extractor.REGISTRY_FILES.commandsRegistry;
    const commandsOrig = readFileSync(join(REPO_ROOT, commandsFile), "utf8");
    const targetIdLine = "      id: `nav.ai.${section.id}`,";
    expect(commandsOrig).toContain(targetIdLine);
    const commentedId = commandsOrig.replace(
      targetIdLine,
      "      // id: `nav.ai.${section.id}`,\n      id: `nav.moved.${section.id}`,"
    );
    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [commandsFile]: commentedId },
      })
    ).toThrow(/Source symbol verification failed/);

    // 2. Commenting out PHONE_DELAY_OPTIONS declaration must fail generateMessengerMap
    const notifFile = extractor.REGISTRY_FILES.notificationPrefs;
    const notifOrig = readFileSync(join(REPO_ROOT, notifFile), "utf8");
    const commentedConst = notifOrig.replace(
      "export const PHONE_DELAY_OPTIONS = [0, 60, 300] as const;",
      "// export const PHONE_DELAY_OPTIONS = [0, 60, 300] as const;"
    );
    expect(() =>
      extractor.generateMessengerMap({
        repoRoot: REPO_ROOT,
        fileOverrides: { [notifFile]: commentedConst },
      })
    ).toThrow(/PHONE_DELAY_OPTIONS/);
  });

  it("runs suspicious pattern scan in gate:messenger-map (--check) and catches injected absolute paths, secrets, and emails", () => {
    // Positive control: clean committed map reports suspiciousPatterns: 0
    const cleanCli = spawnSync("node", [CLI_PATH, "--check"], {
      cwd: join(REPO_ROOT, "packages/momo-core"),
      encoding: "utf8",
    });
    expect(cleanCli.status, cleanCli.stderr).toBe(0);
    expect(JSON.parse(cleanCli.stdout).suspiciousPatterns).toBe(0);

    // Negative control 1: CLI --check must reject a map file containing suspicious patterns
    // and MUST redact matched values on stderr (kind + field path + 3-char prefix + length only).
    const tmpDir = mkdtempSync(join(tmpdir(), "oort-map-suspicious-"));
    try {
      const fakePath = "/Users/sample/private/photo.png";
      const fakeSecret = glue("sk-li", "ve-98", "76543", "210ab", "cdef");
      const fakeEmail = "sample@example.com";
      const fakeIdSecret = glue("sk-li", "ve-id", "leak0", "01122", "3344");
      const contaminatedPath = join(tmpDir, "contaminated.json");
      const contaminatedDoc: MessengerMapDocument = {
        ...COMMITTED_MAP,
        entries: COMMITTED_MAP.entries.map((entry, idx) => {
          if (idx === 0) return { ...entry, summary: fakePath };
          if (idx === 1) return { ...entry, summary: `token ${fakeSecret}` };
          if (idx === 2) return { ...entry, summary: `contact ${fakeEmail}` };
          if (idx === 3) return { ...entry, id: fakeIdSecret };
          return entry;
        }),
      };
      writeFileSync(contaminatedPath, `${JSON.stringify(contaminatedDoc, null, 2)}\n`, "utf8");

      const contaminatedCli = spawnSync("node", [CLI_PATH, "--check", "--out", contaminatedPath], {
        cwd: join(REPO_ROOT, "packages/momo-core"),
        encoding: "utf8",
      });
      expect(contaminatedCli.status).toBe(1);
      expect(contaminatedCli.stderr).toContain("suspicious pattern scan FAILED");
      expect(contaminatedCli.stderr).toContain(
        `[absolute_path] entries[0](${COMMITTED_MAP.entries[0].id}).summary: /Us… (${fakePath.length}자)`
      );
      expect(contaminatedCli.stderr).toContain(
        `[secret_prefix] entries[1](${COMMITTED_MAP.entries[1].id}).summary: sk-… (${fakeSecret.length}자)`
      );
      expect(contaminatedCli.stderr).toContain(
        `[email] entries[2](${COMMITTED_MAP.entries[2].id}).summary: sam… (${fakeEmail.length}자)`
      );
      expect(contaminatedCli.stderr).toContain(
        `[secret_prefix] entries[3].id: sk-… (${fakeIdSecret.length}자)`
      );

      // Raw values must never appear in CI/CLI stderr logs
      expect(contaminatedCli.stderr).not.toContain(fakePath);
      expect(contaminatedCli.stderr).not.toContain("private/photo.png");
      expect(contaminatedCli.stderr).not.toContain(fakeSecret);
      expect(contaminatedCli.stderr).not.toContain("9876543210abcdef");
      expect(contaminatedCli.stderr).not.toContain(fakeEmail);
      expect(contaminatedCli.stderr).not.toContain("example.com");
      expect(contaminatedCli.stderr).not.toContain(fakeIdSecret);
      expect(contaminatedCli.stderr).not.toContain("idleak0011223344");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // Unit check for short matches: redaction never echoes the full matched string
    expect(
      redactPatternHit({ kind: "absolute_path", path: "entries[0].summary", match: "~/" })
    ).toEqual({ kind: "absolute_path", path: "entries[0].summary", prefix: "~", length: 2 });
    expect(
      redactPatternHit({ kind: "absolute_path", path: "entries[0].summary", match: "~/a" })
    ).toEqual({ kind: "absolute_path", path: "entries[0].summary", prefix: "~/", length: 3 });

    // Negative control 2: generator itself exposes suspicious pattern hits with paths
    const commandsFile = extractor.REGISTRY_FILES.commandsRegistry;
    const commandsOrig = readFileSync(join(REPO_ROOT, commandsFile), "utf8");
    const pollutedCommands = commandsOrig.replace(
      'title: "인박스",',
      `title: "인박스 /Users/sample/key ${glue("sk-li", "ve-98", "76543", "210ab", "cdef")} sample@example.com",`
    );
    const polluted = extractor.generateMessengerMap({
      repoRoot: REPO_ROOT,
      fileOverrides: { [commandsFile]: pollutedCommands },
    });
    expect(new Set(polluted.suspiciousPatterns.map((h) => h.kind))).toEqual(
      new Set(["absolute_path", "secret_prefix", "email"])
    );
    expect(polluted.suspiciousPatterns.every((h) => h.path.length > 0)).toBe(true);
  });

  it("catches expanded path/UNC/token/JWT patterns while avoiding false positives on benign paths and real map output", () => {
    // Negative control 1: real generated and committed maps produce 0 hits under expanded patterns
    expect(scanForSuspiciousPatterns(COMMITTED_MAP)).toEqual([]);
    const generated = extractor.generateMessengerMap({ repoRoot: REPO_ROOT });
    expect(generated.suspiciousPatterns).toEqual([]);

    const withSummary = (summary: string): MessengerMapDocument => ({
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) =>
        idx === 0 ? { ...entry, summary } : entry
      ),
    });

    // Positive controls: one sample per pattern family
    const positiveCases: readonly {
      readonly label: string;
      readonly sample: string;
      readonly kind: "absolute_path" | "secret_prefix" | "email";
    }[] = [
      { label: "home shorthand", sample: "open ~/.ssh/id_ed25519", kind: "absolute_path" },
      { label: "home shorthand after =", sample: "path=~/Documents/notes.md", kind: "absolute_path" },
      { label: "macOS /private/", sample: "cached at /private/var/folders/demo/file", kind: "absolute_path" },
      { label: "macOS /Volumes/", sample: "backup /Volumes/Archive/dump.sql", kind: "absolute_path" },
      { label: "Unix /opt/", sample: "tool /opt/local/bin/runner", kind: "absolute_path" },
      { label: "Unix /root/", sample: "env /root/.env", kind: "absolute_path" },
      { label: "Windows drive path", sample: "file C:\\Users\\sample\\secret.txt", kind: "absolute_path" },
      { label: "UNC host share", sample: "copy \\\\fileserver\\share\\plan.xlsx", kind: "absolute_path" },
      { label: "UNC IP share", sample: "\\\\192.0.2.10\\public\\notes.txt", kind: "absolute_path" },
      { label: "GitHub server token ghs_", sample: glue("token", " ghs_", "12345", "67890", "abcde", "f1234"), kind: "secret_prefix" },
      { label: "GitHub user token ghu_", sample: glue("token", " ghu_", "12345", "67890", "abcde", "f1234"), kind: "secret_prefix" },
      { label: "GitHub refresh token ghr_", sample: glue("token", " ghr_", "12345", "67890", "abcde", "f1234"), kind: "secret_prefix" },
      { label: "GitLab PAT glpat-", sample: glue("token", " glpa", "t-abc", "def12", "34567", "890"), kind: "secret_prefix" },
      { label: "Slack app token xapp-", sample: glue("token", " xapp", "-1-A0", "12345", "6789-", "98765", "43210"), kind: "secret_prefix" },
      {
        label: "JWT eyJ...",
        sample: glue("eyJhb", "GciOi", "JIUzI", "1NiIs", "InR5c", "CI6Ik", "pXVCJ", "9.eyJ", "zdWIi", "OiJzY", "W1wbG", "UifQ.", "sig12", "34567", "890_-"),
        kind: "secret_prefix",
      },
      { label: "Stripe live key sk_live_", sample: glue("key s", "k_liv", "e_123", "45678", "90abc", "def"), kind: "secret_prefix" },
      { label: "AWS STS key ASIA", sample: glue("aws A", "SIA12", "34567", "890AB", "CDEF"), kind: "secret_prefix" },
      { label: "npm token", sample: glue("npm_1", "23456", "7890a", "bcdef", "12345", "67890"), kind: "secret_prefix" },
      { label: "PEM private key header", sample: glue("-----", "BEGIN", " RSA ", "PRIVA", "TE KE", "Y----", "-"), kind: "secret_prefix" },
      { label: "email address", sample: "contact support+test@example.com", kind: "email" },
    ];

    for (const tc of positiveCases) {
      const hits = scanForSuspiciousPatterns(withSummary(tc.sample));
      expect(hits.length, `${tc.label}: expected hit for "${tc.sample}"`).toBeGreaterThan(0);
      expect(hits[0]?.kind, tc.label).toBe(tc.kind);
      expect(hits[0]?.path, tc.label).toBe(`entries[0](${COMMITTED_MAP.entries[0].id}).summary`);
    }

    // Negative controls: benign API routes, URLs, ranges, regexes, and word endings must not trigger
    const benignSamples = [
      "/api/v1/Users/x",
      "/api/v1/private/channels",
      "/api/v1/opt/settings",
      "/api/v1/root/tree",
      "https://example.com/Users/profile",
      "https://example.com/home/feed",
      "https://example.com/private/docs",
      "commands/home/open",
      "a/~/b",
      "1~5분 간격으로 알림을 묶어요",
      "@로 부르는 AI 멤버",
      "desk-1234567890",
      "^[\\p{L}\\p{M}\\p{N} ._+&-]+$",
    ];

    for (const benign of benignSamples) {
      expect(scanForSuspiciousPatterns(withSummary(benign)), `benign: ${benign}`).toEqual([]);
    }
  });

  it("rejects permission matrix paths escaping repository root via symlinks while allowing in-repo paths", () => {
    const scratch = mkdtempSync(join(tmpdir(), "oort-map-symlink-"));
    try {
      const fakeRepo = join(scratch, "repo");
      const outsideDir = join(scratch, "outside");
      const inRepoPermDir = join(fakeRepo, "docs/permissions");
      mkdirSync(inRepoPermDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const validMatrixJson = JSON.stringify({
        schemaVersion: 1,
        rows: [
          {
            id: "perm.ping",
            toolName: "oort_ping",
            roles: ["owner", "admin"],
            target: "workspace",
            approvalCondition: "none_read_only",
            verified: true,
          },
        ],
      });

      const inRepoMatrixPath = join(inRepoPermDir, "valid-matrix.json");
      const outsideMatrixPath = join(outsideDir, "outside-matrix.json");
      writeFileSync(inRepoMatrixPath, validMatrixJson, "utf8");
      writeFileSync(outsideMatrixPath, validMatrixJson, "utf8");

      // Symlinks escaping fakeRepo
      symlinkSync(outsideMatrixPath, join(inRepoPermDir, "escape-abs.json"));
      symlinkSync("../../../outside/outside-matrix.json", join(inRepoPermDir, "escape-rel.json"));
      symlinkSync(outsideDir, join(fakeRepo, "docs/linked-outside"));
      symlinkSync(join(outsideDir, "does-not-exist.json"), join(inRepoPermDir, "dangling-escape.json"));

      // Symlink staying inside fakeRepo (positive control)
      symlinkSync("./valid-matrix.json", join(inRepoPermDir, "in-repo-alias.json"));

      const allRegistryOverrides: Record<string, string> = {};
      for (const relPath of Object.values(extractor.REGISTRY_FILES)) {
        allRegistryOverrides[relPath] = readFileSync(join(REPO_ROOT, relPath), "utf8");
      }

      // Negative controls: every symlink escaping repository root must be rejected
      for (const badPath of [
        "docs/permissions/escape-abs.json",
        "docs/permissions/escape-rel.json",
        "docs/linked-outside/outside-matrix.json",
        "docs/linked-outside/nonexistent.json",
        "docs/permissions/dangling-escape.json",
      ]) {
        expect(
          () =>
            extractor.generateMessengerMap({
              repoRoot: fakeRepo,
              fileOverrides: allRegistryOverrides,
              permissionMatrixPath: badPath,
            }),
          badPath
        ).toThrow(/inside repository root/);
      }

      // Positive control 1: real in-repo file succeeds and loads tools
      const directInRepo = extractor.generateMessengerMap({
        repoRoot: fakeRepo,
        fileOverrides: allRegistryOverrides,
        permissionMatrixPath: "docs/permissions/valid-matrix.json",
      });
      expect(directInRepo.validation.ok).toBe(true);
      expect(directInRepo.document.categories).toContain("tools");

      // Positive control 2: in-repo symlink pointing to in-repo file succeeds
      const symlinkInRepo = extractor.generateMessengerMap({
        repoRoot: fakeRepo,
        fileOverrides: allRegistryOverrides,
        permissionMatrixPath: "docs/permissions/in-repo-alias.json",
      });
      expect(symlinkInRepo.validation.ok).toBe(true);
      expect(symlinkInRepo.document.categories).toContain("tools");

      // Positive control 3: nonexistent in-repo path (not a symlink escape) cleanly omits tools
      const missingInRepo = extractor.generateMessengerMap({
        repoRoot: fakeRepo,
        fileOverrides: allRegistryOverrides,
        permissionMatrixPath: "docs/permissions/not-created-yet.json",
      });
      expect(missingInRepo.validation.ok).toBe(true);
      expect(missingInRepo.document.categories).not.toContain("tools");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("counts TypeScript array elements accurately when type annotations contain arrow function types", () => {
    const fnArraySrc = `
      export const CALLBACKS: readonly ((x: number) => string)[] = [
        (x) => String(x),
        (x) => \`n=\${x}\`,
        (x) => (x > 0 ? "pos" : "non-pos"),
      ];
    `;
    expect(extractor.countTsArrayElementsIndependent(fnArraySrc, "CALLBACKS")).toBe(3);

    const genericObjectArrowSrc = `
      export const HANDLERS: Array<{ run: (ctx: { a: number }) => boolean; onDone?: () => void }> = [
        { run: () => true },
        { run: () => false, onDone: () => {} },
      ];
    `;
    expect(extractor.countTsArrayElementsIndependent(genericObjectArrowSrc, "HANDLERS")).toBe(2);

    const nestedGenericArrowSrc = `
      const NESTED: readonly { cb: (m: Map<string, () => Promise<boolean>>) => () => void }[] = [
        { cb: () => () => {} },
      ];
    `;
    expect(extractor.countTsArrayElementsIndependent(nestedGenericArrowSrc, "NESTED")).toBe(1);
  });
});

describe("#6634 follow-up: redacted gate validation failures, expanded path/angle/root & object-key scan", () => {
  it("redacts generated map validation failures (unsafe_path) in real CLI stderr without leaking raw paths", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "oort-map-val-gen-"));
    try {
      const fakeRepo = join(tmpDir, "repo");
      for (const relPath of Object.values(extractor.REGISTRY_FILES)) {
        const dest = join(fakeRepo, relPath);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(join(REPO_ROOT, relPath), "utf8"), "utf8");
      }

      const rawBadId = "../secret-dir/private-token-999";
      const rawBadPath = `commands/client/${rawBadId}`;
      const commandsRel = extractor.REGISTRY_FILES.commandsRegistry;
      const commandsPath = join(fakeRepo, commandsRel);
      const commandsOrig = readFileSync(commandsPath, "utf8");
      const mutatedCommands = commandsOrig.replace('id: "nav.drafts",', `id: "${rawBadId}",`);
      expect(mutatedCommands).not.toBe(commandsOrig);
      writeFileSync(commandsPath, mutatedCommands, "utf8");

      const cli = spawnSync(
        "node",
        [CLI_PATH, "--repo-root", fakeRepo, "--check", "--out", COMMITTED_PATH],
        {
          cwd: join(REPO_ROOT, "packages/momo-core"),
          encoding: "utf8",
        }
      );

      // Positive controls: exits 1, reports validation failure code, safe structural path, and 3-char prefix + length
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain("Messenger map validation FAILED:");
      expect(cli.stderr).toMatch(
        new RegExp(`\\[unsafe_path\\] entries\\[\\d+\\]\\.path: com… \\(${rawBadPath.length}자\\)`)
      );
      expect(cli.stderr).toMatch(
        new RegExp(`\\[unsafe_path\\] index\\.items\\[\\d+\\]\\.path: com… \\(${rawBadPath.length}자\\)`)
      );

      // Negative controls: raw unsafe path and secret segments must never appear on stderr
      expect(cli.stderr).not.toContain(rawBadPath);
      expect(cli.stderr).not.toContain(rawBadId);
      expect(cli.stderr).not.toContain("secret-dir");
      expect(cli.stderr).not.toContain("private-token-999");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("names the repo-relative file on a generation failure and prints repo-relative paths on success (#6660)", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "oort-map-gen-file-"));
    try {
      const fakeRepo = join(tmpDir, "repo");
      for (const relPath of Object.values(extractor.REGISTRY_FILES)) {
        const dest = join(fakeRepo, relPath);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(join(REPO_ROOT, relPath), "utf8"), "utf8");
      }
      const run = (args: string[]) =>
        spawnSync("node", [CLI_PATH, "--repo-root", fakeRepo, ...args], {
          cwd: join(REPO_ROOT, "packages/momo-core"),
          encoding: "utf8",
        });

      // Success line: repo-relative output path, never the temp directory.
      const okOut = join(fakeRepo, "out/map.json");
      const ok = run(["--out", okOut]);
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('"wrote": "out/map.json"');
      expect(ok.stdout).not.toContain(tmpDir);

      // Failure line: still redacted, but names the registry file that broke.
      const commandsRel = extractor.REGISTRY_FILES.commandsRegistry;
      const commandsPath = join(fakeRepo, commandsRel);
      const orig = readFileSync(commandsPath, "utf8");
      const broken = orig.replace("STATIC_COMMANDS", "STATIC_COMMANDZ");
      expect(broken).not.toBe(orig);
      writeFileSync(commandsPath, broken, "utf8");
      const bad = run(["--check", "--out", okOut]);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain("[generation_error] (extractor):");
      expect(bad.stderr).toContain(`(파일: ${commandsRel})`);
      expect(bad.stderr).not.toContain("STATIC_COMMANDS");
      expect(bad.stderr).not.toContain(tmpDir);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("redacts committed map validation failures (unsafe_path, unregistered_source_file, missing_source, unverified_tool_entry) and unsafe DRIFT paths in CLI --check", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "oort-map-val-committed-"));
    try {
      const rawUnsafePath = "../secret-vault/escape-path-777";
      const rawForeignFile = "custom/secret-registry-file-888.ts";
      const rawUnknownSymbol = "UNKNOWN_SECRET_SYMBOL_999";
      const rawToolName = "secret_tool_name_555";

      const entry1Path = COMMITTED_MAP.entries[1].path;
      const entry2Path = COMMITTED_MAP.entries[2].path;
      const entry3Path = COMMITTED_MAP.entries[3].path;

      const tamperedDoc: MessengerMapDocument = {
        ...COMMITTED_MAP,
        entries: COMMITTED_MAP.entries.map((entry, idx) => {
          if (idx === 0) return { ...entry, path: rawUnsafePath };
          if (idx === 1) {
            return {
              ...entry,
              sources: [{ file: rawForeignFile, symbol: "SAFE_SYM" }],
            };
          }
          if (idx === 2) {
            return {
              ...entry,
              sources: [{ file: "", symbol: rawUnknownSymbol }],
            };
          }
          if (idx === 3) {
            return {
              ...entry,
              details: {
                origin: "agent_port_tool",
                toolName: rawToolName,
                requiredScope: "read",
                roles: [],
                target: "workspace",
                approvalCondition: "none",
                matrixRowId: "row.1",
                matrixVerified: true,
              },
            };
          }
          return entry;
        }),
      };

      const tamperedPath = join(tmpDir, "tampered.json");
      writeFileSync(tamperedPath, `${JSON.stringify(tamperedDoc, null, 2)}\n`, "utf8");

      const cli = spawnSync("node", [CLI_PATH, "--check", "--out", tamperedPath], {
        cwd: join(REPO_ROOT, "packages/momo-core"),
        encoding: "utf8",
      });

      // Positive controls: validation header, issue codes, safe structural locations, and redacted prefix + length
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain("Committed messenger map validation FAILED:");
      expect(cli.stderr).toContain(
        `[unsafe_path] entries[0].path: ../… (${rawUnsafePath.length}자)`
      );
      expect(cli.stderr).toContain(
        `[unregistered_source_file] entries[1](${entry1Path}).sources[0].file: cus… (${rawForeignFile.length}자)`
      );
      expect(cli.stderr).toContain(
        `[missing_source] entries[2](${entry2Path}).sources[0]: :UN… (${`:${rawUnknownSymbol}`.length}자)`
      );
      expect(cli.stderr).toContain(
        `[unverified_tool_entry] entries[3](${entry3Path}).details: sec… (${rawToolName.length}자)`
      );

      // Negative controls: no raw paths, filenames, unknown symbols, or tool names anywhere in stderr (including DRIFT diff)
      expect(cli.stderr).not.toContain(rawUnsafePath);
      expect(cli.stderr).not.toContain("secret-vault");
      expect(cli.stderr).not.toContain("escape-path-777");
      expect(cli.stderr).not.toContain(rawForeignFile);
      expect(cli.stderr).not.toContain("secret-registry-file-888");
      expect(cli.stderr).not.toContain(rawUnknownSymbol);
      expect(cli.stderr).not.toContain(rawToolName);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("redacts missing --out path outside repo, malformed JSON, and rejected --permission-matrix path in CLI stderr", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "oort-map-cli-errors-"));
    try {
      // 1. Missing committed file outside repo root must not echo OS path
      const missingOut = join(tmpDir, "missing-secret-dir", "absent.json");
      const missingCli = spawnSync("node", [CLI_PATH, "--check", "--out", missingOut], {
        cwd: join(REPO_ROOT, "packages/momo-core"),
        encoding: "utf8",
      });
      expect(missingCli.status).toBe(1);
      expect(missingCli.stderr).toContain("Committed messenger map missing:");
      expect(missingCli.stderr).not.toContain(missingOut);
      expect(missingCli.stderr).not.toContain("missing-secret-dir");

      // 2. Malformed JSON containing a synthetic secret must not echo the secret
      const fakeSecret = glue("sk-li", "ve-js", "onerr", "12345", "67890");
      const brokenPath = join(tmpDir, "broken.json");
      writeFileSync(brokenPath, `{ "broken": ${fakeSecret} `, "utf8");
      const brokenCli = spawnSync("node", [CLI_PATH, "--check", "--out", brokenPath], {
        cwd: join(REPO_ROOT, "packages/momo-core"),
        encoding: "utf8",
      });
      expect(brokenCli.status).toBe(1);
      expect(brokenCli.stderr).toContain("[invalid_json] (document):");
      expect(brokenCli.stderr).not.toContain(fakeSecret);

      // 3. Outside-repo permission matrix path must not echo raw outside path
      const badMatrixArg = "../outside-secret-matrix-777.json";
      const matrixCli = spawnSync(
        "node",
        [CLI_PATH, "--check", "--permission-matrix", badMatrixArg],
        {
          cwd: join(REPO_ROOT, "packages/momo-core"),
          encoding: "utf8",
        }
      );
      expect(matrixCli.status).toBe(1);
      expect(matrixCli.stderr).toContain("[permission_matrix_path_rejected] (permissionMatrix):");
      expect(matrixCli.stderr).not.toContain(badMatrixArg);
      expect(matrixCli.stderr).not.toContain("outside-secret-matrix-777");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("redacts validation issues, short strings, suspicious paths, and diff paths safely at unit level", () => {
    const fakeSecret = glue("sk-li", "ve-pa", "thlea", "k0011", "22334");
    const secretInPathIssue = redactValidationIssue({
      code: "missing_source",
      path: `commands/client/${fakeSecret}`,
      actual: "0",
      location: "entries[4].sources",
    });
    expect(secretInPathIssue).toEqual({
      code: "missing_source",
      path: "entries[4].sources",
      prefix: "",
      length: 1,
    });
    expect(secretInPathIssue.path).not.toContain(fakeSecret);

    // Without structural location, unsafe path must fall back to (redacted-path)
    const noLocUnsafe = redactValidationIssue({
      code: "unsafe_path",
      path: "/Users/sample/private/key.pem",
      actual: "/Users/sample/private/key.pem",
    });
    expect(noLocUnsafe).toEqual({
      code: "unsafe_path",
      path: "(redacted-path)",
      prefix: "/Us",
      length: 29,
    });

    // Short values always leave at least one character hidden
    expect(
      redactValidationIssue({
        code: "missing_source",
        path: "commands/client/nav.inbox",
        actual: "ab",
        location: "entries[0].sources[0]",
      })
    ).toEqual({
      code: "missing_source",
      path: "entries[0](commands/client/nav.inbox).sources[0]",
      prefix: "a",
      length: 2,
    });
    expect(
      redactValidationIssue({
        code: "missing_source",
        path: "commands/client/nav.inbox",
        actual: "abc",
        location: "entries[0].sources[0]",
      })
    ).toEqual({
      code: "missing_source",
      path: "entries[0](commands/client/nav.inbox).sources[0]",
      prefix: "ab",
      length: 3,
    });

    // Diff redaction keeps safe map paths readable while redacting unsafe or secret-bearing paths
    const redactedDiff = redactMessengerMapDiff({
      ok: false,
      revisionChanged: true,
      addedPaths: ["commands/client/nav.inbox", "../secret-dir/escape", `commands/client/${fakeSecret}`],
      removedPaths: ["screens/settings/appearance"],
      changedEntries: [
        { path: "commands/action/agent.invite", fields: ["title"] },
        { path: "/Users/sample/private/doc", fields: ["summary"] },
      ],
      indexDrift: false,
      tocDrift: false,
      unresolvedDrift: false,
      registriesDrift: false,
    });
    expect(redactedDiff.addedPaths).toEqual([
      "commands/client/nav.inbox",
      "../… (20)",
      `com… (${`commands/client/${fakeSecret}`.length})`,
    ]);
    expect(redactedDiff.removedPaths).toEqual(["screens/settings/appearance"]);
    expect(redactedDiff.changedEntries).toEqual([
      { path: "commands/action/agent.invite", fields: ["title"] },
      { path: "/Us… (25)", fields: ["summary"] },
    ]);
    expect(JSON.stringify(redactedDiff)).not.toContain(fakeSecret);
    expect(JSON.stringify(redactedDiff)).not.toContain("secret-dir");
    expect(JSON.stringify(redactedDiff)).not.toContain("private/doc");
  });

  it("catches file:// URIs, angle-bracketed paths, expanded FHS/macOS roots, and suspicious object keys while keeping benign paths clean", () => {
    const withSummary = (summary: string): MessengerMapDocument => ({
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) =>
        idx === 0 ? { ...entry, summary } : entry
      ),
    });

    // Positive controls: file://, angle brackets, and expanded FHS/macOS roots
    const positiveCases: readonly {
      readonly label: string;
      readonly sample: string;
      readonly kind: "absolute_path" | "secret_prefix" | "email";
    }[] = [
      { label: "file:// Unix URI", sample: "open file:///Users/sample/private/photo.png", kind: "absolute_path" },
      { label: "file:// localhost URI", sample: "file://localhost/etc/hosts", kind: "absolute_path" },
      { label: "FILE:// Windows URI", sample: "href=FILE:///C:/Users/sample/secret.txt", kind: "absolute_path" },
      { label: "angle-bracketed file:// URI", sample: "see <file:///Users/sample/doc.pdf>", kind: "absolute_path" },
      { label: "angle-bracketed Unix path", sample: "path </Users/sample/private/photo.png>", kind: "absolute_path" },
      { label: "angle-bracketed home shorthand", sample: "key <~/Documents/secret.md>", kind: "absolute_path" },
      { label: "angle-bracketed Windows path", sample: "win <C:\\Users\\sample\\key.txt>", kind: "absolute_path" },
      { label: "HTML tag-wrapped absolute path", sample: "<code>/etc/passwd</code>", kind: "absolute_path" },
      { label: "FHS /usr/", sample: "bin /usr/local/bin/runner", kind: "absolute_path" },
      { label: "FHS /srv/", sample: "db /srv/oort/data.sqlite", kind: "absolute_path" },
      { label: "FHS /mnt/", sample: "mount /mnt/backup/dump.sql", kind: "absolute_path" },
      { label: "FHS /proc/", sample: "env /proc/self/environ", kind: "absolute_path" },
      { label: "FHS /sys/", sample: "net /sys/class/net/eth0", kind: "absolute_path" },
      { label: "FHS /run/", sample: "secret /run/secrets/db_password", kind: "absolute_path" },
      { label: "FHS /dev/", sample: "shm /dev/shm/session.bin", kind: "absolute_path" },
      { label: "FHS /bin/", sample: "shell /bin/sh", kind: "absolute_path" },
      { label: "FHS /sbin/", sample: "init /sbin/init", kind: "absolute_path" },
      { label: "FHS /lib/", sample: "unit /lib/systemd/system/oort.service", kind: "absolute_path" },
      { label: "FHS /lib64/", sample: "loader /lib64/ld-linux-x86-64.so.2", kind: "absolute_path" },
      { label: "macOS /Applications/", sample: "app /Applications/Oort.app/Contents", kind: "absolute_path" },
      { label: "macOS /Library/", sample: "support /Library/Application/Oort", kind: "absolute_path" },
      { label: "macOS /System/", sample: "sys /System/Library/CoreServices", kind: "absolute_path" },
    ];

    for (const tc of positiveCases) {
      const hits = scanForSuspiciousPatterns(withSummary(tc.sample));
      expect(hits.length, `${tc.label}: expected hit for "${tc.sample}"`).toBeGreaterThan(0);
      expect(hits[0]?.kind, tc.label).toBe(tc.kind);
      expect(hits[0]?.path, tc.label).toBe(`entries[0](${COMMITTED_MAP.entries[0].id}).summary`);
      // Angle-bracket wrapping must not bleed trailing `>` or `</code>` into the matched value
      expect(hits[0]?.match, tc.label).not.toContain(">");
      expect(hits[0]?.match, tc.label).not.toContain("<");
    }

    // Object key scanning: suspicious keys are caught AND never echoed raw in hit.path
    const fakeKeySecret = glue("sk-li", "ve-ob", "jkey9", "87654", "3210a");
    const keyTamperedDoc = {
      ...COMMITTED_MAP,
      entries: COMMITTED_MAP.entries.map((entry, idx) =>
        idx === 0
          ? {
              ...entry,
              [fakeKeySecret]: "value",
              "/Users/sample/key-path.txt": "value",
            }
          : entry
      ),
    } as unknown as MessengerMapDocument;

    const keyHits = scanForSuspiciousPatterns(keyTamperedDoc);
    expect(keyHits.map((h) => h.kind).sort()).toEqual(["absolute_path", "secret_prefix"]);
    for (const hit of keyHits) {
      expect(hit.path).toContain("(key#");
      expect(hit.path).not.toContain(fakeKeySecret);
      expect(hit.path).not.toContain("/Users/sample/key-path.txt");
    }

    // Negative controls: benign API routes, URLs, HTML closing tags, and FHS-named subpaths must produce 0 hits
    const benignSamples = [
      "/api/v1/usr/local",
      "/api/v1/run/jobs",
      "/api/v1/dev/tools",
      "/api/v1/lib/core",
      "https://example.com/usr/bin/tool",
      "https://example.com/Library/docs",
      "https://example.com/Applications/list",
      "https://example.com/file://not-a-scheme",
      "<code>/api/v1/Users/x</code>",
      "<https://example.com/Users/profile>",
      "</etc>",
      "<div>normal text</div>",
      "commands/usr/open",
      "screens/bin/list",
    ];

    for (const benign of benignSamples) {
      expect(scanForSuspiciousPatterns(withSummary(benign)), `benign: ${benign}`).toEqual([]);
    }

    // CLI --check positive/negative control on file://, angle-bracketed path, and suspicious object key
    const tmpDir = mkdtempSync(join(tmpdir(), "oort-map-suspicious-6634-"));
    try {
      const fakeFileUri = "file:///Users/sample/private/photo.png";
      const fakeAnglePath = "/usr/local/secret-config.toml";
      const contaminatedDoc = {
        ...COMMITTED_MAP,
        entries: COMMITTED_MAP.entries.map((entry, idx) => {
          if (idx === 0) return { ...entry, summary: `see <${fakeFileUri}>` };
          if (idx === 1) return { ...entry, summary: `<code>${fakeAnglePath}</code>` };
          if (idx === 2) return { ...entry, [fakeKeySecret]: "x" };
          return entry;
        }),
      };
      const contaminatedPath = join(tmpDir, "contaminated-6634.json");
      writeFileSync(contaminatedPath, `${JSON.stringify(contaminatedDoc, null, 2)}\n`, "utf8");

      const cli = spawnSync("node", [CLI_PATH, "--check", "--out", contaminatedPath], {
        cwd: join(REPO_ROOT, "packages/momo-core"),
        encoding: "utf8",
      });
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain("Committed messenger map suspicious pattern scan FAILED:");
      expect(cli.stderr).toContain(
        `[absolute_path] entries[0](${COMMITTED_MAP.entries[0].id}).summary: fil… (${fakeFileUri.length}자)`
      );
      expect(cli.stderr).toContain(
        `[absolute_path] entries[1](${COMMITTED_MAP.entries[1].id}).summary: /us… (${fakeAnglePath.length}자)`
      );
      expect(cli.stderr).toMatch(
        new RegExp(`\\[secret_prefix\\] entries\\[2\\]\\(${COMMITTED_MAP.entries[2].id.replaceAll(".", "\\.")}\\)\\.\\(key#\\d+\\): sk-… \\(${fakeKeySecret.length}자\\)`)
      );
      expect(cli.stderr).not.toContain(fakeFileUri);
      expect(cli.stderr).not.toContain("private/photo.png");
      expect(cli.stderr).not.toContain(fakeAnglePath);
      expect(cli.stderr).not.toContain("secret-config.toml");
      expect(cli.stderr).not.toContain(fakeKeySecret);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
