import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** 야간 러너는 게이트의 종료 코드 셋을 가른다(#5641): 0 통과 · 3 재지 않음 · 그 밖 실패. 게이트와 빌드의 실행만 바꿔 끼우고 러너는 그대로 돌린다. */
describe("야간 러너의 「재지 않음」", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "oort-nightly-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (codes: Record<string, number>, env: Record<string, string> = {}) => {
    const summary = join(dir, `${Object.values(codes).join("-")}.md`);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import child from "node:child_process";
      import fs from "node:fs";
      import { EventEmitter } from "node:events";
      import { syncBuiltinESMExports } from "node:module";
      const codes = ${JSON.stringify(codes)};
      // 빌드 결과와 브라우저가 있는 기계로 친다(게이트는 뜨지 않는다).
      fs.existsSync = () => true;
      child.spawn = (_command, [script]) => {
        const gate = new EventEmitter();
        setImmediate(() => gate.emit("close", codes[script] ?? 0, null));
        return gate;
      };
      syncBuiltinESMExports();
      await import("./scripts/run-web-engine-nightly.mjs");
    `], {
      encoding: "utf8",
      env: {
        ...process.env, CODEX_SANDBOX: "", GITHUB_STEP_SUMMARY: summary, WEB_BROWSER_EVENT: "", WEB_BROWSER_SHARD: "", WEB_NIGHTLY_BROWSER_KIND: "",
        WEB_NIGHTLY_ENGINES: "chromium", WEB_NIGHTLY_SKIP_BROWSER_TESTS: "1",
        WEB_NIGHTLY_ONLY: Object.keys(codes).map((script) => script.replace("gates/gate-", "gate:").replace(".mjs", "")).join(","),
        ...env,
      },
    });
    return { status: result.status, out: result.stdout, summary: readFileSync(summary, "utf8") };
  };
  const still = "gates/gate-timeline-still.mjs";
  const typing = "gates/gate-typing-jitter.mjs";

  it("3은 따로 세어 요약에 이름을 남기고, 다른 것이 통과했으면 초록이다", () => {
    const { status, out, summary } = run({ [still]: 3, [typing]: 0 });
    expect(status).toBe(0);
    expect(out).toContain("통과: 1 · 실패: 0 · 재지 않음: 1 · 격리: 0");
    expect(summary).toContain("재지 않은 항목 (1건, 통과가 아니에요)");
    expect(summary).toContain("- `gate:timeline-still`");
  });

  it("1은 실패다", () => {
    const { status, out } = run({ [still]: 1, [typing]: 0 });
    expect(status).toBe(1);
    expect(out).toContain("통과: 1 · 실패: 1 · 재지 않음: 0 · 격리: 0");
  });

  it("모두 합친 한도를 넘기면 남은 것을 이름으로 적고 빨강으로 끝낸다 (#8126)", () => {
    const { status, summary } = run({ [still]: 0, [typing]: 0 }, { WEB_NIGHTLY_BUDGET_MS: "1" });
    expect(status).toBe(1);
    expect(summary).toContain("- `gate:timeline-still` — 시간이 모자라 돌지 못함");
    expect(summary).toContain("- `gate:typing-jitter` — 시간이 모자라 돌지 못함");
  });

  it("하나도 재지 못한 밤은 초록이 아니다", () => {
    expect(run({ [still]: 3 }).status).toBe(1);
  });
});
