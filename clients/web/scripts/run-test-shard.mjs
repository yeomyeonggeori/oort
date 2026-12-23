#!/usr/bin/env node
// 웹 단위 시험의 한 조각을 돈다 (#8031): `npm run test:shard -- <번호>/<전체>`.
// 시험은 `npm run test`(`vitest run`)와 같은 명령 · 설정에 `--shard` 만 더한 것이다. 무엇이 돌았는지는 믿지 않고 vitest 의 JSON
// 보고에서 읽어, 나누지 않은 전체 목록과 함께 잡 출력(`ran` · `expected`)으로 낸다. `PR CI gate` 가 두 조각의 합집합을 대조한다.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packList, parseShard, shardProblems } from "./shard.mjs";

// 둘째 인자(시험 폴더)는 이 스크립트 자신의 시험만 쓴다. 환경 변수로 받지 않는 까닭: 잡에 `env` 한 줄만 끼우면 두 조각이 같은 작은
// 목록을 보고해 합집합 대조가 초록이 된다. 인자는 `pr-ci.yml` 의 실행 줄에 드러나고 가드가 그 줄을 글자 그대로 본다.
const ROOT = resolve(process.argv[3] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
if (process.env.WEB_TEST_SHARD_ROOT !== undefined) {
  console.error("WEB_TEST_SHARD_ROOT 는 받지 않아요");
  process.exit(2);
}
const VITEST = join(dirname(fileURLToPath(import.meta.url)), "../node_modules/vitest/vitest.mjs");

function vitest(args) {
  return spawnSync(process.execPath, [VITEST, ...args], { cwd: ROOT, stdio: "inherit" }).status ?? 1;
}

const shard = parseShard(process.argv[2]);
if (!shard) {
  console.error("쓰는 법: npm run test:shard -- <번호>/<전체>");
  process.exit(2);
}
const label = `${shard.index}/${shard.count}`;
const dir = mkdtempSync(join(tmpdir(), "oort-web-shard-"));
let status = 1;
try {
  const names = (list) => list.map((file) => relative(ROOT, file).replaceAll("\\", "/")).sort();
  const listFile = join(dir, "list.json");
  if (vitest(["list", "--filesOnly", `--json=${listFile}`]) !== 0) throw new Error("전체 시험 파일 목록을 읽지 못했어요");
  const expected = names(JSON.parse(readFileSync(listFile, "utf8")).map((item) => item.file));

  const reportFile = join(dir, "report.json");
  status = vitest(["run", `--shard=${label}`, "--reporter=default", "--reporter=json", `--outputFile=${reportFile}`]);
  if (!existsSync(reportFile)) throw new Error(`vitest JSON 보고가 없어요(exit ${status})`);
  const report = JSON.parse(readFileSync(reportFile, "utf8"));
  const ran = names(report.testResults.map((suite) => suite.name));

  const problems = shardProblems(expected, ran);
  console.log(`[web-shard] ${label}: 파일 ${ran.length}/${expected.length} · 시험 ${report.numTotalTests}(통과 ${report.numPassedTests} · 실패 ${report.numFailedTests} · 건너뜀 ${report.numPendingTests})`);
  for (const problem of problems) console.error(`[web-shard] ${problem}`);
  if (problems.length > 0) status = status || 1;
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `ran=${packList(ran)}\nexpected=${packList(expected)}\n`);
  }
} catch (error) {
  console.error(`[web-shard] ${error instanceof Error ? error.message : String(error)}`);
  status = status || 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
