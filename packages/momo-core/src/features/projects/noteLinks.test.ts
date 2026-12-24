import { describe, expect, it } from "vitest";
import { notePieces, workLinkUrl } from "./noteLinks";

// 서버의 시험(`work_item_links.rs` tests)에 있는 주소를 그대로 옮겼다. 서버가 거절하는 것은 화면도 열지 않는다.
const REFUSED = [
  "http://github.com/acme/app/pull/1",
  "https://github.com.evil.test/acme/app/pull/1",
  "https://evilgithub.com/acme/app/pull/1",
  "https://GitHub.com/acme/app/pull/1",
  "https://github.com./acme/app/pull/1",
  "https://github.com:443/acme/app/pull/1",
  "https://user@github.com/acme/app/pull/1",
  "https://gist.github.com/acme/1",
  "https://github.com/acme/app/pull/1x",
  "https://github.com/acme/app",
  "https://github.com/acme/../pull/1",
  "https://github.com/acme/app/pull/1 ",
  "https://linear.app/acme/project/x",
  "https://linear.app.evil.test/acme/issue/E-1",
  "https://github.com/acme/app/tree/%2e%2e",
  "https://github.com/acme/app/tree/%2E%2E",
  "https://github.com/acme/%2e%2e/pull/1",
  "https://github.com/acme/app/tree/.%2e",
  "https://github.com/acme/app/tree/%2e",
  "https://github.com/acme/app/tree/a%2fb",
  "https://github.com/acme/app/tree/a%2Fb",
  "https://github.com/acme/app/tree/a%5cb",
  "https://github.com/acme/app/tree/a%",
  "https://github.com/acme/app/tree/a%2",
  "https://github.com/acme/app/tree/a%zz",
  "https://github.com/acme/app/tree/a%+1",
  "https://github.com/acme/app/tree/a%40b",
  "https://github.com/acme/app/tree/a%3a443",
  "https://github.com/acme/app//pull/1",
  "https://github.com/acme/app/tree/a\\b",
  // 서버의 시험에는 없지만 서버의 코드가 거절하는 것.
  "https://github.com@evil.test/acme/app/pull/1",
  "https://github.com\\@evil.test/acme/app/pull/1",
  "https://gıthub.com/acme/app/pull/1",
  "https://xn--gthub-n4a.com/acme/app/pull/1",
  "HTTPS://github.com/acme/app/pull/1",
  "javascript://github.com/acme/app/pull/1",
  "https://github.com",
  `https://github.com/acme/app/tree/${"a".repeat(512)}`,
];
const TAKEN: readonly (readonly [string, string])[] = [
  ["https://github.com/acme/app/pull/12/files?x=1#r", "https://github.com/acme/app/pull/12"],
  ["https://github.com/acme/app/issues/3", "https://github.com/acme/app/issues/3"],
  ["https://github.com/acme/app/commit/abc123", "https://github.com/acme/app/commit/abc123"],
  ["https://github.com/acme/app/tree/feat/x", "https://github.com/acme/app/tree/feat/x"],
  ["https://github.com/acme/app/releases/tag/v1.2", "https://github.com/acme/app/releases/tag/v1.2"],
  ["https://linear.app/acme/issue/ENG-12/some-title", "https://linear.app/acme/issue/ENG-12"],
  ["https://github.com/Acme/App/pull/12", "https://github.com/acme/app/pull/12"],
  ["https://github.com/acme/app/pull/%31%32", "https://github.com/acme/app/pull/12"],
  ["https://github.com/ACME/app/commit/ABC123", "https://github.com/acme/app/commit/abc123"],
  ["https://github.com/acme/app/tree/Feat%2Dx", "https://github.com/acme/app/tree/Feat-x"],
  ["https://github.com/acme/app/releases/tag/V1.2", "https://github.com/acme/app/releases/tag/V1.2"],
];

describe("결과물의 주소 (#8202, ADR-0236 D8)", () => {
  it("업무 링크로 받아들이는 주소만 정한 꼴로 연다", () => {
    for (const [raw, stored] of TAKEN) expect(workLinkUrl(raw), raw).toBe(stored);
  });

  it("허락 밖 주소 · 비슷하게 생긴 주소 · 사용자 이름이 든 주소는 글자 그대로다", () => {
    for (const raw of REFUSED) {
      expect(workLinkUrl(raw), raw).toBeNull();
      // 끝의 띄어쓰기는 글 안에서는 낱말을 가르는 자리라 주소가 아니다.
      if (raw.endsWith(" ")) continue;
      expect(notePieces(`여기 ${raw} 봐요`), raw).toEqual([{ text: `여기 ${raw} 봐요` }]);
    }
  });

  it("글은 띄어쓰기와 줄바꿈까지 쓴 그대로이고, 주소만 열린다. 뒤의 문장 부호는 주소가 아니다", () => {
    const text = "카드 화면이에요 (https://github.com/acme/app/pull/12).\n\n링크:https://linear.app/acme/issue/ENG-12  끝";
    const pieces = notePieces(text);
    expect(pieces.map((p) => p.text).join("")).toBe(text);
    expect(pieces.filter((p) => p.href !== undefined)).toEqual([
      { text: "https://github.com/acme/app/pull/12", href: "https://github.com/acme/app/pull/12" },
      { text: "https://linear.app/acme/issue/ENG-12", href: "https://linear.app/acme/issue/ENG-12" },
    ]);
    expect(notePieces("주소 없는 글\n두 줄")).toEqual([{ text: "주소 없는 글\n두 줄" }]);
  });

  it("띄어 쓰지 않은 한 낱말에 주소가 둘이면 어느 것도 열지 않는다", () => {
    const word = "https://github.com/acme/app/pull/1#https://evil.test/x";
    expect(notePieces(word)).toEqual([{ text: word }]);
  });
});
