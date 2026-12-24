import { describe, expect, it } from "vitest";
import { maskOortEnvelopes } from "./oortEnvelope";

// Read a repository file in Vitest only, as in agentOwnerNotificationsApi.test.ts.
const nodeModule = (name: string) => import(/* @vite-ignore */ name) as Promise<{ readFileSync(path: URL, encoding: "utf8"): string }>;
const { readFileSync } = await nodeModule("node:fs");
// eslint-disable-next-line no-restricted-syntax
const HERE = (import.meta as unknown as { url: string }).url;
const RUST = readFileSync(new URL("../../../../server-rust/crates/momo-wire/src/oort_envelope.rs", HERE), "utf8");
const listAfter = (head: string): string[] => {
  const body = RUST.slice(RUST.indexOf(head) + head.length).split("] {")[0] ?? "";
  return [...body.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? "");
};
const masked = (text: string) => maskOortEnvelopes(text, "[x]");

// 값은 실행 때 조립한다: 원문 모양이 소스에 있으면 비밀 스캐너가 이력째 잡는다.
const BODY = ["00000000-0000-7000-8000-000000000001", "AAAA-bbbb_cccc"].join(".");
const envelope = (name: string) => `momo_${name}_v1.${BODY}`;

describe("oort 자격 봉투 가리기 (ADR-0162 증보 18 「가리는 자리」)", () => {
  it("서버의 판정과 같은 사례에서 같은 답을 낸다", () => {
    const names = listAfter("for name in [");
    const plain = listAfter("for plain in [");
    // 파일이 바뀌어 사례를 못 읽으면 이 시험은 조용히 통과하지 않는다.
    expect(names).toEqual(expect.arrayContaining(["agent", "pair", "ainv", "aclm", "oauth_at", "devr"]));
    expect(plain.length).toBeGreaterThanOrEqual(6);
    for (const name of names) {
      expect(masked(`https://x.test/v1/agent-invites/1#${envelope(name)}. 끝`)).toEqual({
        text: "https://x.test/v1/agent-invites/1#[x]. 끝",
        count: 1,
      });
    }
    for (const text of plain) expect(masked(text), text).toEqual({ text, count: 0 });
  });

  it("몇 개든, 낱말에 붙었든, 조각이 하나든 셋이든 통째로 가린다", () => {
    const one = envelope("agent").split(".").slice(0, 2).join(".");
    const three = `${envelope("whsec")}.tail~9`;
    expect(masked(`token=${one},x${three}\n"${envelope("ainv")}"`)).toEqual({ text: 'token=[x],x[x]\n"[x]"', count: 3 });
    expect(masked(`momo_momo_${envelope("pair")}`)).toEqual({ text: "[x]", count: 1 });
  });

  it("이름이 길게 이어지는 글도 한 번만 훑는다", () => {
    const long = "momo_".repeat(60_000);
    const started = performance.now();
    expect(masked(long)).toEqual({ text: long, count: 0 });
    // 시작마다 다시 훑으면 이 길이에서 몇 분이 걸린다. 느린 기계에서도 넉넉한 값이다.
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
