// Typecheck the whole core at a synthetic dictionary size (#6174). The real catalogs plus one synthetic feature,
// padded to `keys` in total, go through the production compiler into a temporary copy of the package; the checkout
// itself is never written. A type that grows with the square of the key count fails here long before the real
// dictionary reaches it.
// node packages/momo-core/src/i18n/tooling/typecheck-scale.mjs [--keys 10000] [--timeout-ms 600000]
import {cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {DRAFT_LOCALES, compileCatalogs, generate} from './generate.mjs';

const CORE = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const FEATURE = 'typecheckScale6174';

/**
 * `count` keys in one feature with the real dictionary's share of argument kinds: about one key in six takes a
 * value (a name, a plural count or a date), the rest none.
 */
export function syntheticFeature(count) {
  const en = {};
  const ko = {};
  for (let i = 0; i < count; i += 1) {
    const key = `${FEATURE}.surface${Math.floor(i / 50)}.intent${i % 50}`;
    const kind = i % 18;
    if (kind === 5) {
      en[key] = `Sample ${i} for {name}`;
      ko[key] = `{name}의 예시 ${i}`;
    } else if (kind === 11) {
      en[key] = `{count, plural, one {# sample ${i}} other {# samples ${i}}}`;
      ko[key] = `예시 ${i} {count}개`;
    } else if (kind === 17) {
      en[key] = `Sample ${i} on {when, date, short}`;
      ko[key] = `{when, date, short}의 예시 ${i}`;
    } else {
      en[key] = `Sample ${i}`;
      ko[key] = `예시 ${i}`;
    }
  }
  return {en, ko};
}

const stat = (output, name) => {
  const value = output.match(new RegExp(`^${name}:\\s+([\\d.]+)`, 'm'))?.[1];
  return value === undefined ? undefined : Number(value);
};

/** Never throws for a failing or slow typecheck: the caller decides, from `ok`, `timedOut` and `errors`. */
export function typecheckAtScale({keys = 10000, timeoutMs = 600000} = {}) {
  if (!Number.isSafeInteger(keys) || keys <= 0) throw new Error(`keys must be a safe positive integer, got ${keys}`);
  const realKeys = Object.keys(compileCatalogs().args).length;
  if (keys < realKeys) throw new Error(`The real dictionary already has ${realKeys} keys; ask for more than that`);
  const root = mkdtempSync(join(tmpdir(), 'oort-6174-scale-'));
  try {
    cpSync(join(CORE, 'src'), join(root, 'src'), {recursive: true});
    cpSync(join(CORE, 'tsconfig.json'), join(root, 'tsconfig.json'));
    // The copy resolves vitest, FormatJS and the TypeScript libraries from the checkout's own install.
    const tsPackage = createRequire(import.meta.url).resolve('typescript/package.json');
    const typescript = dirname(tsPackage);
    symlinkSync(dirname(typescript), join(root, 'node_modules'), 'dir');
    const catalogRoot = join(root, 'src/i18n/catalogs');
    for (const locale of ['en-US', 'ko-KR', ...DRAFT_LOCALES]) {
      if (existsSync(join(catalogRoot, locale, `${FEATURE}.json`))) {
        throw new Error(`Synthetic catalog filename overlaps an existing dictionary file: ${locale}/${FEATURE}.json`);
      }
    }
    const {en, ko} = syntheticFeature(keys - realKeys);
    writeFileSync(join(catalogRoot, 'en-US', `${FEATURE}.json`), JSON.stringify(en));
    writeFileSync(join(catalogRoot, 'ko-KR', `${FEATURE}.json`), JSON.stringify(ko));
    for (const locale of DRAFT_LOCALES) writeFileSync(join(catalogRoot, locale, `${FEATURE}.json`), '{}');
    generate({catalogRoot, outputRoot: join(root, 'src/i18n/generated')});
    const generatedKeys = Object.keys(compileCatalogs(catalogRoot).args).length;
    if (generatedKeys !== keys) throw new Error(`Generated ${generatedKeys} keys, expected ${keys}`);
    const started = Date.now();
    const run = spawnSync(process.execPath, [
      join(typescript, 'lib/tsc.js'), '-p', join(root, 'tsconfig.json'), '--noEmit', '--extendedDiagnostics',
    ], {encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024});
    const ms = Date.now() - started;
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    return {
      keys: generatedKeys,
      realKeys,
      ok: run.status === 0 && !run.error,
      timedOut: run.error?.code === 'ETIMEDOUT',
      ms,
      memoryKb: stat(output, 'Memory used'),
      types: stat(output, 'Types'),
      instantiations: stat(output, 'Instantiations'),
      errors: output.split('\n').filter(line => /error TS|RangeError/.test(line)).slice(0, 20),
    };
  } finally {
    // fs.rm removes the node_modules link itself; it does not follow it into the checkout's install.
    rmSync(root, {recursive: true, force: true});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const option = (name, fallback) => {
    const at = process.argv.indexOf(name);
    return at === -1 ? fallback : Number(process.argv[at + 1]);
  };
  const report = typecheckAtScale({keys: option('--keys', 10000), timeoutMs: option('--timeout-ms', 600000)});
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
