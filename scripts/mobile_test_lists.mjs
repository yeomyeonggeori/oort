// Compare the suites Jest actually reported with independent unsharded discovery.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const cwd = resolve('clients/mobile');
const { testResults, success } = JSON.parse(
  readFileSync(join(process.env.RUNNER_TEMP, 'mobile.json'), 'utf8'),
);
if (!success || !testResults.length) throw new Error('Missing successful Jest results');
const expected = JSON.parse(
  execFileSync('npm', ['--silent', 'run', 'test', '--', '--listTests', '--json'], { cwd }),
);
function pack(paths) {
  return gzipSync(paths.map(path => relative(cwd, path)).join('\n')).toString('base64');
}
appendFileSync(
  process.env.GITHUB_OUTPUT,
  `expected=${pack(expected)}\nran=${pack(testResults.map(result => result.name))}\n`,
);
