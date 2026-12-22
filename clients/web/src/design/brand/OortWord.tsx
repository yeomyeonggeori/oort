// oort 글자 (#8155). 앱에는 로고 글자 그림이 없어 시스템 글꼴로 적었고, 기기마다 굵기와 폭이 달랐다. 첫 화면의
// 큰 글자는 코메토가 그 위에 앉는 자리라 윤곽이 같아야 해서 직접 그렸다. x 높이 100, 글자 위 끝 -30, 색은 currentColor.
// 이름은 부르는 쪽이 준다(마크와 같은 규칙): 여기서는 늘 장식이다.
// icon-system-exception(ADR-0172): Lucide에 없는 oort 브랜드 글자라 로컬 SVG로 남긴다. 기능 아이콘으로 쓰지 않는다.
const LETTERS = [
  "M56-2C90-2 112 18 112 50S90 102 56 102 0 82 0 50 22-2 56-2ZM56 24C41 24 33 33 33 50S41 76 56 76 79 67 79 50 71 24 56 24Z",
  "M171-2C205-2 227 18 227 50S205 102 171 102 115 82 115 50 137-2 171-2ZM171 24C156 24 148 33 148 50S156 76 171 76 194 67 194 50 186 24 171 24Z",
  "M234 0H265V17C270 5 280-2 293-2 298-2 302-1.4 305-.4V29C300 27.4 295 26.6 289 26.6 274 26.6 267 35 267 52V100H234Z",
  "M324-28H357V0H378V24H357V65C357 73 361 76 369 76 373 76 376 75.7 378 75.2V99.6C373 101 367 101.7 360 101.7 335 101.7 324 91.6 324 69V24H309V0H324Z",
] as const;

export const OORT_WORD_VIEW_BOX = "0 -30 378 134";

export function OortWord({ className }: { className?: string }) {
  return (
    <svg viewBox={OORT_WORD_VIEW_BOX} fill="currentColor" fillRule="evenodd" className={className} aria-hidden="true">
      {LETTERS.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
