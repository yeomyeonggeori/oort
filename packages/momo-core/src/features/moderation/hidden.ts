// =============================================================================
// 「이 글을 가릴까」 (ADR-0241 D5). 웹 · 데스크탑 · 폰이 이 함수 하나로 정한다.
//
// 서버는 글을 그대로 주고 가리는 것은 앱이다. 글 하나가 여러 자리(대화 · 인용 · 고정 · 검색 · 받은함 · 다시 알림 · 에이전트를 부른 말)로
// 실려 오므로, 자리마다 따로 정하면 한 곳에서 샌다. 재료는 지금 내가 한 신고 하나이고, 차단이 생기면 `HiddenBook`과 `HiddenSubject`에
// 칸을 더한다. 부르는 쪽은 그대로다.
//
// 첫 묶음에 드는 파일이다. 가린 글의 모양과 말은 `hiddenLook.ts`에 따로 둔다.
// =============================================================================

/** 왜 가렸나. 표시(깃발)와 화면 읽기의 말이 이것으로 갈린다. */
export type HiddenMark = "reported";

/** 가리기의 재료. 번호는 모두 소문자다. */
export interface HiddenBook {
  /** 내가 신고한 글. 상태(받았어요 · 처리했어요 · 볼 사람 없음 · 기간 지남)는 가리기에 상관없다. */
  readonly reported: ReadonlySet<string>;
}

/** 정할 글이 아는 것. 글의 번호를 모르는 자리(부른 글이 없는 실행)는 비운다. */
export interface HiddenSubject {
  readonly messageId?: string | null;
}

/** `unknown`은 목록을 아직 한 번도 못 읽었다는 뜻이다. 가려야 하는지 모르므로 그리지 않는다. */
export type HiddenVerdict = HiddenMark | "unknown" | null;

export function hiddenVerdict(book: HiddenBook | null, { messageId }: HiddenSubject): HiddenVerdict {
  if (!messageId) return null;
  if (book === null) return "unknown";
  return book.reported.has(messageId.toLowerCase()) ? "reported" : null;
}
