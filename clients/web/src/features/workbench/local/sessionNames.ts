// 대화 옆 터미널이 세션을 부르는 이름(#8126). 셸을 여럿 열면 모두 「셸」이라 어느 것이 어느 것인지 알 수 없었다.
//
// 셸이 보낸 제목이 먼저고, 없으면 앱이 아는 시작 폴더의 이름, 집이면 「셸」이다. 같은 이름이 또 있으면 뒤에 번호가 붙는다. 번호는 줄의
// 차례가 아니라 세션의 것이라, 앞의 것을 닫아도 남은 것의 이름은 그대로다.

/** 시작한 폴더의 이름. 집이거나 모르면 없다. */
export function startFolderName(path: string | null): string | null {
  const parts = path?.split("/").filter(Boolean) ?? [];
  return parts.length === 2 && parts[0] === "Users" ? null : (parts.at(-1) ?? null);
}

/** 세션이 쥔 이름과 번호. 첫째(1)는 번호를 보이지 않는다. */
interface HeldName {
  name: string;
  number: number;
}
export type HeldNames = ReadonlyMap<string, HeldName>;

/** 이름이 그대로인 세션은 쥔 번호를 지키고, 새 것과 이름이 바뀐 것만 비어 있는 가장 작은 번호를 받는다. */
export function holdNames(sessions: readonly (readonly [id: string, name: string])[], held: HeldNames): HeldNames {
  const next = new Map<string, HeldName>();
  const taken = new Set<string>();
  const hold = (id: string, name: string, number: number) => {
    next.set(id, { name, number });
    taken.add(`${number} ${name}`);
  };
  for (const [id, name] of sessions) {
    const had = held.get(id);
    if (had?.name === name) hold(id, name, had.number);
  }
  for (const [id, name] of sessions) {
    if (next.has(id)) continue;
    let number = 1;
    while (taken.has(`${number} ${name}`)) number += 1;
    hold(id, name, number);
  }
  return next;
}

export function shownName({ name, number }: HeldName): string {
  return number === 1 ? name : `${name} ${number}`;
}
