import { describe, expect, it } from "vitest";
import { KEYWORD_ENDING_TABLE, planExpressionSuggest, type ExpressionSuggestCandidate } from "./suggest";
import { expressionsForWord, expressionsLike, expressionSuggestItems, expressionTagsForName, expressionWordAt, indexExpressionSuggest, keyJamo, readExpressionSuggestText } from "./suggestMeaning";
import replay from "./suggestReplay.json";

const made = (id: string, tags: string[], over: Partial<ExpressionSuggestCandidate> = {}): ExpressionSuggestCandidate => ({ id, name: id, displayName: id, tags, ...over });
const CATALOG = replay.catalog;
const INDEX = indexExpressionSuggest(CATALOG);
/** 다 치고 손이 쉰 뒤의 읽기. 이름말로도 쓰는 말은 뒤에 `?`. */
const read = (text: string, index: Pick<typeof INDEX, "isTag"> = INDEX, caret: number | null = null): string => {
  const { word } = readExpressionSuggestText(text, caret, index, true);
  return word === null || word === "pending" ? "-" : word.meaning + (word.sure ? "" : "?");
};

describe("readExpressionSuggestText: 방금 친 낱말의 뜻", () => {
  it("말끝·자모·늘여 쓰기·흔한 오타·두 낱말짜리 말을 읽는다", () => {
    const rows: Array<[string, string]> = [
      ["웃겼어요", "laugh"], ["개웃기네", "laugh"], ["ㅋㅌㅋㅋ", "laugh"], ["빵 터졌어", "laugh"], ["힘듭니다", "tired"], ["힘드네요", "tired"], ["힘듦", "tired?"],
      ["ㅠㅜㅜ", "sad"], ["고마웡", "thanks"], ["배고파아아", "hungry"], ["잘 자", "night"], ["미안미안", "sorry"], ["수고하셧습니다", "praise"], ["감사합니더", "thanks"],
      ["축하", "congrats?"], ["축하!", "congrats"], ["충전", "#충전?"], ["하 오늘 졸려", "sleepy"], ["졸려요".normalize("NFD"), "sleepy"], ["빵 터졌어".normalize("NFD"), "laugh"],
    ];
    for (const [text, want] of rows) expect(read(text), text).toBe(want);
  });
  it("앞만 같은 말·부정·전하는 꼴·꾸미는 꼴·코드·주소·멘션은 읽지 않는다", () => {
    const rows = ["감사팀", "안 웃겨", "안 웃겨".normalize("NFD"), "미안하다고", "굿즈", "별로 안 졸려", "배고프지 않아", "웃긴", "좋아하는", "검사합니다", "바이러스", "네이버", "콜백", "headline", "ㅋ", "`ㅋㅋ", "@감사합니다", "https://a.b/ㅋㅋ", "", "  ", "!!"];
    for (const text of rows) expect(read(text), text).toBe("-");
  });
  it("#8109 에 더한 일곱 뜻: 맞는 말은 그 뜻으로, 안 맞는 말은 읽지 않는다(문장으로는 `suggestPace.test.ts` 의 묶음 D 가 쳐 본다)", () => {
    const rows: Array<[meaning: string, hits: string[], misses: string[]]> = [
      ["scared", ["무서워요", "개무섭네", "소름 돋았어", "덜덜"], ["무서운", "안 무서워", "무섭다고", "덜컹"]],
      ["stuffy", ["답답하네요", "속 터져", "막막해요"], ["답답한", "답장", "막막하다고"]],
      ["clap", ["짝짝짝", "박수 쳤어요", "박수!"], ["짝짝이", "박수근", "짝수"]],
      ["nervous", ["긴장돼요", "떨린다", "초조하네", "조마조마"], ["긴장감", "불안정", "안 떨려"]],
      ["smug", ["뻔뻔하네", "으쓱으쓱", "에헴"], ["뻔한", "당당하게", "담당"]],
      ["ship", ["배포했어요", "출시됐어요", "배포 완료"], ["배포해", "출시일", "배포판"]],
      ["overtime", ["야근이다", "야근했어요", "밤샜어요"], ["밤새", "야근한", "야근비"]],
    ];
    for (const [meaning, hits, misses] of rows) {
      for (const text of hits) expect(read(text), text).toBe(meaning);
      for (const text of misses) expect(read(text), text).toBe("-");
    }
  });
  it("글 가운데를 고칠 때는 캐럿이 붙은 낱말을 읽는다", () => {
    expect(read("웃겨 그런데 회의 있어요", INDEX, 2)).toBe("laugh");
    expect(read("웃겨 그런데 회의 있어요", INDEX, 6)).toBe("-");
  });
  it("조합 중인 글자도 다 친 낱말의 앞부분이다", () => {
    expect(keyJamo("배고파").startsWith(keyJamo("배곺"))).toBe(true);
    expect(readExpressionSuggestText("배곺", null, INDEX).word).toBe("pending");
  });
});

