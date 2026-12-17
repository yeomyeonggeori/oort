import {describe, expect, it} from 'vitest';
import {
  CATALOG_DIR,
  GENERATED_FILES,
  GENERATE_TOOL_PATH,
  LANDING_OUTPUT_PATHS,
  hasConflictMarkers,
  parsePorcelain,
} from './tooling/land.mjs';
import {LEDGER_PATH, TOOL_PATH as DIRECT_COPY_TOOL_PATH, type Ledger} from './tooling/direct-copy.mjs';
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
      expect(first.stagedPaths).toEqual([...LANDING_OUTPUT_PATHS]);

      // Restored generated outputs contain keys from both base (alpha) and ours (beta).
      const messagesTs = ctx.read('packages/momo-core/src/i18n/generated/messages.ts');
      expect(messagesTs).toContain('"sample.surface.base"');
      expect(messagesTs).toContain('"alpha.surface.title"');
      expect(messagesTs).toContain('"beta.surface.title"');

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
      for (const path of LANDING_OUTPUT_PATHS) {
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
      expect(merge.status).toContain(`UU ${enSample}`);

      const beforeSnap = ctx.readGeneratedSnapshot();
      const stopped = ctx.runLand({base: conflictBase, ours: conflictOurs, stage: true});
      expect(stopped.ok).toBe(false);
      expect(stopped.stage).toBe('preflight');
      expect(stopped.stagedPaths).toEqual([]);
      expect(stopped.preflight.catalogConflicts.some(item => item.includes(enSample))).toBe(true);
      // Stopped before touching generated files or ledger.
      expect(ctx.readGeneratedSnapshot()).toEqual(beforeSnap);

      // Even if someone accidentally `git add`s a catalog JSON that still has conflict markers, preflight stops.
      ctx.git('add', '--', `${CATALOG_DIR}/en-US/sample.json`, `${CATALOG_DIR}/ko-KR/sample.json`);
      const stoppedMarkers = ctx.runLand({base: conflictBase, ours: conflictOurs, stage: true});
      expect(stoppedMarkers.ok).toBe(false);
      expect(stoppedMarkers.stage).toBe('preflight');
      expect(stoppedMarkers.preflight.catalogConflicts.some(item => item.startsWith('markers '))).toBe(true);

      // Resolve markers and stage, then leave an unstaged edit on a catalog JSON -> preflight stops.
      ctx.write(ctx.featureCatalogFiles('sample', {'sample.surface.base': 'Resolved'}, {'sample.surface.base': '해결됨'}));
      ctx.git('add', '--', `${CATALOG_DIR}/en-US/sample.json`, `${CATALOG_DIR}/ko-KR/sample.json`);
      ctx.write({[enSample]: '{"sample.surface.base": "Unstaged edit"}\n'});
      const stoppedUnstaged = ctx.runLand({base: conflictBase, ours: conflictOurs, stage: true});
      expect(stoppedUnstaged.ok).toBe(false);
      expect(stoppedUnstaged.stage).toBe('preflight');
      expect(stoppedUnstaged.preflight.unstagedCatalogs.some(item => item.includes(enSample))).toBe(true);
    });
  });

  it('stops when generator, ledger tooling, or package dependencies changed in ours or the working tree', () => {
    withLandingFixture(ctx => {
      // Branch changes generate.mjs
      ctx.git('checkout', '-qb', 'tool-change', ctx.oursCommit);
      ctx.write({[GENERATE_TOOL_PATH]: `${ctx.read(GENERATE_TOOL_PATH)}// unreviewed tool edit\n`});
      ctx.git('add', '--', GENERATE_TOOL_PATH);
      ctx.git('commit', '-qm', 'tool-change: edit generate.mjs');
      const toolOurs = ctx.git('rev-parse', 'HEAD');

      ctx.git('checkout', '-q', 'track');
      ctx.startMerge(toolOurs);
      const beforeSnap = ctx.readGeneratedSnapshot();
      const stoppedBranch = ctx.runLand({ours: toolOurs, stage: true});
      expect(stoppedBranch.ok).toBe(false);
      expect(stoppedBranch.stage).toBe('preflight');
      expect(stoppedBranch.stagedPaths).toEqual([]);
      expect(stoppedBranch.preflight.toolChanges).toContain(GENERATE_TOOL_PATH);
      expect(ctx.readGeneratedSnapshot()).toEqual(beforeSnap);

      // Abort and test working-tree edit to direct-copy.mjs and package.json.
      ctx.git('merge', '--abort');
      ctx.startMerge();
      ctx.write({[DIRECT_COPY_TOOL_PATH]: `${ctx.read(DIRECT_COPY_TOOL_PATH)}// local tamper\n`});
      const stoppedLocalTool = ctx.runLand({stage: true});
      expect(stoppedLocalTool.ok).toBe(false);
      expect(stoppedLocalTool.stage).toBe('preflight');
      expect(stoppedLocalTool.preflight.toolChanges).toContain(DIRECT_COPY_TOOL_PATH);

      ctx.git('checkout', '--', DIRECT_COPY_TOOL_PATH);
      ctx.write({'packages/momo-core/package.json': `${ctx.read('packages/momo-core/package.json')}\n`});
      const stoppedPkg = ctx.runLand({stage: true});
      expect(stoppedPkg.ok).toBe(false);
      expect(stoppedPkg.stage).toBe('preflight');
      expect(stoppedPkg.preflight.toolChanges).toContain('packages/momo-core/package.json');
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
      const failedUnjustified = ctx.runLand({ours: unjustifiedOurs, stage: true});
      expect(failedUnjustified.ok).toBe(false);
      expect(failedUnjustified.stage).toBe('direct-copy:land');
      expect(failedUnjustified.stagedPaths).toEqual([]);
      expect(failedUnjustified.problems.join('\n')).toContain('C.tsx: ko 2 → 3');
      // Ledger was not overwritten on failure.
      expect(ctx.read(LEDGER_PATH)).toBe(ledgerBefore);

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
      const failedWorkingOnly = ctx.runLand({ours: unjustifiedOurs, stage: true});
      expect(failedWorkingOnly.ok).toBe(false);
      expect(failedWorkingOnly.stage).toBe('direct-copy:land');
      expect(failedWorkingOnly.problems.join('\n')).toMatch(/not in .*land reads raises from --ours only/);

      // Case 3: CLI exits non-zero on failure.
      const cliFail = ctx.runLandCli(['--base', ctx.baseCommit, '--ours', unjustifiedOurs]);
      expect(cliFail.status).not.toBe(0);
      expect(cliFail.stderr).toContain('C.tsx: ko 2 → 3');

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
      const failedRegression = ctx.runLand({ours: regressedOurs, stage: true});
      expect(failedRegression.ok).toBe(false);
      expect(failedRegression.stage).toBe('direct-copy:land');
      expect(failedRegression.stagedPaths).toEqual([]);
      expect(failedRegression.problems.join('\n')).toContain('A.tsx: ko 1 → 3');
    });
  });

  it('refuses unstaged scanned product files and rejects --check with --stage', () => {
    withLandingFixture(ctx => {
      ctx.startMerge();
      ctx.write({'clients/web/src/Unstaged.tsx': 'export const U = () => <p>임시</p>;\n'});
      const failedDirty = ctx.runLand({stage: true});
      expect(failedDirty.ok).toBe(false);
      expect(failedDirty.stage).toBe('direct-copy:land');
      expect(failedDirty.stagedPaths).toEqual([]);
      expect(failedDirty.problems.join('\n')).toContain('clients/web/src/Unstaged.tsx');

      expect(() => ctx.runLand({check: true, stage: true})).toThrow(/cannot be combined/);
      expect(GENERATED_FILES).toHaveLength(8);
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
      const refusedMany = ctx.runLand({ours: manyOurs, stage: true});
      expect(refusedMany.ok).toBe(false);
      expect(refusedMany.stage).toBe('direct-copy:land');
      expect(refusedMany.stagedPaths).toEqual([]);
      expect(refusedMany.problems.join('\n')).toMatch(/11 new raises in one landing/);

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
      const refusedReason = ctx.runLand({ours: badOurs, stage: true});
      expect(refusedReason.ok).toBe(false);
      expect(refusedReason.stage).toBe('direct-copy:land');
      expect(refusedReason.stagedPaths).toEqual([]);
      expect(refusedReason.problems.join('\n')).toMatch(/regeneration/);
    });
  });
});
