import { describe, expect, it } from "vitest";
import { wordRangeAt } from "./composerFormat";
import type { RosterMember } from "@momo/core/lib/api";
import { composerContextBandShows, composerContextHost } from "./composerContext";
import { koreanFormatMessage } from "@/testing/koLocale";

const contextHost = (agent: Partial<RosterMember>) =>
  composerContextHost({ kind: "agent", ...agent } as RosterMember, koreanFormatMessage("chat.composer.hostConnected"));

describe("wordRangeAt (서식 단추의 선택 없음 처리)", () => {
  it.each([
    ["낱말 가운데", "배포 롤백 근거", 4, { start: 3, end: 5 }],
    ["낱말 끝", "배포 롤백", 2, { start: 0, end: 2 }],
    ["낱말 바로 뒤의 공백은 왼쪽 낱말", "배포  롤백", 2, { start: 0, end: 2 }],
    ["낱말에서 먼 공백은 오른쪽 낱말", "배포  롤백", 3, { start: 4, end: 6 }],
    ["맨 앞 공백은 오른쪽 낱말", "  배포", 0, { start: 2, end: 4 }],
    ["줄바꿈을 경계로 본다", "가\n나다", 3, { start: 2, end: 4 }],
  ])("%s", (_name, value, caret, expected) => {
    expect(wordRangeAt(value, caret)).toEqual(expected);
  });

  it("공백뿐이거나 빈 글이면 null", () => {
    expect(wordRangeAt("", 0)).toBeNull();
    expect(wordRangeAt("  \n ", 2)).toBeNull();
  });
});

describe("맥락 띠 판정", () => {
  it("접속한 코딩 에이전트만 일하는 곳을 보여 준다", () => {
    expect(contextHost({ hostOnline: true, executionPlace: "local_machine" })?.online).toBe(true);
    expect(contextHost({ hostOnline: false, executionPlace: "local_machine" })).toBeNull();
    expect(contextHost({ hostOnline: true, product: "muse" })).toBeNull();
    expect(contextHost({ hostOnline: true })).toBeNull();
    expect(contextHost({ kind: "human", hostOnline: true })).toBeNull();
    expect(contextHost({})).toBeNull();
  });

  it("인용이나 칩이 있을 때만 띠가 선다", () => {
    const host = contextHost({ hostOnline: true, executionPlace: "local_machine" });
    expect(composerContextBandShows({ quoting: false, host: null })).toBe(false);
    expect(composerContextBandShows({ quoting: true, host: null })).toBe(true);
    expect(composerContextBandShows({ quoting: false, host })).toBe(true);
  });
});
