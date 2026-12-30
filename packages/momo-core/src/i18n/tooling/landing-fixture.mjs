// Node-only git fixture for `landing.test.ts` (#7576); never imported by runtime code.
import {execFileSync, spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {COMPLETE_LOCALES, DRAFT_LOCALES, generate} from './generate.mjs';
import {ANCHOR_SEAL, LEDGER_PATH, TOOL_PATH as DIRECT_COPY_TOOL_PATH, anchorSeal, serializeLedger} from './direct-copy.mjs';
import {CATALOG_DIR, GENERATED_DIR, GENERATE_TOOL_PATH, LAND_TOOL_PATH, landI18n} from './land.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const ALL_LOCALES = [...COMPLETE_LOCALES, ...DRAFT_LOCALES];
const MERGED_FEATURES = ['alpha', 'beta', 'sample'];
const FIXTURE_GENERATED_FILES = Object.freeze([
  ...ALL_LOCALES.map(locale => `${GENERATED_DIR}/${locale}.ts`),
  `${GENERATED_DIR}/messages.ts`,
  ...ALL_LOCALES.flatMap(locale =>
    MERGED_FEATURES.map(feature => `${GENERATED_DIR}/${locale}/${feature}.ts`),
  ),
  ...MERGED_FEATURES.map(feature => `${GENERATED_DIR}/messages/${feature}.ts`),
]);
const FIXTURE_OUTPUT_PATHS = Object.freeze([...FIXTURE_GENERATED_FILES, LEDGER_PATH]);

const FILE_A = 'clients/web/src/A.tsx';
const FILE_B = 'clients/web/src/B.tsx';
const FILE_C = 'clients/web/src/C.tsx';
const FILE_D = 'clients/web/src/D.tsx';
const REASON_BASE = 'Temporary banner heading kept until the settings screen migrates to catalog keys.';
const REASON_OURS = 'Temporary empty state copy kept until the sidebar card migrates to catalog keys.';

function readRepoFile(relPath) {
  return readFileSync(join(ROOT, relPath), 'utf8');
}

function nodeModulesRoot() {
  return dirname(dirname(createRequire(import.meta.url).resolve('typescript/package.json')));
}

function writeFiles(root, files) {
  for (const [relPath, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, relPath)), {recursive: true});
    writeFileSync(join(root, relPath), text);
  }
}

function isolatedGit(work, compileCacheDir) {
  writeFileSync(
    join(work, 'gitconfig'),
    '[init]\n\tdefaultBranch = track\n[commit]\n\tgpgsign = false\n[core]\n\thooksPath = /dev/null\n',
  );
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: work,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(work, 'gitconfig'),
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    ...(compileCacheDir ? {NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || compileCacheDir} : {}),
  };
  const git = (cwd, ...args) => execFileSync('git', args, {cwd, env, encoding: 'utf8'}).trim();
  const gitTry = (cwd, ...args) => spawnSync('git', args, {cwd, env, encoding: 'utf8'});
  return {env, git, gitTry};
}

function featureCatalogFiles(feature, enEntries, koEntries) {
  const files = {};
  for (const locale of ALL_LOCALES) {
    const entries = locale === 'en-US' ? enEntries : locale === 'ko-KR' ? koEntries : {};
    files[`${CATALOG_DIR}/${locale}/${feature}.json`] = `${JSON.stringify(entries, null, 2)}\n`;
  }
  return files;
}

function runGenerateInProcess(repo) {
  generate({
    catalogRoot: join(repo, CATALOG_DIR),
    outputRoot: join(repo, GENERATED_DIR),
  });
}

function readGeneratedSnapshot(repo) {
  const snap = {};
  for (const relPath of FIXTURE_GENERATED_FILES) {
    const full = join(repo, relPath);
    snap[relPath] = existsSync(full) ? readFileSync(full, 'utf8') : null;
  }
  snap[LEDGER_PATH] = readFileSync(join(repo, LEDGER_PATH), 'utf8');
  return snap;
}

function readIndexSnapshot(repo, env) {
  const raw = execFileSync('git', ['ls-files', '--stage', '-z'], {cwd: repo, env, encoding: 'utf8'});
  return raw
    .split('\0')
    .filter(Boolean)
    .map(entry => {
      const tab = entry.indexOf('\t');
      const [mode, oid, stage] = entry.slice(0, tab).split(' ');
      return {mode, oid, stage: Number(stage), path: entry.slice(tab + 1)};
    });
}

