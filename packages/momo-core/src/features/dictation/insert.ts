// 말한 글을 쓰던 글에 넣는 자리 (#8098, ADR-0232 증보 2의 1). 글은 커서 자리에 한 번 들어가고, 쓰던 글은 한 글자도 바뀌지 않는다.

export interface DraftSelection {
  start: number;
  end: number;
}

export interface HeardInsertion {
  value: string;
  /** 말한 글 바로 뒤. */
  caret: number;
  /** 말한 글이 선 자리. 이름 권하기는 이 안에서만 찾는다. */
  from: number;
  to: number;
}

/** 말한 글 앞에 빈칸이 필요한가: 앞 글이 글자로 끝나면 띄운다. */
export function spaceBeforeHeard(before: string): string {
  return before !== "" && !/\s$/u.test(before) ? " " : "";
}

/** 말한 글 뒤에 빈칸이 필요한가: 부호 앞은 띄우지 않는다. */
export function spaceAfterHeard(after: string): string {
  return after !== "" && !/^[\s.,!?)\]}」』]/u.test(after) ? " " : "";
}

export function clampSelection(value: string, { start, end }: DraftSelection): DraftSelection {
  const inside = (at: number) => Math.min(Math.max(at, 0), value.length);
  const [a, b] = [inside(start), inside(end)];
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

/** 고른 글이 있으면 그 끝에 넣는다: 말은 쓰던 글을 지우지 않는다. 들은 것이 없으면 `null`이다. */
export function insertHeard(value: string, selection: DraftSelection, heard: string): HeardInsertion | null {
  const text = heard.trim();
  if (text === "") return null;
  const at = clampSelection(value, selection).end;
  const [before, after] = [value.slice(0, at), value.slice(at)];
  const from = at + spaceBeforeHeard(before).length;
  const to = from + text.length;
  return {
    value: before + spaceBeforeHeard(before) + text + spaceAfterHeard(after) + after,
    caret: to,
    from,
    to,
  };
}
