import {describe, expect, it} from 'vitest';
import {
  CATALOG_DIR,
  DIRECT_COPY_TOOL_PATH,
  GENERATED_DIR,
  GENERATE_TOOL_PATH,
  hasConflictMarkers,
  parsePorcelain,
} from './tooling/land.mjs';
import {COMPLETE_LOCALES, DRAFT_LOCALES} from './tooling/generate.mjs';
import {LEDGER_PATH, type Ledger} from './tooling/direct-copy.mjs';
import {withLandingFixture} from './tooling/landing-fixture.mjs';

describe('i18n landing helpers (pure parsing)', () => {
  it('parses porcelain v1 -z entries including renames and detects git conflict markers', () => {
    const raw = [
      'UU packages/momo-core/src/i18n/catalogs/en-US/sample.json',
      'R  packages/momo-core/src/i18n/catalogs/en-US/new.json',
      'packages/momo-core/src/i18n/catalogs/en-US/old.json',
      '?? notes.tmp',
      '',
    ].join('\0');
    expect(parsePorcelain(raw)).toEqual([
      {x: 'U', y: 'U', code: 'UU', path: 'packages/momo-core/src/i18n/catalogs/en-US/sample.json'},
      {x: 'R', y: ' ', code: 'R ', path: 'packages/momo-core/src/i18n/catalogs/en-US/new.json'},
      {x: '?', y: '?', code: '??', path: 'notes.tmp'},
    ]);
    expect(hasConflictMarkers('<<<<<<< HEAD\n{"a":"1"}\n=======\n{"a":"2"}\n>>>>>>> feature\n')).toBe(true);
    expect(hasConflictMarkers('{"sample.surface.base": "Base"}\n')).toBe(false);
  });
});