// Cached initial template repo copied per test to avoid rebuilding identical commits.
let templateFixture = null;

function getTemplateFixture() {
  if (templateFixture) return templateFixture;
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'oort-i18n-land-tpl-')));
  const compileCacheDir = join(work, 'node-compile-cache');
  mkdirSync(compileCacheDir, {recursive: true});
  process.once('exit', () => {
    try {
      rmSync(work, {recursive: true, force: true});
    } catch {
      // Ignore cleanup failures during exit.
    }
  });

  const {git} = isolatedGit(work, compileCacheDir);
  const repo = join(work, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  symlinkSync(nodeModulesRoot(), join(repo, 'node_modules'));

  const anchorHead = '1'.repeat(40);
  const anchor = {
    [FILE_A]: {ko: 3, en: 0},
    [FILE_B]: {ko: 1, en: 0},
    [FILE_C]: {ko: 1, en: 0},
    [FILE_D]: {ko: 2, en: 0},
  };
  const baseAnchorLedger = {version: 2, anchorHead, anchor, lowered: {}, raises: []};
  const fixtureSeal = anchorSeal(baseAnchorLedger);
  const realDirectCopy = readRepoFile(DIRECT_COPY_TOOL_PATH);
  const sealedDirectCopy = realDirectCopy.replace(
    `export const ANCHOR_SEAL = '${ANCHOR_SEAL}';`,
    `export const ANCHOR_SEAL = '${fixtureSeal}';`,
  );
  if (sealedDirectCopy === realDirectCopy) {
    throw new Error('failed to replace ANCHOR_SEAL in direct-copy.mjs fixture copy');
  }

  writeFiles(repo, {
    'packages/momo-core/package.json': JSON.stringify({name: '@momo/core', type: 'module'}, null, 2) + '\n',
    [GENERATE_TOOL_PATH]: readRepoFile(GENERATE_TOOL_PATH),
    [DIRECT_COPY_TOOL_PATH]: sealedDirectCopy,
    [LAND_TOOL_PATH]: readRepoFile(LAND_TOOL_PATH),
    ...featureCatalogFiles(
      'sample',
      {'sample.surface.base': 'Base label'},
      {'sample.surface.base': '기본 문구'},
    ),
    [FILE_A]: 'export const A = () => <><p>하나</p><p>둘</p><p>셋</p></>;\n',
    [FILE_B]: 'export const B = () => <p>기준 하나</p>;\n',
    [FILE_C]: 'export const C = () => <p>후보 하나</p>;\n',
    [FILE_D]: 'export const D = () => <><p>줄일 하나</p><p>줄일 둘</p></>;\n',
    [LEDGER_PATH]: serializeLedger(baseAnchorLedger),
  });
  runGenerateInProcess(repo);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'u0: anchor catalogs, tools and sources');
  const u0 = git(repo, 'rev-parse', 'HEAD');

  // `track` (base): adds alpha feature, lowers A (3 -> 1), adds approved raise #5700 on B (1 -> 2).
  const baseLedger = {
    ...baseAnchorLedger,
    lowered: {[FILE_A]: {ko: 1, en: 0}},
    raises: [{file: FILE_B, issue: 5700, ko: 1, reason: REASON_BASE}],
  };
  writeFiles(repo, {
    ...featureCatalogFiles(
      'alpha',
      {'alpha.surface.title': 'Alpha title'},
      {'alpha.surface.title': '알파 제목'},
    ),
    [FILE_A]: 'export const A = () => <p>하나</p>;\n',
    [FILE_B]: 'export const B = () => <><p>기준 하나</p><p>기준 예외</p></>;\n',
    [LEDGER_PATH]: serializeLedger(baseLedger),
  });
  runGenerateInProcess(repo);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'u1: track adds alpha, lowers A, raises B #5700');
  const baseCommit = git(repo, 'rev-parse', 'HEAD');

  // `feature` (ours): branches from u0, adds beta feature, lowers D (2 -> 0), adds approved raise #5701 on C (1 -> 2).
  git(repo, 'checkout', '-qb', 'feature', u0);
  const oursLedger = {
    ...baseAnchorLedger,
    lowered: {[FILE_D]: {ko: 0, en: 0}},
    raises: [{file: FILE_C, issue: 5701, ko: 1, reason: REASON_OURS}],
  };
  writeFiles(repo, {
    ...featureCatalogFiles(
      'beta',
      {'beta.surface.title': 'Beta title'},
      {'beta.surface.title': '베타 제목'},
    ),
    [FILE_C]: 'export const C = () => <><p>후보 하나</p><p>후보 예외</p></>;\n',
    [FILE_D]: 'export const D = ({t}: {t: {formatMessage: (k: string) => string}}) => <p>{t.formatMessage("beta.surface.title")}</p>;\n',
    [LEDGER_PATH]: serializeLedger(oursLedger),
  });
  runGenerateInProcess(repo);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'f1: feature adds beta, lowers D, raises C #5701');
  const oursCommit = git(repo, 'rev-parse', 'HEAD');

  // Return to `track` ready to attempt merges.
  git(repo, 'checkout', '-q', 'track');

  templateFixture = {repo, compileCacheDir, u0, baseCommit, oursCommit, baseAnchorLedger};
  return templateFixture;
}

