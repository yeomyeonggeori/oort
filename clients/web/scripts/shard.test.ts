import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { packList, parseShard, shardOf, shardProblems } from "./shard.mjs";

const files = Array.from({ length: 97 }, (_, at) => `src/f${at}.browser.test.ts`);
const unpack = (packed: string) => gunzipSync(Buffer.from(packed, "base64")).toString().trim().split("\n");

describe("웹 시험 조각 (#8031)", () => {
  it.each([1, 2, 3, 5])("%i 조각을 합치면 전체와 같고 겹치지 않는다", (count) => {
    const parts = Array.from({ length: count }, (_, at) => shardOf(files, { index: at + 1, count }));
    expect(parts.flat().sort()).toEqual([...files].sort());
    expect(Math.max(...parts.map((part) => part.length)) - Math.min(...parts.map((part) => part.length))).toBeLessThanOrEqual(1);
  });

  it.each(["0/2", "3/2", "2", "a/b", "1/0", "01/2"])("틀린 조각 %s 은 던진다", (raw) => {
    expect(() => parseShard(raw)).toThrow("<번호>/<전체>");
  });

  it("빈 목록 · 겹침 · 목록 밖 파일을 문제로 낸다", () => {
    expect(shardProblems(["a", "b"], ["a"])).toEqual([]);
    expect(shardProblems([], [])).toHaveLength(2);
    expect(shardProblems(["a"], ["a", "a"])).toHaveLength(1);
    expect(shardProblems(["a"], ["b"])).toHaveLength(1);
  });

  const root = realpathSync(mkdtempSync(join(tmpdir(), "oort-shard-fixture-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("러너가 실제로 돈 파일만 내고, 두 조각을 합치면 전체 목록과 같다", () => {
    writeFileSync(join(root, "vitest.config.mjs"), "export default { test: { globals: true } };\n");
    for (const name of ["a", "b", "c"]) writeFileSync(join(root, `${name}.test.ts`), `it("${name}", () => {});\n`);
    const run = (shard: string) => {
      const output = join(root, `out-${shard.replace("/", "-")}`);
      execFileSync(process.execPath, ["scripts/run-test-shard.mjs", shard, root], {
        env: { ...process.env, GITHUB_OUTPUT: output },
        stdio: "pipe",
      });
      return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), unpack(line.slice(at + 1))];
      }));
    };
    const [one, two] = [run("1/2"), run("2/2")];
    expect(one.expected).toEqual(["a.test.ts", "b.test.ts", "c.test.ts"]);
    expect(two.expected).toEqual(one.expected);
    expect([...one.ran, ...two.ran].sort()).toEqual(one.expected);
    expect(packList(one.expected)).toBe(packList([...one.expected].reverse()));
  }, 60_000);

  it("시험이 빨가면 조각도 빨갛다", () => {
    writeFileSync(join(root, "a.test.ts"), 'it("a", () => { throw new Error("x"); });\n');
    const status = ["1/2", "2/2"].map((shard) => spawnSync(process.execPath, ["scripts/run-test-shard.mjs", shard, root], {
      env: { ...process.env, GITHUB_OUTPUT: "" }, stdio: "pipe",
    }).status);
    expect(status.filter((code) => code !== 0)).toHaveLength(1);
  }, 60_000);

  it("환경 변수로 시험 폴더를 바꾸려 하면 거절한다", () => {
    const run = spawnSync(process.execPath, ["scripts/run-test-shard.mjs", "1/2"], {
      encoding: "utf8", env: { ...process.env, WEB_TEST_SHARD_ROOT: root },
    });
    expect([run.status, run.stderr]).toEqual([2, expect.stringContaining("받지 않아요")]);
  });

  it("브라우저 러너: 빈 조각만 초록이고, 다른 묶음에는 조각을 못 쓴다", () => {
    const run = (env: Record<string, string>) => spawnSync(process.execPath, ["scripts/run-web-engine-nightly.mjs"], {
      encoding: "utf8",
      env: { ...process.env, CODEX_SANDBOX: "shard-test", WEB_NIGHTLY_ENGINES: "chromium", WEB_NIGHTLY_SKIP_BROWSER_TESTS: "0", WEB_BROWSER_EVENT: "", ...env },
    });
    const kind = { WEB_NIGHTLY_ONLY: "browser-tests", WEB_NIGHTLY_BROWSER_KIND: "browser" };
    const full = run({ ...kind, WEB_BROWSER_SHARD: "1/2" });
    expect(full.status).toBe(1);
    expect(full.stderr).toContain("CODEX_SANDBOX=shard-test");
    const empty = run({ ...kind, WEB_BROWSER_SHARD: "9999/9999" });
    expect([empty.status, empty.stdout]).toEqual([0, expect.stringContaining("조각 9999/9999: 0/")]);
    expect(run({ WEB_NIGHTLY_ONLY: "browser-tests", WEB_BROWSER_SHARD: "1/2" }).stderr).toContain("와만 써요");
  });
});