describe("지금 맞는 꼬리표·이름은 그대로 맞는다", () => {
  const holds = (label: string, typed: string): void => {
    const item = made("x", [label]);
    const index = indexExpressionSuggest([item]);
    if (planExpressionSuggest({ text: typed }, [item]).trigger === null) return;
    const { word } = readExpressionSuggestText(typed, null, index, true);
    expect(word !== null && word !== "pending" && expressionSuggestItems(index, word), `${label} ← ${typed}`).toEqual([item]);
  };
  it("한 글자·표에 없는 말·두 낱말·반복·오타처럼 보이는 말·그림 문자", () => {
    const labels = ["밥", "잠", "ㅋ", "배포", "하하하", "힘듦", "회의 중", "할 수 있어!", "햇살", "엇박자", "🎉", "ㅠㅜ", "ㅋㅎㅋㅎ", "OK", "개이득ㅋㅋ", "안 웃겨", "배포 완료", "진짜 대박", "오늘도 화이팅", ...CATALOG.flatMap((item) => [...item.tags, item.displayName, item.name])];
    for (const label of labels) {
      expect(planExpressionSuggest({ text: label }, [made("x", [label])]).trigger, label).not.toBeNull();
      for (const typed of [label, `${label} `, `${label}!!`, label.normalize("NFD")]) holds(label, typed);
    }
  });
  it("지금 끝말 정리표가 모으는 꼴은 서로 맞는다", () => {
    for (const [canonical, list] of Object.entries(KEYWORD_ENDING_TABLE)) for (const a of [canonical, ...list]) for (const b of [canonical, ...list]) holds(a, b);
  });
});

