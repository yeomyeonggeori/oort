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

/**
 * 경로 해시 차례로 번갈아 나눈다 — 모든 조각을 합치면 입력과 같고 겹치지 않는다. 파일 이름 차례로 나누면 오래 도는
 * 앱 전체 시험(`src/app/` · `src/features/…`)이 한쪽에 몰린다(실측 840초 대 1,252초).
 */
export function shardOf(files, shard) {
  if (!shard) return [...files];
  const key = (file) => createHash("sha1").update(file).digest("hex");
  return [...files]
    .sort((a, b) => (key(a) < key(b) ? -1 : 1))
    .filter((_, at) => at % shard.count === shard.index - 1)
    .sort();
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
