import { expect, it, vi } from "vitest";
import { catalog } from "../../i18n/generated/ko-KR";
import { ApiError, apiErrorOf } from "../../lib/api";
import type { HttpResponse } from "../../lib/http";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { createDeferred, createMessageCopy } from "../../testkit";
import { loadWordEditor, addWords, blockedNotice, blockedWords, saveProblem, splitWords, wordEditor, wordProblem, wordRanges } from "./wordFilter";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog });
const refusal = (status: number, code: string, words: unknown) =>
  apiErrorOf({status, jsonOrNull: () => ({error: {code, words}})} as HttpResponse);

it("쉼표와 줄바꿈으로 나누고 빈 조각을 버려요", () => {
  expect(splitWords(" 가방, 책상、\n  월급 도둑\r\n서가,, ")).toEqual(["가방", "책상", "월급 도둑", "서가"]);
});

it("너비와 대소문자, 보이지 않는 글자와 같은 묶음의 겹침을 살펴요", () => {
  expect(addWords(["ABC"], "Ａb\u200bc, 가방、가방,책상")).toEqual({
    added: ["가방", "책상"], input: "Ａb\u200bc, 가방", problem: {duplicate: "Ａb\u200bc"},
  });
  expect(addWords([], "가\u200b")).toMatchObject({added: [], problem: "short"});
  expect(addWords([], "📚".repeat(20)).added).toHaveLength(1);
  expect(addWords([], "📚".repeat(21)).added).toHaveLength(0);
});

const hundred = Array.from({length: 100}, (_, i) => "word" + i);
it("100개까지만 받으며 넘친 개수와 안 들어간 낱말을 남겨요", () => {
  expect(addWords(hundred.slice(1), "가방,필통,연필")).toEqual({
    added: ["가방"], input: "필통, 연필", problem: {excess: 2},
  });
});

it.each([
  ["too_short", "가", "두 글자부터 넣을 수 있어요"],
  ["too_long", "가".repeat(21), "한 낱말은 20자까지 넣을 수 있어요"],
  ["duplicate", "Word1", "「Word1」, 이미 있어요"],
  ["too_many", "연필", "100개까지 넣을 수 있어요. 1개가 넘쳤어요"],
])("400 %s와 저장 전 안내가 같아요", (code, word, copy) => {
  const problem = addWords(hundred, word).problem!;
  expect(wordProblem(ko, problem)).toBe(copy);
  expect(saveProblem(refusal(400, "message_word_" + code, [word]), [...hundred, word])).toEqual(problem);
});

it("422의 해당 코드만 믿고 글에 적힌 그대로 읽어요", () => {
  const words = blockedWords(refusal(422, "message_word_blocked", ["ＡBC", "", null, "월급  도둑"]))!;
  expect(words).toEqual(["ＡBC", "월급  도둑"]);
  expect(blockedNotice(ko, words)).toBe("금칙어가 있어요: ＡBC, 월급  도둑");
  expect(blockedWords(refusal(400, "message_word_blocked", ["ABC"]))).toBeUndefined();
  expect(blockedWords(refusal(422, "other", ["ABC"]))).toBeUndefined();
  expect(blockedWords(refusal(422, "message_word_blocked", null))).toEqual([]);
  expect(blockedWords(refusal(422, "message_word_blocked", hundred))).toHaveLength(10);
});

it("원문의 모든 위치를 찾고 겹친 곳만 합쳐요", () => {
  expect(wordRanges("📚가나다라 가나다 ABCabc", ["나다", "가나", "다라", "abc", ""])).toEqual([[2, 6], [7, 10], [14, 17]]);
  expect(wordRanges("aaaaa", ["aaa"])).toEqual([[0, 5]]);
  expect(wordRanges("a.ba.b", ["a.b"])).toEqual([[0, 3], [3, 6]]);
});

it("앞의 저장이 끝나기 전에 더하고 빼도 차례대로 바꿔요", async () => {
  const first = createDeferred<void>();
  const save = vi.fn(async (_words: readonly string[]) => {}).mockReturnValueOnce(first.promise);
  const editor = wordEditor(["기존"], save);
  editor.add("첫째");
  editor.add("둘째");
  editor.remove("기존");
  expect(save).toHaveBeenCalledTimes(1);
  first.resolve();
  await vi.waitFor(() => expect(editor.snapshot().busy).toBe(false));
  expect(save.mock.calls.map(([words]) => words)).toEqual([["기존", "첫째"], ["기존", "첫째", "둘째"], ["첫째", "둘째"]]);
});

it("실패한 변경만 되돌리고 새로 쓰던 글도 지키며 옛 서버에는 다시 쓰지 않아요", async () => {
  const save = vi.fn(async (_words: readonly string[]) => {}).mockRejectedValueOnce(new Error());
  const editor = wordEditor([], save);
  editor.add("첫째");
  editor.add("둘째");
  editor.change("쓰던 글");
  await vi.waitFor(() => expect(editor.snapshot().busy).toBe(false));
  expect(editor.snapshot()).toMatchObject({words: ["둘째"], input: "첫째, 쓰던 글", problem: "failed"});
  expect(save.mock.calls[1][0]).toEqual(["둘째"]);
  save.mockRejectedValueOnce(new ApiError(400, "unknown settings key: message_word_filter"));
  editor.remove("둘째");
  await vi.waitFor(() => expect(editor.snapshot().problem).toBe("unsupported"));
  expect(editor.snapshot().words).toEqual(["둘째"]);
  editor.add("셋째");
  expect(save).toHaveBeenCalledTimes(3);
});

it("삭제에 실패해도 뒤에서 다시 넣은 같은 낱말이 두 번 올라가지 않아요", async () => {
  const save = vi.fn(async (_words: readonly string[]) => {}).mockRejectedValueOnce(new Error());
  const editor = wordEditor(["기존"], save);
  editor.remove("기존");
  editor.add("기존,다음");
  await vi.waitFor(() => expect(editor.snapshot().busy).toBe(false));
  expect(editor.snapshot().words).toEqual(["기존", "다음"]);
  expect(save.mock.calls[1][0]).toEqual(["기존", "다음"]);
});

it("저장 중 설정을 닫고 다시 열면 같은 줄에서 이어서 저장해요", async () => {
  const session: SessionPort = { getAccessToken: () => "s", getRefreshToken: () => null, getPersistedSession: () => null,
    applyLogin() {}, applyRotation() {}, markAuthExpired() {}, clearSession() {} };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  const gate = createDeferred<void>();
  const writes: string[][] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    if (init.method === "PATCH") {
      writes.push(JSON.parse(String(init.body)).message_word_filter);
      await gate.promise;
    }
    return new Response("{}", {headers: {"Content-Type": "application/json"}});
  });
  try {
    const first = await loadWordEditor("ws");
    first.add("첫째");
    const reopened = await loadWordEditor("ws");
    reopened.add("둘째");
    gate.resolve();
    await vi.waitFor(() => expect(reopened.snapshot().busy).toBe(false));
    expect(writes).toEqual([["첫째"], ["첫째", "둘째"]]);
    expect(await loadWordEditor("ws")).not.toBe(first);
  } finally {
    gate.resolve();
    vi.unstubAllGlobals();
    resetCoreHost();
  }
});
