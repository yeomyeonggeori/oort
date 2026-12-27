// 재는 도중 저절로 꺼진 브라우저를 다시 띄운다 (#8126).
//
// 클라우드(리눅스)의 WebKit 은 오래 도는 게이트에서 밤마다 한두 번, 매번 다른 장면에서 저절로 꺼진다. 그 밤에는 남은 장면을 하나도 재지 못했다.
// 꺼진 장면만 처음부터 한 번 더 재고, 또 꺼지면 「재지 않음」으로 이름을 남긴다. 단정 실패와 시간 초과는 다시 재지 않는다.
// 되풀이되면 앱이 끄는 것이다: 가장 잦던 까닭은 `filter: none` 으로 끝나는 흐림 전환이었다(tokens.css 의 `.skel-content`). 죽은 자리는 `crashNotes` 가 적는다.

import { spawnSync } from "node:child_process";

/** 이 오류가 브라우저나 화면이 꺼지거나 엔진 안에서 난 것인가. */
export function isBrowserLost(error) {
  return /Target page, context or browser has been closed|Target crashed|Page crashed|Browser has been closed|WebKit encountered an internal error/i.test(String(error?.message ?? error));
}

/** 리눅스 커널이 적은 죽은 자리의 마지막 세 줄(없거나 읽을 수 없으면 빈 글). 끝난 클라우드 기계에는 들어가 볼 수 없어서 그때 적는다. */
export function crashNotes() {
  if (process.platform !== "linux") return "";
  const { stdout } = spawnSync("sudo", ["-n", "dmesg"], { encoding: "utf8" });
  return (stdout ?? "").split("\n").filter((line) => line.includes("segfault")).slice(-3).join("\n");
}

/**
 * @param {() => Promise<import("playwright").Browser>} launch
 * @param {string} label  알림 앞에 붙는 이름(게이트와 엔진)
 */
export function keepBrowser(launch, label) {
  let browser = null;
  /** 두 번 다 꺼져서 재지 못한 장면의 이름. */
  const lost = [];
  const close = () => browser?.close().catch(() => {});
  return {
    lost,
    close,
    /** 장면 하나를 돌려 그 값을 준다. 두 번 다 꺼졌으면 `null`(이름은 `lost`). 장면은 저마다 새 context 를 열어야 한다. */
    async run(name, scene) {
      for (let round = 1; round <= 2; round += 1) {
        if (!browser?.isConnected()) browser = await launch();
        try {
          return await scene(browser);
        } catch (error) {
          if (!isBrowserLost(error)) throw error;
          console.warn(`[${label}] ${name}: 재는 도중 브라우저가 꺼졌다(${round}번째)${round === 1 ? " — 새로 띄워 한 번 더 잰다" : " — 재지 않음"}\n${crashNotes()}`.trimEnd());
          await close();
          browser = null;
        }
      }
      lost.push(name);
      return null;
    },
  };
}

/** 게이트의 끝: 실패(1) > 재지 않음(3) > 통과(0). 통과가 아니면 까닭을 적는다. */
export function outcome(label, { failures = [], unmeasured = [] }) {
  for (const line of failures) console.error(`FAIL ${line}`);
  for (const line of unmeasured) console.error(`NOT-MEASURED ${label}: ${line} — 통과로 치지 않는다`);
  return failures.length > 0 ? 1 : unmeasured.length > 0 ? 3 : 0;
}
