// 브라우저 시험 파일이 앱이나 시험이 아니라 엔진 때문에 떨어졌는지 가른다 (#8126).

import { isBrowserLost } from "../gates/browser-keeper.mjs";

/**
 * vitest JSON 보고(`testResults`)에서 떨어진 까닭이 **모두** 엔진 쪽인 파일과 그 첫 까닭. 단정 실패나 시간 초과가 하나라도 섞인 파일은 넣지 않는다.
 * @returns {{ file: string, why: string }[]}
 */
export function lostToEngine(suites) {
  return suites.flatMap(({ name, status, message, assertionResults = [] }) => {
    const failed = assertionResults.filter((each) => each.status === "failed");
    // 준비(`beforeAll`)에서 떨어지면 시험이 하나도 없고 까닭은 파일에 적힌다.
    const causes = failed.length > 0 ? failed.flatMap((each) => (each.failureMessages?.length ? each.failureMessages : [""])) : status === "failed" ? [message ?? ""] : [];
    return causes.length > 0 && causes.every((cause) => isBrowserLost(cause)) ? [{ file: name, why: causes[0].split("\n")[0] }] : [];
  });
}
