import type { ComponentProps } from "react";
import { Link } from "react-router-dom";

/**
 * 줄을 통째로 여는 링크. 글이 없고 이름(`aria-label`)으로만 읽힌다.
 *
 * 두 번 누름의 둘째 누름은 받지 않는다: 앞 화면에서 업무를 연 첫 누름이 화면을 바꾸면, 둘째 누름은 그 자리에 막 선 다른 업무의 줄에 떨어진다.
 */
export function OpenRow(link: Omit<ComponentProps<typeof Link>, "className" | "children" | "onClick"> & { "aria-label": string }) {
  return <Link {...link} className="project-open press-instant-fill focus-visible:focus-ring" onClick={(event) => { if (event.detail > 1) event.preventDefault(); }} />;
}
