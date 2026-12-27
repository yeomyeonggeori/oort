import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand } from "./run-command.mjs";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("야간 러너가 명령을 돌리는 법 (#8126)", () => {
  const dir = mkdtempSync(join(tmpdir(), "oort-run-command-"));
  let left = 0;
  afterEach(() => {
    if (left > 0 && alive(left)) process.kill(left, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")("시간이 다 되면 그 명령이 띄운 것까지 끈다(npx 뒤의 vitest 처럼)", async () => {
    const note = join(dir, "pid");
    const script = `"${process.execPath}" -e "setInterval(() => {}, 1000)" & echo $! > "${note}"; wait`;
    const result = await runCommand("sh", ["-c", script], { cwd: dir, timeoutMs: 700 });
    left = Number(readFileSync(note, "utf8"));
    expect(left).toBeGreaterThan(0);
    expect([result.code, result.detail]).toEqual([124, "시간 초과 (1s)"]);
    expect(alive(left)).toBe(false);
  });

  it("종료 코드를 그대로 돌려준다", async () => {
    const exits = (code: number) => runCommand(process.execPath, ["-e", `process.exit(${code})`], { cwd: tmpdir() });
    expect((await exits(0)).detail).toBe("ok");
    expect(await exits(3)).toMatchObject({ code: 3, detail: "exit 3" });
  });
});