describe("expressionSuggestItems: 어느 그림을 어떤 차례로", () => {
  const word = { meaning: "laugh", keyword: "웃겨" };
  it("그 뜻으로 고른 것 → 꼬리표가 똑같은 것 → 이름이 똑같은 것 → 최근 → 즐겨찾기 → 이름", () => {
    const catalog = [made("z", ["ㅋㅋ"]), made("y", ["ㅋㅋ"]), made("a", ["ㅋㅋ"]), made("n", [], { displayName: "웃겨" }), made("t", ["웃겨"]), made("other", ["감사"])];
    const index = indexExpressionSuggest(catalog);
    const ids = (use = {}) => expressionSuggestItems(index, word, use).map((item) => item.id);
    expect(ids()).toEqual(["t", "n", "a", "y", "z"]);
    expect(ids({ recent: ["z"], favorites: ["y", "other"] })).toEqual(["t", "n", "z", "y", "a"]);
    expect(ids({ picked: { laugh: ["a"], thanks: ["z"] } })).toEqual(["a", "t", "n", "y", "z"]);
  });
  it("앞말과 붙여 읽어도 꼬리표가 똑같은 그림이 앞이고, 짧은 글 전체와 똑같은 그림은 그보다 앞이다", () => {
    const catalog = [...[..."abcdef"].map((id) => made(id, ["ㅋㅋ"])), made("z", ["웃겨"]), made("ship", ["배포"]), made("both", ["야근 배포"])];
    const index = indexExpressionSuggest(catalog);
    const ids = (text: string): string[] => {
      const { word } = readExpressionSuggestText(text, null, index, true);
      return word === null || word === "pending" ? [] : expressionSuggestItems(index, word).map((item) => item.id);
    };
    for (const text of ["웃겨", "너무 웃겨", "그거 진짜 웃겨"]) expect(ids(text), text).toEqual(["z", ..."abcd"]);
    expect(ids("야근 배포")).toEqual(["both", "ship"]);
  });
  it("되묻는 「네?」는 대답하는 말에 서지 않고, 되물을 때 선다. 직접 단 꼬리표는 그대로 맞는다", () => {
    const index = indexExpressionSuggest([made("ask", ["ㅇㅋ"], { displayName: "네?" }), made("yes", ["넵"])]);
    const ids = (text: string): string[] => {
      const { word } = readExpressionSuggestText(text, null, index, true);
      return word === null || word === "pending" ? [] : expressionSuggestItems(index, word).map((item) => item.id);
    };
    for (const text of ["넵", "네", "알겠습니다", "확인했습니다"]) expect(ids(text), text).toEqual(["yes"]);
    for (const text of ["네?", "네??", "예?"]) expect(ids(text), text).toEqual(["ask"]);
    expect(ids("ㅇㅋ")).toEqual(["ask", "yes"]);
    expect(ids("이거 네?")).toEqual([]);
    expect(expressionTagsForName("네?")).not.toContain("ㅇㅋ");
    expect(expressionTagsForName("네")).toContain("ㅇㅋ");
  });
  it("비슷한 것은 고른 그림이 맨 앞이고 같은 뜻의 그림이 뒤따른다", () => {
    const index = indexExpressionSuggest([...[..."abcdefg"].map((id) => made(id, ["모르는말", "고마워"])), made("z", ["배고파"]), made("solo", ["모르는말"])]);
    expect(expressionsLike(index, "g").items.map((item) => item.id).join("")).toBe("gabcdef");
    expect(expressionsLike(index, "g").keyword).toBe("고마워");
    expect(expressionsLike(index, "z").items.map((item) => item.id)).toEqual(["z"]);
    expect(expressionsLike(index, "solo").items).toHaveLength(8);
    expect(expressionsLike(index, "없음").items).toEqual([]);
  });
  it("작은 팀 이모지와 숨긴 그림은 없고, 같은 그림은 한 번, 다섯 개까지다", () => {
    const catalog = [made("tiny", ["웃겨"], { kind: "emoji" }), made("gone", ["웃겨"], { status: "hidden" }), ...[..."abcdefg"].map((id) => made(id, ["웃겨", "ㅋㅋ"]))];
    expect(expressionSuggestItems(indexExpressionSuggest(catalog), word).map((item) => item.id)).toEqual([..."abcde"]);
  });
});

describe("없는 말로 만들기 (#8136)", () => {
  const index = indexExpressionSuggest([made("bear", ["배고파"]), made("party", ["회식"])]);
  it("검색칸에 채울 말은 방금 친 낱말이고, 이모티콘이 될 말이 아니면 없다", () => {
    expect(expressionWordAt("아 배고파ㅠㅠ", null, index)).toBe("배고파");
    expect(expressionWordAt("오늘 회식", null, index)).toBe("회식");
    expect(expressionWordAt("배고파 그런데", 3, index)).toBe("배고파");
    for (const text of ["", "회의록 올렸어요", "안 웃겨", "@졸려"]) expect(expressionWordAt(text, null, index), text).toBeNull();
  });
  it("이름이 달라도 뜻이 같으면 있는 그림이다", () => {
    expect(expressionsForWord(index, "배고프네").map((item) => item.id)).toEqual(["bear"]);
    expect(expressionsForWord(index, "졸려")).toEqual([]);
  });
  it("꼬리표 제안은 이름이 맨 앞이고 다섯 개까지, 모르는 말이면 이름뿐이고, 한도보다 긴 것은 없다", () => {
    expect(expressionTagsForName("배고파")).toEqual(["배고파", "배고파요", "배고프다", "배고프네", "꼬르륵"]);
    expect(expressionTagsForName("칼퇴 요정")).toEqual(["칼퇴요정"]);
    expect(expressionTagsForName("가".repeat(17))).toEqual([]);
    for (const tag of expressionTagsForName("고마워")) expect(expressionsForWord(indexExpressionSuggest([made("x", [tag])]), "고마워"), tag).toHaveLength(1);
  });
});
