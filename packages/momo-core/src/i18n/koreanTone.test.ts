import { describe, expect, it } from "vitest";
import { findLegacyTerms } from "../features/ai/aiHubModel";
import { loadMessageCatalog } from "./index";

// 화면 문자열 검사(design_preflight)는 TS 리터럴만 본다. 사전은 여기서 잰다(#8058, ADR-0213 한국어 가이드는 해요체).
// 지난 판의 업데이트 소식은 그때의 글이라 뺀다.

/** 안에서만 쓰는 말 → 화면의 말. 새 말을 막을 때 이 표에 더한다. */
const INSIDE_WORDS: Readonly<Record<string, string>> = {
  제공자: "AI 서비스",
  "목 모드": "예시 답변",
  "모의 응답": "예시 답변",
  "정적 문구": "정해진 문구",
  "웰컴 킥오프": "첫 인사",
  슬러그: "주소 이름",
  "카드 토큰": "연결 값",
  "공동 실행기": "서버",
  데몬: "리눅스 서버",
  원장: "기록",
  명부: "목록",
  라우팅: "모델 설정",
  상속: "기본값",
  허가: "승인",
  routine: "루틴",
  자격증명: "연결 값 · 로그인 정보",
  다이얼인: "접속",
  "인가 요청": "연결 요청",
  "호스티드 봇": "외부 에이전트 연결",
  "보고한 사유": "까닭을 아는 문장",
  "실행 자리": "작업 호스트 · 실행 위치",
  "주인 부재": "주인이 없는 키",
  "청구 주체": "비용 내는 계정",
  "키 세대": "금고 암호 키",
  "질문용 폴더 신호": "작업 호스트 준비",
};

async function koreanTexts(): Promise<[string, string][]> {
  const catalog = await loadMessageCatalog("ko-KR");
  return Object.entries(catalog)
    .filter(([key]) => !key.startsWith("releaseNotes."))
    .map(([key, ast]) => [key, literals(ast).join("\u0000")]);
}

/** 컴파일된 문장에서 글자 조각만 모은다. */
function literals(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(literals);
  if (node !== null && typeof node === "object") return Object.values(node).flatMap(literals);
  return [];
}

describe("한국어 사전의 말투와 낱말", () => {
  it("「~습니다」 가 없다", async () => {
    const texts = await koreanTexts();
    expect(texts.filter(([, text]) => /[가-힣]/.test(text)).length).toBeGreaterThan(5000); // 빈 사전으로 통과하지 않게
    // 받침 ㅂ 뒤의 「니다 · 니까」 만 합쇼체다. 「있으니까」 는 아니다.
    const formal = (text: string) =>
      [...text.matchAll(/([가-힣])니[다까](?![가-힣])/g)].some(([, before]) => (before!.charCodeAt(0) - 0xac00) % 28 === 17);
    expect(formal("없습니다.") && !formal("있으니까요")).toBe(true);
    const hits = texts.filter(([, text]) => formal(text));
    expect(hits.map(([key]) => key)).toEqual([]);
  });

  it("안에서만 쓰는 말이 없다", async () => {
    const hits = (await koreanTexts()).flatMap(([key, text]) => [
      ...findLegacyTerms(text).map((term) => `${key}: ${term.old} → ${term.next}`),
      ...Object.keys(INSIDE_WORDS)
        .filter((word) => text.includes(word))
        .map((word) => `${key}: ${word} → ${INSIDE_WORDS[word]}`),
    ]);
    expect(hits).toEqual([]);
  });

  it("화면에 무엇이 「서요」 라고 하지 않는다", async () => {
    // 「카드가 서요」 는 만드는 사람끼리의 말이다(#8102). 「보여요 · 올라가요 · 보내요」 로 쓴다. 「나서요 · 해서요」 는 다른 낱말이다.
    const stands = (text: string) => /(?:^|[\s\u0000])(?:서요|서고|선다)(?![가-힣])/.test(text);
    expect(stands("고른 곳에 세팅 카드가 서요.") && !stands("늦어서요")).toBe(true);
    const hits = (await koreanTexts()).filter(([, text]) => stands(text));
    expect(hits.map(([key]) => key)).toEqual([]);
  });
});
