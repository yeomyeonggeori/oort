// Build/landing only: restore generated i18n catalogs from source JSON and verify the direct-copy
// ledger together during a merge landing (#7576). Never import from product runtime code.
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, '../../../../..');

export const CATALOG_DIR = 'packages/momo-core/src/i18n/catalogs';
export const GENERATED_DIR = 'packages/momo-core/src/i18n/generated';
export const GENERATE_TOOL_PATH = 'packages/momo-core/src/i18n/tooling/generate.mjs';
export const DIRECT_COPY_TOOL_PATH = 'packages/momo-core/src/i18n/tooling/direct-copy.mjs';
export const LAND_TOOL_PATH = 'packages/momo-core/src/i18n/tooling/land.mjs';

/** Tooling and dependency files whose modification must stop automatic landing for human review. */
export const TOOL_GUARD_PATHS = Object.freeze([
  GENERATE_TOOL_PATH,
  'packages/momo-core/src/i18n/tooling/generate.d.mts',
  DIRECT_COPY_TOOL_PATH,
  'packages/momo-core/src/i18n/tooling/direct-copy.d.mts',
  LAND_TOOL_PATH,
  'packages/momo-core/src/i18n/tooling/land.d.mts',
  'packages/momo-core/package.json',
  'packages/momo-core/package-lock.json',
  'package-lock.json',
]);

const LOCALE_NAME = /^[A-Za-z0-9-]+$/;
const FEATURE_NAME = /^[a-z][a-zA-Z0-9]*$/;
const compareEn = (a, b) => a.localeCompare(b, 'en');

const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const CONFLICT_MARKER = /^(?:<{7}(?: |$)|={7}$|>{7}(?: |$))/m;

/** Parses `git status --porcelain=v1 -z` output into `{x, y, code, path}` entries. */
export function parsePorcelain(porcelain) {
  const entries = porcelain.split('\0');
  const out = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const path = entry.slice(3);
    if (x === 'R' || x === 'C') index++;
    out.push({x, y, code: `${x}${y}`, path});
  }
  return out;
}

/** Returns true when `text` still contains git merge conflict markers. */
export function hasConflictMarkers(text) {
  return CONFLICT_MARKER.test(text);
}

function normalizePosix(path) {
  return sep === '/' ? path : path.split(sep).join('/');
}

function walkJsonFiles(dir, root, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walkJsonFiles(full, root, out);
    else if (name.endsWith('.json')) out.push(normalizePosix(relative(root, full)));
  }
  return out;
}

