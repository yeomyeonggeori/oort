// 시험 조각(shard) 공용 계산 (#8031). PR CI 가 웹 시험을 여러 잡에 나눠 돌 때 쓴다.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

/** `<번호>/<전체>`(예: 1/2)를 읽는다. 빈 값이면 null, 틀린 꼴이면 던진다. */
export function parseShard(raw) {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(text);
  if (!match || Number(match[1]) > Number(match[2])) {
    throw new Error(`조각은 <번호>/<전체> 꼴이어야 해요(번호 ≤ 전체): ${JSON.stringify(raw)}`);
  }
  return { index: Number(match[1]), count: Number(match[2]) };
}

function byPathHash(a, b) {
  const key = (file) => createHash("sha1").update(file).digest("hex");
  return key(a) < key(b) ? -1 : 1;
}

/**
 * 경로 해시 차례로 번갈아 나눈다 — 모든 조각을 합치면 입력과 같고 겹치지 않는다. 파일 이름 차례로 나누면 오래 도는
 * 앱 전체 시험(`src/app/` · `src/features/…`)이 한쪽에 몰린다(실측 840초 대 1,252초).
 */
export function shardOf(files, shard) {
  if (!shard) return [...files];
  return [...files]
    .sort(byPathHash)
    .filter((_, at) => at % shard.count === shard.index - 1)
    .sort();
}

// 2026-12-29 크로미엄 1/2에서 30초 이상 걸린 파일. 나머지는 해시 순으로 섞는다.
// 이 표는 순서와 배정에만 쓰고, 실행 대상은 항상 호출자가 고른 목록을 따른다.
const browserSeconds = new Map([
  ["src/features/timeline/Timeline.olderRetry.browser.test.ts", 246],
  ["src/features/chat/ChatShell.headerMenuSlot.browser.test.ts", 141],
  ["src/app/signOutDrafts.browser.test.ts", 132],
  ["src/features/aiHub/aiHubRoute.browser.test.ts", 122],
  ["src/features/timeline/comettoClear.browser.test.ts", 78],
  ["src/features/settings/appearance/appearanceJumpBar.browser.test.ts", 58],
  ["src/features/updates/railCard.browser.test.ts", 56],
  ["src/features/auth/ConnectPage.handoff.browser.test.ts", 50],
  ["src/features/settings/fontPicker.browser.test.ts", 47],
  ["src/features/scheduled/ScheduleDialog.browser.test.ts", 42],
  ["src/features/aiHub/aiHubOverview.browser.test.ts", 42],
  ["src/features/huddles/HuddlePanel.browser.test.ts", 41],
  ["src/features/auth/scene/entrySky.browser.test.ts", 41],
  ["src/design/calendarDialogs.browser.test.ts", 34],
  ["src/app/ShortcutHelpDialog.browser.test.ts", 34],
]);

export function browserShardOf(files, shard) {
  if (!shard || shard.count > files.length) return shardOf(files, shard);
  const seconds = (file) => browserSeconds.get(file) ?? 15;
  const sorted = [...files].sort((a, b) => seconds(b) - seconds(a) || byPathHash(a, b));
  const loads = Array(shard.count).fill(0);
  return sorted.filter((file) => {
    const owner = loads.indexOf(Math.min(...loads));
    loads[owner] += seconds(file);
    return owner + 1 === shard.index;
  }).sort();
}

/** 잡 출력(`GITHUB_OUTPUT`)에 싣는 파일 목록: 줄마다 하나, gzip+base64. `pr-ci.yml` 의 `unpack_list` 가 푼다. */
export function packList(files) {
  return gzipSync(Buffer.from(`${[...files].sort().join("\n")}\n`)).toString("base64");
}

/** 실제로 돈 파일(`ran`)이 전체 목록 안의 것이고 겹치지 않는지. 문제가 없으면 빈 배열. */
export function shardProblems(expected, ran) {
  const all = new Set(expected);
  const problems = [];
  if (expected.length === 0) problems.push("전체 시험 파일이 0개예요");
  if (ran.length === 0) problems.push("돈 시험 파일이 0개예요");
  if (new Set(ran).size !== ran.length) problems.push("같은 파일이 두 번 돌았어요");
  const extra = ran.filter((file) => !all.has(file));
  if (extra.length > 0) problems.push(`전체 목록에 없는 파일이 돌았어요: ${extra.slice(0, 5).join(", ")}`);
  return problems;
}
