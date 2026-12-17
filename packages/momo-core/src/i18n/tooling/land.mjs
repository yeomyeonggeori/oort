// Build/landing only: restore generated i18n catalogs from source JSON and verify the direct-copy
// ledger together during a merge landing (#7576). Never import from product runtime code.
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {COMPLETE_LOCALES, DRAFT_LOCALES} from './generate.mjs';
import {LEDGER_PATH, TOOL_PATH as DIRECT_COPY_TOOL_PATH} from './direct-copy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, '../../../../..');

export const CATALOG_DIR = 'packages/momo-core/src/i18n/catalogs';
export const GENERATED_DIR = 'packages/momo-core/src/i18n/generated';
export const GENERATE_TOOL_PATH = 'packages/momo-core/src/i18n/tooling/generate.mjs';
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

/** Exact paths produced by the approved catalog generator. */
export const GENERATED_FILES = Object.freeze([
  ...[...COMPLETE_LOCALES, ...DRAFT_LOCALES].map(locale => `${GENERATED_DIR}/${locale}.ts`),
  `${GENERATED_DIR}/messages.ts`,
]);

/** Exact paths this landing helper is permitted to stage when `--stage` is requested. */
export const LANDING_OUTPUT_PATHS = Object.freeze([...GENERATED_FILES, LEDGER_PATH]);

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

/**
 * Checks whether the merge candidate is safe for deterministic catalog regeneration and ledger
 * landing: no catalog source conflicts, no unstaged catalog edits, and no changes to the
 * approved generator/ledger tooling or package dependencies.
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
      toolChanges: [],
      catalogConflicts: [],
      unstagedCatalogs: [],
      problems,
    };
  }

  const guardSet = new Set(TOOL_GUARD_PATHS);
  const toolChanges = new Set([
    ...listDiffPaths(git, ['diff', '--name-only', baseCommit, oursCommit, '--', ...TOOL_GUARD_PATHS]),
    ...listDiffPaths(git, ['diff', '--name-only', baseCommit, '--', ...TOOL_GUARD_PATHS]),
    ...listDiffPaths(git, ['diff', '--cached', '--name-only', baseCommit, '--', ...TOOL_GUARD_PATHS]),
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

  return {
    ok: problems.length === 0,
    root: realRoot,
    baseCommit,
    oursCommit,
    toolChanges: sortedToolChanges,
    catalogConflicts: sortedCatalogConflicts,
    unstagedCatalogs: sortedUnstagedCatalogs,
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
  if (!preflight.ok) {
    return {
      ok: false,
      stage: 'preflight',
      preflight,
      steps: [],
      stagedPaths: [],
      problems: preflight.problems,
    };
  }

  const {root: realRoot, baseCommit, oursCommit} = preflight;
  const landArgs = ['land', '--base', baseCommit, '--ours', oursCommit];
  if (allowManyRaises) landArgs.push('--allow-many-raises');

  const plan = check
    ? [
        {name: 'generate:check', script: GENERATE_TOOL_PATH, args: ['--check']},
        {name: 'direct-copy:land-check', script: DIRECT_COPY_TOOL_PATH, args: [...landArgs, '--check']},
        {name: 'direct-copy:check', script: DIRECT_COPY_TOOL_PATH, args: ['check']},
        {name: 'direct-copy:compare-base', script: DIRECT_COPY_TOOL_PATH, args: ['compare-base', baseCommit]},
      ]
    : [
        {name: 'direct-copy:land', script: DIRECT_COPY_TOOL_PATH, args: landArgs},
        {name: 'generate', script: GENERATE_TOOL_PATH, args: []},
        {name: 'generate:check', script: GENERATE_TOOL_PATH, args: ['--check']},
        {name: 'direct-copy:land-check', script: DIRECT_COPY_TOOL_PATH, args: [...landArgs, '--check']},
        {name: 'direct-copy:check', script: DIRECT_COPY_TOOL_PATH, args: ['check']},
        {name: 'direct-copy:compare-base', script: DIRECT_COPY_TOOL_PATH, args: ['compare-base', baseCommit]},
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
    const git = makeGit(realRoot, env);
    git(['add', '--', ...LANDING_OUTPUT_PATHS]);
    stagedPaths = [...LANDING_OUTPUT_PATHS];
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
