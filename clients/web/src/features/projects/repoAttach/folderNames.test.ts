import { describe, expect, it } from "vitest";
import { codexLines, folderNames, FOLDER_NAME_MOST } from "./folderNames";

const names = (...folders: string[]) => [...folderNames(folders).values()];
const drawn = (text: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].length;

describe("D3-q 9 — 붙인 폴더의 이름", () => {
  it("보통은 폴더 이름 하나다. 따옴표와 셸의 글자는 이름 그대로다", () => {
    expect(names("/Users/x/projects/oort", "/Users/x/projects/momo")).toEqual(["oort", "momo"]);
    expect(names("/Users/x/$(touch y)", "/Users/x/it's \"q\"; rm", "/Users/x/-rf")).toEqual(["$(touch y)", "it's \"q\"; rm", "-rf"]);
  });

  it("이름이 같은 두 폴더는 서로 다르게 보인다: 달라질 때까지 위 폴더의 이름을 붙인다", () => {
    expect(names("/Users/x/client-a/app", "/Users/x/client-b/app", "/Users/x/other")).toEqual(["client-a/app", "client-b/app", "other"]);
    expect(names("/Users/x/a/web/app", "/Users/x/b/web/app")).toEqual(["a/web/app", "b/web/app"]);
    // 한쪽이 다른 쪽의 위라서 끝까지 올라간다.
    expect(new Set(names("/Users/x/app", "/Users/x/app/app")).size).toBe(2);
  });

  it("그려서 같으면 같은 이름으로 본다: 자모가 풀린 한글, 보이지 않는 글자", () => {
    const [loose, tight] = names(`/Users/x/a/${"앱".normalize("NFD")}`, "/Users/x/b/앱");
    expect([loose, tight]).toEqual(["a/앱", "b/앱"]);
    expect(names("/Users/x/a\u202eb", "/Users/x/line\nbreak")).toEqual(["a\ufffdb", "line\ufffdbreak"]);
  });

  it.each(["\u200b", "\u200d", "\u2060", "\ufeff", "\u00ad", "\u3164"])("보이지 않는 글자 %j만 다른 두 폴더는 그 글자를 보이게 그린다", (unseen) => {
    expect(names("/Users/x/projects/oort", `/Users/x/projects/oo${unseen}rt`)).toEqual(["oort", "oo\ufffdrt"]);
    // 위 폴더의 이름에 있어도 같다.
    expect(names("/Users/x/client/app", `/Users/x/cli${unseen}ent/app`)).toEqual(["client/app", "cli\ufffdent/app"]);
    // 자리가 다르면 위 폴더의 이름이 가른다.
    expect(names("/Users/x/a/oort", `/Users/x/b/oo${unseen}rt`).map((name) => name.replace(unseen, ""))).toEqual(["a/oort", "b/oort"]);
  });

  it("같아 보이는 이웃이 없으면 그림 글자의 이음 글자는 그대로다", () => {
    expect(names("/Users/x/👩‍💻", "/Users/x/❤️", "/Users/x/oort")).toEqual(["👩‍💻", "❤️", "oort"]);
    expect(names("/Users/x/a/👩‍💻", "/Users/x/b/👩‍💻")).toEqual(["a/👩‍💻", "b/👩‍💻"]);
  });

  it("60자를 넘지 않게 가운데를 줄이고, 줄여서 같아진 둘도 다르게 보인다", () => {
    const long = (middle: string) => `/Users/x/${"가".repeat(40)}${middle}${"나".repeat(40)}`;
    const [one] = names(long("1"));
    expect(drawn(one!)).toBe(FOLDER_NAME_MOST);
    expect(one).toBe(`${"가".repeat(30)}…${"나".repeat(29)}`);
    expect(drawn(names(`/Users/x/${"👩‍👩‍👧".repeat(60)}`)[0]!)).toBe(60);
    const twins = names(long("1"), long("2"));
    expect(new Set(twins).size).toBe(2);
    expect(twins.map(drawn)).toEqual([60, 60]);
    expect(twins[1]).toMatch(/나 \(2\)$/);
  });

  it("차례가 바뀌어도 같은 폴더는 같은 이름이고, 같은 폴더를 두 번 주어도 하나다", () => {
    const folders = ["/Users/x/a/app", "/Users/x/b/app", "/Users/x/a/app"];
    expect(folderNames(folders)).toEqual(new Map([["/Users/x/a/app", "a/app"], ["/Users/x/b/app", "b/app"]]));
    expect(folderNames([...folders].reverse())).toEqual(folderNames(folders));
    expect(folderNames([]).size).toBe(0);
  });
});

it("Codex에 넣을 글은 세 줄이고 토큰이 없다", () => {
  const oort = "/Applications/oort.app/Contents/Helpers/oort-cli.app/Contents/MacOS/oort";
  expect(codexLines(oort)).toBe(`[mcp_servers.oort]\ncommand = "${oort}"\nargs = ["mcp", "--tool", "codex"]`);
});
