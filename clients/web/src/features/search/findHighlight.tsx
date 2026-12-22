import { createContext, Fragment, useContext } from "react";
import { highlightParts } from "./conversationFindModel";

// =============================================================================
// 찾은 글의 강조 (#6676). 찾기 줄이 닫혀 있으면 두 컨텍스트가 모두 `null`이라 평소 행은 한 노드도 달라지지 않는다.
// =============================================================================

export interface FindHighlight {
  query: string;
  /** 지금 서 있는 결과의 메시지 id. */
  activeMessageId: string | null;
}

/** 목록(대화 · 스레드)이 행들에게 내려 주는 값. */
export const FindHighlightContext = createContext<FindHighlight | null>(null);

/** 한 행의 본문이 자기 글자 잎들에게 내려 주는 값. */
export const FindLeafContext = createContext<{ query: string; active: boolean } | null>(null);

/** 글자 잎. 찾는 중이면 일치한 조각만 `<mark>`로 감싼다. */
export function HighlightedText({ text }: { text: string }) {
  const leaf = useContext(FindLeafContext);
  if (leaf === null || text === "") return <>{text}</>;
  return (
    <>
      {highlightParts(text, leaf.query).map((part, index) =>
        part.match ? (
          <mark
            key={index}
            className={
              leaf.active
                ? "rounded-sm bg-signal text-on-signal"
                : // 옅은 주황만으로는 받은 말풍선에 묻힌다(#8219). 내 말풍선처럼 테두리로 짚는다.
                  "rounded-sm bg-signal-soft text-ink ring-1 ring-inset ring-signal-text"
            }
            data-testid="find-match"
          >
            {part.text}
          </mark>
        ) : (
          <Fragment key={index}>{part.text}</Fragment>
        )
      )}
    </>
  );
}

/** 긴 글은 가운데로 옮겨도 찾은 낱말이 화면 밖일 수 있다. 접힌 글이 펴진 다음 프레임에 그 낱말까지 보이게 한다. */
export function revealFindMatch(row: HTMLElement): void {
  requestAnimationFrame(() => {
    row.querySelector("[data-testid='find-match']")?.scrollIntoView({ block: "nearest" });
  });
}