function makeGit(cwd, env) {
  return args => execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function runNodeScript(cwd, scriptRelPath, args, env) {
  const result = spawnSync(process.execPath, [scriptRelPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    script: scriptRelPath,
    args,
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? result.error.message : undefined,
  };
}

function listDiffPaths(git, args) {
  const raw = git(args).trim();
  return raw ? raw.split('\n').filter(Boolean) : [];
}

function isSafeRelativePosixPath(value) {
  if (typeof value !== 'string' || !value) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\') || value.includes('\0')) {
    return false;
  }
  const parts = value.split('/');
  return parts.every(part => part.length > 0 && part !== '.' && part !== '..');
}

function parseExportedStringConst(source, name) {
  const match = source.match(
    new RegExp(`^export\\s+const\\s+${name}\\s*=\\s*(['"])([^'"\\\\\\r\\n]+)\\1\\s*;`, 'm'),
  );
  return match ? match[2] : null;
}

function parseExportedStringArrayConst(source, name) {
  const match = source.match(
    new RegExp(
      `^export\\s+const\\s+${name}\\s*=\\s*(?:Object\\.freeze\\s*\\(\\s*)?\\[([\\s\\S]*?)\\](?:\\s*\\))?\\s*;`,
      'm',
    ),
  );
  if (!match) return null;
  const body = match[1].trim();
  if (!body) return [];
  const items = [];
  for (const rawItem of body.split(',')) {
    const trimmed = rawItem.trim();
    if (!trimmed) continue;
    const itemMatch = trimmed.match(/^(['"])([^'"\\\r\n]+)\1$/);
    if (!itemMatch) return null;
    items.push(itemMatch[2]);
  }
  return items;
}

/**
 * Reads approved generator and direct-copy constants directly from `baseCommit` via `git show`
 * without importing or evaluating any candidate working-tree modules.
 */
function readBaseContract(git, baseCommit) {
  const problems = [];
  let generateSource = '';
  let directCopySource = '';

  try {
    generateSource = git(['show', `${baseCommit}:${GENERATE_TOOL_PATH}`]);
  } catch {
    problems.push(`base commit ${baseCommit.slice(0, 12)} is missing ${GENERATE_TOOL_PATH}`);
  }
  try {
    directCopySource = git(['show', `${baseCommit}:${DIRECT_COPY_TOOL_PATH}`]);
  } catch {
    problems.push(`base commit ${baseCommit.slice(0, 12)} is missing ${DIRECT_COPY_TOOL_PATH}`);
  }
  if (problems.length) {
    return {ok: false, contract: null, problems};
  }

  const completeLocales = parseExportedStringArrayConst(generateSource, 'COMPLETE_LOCALES');
  const draftLocales = parseExportedStringArrayConst(generateSource, 'DRAFT_LOCALES');
  if (!completeLocales || !completeLocales.length || !draftLocales) {
    problems.push(`failed to parse COMPLETE_LOCALES/DRAFT_LOCALES from ${baseCommit.slice(0, 12)}:${GENERATE_TOOL_PATH}`);
  }

  const allLocales = [...(completeLocales ?? []), ...(draftLocales ?? [])];
  if (allLocales.some(locale => !LOCALE_NAME.test(locale)) || new Set(allLocales).size !== allLocales.length) {
    problems.push(`invalid locale list in ${baseCommit.slice(0, 12)}:${GENERATE_TOOL_PATH}`);
  }

  const generatedHeader = parseExportedStringConst(generateSource, 'GENERATED_HEADER');
  if (!generatedHeader) {
    problems.push(`failed to parse GENERATED_HEADER from ${baseCommit.slice(0, 12)}:${GENERATE_TOOL_PATH}`);
  }

  const ledgerPath = parseExportedStringConst(directCopySource, 'LEDGER_PATH');
  const directCopyToolPath = parseExportedStringConst(directCopySource, 'TOOL_PATH');
  if (!ledgerPath || !isSafeRelativePosixPath(ledgerPath)) {
    problems.push(`failed to parse valid LEDGER_PATH from ${baseCommit.slice(0, 12)}:${DIRECT_COPY_TOOL_PATH}`);
  }
  if (!directCopyToolPath || !isSafeRelativePosixPath(directCopyToolPath)) {
    problems.push(`failed to parse valid TOOL_PATH from ${baseCommit.slice(0, 12)}:${DIRECT_COPY_TOOL_PATH}`);
  }

  if (problems.length) {
    return {ok: false, contract: null, problems};
  }

  const toolGuardPaths = Object.freeze([...new Set([...TOOL_GUARD_PATHS, directCopyToolPath])]);

  return {
    ok: true,
    contract: Object.freeze({
      allLocales: Object.freeze(allLocales),
      generatedHeader,
      directCopyToolPath,
      ledgerPath,
      toolGuardPaths,
    }),
    problems: [],
  };
}

function readCatalogFeatures(realRoot) {
  const dir = join(realRoot, CATALOG_DIR, 'en-US');
  if (!existsSync(dir)) {
    return {ok: false, features: [], problems: [`missing en-US catalog directory: ${CATALOG_DIR}/en-US`]};
  }
  const files = readdirSync(dir).filter(name => name.endsWith('.json'));
  const features = [];
  const problems = [];
  for (const file of files) {
    const name = file.slice(0, -5);
    if (!FEATURE_NAME.test(name)) {
      problems.push(`invalid en-US feature catalog filename: ${CATALOG_DIR}/en-US/${file}`);
      continue;
    }
    features.push(name);
  }
  features.sort(compareEn);
  return {ok: problems.length === 0, features, problems};
}

function isGeneratedFragmentPath(relPath, locales) {
  const parts = relPath.split('/');
  if (parts.length !== 2) return false;
  const [dir, file] = parts;
  if (dir !== 'messages' && !locales.includes(dir)) return false;
  if (!file.endsWith('.ts')) return false;
  return FEATURE_NAME.test(file.slice(0, -3));
}

function hasGeneratedHeader(text, header) {
  return text.startsWith(`${header}\n`) || text.startsWith(`${header}\r\n`);
}

function listTrackedGeneratedEntries(git) {
  const raw = git(['ls-files', '--stage', '-z', '--', GENERATED_DIR]);
  if (!raw) return [];
  const byPath = new Map();
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [, oid] = entry.slice(0, tab).split(' ');
    const path = entry.slice(tab + 1);
    const oids = byPath.get(path) ?? [];
    if (oid && !oids.includes(oid)) oids.push(oid);
    byPath.set(path, oids);
  }
  return [...byPath.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function hasOwnedGitBlobs(git, oids, generatedHeader) {
  return oids.length > 0 && oids.every(oid => hasGeneratedHeader(git(['cat-file', 'blob', oid]), generatedHeader));
}

function isOwnedRemovedFragment(realRoot, git, path, oids, locales, generatedHeader) {
  if (!path.startsWith(`${GENERATED_DIR}/`)) return false;
  const relPath = path.slice(GENERATED_DIR.length + 1);
  if (!isGeneratedFragmentPath(relPath, locales)) return false;
  if (findSymlinkedOutputPaths(realRoot, [path]).length > 0) {
    return hasOwnedGitBlobs(git, oids, generatedHeader);
  }
  const fullPath = join(realRoot, path);
  let stat;
  try {
    stat = lstatSync(fullPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return hasOwnedGitBlobs(git, oids, generatedHeader);
    }
    throw error;
  }
  if (!stat.isFile()) return false;
  return hasGeneratedHeader(readFileSync(fullPath, 'utf8'), generatedHeader);
}

/**
 * Inspects every output path and each of its ancestor directories inside `realRoot` using `lstatSync`
 * (without following symlinks) so writes and staging can never follow a symlink outside or inside the repo.
 */
function findSymlinkedOutputPaths(realRoot, outputPaths) {
  const checked = new Set();
  const missing = new Set();
  const symlinks = new Set();

  for (const relPath of outputPaths) {
    const parts = relPath.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (symlinks.has(current) || missing.has(current)) break;
      if (checked.has(current)) continue;
      checked.add(current);
      let stat;
      try {
        stat = lstatSync(join(realRoot, current));
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          missing.add(current);
          break;
        }
        throw error;
      }
      if (stat.isSymbolicLink()) {
        symlinks.add(current);
        break;
      }
    }
  }

  return [...symlinks].sort();
}

/**
 * Checks whether the merge candidate is safe for deterministic catalog regeneration and ledger
 * landing: no catalog source conflicts, no unstaged catalog edits, no changes to the
 * approved generator/ledger tooling or package dependencies, and no symlinks on outputs or ancestors.
 */
export function inspectPreflight({root = DEFAULT_ROOT, base, ours, env} = {}) {
  const realRoot = realpathSync(resolve(root));
  const git = makeGit(realRoot, env);
  const problems = [];

  let baseCommit = '';
  let oursCommit = '';
  try {
    baseCommit = git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).trim();
  } catch {
    problems.push(`base ref is not a valid commit: ${base}`);
  }
  try {
    oursCommit = git(['rev-parse', '--verify', '--quiet', `${ours}^{commit}`]).trim();
  } catch {
    problems.push(`ours ref is not a valid commit: ${ours}`);
  }
  if (problems.length) {
    return {
      ok: false,
      root: realRoot,
      baseCommit,
      oursCommit,
      baseContract: null,
      toolChanges: [],
      catalogConflicts: [],
      unstagedCatalogs: [],
      outputSymlinks: [],
      problems,
    };
  }

  const baseInfo = readBaseContract(git, baseCommit);
  if (!baseInfo.ok || !baseInfo.contract) {
    return {
      ok: false,
      root: realRoot,
      baseCommit,
      oursCommit,
      baseContract: null,
      toolChanges: [],
      catalogConflicts: [],
      unstagedCatalogs: [],
      outputSymlinks: [],
      problems: baseInfo.problems,
    };
  }
  const rawContract = baseInfo.contract;
  const featureInfo = readCatalogFeatures(realRoot);
  if (!featureInfo.ok) {
    problems.push(...featureInfo.problems);
  }
  const generatedFiles = Object.freeze([
    ...rawContract.allLocales.map(locale => `${GENERATED_DIR}/${locale}.ts`),
    `${GENERATED_DIR}/messages.ts`,
    ...rawContract.allLocales.flatMap(locale =>
      featureInfo.features.map(feature => `${GENERATED_DIR}/${locale}/${feature}.ts`),
    ),
    ...featureInfo.features.map(feature => `${GENERATED_DIR}/messages/${feature}.ts`),
  ]);
  const generatedSet = new Set(generatedFiles);
  const removedGeneratedFiles = listTrackedGeneratedEntries(git)
    .filter(([path, oids]) => !generatedSet.has(path)
      && isOwnedRemovedFragment(realRoot, git, path, oids, rawContract.allLocales, rawContract.generatedHeader))
    .map(([path]) => path);
  const landingOutputPaths = Object.freeze([
    ...generatedFiles,
    ...removedGeneratedFiles,
    rawContract.ledgerPath,
  ]);
  const baseContract = Object.freeze({
    directCopyToolPath: rawContract.directCopyToolPath,
    ledgerPath: rawContract.ledgerPath,
    toolGuardPaths: rawContract.toolGuardPaths,
    generatedFiles,
    landingOutputPaths,
  });

  const guardSet = new Set(baseContract.toolGuardPaths);
  const toolChanges = new Set([
    ...listDiffPaths(git, ['diff', '--name-only', baseCommit, oursCommit, '--', ...baseContract.toolGuardPaths]),
    ...listDiffPaths(git, ['diff', '--name-only', baseCommit, '--', ...baseContract.toolGuardPaths]),
    ...listDiffPaths(git, ['diff', '--cached', '--name-only', baseCommit, '--', ...baseContract.toolGuardPaths]),
  ]);

  const statusEntries = parsePorcelain(git(['status', '--porcelain=v1', '-z', '--untracked-files=all']));
  const catalogConflicts = new Set();
  const unstagedCatalogs = new Set();

  for (const entry of statusEntries) {
    if (guardSet.has(entry.path)) {
      toolChanges.add(entry.path);
    }
    if (entry.path === CATALOG_DIR || entry.path.startsWith(`${CATALOG_DIR}/`)) {
      if (UNMERGED_CODES.has(entry.code)) {
        catalogConflicts.add(`${entry.code} ${entry.path}`);
      } else if ((entry.x === '?' && entry.y === '?') || entry.y !== ' ') {
        unstagedCatalogs.add(`${entry.code} ${entry.path}`);
      }
    }
  }

  for (const relPath of walkJsonFiles(join(realRoot, CATALOG_DIR), realRoot)) {
    const content = readFileSync(join(realRoot, relPath), 'utf8');
    if (hasConflictMarkers(content)) {
      catalogConflicts.add(`markers ${relPath}`);
    }
  }

  const outputSymlinks = findSymlinkedOutputPaths(realRoot, baseContract.landingOutputPaths);

  const sortedToolChanges = [...toolChanges].sort();
  const sortedCatalogConflicts = [...catalogConflicts].sort();
  const sortedUnstagedCatalogs = [...unstagedCatalogs].sort();

  if (sortedToolChanges.length) {
    problems.push(
      `tooling or dependency files changed (stop for manual review): ${sortedToolChanges.join(', ')}`,
    );
  }
  if (sortedCatalogConflicts.length) {
    problems.push(
      `catalog source conflicts remain (resolve source JSON first): ${sortedCatalogConflicts.join(', ')}`,
    );
  }
  if (sortedUnstagedCatalogs.length) {
    problems.push(
      `catalog source files have unstaged or untracked edits (stage resolved JSON first): ${sortedUnstagedCatalogs.join(', ')}`,
    );
  }
  if (outputSymlinks.length) {
    problems.push(
      `output path or ancestor is a symbolic link (refuse to write through symlink): ${outputSymlinks.join(', ')}`,
    );
  }

  return {
    ok: problems.length === 0,
    root: realRoot,
    baseCommit,
    oursCommit,
    baseContract,
    toolChanges: sortedToolChanges,
    catalogConflicts: sortedCatalogConflicts,
    unstagedCatalogs: sortedUnstagedCatalogs,
    outputSymlinks,
    problems,
  };
}

/**
 * Restores generated i18n artifacts from resolved catalog sources and derives/verifies the
 * direct-copy ledger using the approved tools already committed in `base`.
 * Never commits, never merges, and when `stage` is true only stages the exact regenerated
 * artifacts and ledger path.
 */
export function landI18n({
  root = DEFAULT_ROOT,
  base,
  ours,
  check = false,
  stage = false,
  allowManyRaises = false,
  env,
} = {}) {
  if (!base || !ours) {
    throw new Error('landI18n requires --base <ref> and --ours <ref>');
  }
  if (check && stage) {
    throw new Error('--check and --stage cannot be combined');
  }

  const preflight = inspectPreflight({root, base, ours, env});
  if (!preflight.ok || !preflight.baseContract) {
    return {
      ok: false,
      stage: 'preflight',
      preflight,
      steps: [],
      stagedPaths: [],
      problems: preflight.problems,
    };
  }

  const {root: realRoot, baseCommit, oursCommit, baseContract} = preflight;
  const directCopyScript = baseContract.directCopyToolPath;
  const landArgs = ['land', '--base', baseCommit, '--ours', oursCommit];
  if (allowManyRaises) landArgs.push('--allow-many-raises');

  const plan = check
    ? [
        {name: 'generate:check', script: GENERATE_TOOL_PATH, args: ['--check']},
        {name: 'direct-copy:land-check', script: directCopyScript, args: [...landArgs, '--check']},
        {name: 'direct-copy:check', script: directCopyScript, args: ['check']},
        {name: 'direct-copy:compare-base', script: directCopyScript, args: ['compare-base', baseCommit]},
      ]
    : [
        {name: 'direct-copy:land', script: directCopyScript, args: landArgs},
        {name: 'generate', script: GENERATE_TOOL_PATH, args: []},
        {name: 'generate:check', script: GENERATE_TOOL_PATH, args: ['--check']},
        {name: 'direct-copy:land-check', script: directCopyScript, args: [...landArgs, '--check']},
        {name: 'direct-copy:check', script: directCopyScript, args: ['check']},
        {name: 'direct-copy:compare-base', script: directCopyScript, args: ['compare-base', baseCommit]},
      ];

  const steps = [];
  for (const item of plan) {
    const res = runNodeScript(realRoot, item.script, item.args, env);
    steps.push({name: item.name, ...res});
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || res.error || `exit ${res.status}`).trim();
      return {
        ok: false,
        stage: item.name,
        preflight,
        steps,
        stagedPaths: [],
        problems: [`${item.name} failed: ${detail}`],
      };
    }
  }

  let stagedPaths = [];
  if (stage) {
    const postSymlinks = findSymlinkedOutputPaths(realRoot, baseContract.landingOutputPaths);
    if (postSymlinks.length) {
      return {
        ok: false,
        stage: 'stage',
        preflight,
        steps,
        stagedPaths: [],
        problems: [
          `output path or ancestor became a symbolic link before staging: ${postSymlinks.join(', ')}`,
        ],
      };
    }
    const git = makeGit(realRoot, env);
    git(['add', '--', ...baseContract.landingOutputPaths]);
    stagedPaths = [...baseContract.landingOutputPaths];
  }

  return {
    ok: true,
    stage: 'done',
    preflight,
    steps,
    stagedPaths,
    problems: [],
  };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function main(argv) {
  const base = option(argv, '--base');
  const ours = option(argv, '--ours');
  const root = option(argv, '--root') ?? DEFAULT_ROOT;
  const check = argv.includes('--check');
  const stage = argv.includes('--stage');
  const allowManyRaises = argv.includes('--allow-many-raises');

  if (!base || !ours) {
    throw new Error(
      'Usage: node packages/momo-core/src/i18n/tooling/land.mjs --base <ref> --ours <ref> [--check] [--stage] [--allow-many-raises] [--root <dir>]',
    );
  }

  const result = landI18n({root, base, ours, check, stage, allowManyRaises});
  if (!result.ok) {
    for (const problem of result.problems) console.error(problem);
    process.exitCode = 1;
    return;
  }
  const mode = check ? 'verified' : stage ? `restored and staged ${result.stagedPaths.length} paths` : 'restored and verified';
  console.error(`i18n-land: ${mode} (base ${result.preflight.baseCommit.slice(0, 12)}, ours ${result.preflight.oursCommit.slice(0, 12)})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
