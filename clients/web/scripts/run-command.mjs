// 야간 러너가 게이트 · 시험 · 빌드를 돌리는 한 곳. 시간이 다 되면 그 명령이 띄운 것까지 모두 끈다 (#8126).
//
// `npx vitest` 를 끄면 npx 만 꺼지고 vitest 는 남는다. 밤마다 브라우저 시험이 한도(20분)를 넘긴 뒤에도 14분을 더 돌며 뒤의 게이트 아홉과 기계를 나눠 썼고, 다 돌고 쓴
// 보고는 아무도 읽지 않았다. 그래서 명령마다 제 묶음(process group)으로 띄우고 묶음째 끈다.
import { spawn } from "node:child_process";

const GROUPS = process.platform !== "win32";
/** 지금 도는 명령. 러너가 끊기면(Ctrl+C · 잡 취소) 함께 끈다: 제 묶음으로 떠서 신호가 저절로 가지 않는다. */
let active = null;

function stop(child, signal) {
  try {
    if (GROUPS && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // 이미 끝났다.
  }
}
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    if (active) stop(active, "SIGTERM");
    process.exit(code);
  });
}

/** @returns {Promise<{ code: number, durationMs: number, detail: string }>} 시간 초과는 124 */
export function runCommand(cmd, args, { cwd, env = {}, timeoutMs = 0 } = {}) {
  const started = Date.now();
  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: "inherit", detached: GROUPS });
    active = child;
    let timedOut = false;
    let killer = null;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            stop(child, "SIGTERM");
            killer = setTimeout(() => stop(child, "SIGKILL"), 5_000);
          }, timeoutMs)
        : null;
    const finish = (code, detail) => {
      if (timer) clearTimeout(timer);
      if (active === child) active = null;
      resolveRun({ code, durationMs: Date.now() - started, detail });
    };

    child.once("error", (err) => finish(1, `실행 실패: ${err.message}`));
    child.once("close", (code, signal) => {
      if (timedOut) {
        // 앞에 선 것(npx)만 끝나고 남은 것이 있을 수 있다.
        if (killer) clearTimeout(killer);
        setTimeout(() => {
          stop(child, "SIGKILL");
          finish(124, `시간 초과 (${Math.round(timeoutMs / 1000)}s)`);
        }, 2_000);
        return;
      }
      if (signal) finish(1, `시그널 종료 (${signal})`);
      else finish(code ?? 1, code === 0 ? "ok" : `exit ${code}`);
    });
  });
}