describe('i18n catalog restoration and direct-copy ledger landing (#7576)', () => {
  it('restores conflicting generated files and ledger from both sides, preserves raises and lowered counts, stages only approved outputs, and is idempotent', () => {
    withLandingFixture(ctx => {
      const merge = ctx.startMerge();
      // Generated artifacts and the ledger genuinely conflicted in git merge.
      expect(merge.statusCode).not.toBe(0);
      expect(merge.status).toContain(`UU ${LEDGER_PATH}`);
      expect(merge.status).toContain('UU packages/momo-core/src/i18n/generated/en-US.ts');

      // An unrelated untracked file must never be staged by the landing helper.
      ctx.write({'unrelated-scratch.txt': 'do not stage me\n'});

      const first = ctx.runLand({stage: true});
      expect(first.ok, first.problems.join('\n')).toBe(true);
      expect(first.preflight.baseContract?.generatedFiles).toEqual([...ctx.generatedFiles]);
      expect(first.preflight.baseContract?.landingOutputPaths).toEqual([...ctx.landingOutputPaths]);
      expect(first.stagedPaths).toEqual([...ctx.landingOutputPaths]);

      // Restored generated outputs contain keys from both base (alpha) and ours (beta).
      const messagesTs = ctx.read('packages/momo-core/src/i18n/generated/messages.ts');
      expect(messagesTs).toContain('./messages/sample');
      expect(messagesTs).toContain('./messages/alpha');
      expect(messagesTs).toContain('./messages/beta');
      expect(ctx.read('packages/momo-core/src/i18n/generated/messages/sample.ts')).toContain('"sample.surface.base"');
      expect(ctx.read('packages/momo-core/src/i18n/generated/messages/alpha.ts')).toContain('"alpha.surface.title"');
      expect(ctx.read('packages/momo-core/src/i18n/generated/messages/beta.ts')).toContain('"beta.surface.title"');

      // Restored ledger preserves both base (#5700) and ours (#5701) raises, and both lowered counts (A and D).
      const mergedLedger = ctx.readJson<Ledger>(LEDGER_PATH);
      expect(mergedLedger.raises).toEqual([
        {file: ctx.files.FILE_B, issue: 5700, ko: 1, reason: ctx.reasons.REASON_BASE},
        {file: ctx.files.FILE_C, issue: 5701, ko: 1, reason: ctx.reasons.REASON_OURS},
      ]);
      expect(mergedLedger.lowered).toEqual({
        [ctx.files.FILE_A]: {ko: 1, en: 0},
        [ctx.files.FILE_D]: {ko: 0, en: 0},
      });

      // Only approved outputs (plus already-merged source/catalog paths) are staged; unrelated file stays untracked.
      const staged = ctx.git('diff', '--cached', '--name-only').split('\n').filter(Boolean);
      for (const path of [
        'packages/momo-core/src/i18n/generated/en-US.ts',
        'packages/momo-core/src/i18n/generated/ko-KR.ts',
        'packages/momo-core/src/i18n/generated/messages.ts',
        LEDGER_PATH,
      ]) {
        expect(staged).toContain(path);
      }
      expect(staged).not.toContain('unrelated-scratch.txt');
      const statusAfter = parsePorcelain(ctx.git('status', '--porcelain=v1', '-z', '--untracked-files=all'));
      for (const path of ctx.landingOutputPaths) {
        const entry = statusAfter.find(item => item.path === path);
        expect(entry?.y ?? ' ', path).toBe(' ');
      }
      expect(statusAfter).toContainEqual({x: '?', y: '?', code: '??', path: 'unrelated-scratch.txt'});

      // --check passes on the restored state.
      const checkRes = ctx.runLand({check: true});
      expect(checkRes.ok, checkRes.problems.join('\n')).toBe(true);

      // Re-running land produces byte-identical generated files and ledger.
      const snapBefore = ctx.readGeneratedSnapshot();
      const second = ctx.runLand({stage: true});
      expect(second.ok, second.problems.join('\n')).toBe(true);
      expect(second.stagedPaths).toEqual(first.stagedPaths);
      expect(ctx.readGeneratedSnapshot()).toEqual(snapBefore);

      // CLI exits 0 on valid --check.
      const cliOk = ctx.runLandCli(['--base', ctx.baseCommit, '--ours', ctx.oursCommit, '--check']);
      expect(cliOk.status).toBe(0);
    });
  });

  it('stops when catalog source JSON has a git merge conflict, leftover conflict markers, or unstaged edits', () => {
    withLandingFixture(ctx => {
      // Create a conflicting edit on the same catalog key in feature branch.
      ctx.git('checkout', '-qb', 'conflict-source', ctx.u0);
      ctx.write(ctx.featureCatalogFiles('sample', {'sample.surface.base': 'Ours label'}, {'sample.surface.base': '후보 문구'}));
      ctx.runGenerate();
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'conflict-source: edit sample.surface.base');
      const conflictOurs = ctx.git('rev-parse', 'HEAD');

      ctx.git('checkout', '-q', 'track');
      ctx.write(ctx.featureCatalogFiles('sample', {'sample.surface.base': 'Base edited'}, {'sample.surface.base': '기준 수정'}));
      ctx.runGenerate();
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'track: edit sample.surface.base');
      const conflictBase = ctx.git('rev-parse', 'HEAD');

      const merge = ctx.startMerge(conflictOurs);
      expect(merge.statusCode).not.toBe(0);
      const enSample = `${CATALOG_DIR}/en-US/sample.json`;
      const koSample = `${CATALOG_DIR}/ko-KR/sample.json`;
      expect(merge.status).toContain(`UU ${enSample}`);

      // Case 1 (Git UU only): remove conflict markers in working tree while leaving unmerged stages in the index.
      ctx.write(ctx.featureCatalogFiles('sample', {'sample.surface.base': 'Resolved'}, {'sample.surface.base': '해결됨'}));
      expect(hasConflictMarkers(ctx.read(enSample))).toBe(false);
      expect(hasConflictMarkers(ctx.read(koSample))).toBe(false);
      const beforeSnap = ctx.readGeneratedSnapshot();
      const indexBeforeUnmerged = ctx.readIndexSnapshot();
      expect(indexBeforeUnmerged.some(entry => entry.path === enSample && entry.stage > 0)).toBe(true);
      const stoppedUnmerged = ctx.runLand({base: conflictBase, ours: conflictOurs, stage: true});
      expect(stoppedUnmerged.ok).toBe(false);
      expect(stoppedUnmerged.stage).toBe('preflight');
      expect(stoppedUnmerged.stagedPaths).toEqual([]);
      expect(stoppedUnmerged.preflight.catalogConflicts).toContain(`UU ${enSample}`);
      expect(stoppedUnmerged.preflight.catalogConflicts.some(item => item.startsWith('markers '))).toBe(false);
      // Stopped before touching generated files, ledger, or the Git index.
      expect(ctx.readGeneratedSnapshot()).toEqual(beforeSnap);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeUnmerged);

      // Case 2 (markers only): even if someone `git add`s a catalog JSON with conflict markers (clearing UU), preflight stops.
      ctx.write({
        [enSample]: '<<<<<<< HEAD\n{"sample.surface.base": "Base edited"}\n=======\n{"sample.surface.base": "Ours label"}\n>>>>>>> conflict-source\n',
      });
      ctx.git('add', '--', enSample, koSample);
      const indexBeforeMarkers = ctx.readIndexSnapshot();
      expect(indexBeforeMarkers.some(entry => entry.path === enSample && entry.stage > 0)).toBe(false);
      const stoppedMarkers = ctx.runLand({base: conflictBase, ours: conflictOurs, stage: true});
      expect(stoppedMarkers.ok).toBe(false);
      expect(stoppedMarkers.stage).toBe('preflight');
      expect(stoppedMarkers.preflight.catalogConflicts).toEqual([`markers ${enSample}`]);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeMarkers);

      // Case 3 (unstaged edit only): resolve markers and stage, then leave an unstaged edit on a catalog JSON -> preflight stops.
      ctx.write(ctx.featureCatalogFiles('sample', {'sample.surface.base': 'Resolved'}, {'sample.surface.base': '해결됨'}));
      ctx.git('add', '--', enSample, koSample);
      ctx.write({[enSample]: '{"sample.surface.base": "Unstaged edit"}\n'});
      const indexBeforeUnstaged = ctx.readIndexSnapshot();
      const stoppedUnstaged = ctx.runLand({base: conflictBase, ours: conflictOurs, stage: true});
      expect(stoppedUnstaged.ok).toBe(false);
      expect(stoppedUnstaged.stage).toBe('preflight');
      expect(stoppedUnstaged.preflight.catalogConflicts).toEqual([]);
      expect(stoppedUnstaged.preflight.unstagedCatalogs).toContain(`MM ${enSample}`);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeUnstaged);
    });
  });

  it('stops before evaluating modified generator or ledger modules in CLI and preserves files and Git index', () => {
    withLandingFixture(ctx => {
      // Branch changes generate.mjs with top-level side-effect code and a tampered locale export.
      ctx.git('checkout', '-qb', 'tool-change', ctx.oursCommit);
      const generateMarker = 'generate-top-level-eval.marker';
      const tamperedGenerate = [
        `import {writeFileSync as __oortMarkerWrite} from 'node:fs';`,
        `__oortMarkerWrite(${JSON.stringify(generateMarker)}, 'evaluated');`,
        ctx.read(GENERATE_TOOL_PATH).replace(
          `export const COMPLETE_LOCALES = ['en-US', 'ko-KR'];`,
          `export const COMPLETE_LOCALES = ['en-US'];`,
        ),
      ].join('\n');
      ctx.write({[GENERATE_TOOL_PATH]: tamperedGenerate});
      ctx.git('add', '--', GENERATE_TOOL_PATH);
      ctx.git('commit', '-qm', 'tool-change: tamper generate.mjs');
      const toolOurs = ctx.git('rev-parse', 'HEAD');

      ctx.git('checkout', '-q', 'track');
      ctx.startMerge(toolOurs);
      const beforeSnap = ctx.readGeneratedSnapshot();
      const indexBeforeGenerate = ctx.readIndexSnapshot();

      // Actual CLI invocation must finish preflight before loading candidate generate.mjs.
      const cliGenerate = ctx.runLandCli(['--base', ctx.baseCommit, '--ours', toolOurs, '--stage']);
      expect(cliGenerate.status).not.toBe(0);
      expect(cliGenerate.stderr).toContain(GENERATE_TOOL_PATH);
      expect(ctx.exists(generateMarker)).toBe(false);
      expect(ctx.readGeneratedSnapshot()).toEqual(beforeSnap);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeGenerate);

      const stoppedBranch = ctx.runLand({ours: toolOurs, stage: true});
      expect(stoppedBranch.ok).toBe(false);
      expect(stoppedBranch.stage).toBe('preflight');
      expect(stoppedBranch.stagedPaths).toEqual([]);
      expect(stoppedBranch.preflight.toolChanges).toContain(GENERATE_TOOL_PATH);
      expect(ctx.exists(generateMarker)).toBe(false);
      expect(ctx.readGeneratedSnapshot()).toEqual(beforeSnap);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeGenerate);

      // Abort and test working-tree tamper of direct-copy.mjs (top-level side effect + tampered TOOL_PATH).
      ctx.git('merge', '--abort');
      ctx.startMerge();
      const directCopyMarker = 'direct-copy-top-level-eval.marker';
      const tamperedDirectCopy = [
        `import {writeFileSync as __oortMarkerWrite} from 'node:fs';`,
        `__oortMarkerWrite(${JSON.stringify(directCopyMarker)}, 'evaluated');`,
        ctx.read(DIRECT_COPY_TOOL_PATH).replace(
          `export const TOOL_PATH = '${DIRECT_COPY_TOOL_PATH}';`,
          `export const TOOL_PATH = 'packages/momo-core/src/i18n/tooling/fake.mjs';`,
        ),
      ].join('\n');
      ctx.write({[DIRECT_COPY_TOOL_PATH]: tamperedDirectCopy});
      const beforeSnapDirect = ctx.readGeneratedSnapshot();
      const indexBeforeDirect = ctx.readIndexSnapshot();

      const cliDirect = ctx.runLandCli(['--base', ctx.baseCommit, '--ours', ctx.oursCommit, '--stage']);
      expect(cliDirect.status).not.toBe(0);
      expect(cliDirect.stderr).toContain(DIRECT_COPY_TOOL_PATH);
      expect(ctx.exists(directCopyMarker)).toBe(false);
      expect(ctx.readGeneratedSnapshot()).toEqual(beforeSnapDirect);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeDirect);

      const stoppedLocalTool = ctx.runLand({stage: true});
      expect(stoppedLocalTool.ok).toBe(false);
      expect(stoppedLocalTool.stage).toBe('preflight');
      expect(stoppedLocalTool.preflight.toolChanges).toContain(DIRECT_COPY_TOOL_PATH);
      expect(ctx.exists(directCopyMarker)).toBe(false);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeDirect);

      ctx.git('checkout', '--', DIRECT_COPY_TOOL_PATH);
      ctx.write({'packages/momo-core/package.json': `${ctx.read('packages/momo-core/package.json')}\n`});
      const indexBeforePkg = ctx.readIndexSnapshot();
      const stoppedPkg = ctx.runLand({stage: true});
      expect(stoppedPkg.ok).toBe(false);
      expect(stoppedPkg.stage).toBe('preflight');
      expect(stoppedPkg.preflight.toolChanges).toContain('packages/momo-core/package.json');
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforePkg);
    });
  });

  it('refuses symlinked outputs or ancestor directories before first write, preserving target files and Git index', () => {
    withLandingFixture(ctx => {
      const enGenerated = `${GENERATED_DIR}/en-US.ts`;
      const sentinelRel = 'sentinel-target.txt';
      const sentinelBody = 'DO NOT OVERWRITE VIA SYMLINK\n';

      // Case 1: one of the 9 outputs (generated/en-US.ts) is replaced with a symlink to another file.
      ctx.startMerge();
      ctx.write({[sentinelRel]: sentinelBody});
      ctx.replaceWithSymlink(enGenerated, `${ctx.repo}/${sentinelRel}`);
      const ledgerBefore = ctx.read(LEDGER_PATH);
      const indexBeforeOutputLink = ctx.readIndexSnapshot();
      expect(indexBeforeOutputLink.some(entry => entry.path === enGenerated && entry.stage > 0)).toBe(true);
      expect(indexBeforeOutputLink.some(entry => entry.path === LEDGER_PATH && entry.stage > 0)).toBe(true);

      const refusedOutputLink = ctx.runLand({stage: true});
      expect(refusedOutputLink.ok).toBe(false);
      expect(refusedOutputLink.stage).toBe('preflight');
      expect(refusedOutputLink.steps).toEqual([]);
      expect(refusedOutputLink.stagedPaths).toEqual([]);
      expect(refusedOutputLink.preflight.outputSymlinks).toContain(enGenerated);
      expect(ctx.read(sentinelRel)).toBe(sentinelBody);
      expect(ctx.read(LEDGER_PATH)).toBe(ledgerBefore);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeOutputLink);

      const cliOutputLink = ctx.runLandCli(['--base', ctx.baseCommit, '--ours', ctx.oursCommit, '--stage']);
      expect(cliOutputLink.status).not.toBe(0);
      expect(cliOutputLink.stderr).toContain(enGenerated);
      expect(ctx.read(sentinelRel)).toBe(sentinelBody);
      expect(ctx.read(LEDGER_PATH)).toBe(ledgerBefore);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeOutputLink);

      // Case 2: the ledger output itself is replaced with a symlink to another file.
      ctx.git('merge', '--abort');
      ctx.startMerge();
      ctx.write({[sentinelRel]: sentinelBody});
      ctx.replaceWithSymlink(LEDGER_PATH, `${ctx.repo}/${sentinelRel}`);
      const indexBeforeLedgerLink = ctx.readIndexSnapshot();

      const refusedLedgerLink = ctx.runLand({stage: true});
      expect(refusedLedgerLink.ok).toBe(false);
      expect(refusedLedgerLink.stage).toBe('preflight');
      expect(refusedLedgerLink.steps).toEqual([]);
      expect(refusedLedgerLink.preflight.outputSymlinks).toContain(LEDGER_PATH);
      expect(ctx.read(sentinelRel)).toBe(sentinelBody);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeLedgerLink);

      // Case 3: an ancestor directory (packages/momo-core/src/i18n/generated) is a symlink.
      ctx.git('merge', '--abort');
      ctx.startMerge();
      const dirSentinelRel = 'symlink-dir-target/en-US.ts';
      const dirSentinelBody = 'ANCESTOR SYMLINK TARGET\n';
      ctx.write({[dirSentinelRel]: dirSentinelBody});
      ctx.replaceWithSymlink(GENERATED_DIR, `${ctx.repo}/symlink-dir-target`);
      const ledgerBeforeDirLink = ctx.read(LEDGER_PATH);
      const indexBeforeDirLink = ctx.readIndexSnapshot();

      const refusedDirLink = ctx.runLand({stage: true});
      expect(refusedDirLink.ok).toBe(false);
      expect(refusedDirLink.stage).toBe('preflight');
      expect(refusedDirLink.steps).toEqual([]);
      expect(refusedDirLink.preflight.outputSymlinks).toContain(GENERATED_DIR);
      expect(ctx.read(dirSentinelRel)).toBe(dirSentinelBody);
      expect(ctx.read(LEDGER_PATH)).toBe(ledgerBeforeDirLink);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeDirLink);
    });
  });

  it('fails on unjustified direct-copy increases, working-copy-only raises, and lowered regressions without staging', () => {
    withLandingFixture(ctx => {
      // Case 1: ours adds new hardcoded Korean copy in C.tsx without a matching raise in oursCommit's ledger.
      ctx.git('checkout', '-qb', 'unjustified-copy', ctx.oursCommit);
      ctx.write({
        [ctx.files.FILE_C]: 'export const C = () => <><p>후보 하나</p><p>후보 예외</p><p>근거 없는 증가</p></>;\n',
      });
      ctx.git('add', '--', ctx.files.FILE_C);
      ctx.git('commit', '-qm', 'unjustified-copy: add copy without raise');
      const unjustifiedOurs = ctx.git('rev-parse', 'HEAD');

      ctx.git('checkout', '-q', 'track');
      ctx.startMerge(unjustifiedOurs);
      const ledgerBefore = ctx.read(LEDGER_PATH);
      const indexBeforeUnjustified = ctx.readIndexSnapshot();
      expect(indexBeforeUnjustified.some(entry => entry.path === LEDGER_PATH && entry.stage > 0)).toBe(true);
      const failedUnjustified = ctx.runLand({ours: unjustifiedOurs, stage: true});
      expect(failedUnjustified.ok).toBe(false);
      expect(failedUnjustified.stage).toBe('direct-copy:land');
      expect(failedUnjustified.stagedPaths).toEqual([]);
      expect(failedUnjustified.problems.join('\n')).toContain('C.tsx: ko 2 → 3');
      // Ledger and actual Git index (objects + conflict stages) were not altered on failure.
      expect(ctx.read(LEDGER_PATH)).toBe(ledgerBefore);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeUnjustified);

      // Case 2: manually adding a raise only in the working ledger (not committed in --ours) is still refused.
      const workingOnlyLedger: Ledger = {
        ...ctx.baseAnchorLedger,
        lowered: {[ctx.files.FILE_A]: {ko: 1, en: 0}, [ctx.files.FILE_D]: {ko: 0, en: 0}},
        raises: [
          {file: ctx.files.FILE_B, issue: 5700, ko: 1, reason: ctx.reasons.REASON_BASE},
          {file: ctx.files.FILE_C, issue: 5701, ko: 2, reason: ctx.reasons.REASON_OURS},
        ],
      };
      ctx.write({[LEDGER_PATH]: ctx.serializeLedger(workingOnlyLedger)});
      const indexBeforeWorkingOnly = ctx.readIndexSnapshot();
      const failedWorkingOnly = ctx.runLand({ours: unjustifiedOurs, stage: true});
      expect(failedWorkingOnly.ok).toBe(false);
      expect(failedWorkingOnly.stage).toBe('direct-copy:land');
      expect(failedWorkingOnly.problems.join('\n')).toMatch(/not in .*land reads raises from --ours only/);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeWorkingOnly);

      // Case 3: CLI exits non-zero on failure without mutating the Git index.
      const cliFail = ctx.runLandCli(['--base', ctx.baseCommit, '--ours', unjustifiedOurs, '--stage']);
      expect(cliFail.status).not.toBe(0);
      expect(cliFail.stderr).toContain('C.tsx: ko 2 → 3');
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeWorkingOnly);

      // Case 4: ours tries to raise a file that base lowered (A.tsx: base lowered 3 -> 1, ours restores to 3 without raise).
      ctx.git('merge', '--abort');
      ctx.git('checkout', '-qb', 'lowered-regression', ctx.u0);
      ctx.write({
        [ctx.files.FILE_A]: 'export const A = () => <><p>하나</p><p>둘</p><p>다시 넣음</p></>;\n',
      });
      ctx.git('add', '--', ctx.files.FILE_A);
      ctx.git('commit', '-qm', 'lowered-regression: edit A back to 3');
      const regressedOurs = ctx.git('rev-parse', 'HEAD');

      ctx.git('checkout', '-q', 'track');
      ctx.startMerge(regressedOurs);
      // Resolve A.tsx to the 3-copy version and stage it, then run land.
      ctx.write({
        [ctx.files.FILE_A]: 'export const A = () => <><p>하나</p><p>둘</p><p>다시 넣음</p></>;\n',
      });
      ctx.git('add', '--', ctx.files.FILE_A);
      const indexBeforeRegression = ctx.readIndexSnapshot();
      const failedRegression = ctx.runLand({ours: regressedOurs, stage: true});
      expect(failedRegression.ok).toBe(false);
      expect(failedRegression.stage).toBe('direct-copy:land');
      expect(failedRegression.stagedPaths).toEqual([]);
      expect(failedRegression.problems.join('\n')).toContain('A.tsx: ko 1 → 3');
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeRegression);
    });
  });

  it('refuses unstaged scanned product files and rejects --check with --stage', () => {
    withLandingFixture(ctx => {
      ctx.startMerge();
      ctx.write({'clients/web/src/Unstaged.tsx': 'export const U = () => <p>임시</p>;\n'});
      const indexBeforeDirty = ctx.readIndexSnapshot();
      const failedDirty = ctx.runLand({stage: true});
      expect(failedDirty.ok).toBe(false);
      expect(failedDirty.stage).toBe('direct-copy:land');
      expect(failedDirty.stagedPaths).toEqual([]);
      expect(failedDirty.problems.join('\n')).toContain('clients/web/src/Unstaged.tsx');
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeDirty);

      expect(() => ctx.runLand({check: true, stage: true})).toThrow(/cannot be combined/);
      expect(ctx.generatedFiles).toHaveLength(32);
      expect(ctx.landingOutputPaths).toHaveLength(33);
    });
  });

  it('auto-merges edits to two different existing features without touching shared entrypoints (#7612)', () => {
    withLandingFixture(ctx => {
      // Establish a common ancestor where both alpha and beta features are already registered.
      ctx.git('checkout', '-qb', 'shared-base', ctx.u0);
      ctx.write({
        ...ctx.featureCatalogFiles('alpha', {'alpha.surface.title': 'Alpha'}, {'alpha.surface.title': '알파'}),
        ...ctx.featureCatalogFiles('beta', {'beta.surface.title': 'Beta'}, {'beta.surface.title': '베타'}),
      });
      ctx.runGenerate();
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'base: register alpha and beta');
      const commonBase = ctx.git('rev-parse', 'HEAD');

      // Branch A edits only alpha.
      ctx.git('checkout', '-qb', 'edit-alpha', commonBase);
      ctx.write(ctx.featureCatalogFiles(
        'alpha',
        {'alpha.surface.title': 'Alpha v2', 'alpha.surface.detail': 'Detail {count, number}'},
        {'alpha.surface.title': '알파 v2', 'alpha.surface.detail': '상세 {count, number}'},
      ));
      ctx.runGenerate();
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'edit-alpha: update alpha copy');
      const alphaChanged = ctx.git('diff', '--name-only', commonBase, 'HEAD').split('\n').filter(Boolean);

      // Branch B edits only beta.
      ctx.git('checkout', '-qb', 'edit-beta', commonBase);
      ctx.write(ctx.featureCatalogFiles(
        'beta',
        {'beta.surface.title': 'Beta v2', 'beta.surface.note': 'Note for {name}'},
        {'beta.surface.title': '베타 v2', 'beta.surface.note': '{name} 메모'},
      ));
      ctx.runGenerate();
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'edit-beta: update beta copy');
      const betaChanged = ctx.git('diff', '--name-only', commonBase, 'HEAD').split('\n').filter(Boolean);
      const betaHead = ctx.git('rev-parse', 'HEAD');

      // Neither branch touched any of the 8 shared entrypoints.
      const sharedEntrypoints = [
        `${GENERATED_DIR}/en-US.ts`,
        `${GENERATED_DIR}/ko-KR.ts`,
        `${GENERATED_DIR}/ja-JP.ts`,
        `${GENERATED_DIR}/zh-Hans.ts`,
        `${GENERATED_DIR}/zh-Hant.ts`,
        `${GENERATED_DIR}/es-419.ts`,
        `${GENERATED_DIR}/fr-FR.ts`,
        `${GENERATED_DIR}/messages.ts`,
      ];
      for (const entry of sharedEntrypoints) {
        expect(alphaChanged, `alpha touched ${entry}`).not.toContain(entry);
        expect(betaChanged, `beta touched ${entry}`).not.toContain(entry);
      }

      // Merging branch B into branch A succeeds cleanly with zero conflicts and passes --check.
      ctx.git('checkout', '-q', 'edit-alpha');
      const merge = ctx.startMerge(betaHead);
      expect(merge.statusCode, merge.stderr || merge.stdout).toBe(0);
      expect(ctx.read(`${GENERATED_DIR}/messages/alpha.ts`)).toContain('"alpha.surface.detail"');
      expect(ctx.read(`${GENERATED_DIR}/messages/beta.ts`)).toContain('"beta.surface.note"');
      const checkRes = ctx.runLand({base: commonBase, ours: betaHead, check: true});
      expect(checkRes.ok, checkRes.problems.join('\n')).toBe(true);
    });
  });

  it('prunes and stages only owned removed fragments while preserving unrelated tracked and untracked files inside generated/ (#7612)', () => {
    withLandingFixture(ctx => {
      const allLocales = [...COMPLETE_LOCALES, ...DRAFT_LOCALES];
      const trackedNote = `${GENERATED_DIR}/notes.md`;
      const trackedManual = `${GENERATED_DIR}/en-US/manual.ts`;
      const trackedDeleted = `${GENERATED_DIR}/messages/keepDeleted.ts`;
      const trackedStaged = `${GENERATED_DIR}/en-US/stagedManual.ts`;
      const untrackedNote = `${GENERATED_DIR}/untracked-note.md`;
      const untrackedLocaleScratch = `${GENERATED_DIR}/en-US/untrackedScratch.ts`;
      const untrackedMessagesScratch = `${GENERATED_DIR}/messages/untrackedScratch.ts`;
      const legacyFragments = [
        ...allLocales.map(locale => `${GENERATED_DIR}/${locale}/legacy.ts`),
        `${GENERATED_DIR}/messages/legacy.ts`,
      ];

      // Anchor commit with a generated feature (`legacy`) plus unrelated tracked files inside generated/.
      ctx.git('checkout', '-qb', 'owned-base', ctx.u0);
      const initialLegacyCatalogs = Object.fromEntries(
        allLocales.map(locale => [
          `${CATALOG_DIR}/${locale}/legacy.json`,
          `${JSON.stringify({'legacy.surface.title': locale === 'ko-KR' ? '옛 기능' : `Legacy v1 (${locale})`}, null, 2)}\n`,
        ]),
      );
      ctx.write({
        ...initialLegacyCatalogs,
        [trackedNote]: 'tracked memo v1\n',
        [trackedManual]: 'export const manual = 1;\n',
        [trackedDeleted]: 'export const keepDeleted = 1;\n',
        [trackedStaged]: 'export const stagedManual = 1;\n',
      });
      ctx.runGenerate();
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'base: register legacy and unrelated tracked files in generated/');
      const anchorWithLegacy = ctx.git('rev-parse', 'HEAD');

      // Branch removes `legacy` (without adding a similarly sized file that Git rename-detection could pair with legacy.ts).
      ctx.git('checkout', '-qb', 'drop-legacy', anchorWithLegacy);
      ctx.git('rm', '-q', ...allLocales.map(locale => `${CATALOG_DIR}/${locale}/legacy.json`));
      ctx.runGenerate();
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'drop-legacy: remove legacy');
      const oursDropLegacy = ctx.git('rev-parse', 'HEAD');

      // Base updates `legacy` across all 7 locales and adds `alpha` so merging creates real conflicts on entrypoints and all 8 legacy.ts fragments.
      ctx.git('checkout', '-q', 'owned-base');
      const updatedLegacyCatalogs = Object.fromEntries(
        allLocales.map(locale => [
          `${CATALOG_DIR}/${locale}/legacy.json`,
          `${JSON.stringify({
            'legacy.surface.title': locale === 'ko-KR' ? '옛 기능 v2' : `Legacy v2 (${locale})`,
            ...(locale === 'en-US' || locale === 'ko-KR'
              ? {'legacy.surface.extra': locale === 'ko-KR' ? '추가 문구' : 'Extra copy'}
              : {}),
          }, null, 2)}\n`,
        ]),
      );
      ctx.write({
        ...updatedLegacyCatalogs,
        ...ctx.featureCatalogFiles('alpha', {'alpha.surface.title': 'Alpha'}, {'alpha.surface.title': '알파'}),
      });
      ctx.runGenerate();
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'owned-base: update legacy and add alpha');
      const baseWithLegacy = ctx.git('rev-parse', 'HEAD');

      const merge = ctx.startMerge(oursDropLegacy);
      expect(merge.statusCode).not.toBe(0);
      // Resolve source catalog conflict by removing legacy.json across all locales (leaving legacy.ts on disk + unmerged).
      ctx.git('rm', '-qf', ...allLocales.map(locale => `${CATALOG_DIR}/${locale}/legacy.json`));
      expect(ctx.exists(`${GENERATED_DIR}/en-US/legacy.ts`)).toBe(true);
      // Remove one owned unmerged fragment from disk beforehand to verify Git-blob ownership fallback as well.
      ctx.remove(`${GENERATED_DIR}/fr-FR/legacy.ts`);

      // Put unrelated tracked edits/deletions/staged changes and untracked files inside generated/.
      ctx.write({
        [trackedNote]: 'tracked memo edited unstaged\n',
        [trackedManual]: 'export const manual = 2;\n',
        [trackedStaged]: 'export const stagedManual = 2;\n',
        [untrackedNote]: 'untracked memo\n',
        [untrackedLocaleScratch]: 'export const scratch = true;\n',
        [untrackedMessagesScratch]: 'export const scratch = true;\n',
      });
      ctx.git('add', '--', trackedStaged);
      ctx.write({[trackedStaged]: 'export const stagedManual = 3;\n'});
      ctx.remove(trackedDeleted);

      const res = ctx.runLand({base: baseWithLegacy, ours: oursDropLegacy, stage: true});
      expect(res.ok, res.problems.join('\n')).toBe(true);

      // All 8 owned removed fragments were deleted on disk and staged for removal.
      const statusAfter = parsePorcelain(ctx.git('status', '--porcelain=v1', '-z', '--untracked-files=all'));
      for (const fragment of legacyFragments) {
        expect(res.stagedPaths, fragment).toContain(fragment);
        expect(ctx.exists(fragment), fragment).toBe(false);
        expect(statusAfter, fragment).toContainEqual({x: 'D', y: ' ', code: 'D ', path: fragment});
      }

      // None of the unrelated tracked or untracked files inside generated/ were deleted or staged.
      const unrelatedPaths = [
        trackedNote,
        trackedManual,
        trackedDeleted,
        trackedStaged,
        untrackedNote,
        untrackedLocaleScratch,
        untrackedMessagesScratch,
      ];
      for (const relPath of unrelatedPaths) {
        expect(res.stagedPaths, relPath).not.toContain(relPath);
        expect(res.preflight.baseContract?.landingOutputPaths, relPath).not.toContain(relPath);
      }
      expect(ctx.read(trackedNote)).toBe('tracked memo edited unstaged\n');
      expect(ctx.read(trackedManual)).toBe('export const manual = 2;\n');
      expect(ctx.exists(trackedDeleted)).toBe(false);
      expect(ctx.read(trackedStaged)).toBe('export const stagedManual = 3;\n');
      expect(ctx.git('show', `:0:${trackedStaged}`)).toBe('export const stagedManual = 2;');
      expect(ctx.read(untrackedNote)).toBe('untracked memo\n');
      expect(ctx.read(untrackedLocaleScratch)).toBe('export const scratch = true;\n');
      expect(ctx.read(untrackedMessagesScratch)).toBe('export const scratch = true;\n');

      expect(statusAfter).toContainEqual({x: ' ', y: 'M', code: ' M', path: trackedNote});
      expect(statusAfter).toContainEqual({x: ' ', y: 'M', code: ' M', path: trackedManual});
      expect(statusAfter).toContainEqual({x: ' ', y: 'D', code: ' D', path: trackedDeleted});
      expect(statusAfter).toContainEqual({x: 'M', y: 'M', code: 'MM', path: trackedStaged});
      expect(statusAfter).toContainEqual({x: '?', y: '?', code: '??', path: untrackedNote});
      expect(statusAfter).toContainEqual({x: '?', y: '?', code: '??', path: untrackedLocaleScratch});
      expect(statusAfter).toContainEqual({x: '?', y: '?', code: '??', path: untrackedMessagesScratch});

      const checkAfter = ctx.runLand({base: baseWithLegacy, ours: oursDropLegacy, check: true});
      expect(checkAfter.ok, checkAfter.problems.join('\n')).toBe(true);
    });
  });

  it('refuses excessive raises (>10) and regeneration-note reasons without staging', () => {
    withLandingFixture(ctx => {
      // 11 new raises in one landing exceeds MAX_NEW_RAISES_PER_LANDING (10) unless --allow-many-raises.
      ctx.git('checkout', '-qb', 'many-raises', ctx.u0);
      const extraFiles = Array.from({length: 11}, (_, i) => `clients/web/src/Extra${i}.tsx`);
      const extraSources = Object.fromEntries(
        extraFiles.map((file, i) => [file, `export const E${i} = () => <p>임시 문구 ${i}</p>;\n`]),
      );
      const manyLedger: Ledger = {
        ...ctx.baseAnchorLedger,
        raises: extraFiles.map((file, i) => ({
          file,
          issue: 5800 + i,
          ko: 1,
          reason: `Temporary screen copy kept until feature card ${i} moves to catalog keys.`,
        })),
      };
      ctx.write({...extraSources, [LEDGER_PATH]: ctx.serializeLedger(manyLedger)});
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'many-raises: 11 raises');
      const manyOurs = ctx.git('rev-parse', 'HEAD');

      ctx.git('checkout', '-q', 'track');
      ctx.startMerge(manyOurs);
      const indexBeforeMany = ctx.readIndexSnapshot();
      expect(indexBeforeMany.some(entry => entry.path === LEDGER_PATH && entry.stage > 0)).toBe(true);
      const refusedMany = ctx.runLand({ours: manyOurs, stage: true});
      expect(refusedMany.ok).toBe(false);
      expect(refusedMany.stage).toBe('direct-copy:land');
      expect(refusedMany.stagedPaths).toEqual([]);
      expect(refusedMany.problems.join('\n')).toMatch(/11 new raises in one landing/);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeMany);

      // Regeneration-note reason in --ours ledger is also rejected.
      ctx.git('merge', '--abort');
      ctx.git('checkout', '-qb', 'bad-reason', ctx.u0);
      const badLedger: Ledger = {
        ...ctx.baseAnchorLedger,
        raises: [{file: ctx.files.FILE_C, issue: 5850, ko: 1, reason: 'regenerate ledger after merge'}],
      };
      ctx.write({
        [ctx.files.FILE_C]: 'export const C = () => <><p>후보 하나</p><p>후보 둘</p></>;\n',
        [LEDGER_PATH]: ctx.serializeLedger(badLedger),
      });
      ctx.git('add', '-A');
      ctx.git('commit', '-qm', 'bad-reason: regeneration note raise');
      const badOurs = ctx.git('rev-parse', 'HEAD');

      ctx.git('checkout', '-q', 'track');
      ctx.startMerge(badOurs);
      const indexBeforeReason = ctx.readIndexSnapshot();
      const refusedReason = ctx.runLand({ours: badOurs, stage: true});
      expect(refusedReason.ok).toBe(false);
      expect(refusedReason.stage).toBe('direct-copy:land');
      expect(refusedReason.stagedPaths).toEqual([]);
      expect(refusedReason.problems.join('\n')).toMatch(/regeneration/);
      expect(ctx.readIndexSnapshot()).toEqual(indexBeforeReason);
    });
  });
});