/**
 * Creates an isolated git repo with a `base` (`track`) and `ours` (`feature`) branch that diverge
 * on both catalogs/generated files and the direct-copy ledger, then invokes `fn(ctx)` and cleans up.
 */
export function withLandingFixture(fn) {
  const tpl = getTemplateFixture();
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'oort-i18n-land-')));
  try {
    const {env, git, gitTry} = isolatedGit(work, tpl.compileCacheDir);
    const repo = join(work, 'repo');
    const tplNodeModules = join(tpl.repo, 'node_modules');
    cpSync(tpl.repo, repo, {recursive: true, filter: src => src !== tplNodeModules});
    symlinkSync(nodeModulesRoot(), join(repo, 'node_modules'));

    const {u0, baseCommit, oursCommit} = tpl;
    const baseAnchorLedger = structuredClone(tpl.baseAnchorLedger);

    const startMerge = (ref = oursCommit) => {
      const res = gitTry(repo, 'merge', '--no-commit', '--no-ff', ref);
      const status = git(repo, 'status', '--porcelain=v1');
      return {statusCode: res.status ?? 1, status, stdout: res.stdout ?? '', stderr: res.stderr ?? ''};
    };

    const runLand = (opts = {}) => landI18n({
      root: repo,
      base: opts.base ?? baseCommit,
      ours: opts.ours ?? oursCommit,
      check: opts.check ?? false,
      stage: opts.stage ?? false,
      allowManyRaises: opts.allowManyRaises ?? false,
      env,
    });

    const runLandCli = (args = []) => spawnSync(
      process.execPath,
      [LAND_TOOL_PATH, ...args],
      {cwd: repo, env, encoding: 'utf8', timeout: 60_000},
    );

    return fn({
      work,
      repo,
      env,
      u0,
      baseCommit,
      oursCommit,
      baseAnchorLedger,
      generatedFiles: FIXTURE_GENERATED_FILES,
      landingOutputPaths: FIXTURE_OUTPUT_PATHS,
      files: {FILE_A, FILE_B, FILE_C, FILE_D},
      reasons: {REASON_BASE, REASON_OURS},
      git: (...args) => git(repo, ...args),
      gitTry: (...args) => gitTry(repo, ...args),
      write: files => writeFiles(repo, files),
      remove: relPath => rmSync(join(repo, relPath), {force: true}),
      read: relPath => readFileSync(join(repo, relPath), 'utf8'),
      exists: relPath => existsSync(join(repo, relPath)),
      replaceWithSymlink: (relPath, target) => {
        const fullPath = join(repo, relPath);
        rmSync(fullPath, {recursive: true, force: true});
        mkdirSync(dirname(fullPath), {recursive: true});
        symlinkSync(target, fullPath);
      },
      readJson: relPath => JSON.parse(readFileSync(join(repo, relPath), 'utf8')),
      readGeneratedSnapshot: () => readGeneratedSnapshot(repo),
      readIndexSnapshot: () => readIndexSnapshot(repo, env),
      featureCatalogFiles,
      serializeLedger,
      runGenerate: () => runGenerateInProcess(repo),
      startMerge,
      runLand,
      runLandCli,
    });
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
}
