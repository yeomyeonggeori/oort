#!/usr/bin/env node
// node tooling/check-set.mjs set.json  (또는 표준 입력)
// §12 세트 계획(args.slots), 승인 카드(slots), 등록 목록(items 또는 배열)을 읽는다.
// 이름과 공통 태그까지 보되, 이웃 그림으로 빈 뜻을 채우지 않는다.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const input = JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"));
const set = input.args ?? input;
const pictures = Array.isArray(set) ? set : set.slots ?? set.items;
if (!Array.isArray(pictures)) throw new TypeError("Expected a set with slots or items");

// 저장소의 TS와 JSON을 메모리에서 함께 읽어 앱과 같은 판정을 쓴다.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../suggestMeaning.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false,
});
const { expressionMeaningForTag } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { meanings } = JSON.parse(readFileSync(new URL("../suggestLexicon.json", import.meta.url), "utf8"));
const covered = new Set();
const unmatched = [];
for (const [i, item] of pictures.entries()) {
  if (item.state === "gray" || item.kind === "emoji" || (item.status && item.status !== "active")) continue;
  const labels = [...(set.tags ?? []), ...(item.tags ?? []), item.name ?? "", item.displayName ?? ""];
  const keys = labels.map(expressionMeaningForTag).filter(Boolean);
  if (!keys.length) unmatched.push(item.name ?? item.id ?? item.index ?? i);
  for (const key of keys) covered.add(key);
}
const all = Object.keys(meanings);
console.log(JSON.stringify({
  covered: all.filter((key) => covered.has(key)),
  missing: all.filter((key) => !covered.has(key)),
  unmatched,
}, null, 2));
