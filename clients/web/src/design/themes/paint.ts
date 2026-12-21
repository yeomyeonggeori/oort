/** `style.setProperty`·`removeProperty`만 있으면 되는 요소(진짜 `HTMLElement`가 구조적으로 만족한다). */
interface PaintTarget {
  style: {
    setProperty(name: string, value: string): unknown;
    removeProperty?(name: string): unknown;
  };
}

/**
 * 변수 몇 개를 요소 하나에 꽂는다. 인라인 `style=` 속성이 아니라 CSSOM이라 CSP(`style-src`)와 프리플라이트
 * `inline_style`에 걸리지 않는다(`theme-boot.js`가 사용자 글꼴에 이미 쓰는 길). 미리보기 타일이 자기 테마의
 * 색을 입는 방법이다.
 */
export function paintElement(node: PaintTarget, vars: Readonly<Record<string, string | undefined>>): void {
  for (const [name, value] of Object.entries(vars)) {
    if (value !== undefined) node.style.setProperty(name, value);
  }
}

/** `paintElement`가 꽂았던 변수를 요소에서 걷는다(띠를 지우거나 모드를 바꿀 때 예전 변수가 남지 않게). */
export function clearElementPaint(node: PaintTarget, vars: Readonly<Record<string, string | undefined>>): void {
  for (const name of Object.keys(vars)) node.style.removeProperty?.(name);
}
