// =============================================================================
// 코메토의 움직이는 그림: 칸의 차례와 시간 (#8126 · #8097). 폰 · 웹 · 데스크탑이 같은 표를 읽는다.
//
// 움직임 하나가 그림 한 장이다. 칸이 가로 넷씩 서 있고 왼쪽 위부터 읽는다. 장마다 서 있는 시간은 그림과 함께 나온 값 그대로다(스킬 `cometto-sprite`).
// 그림 파일은 화면마다 제 폴더에 둔다(폰 `clients/mobile/src/design/brand/cometto-motion/`, 웹 `clients/web/src/assets/brand/cometto/motion/`):
// 크기는 서는 자리가 정하고, 차례와 시간은 여기 하나다.
// =============================================================================

export type ComettoMove = "idle" | "curious" | "greeting" | "excited" | "surprised" | "tap" | "roll";

export interface ComettoSheet {
  readonly ms: readonly number[];
  /** 되풀이하는 토막: 첫 장 · 끝 장 · 몇 번. */
  readonly again?: readonly [from: number, to: number, times: number];
  /** 움직이지 않을 때 서는 한 장. */
  readonly still: number;
}

export const COMETTO_COLUMNS = 4;

export const COMETTO_SHEET: Readonly<Record<ComettoMove, ComettoSheet>> = {
  idle: { ms: [260, 150, 130, 150, 260, 150, 130, 150], still: 0 },
  curious: { ms: [160, 80, 100, 130, 420, 160, 200, 160, 380, 100, 110, 220], still: 4 },
  greeting: { ms: [140, 100, 80, 110, 320, 90, 130, 130, 90, 90, 110, 110, 220], again: [6, 7, 3], still: 7 },
  excited: { ms: [120, 80, 90, 90, 120, 90, 90, 120, 90, 90, 100, 200], again: [3, 8, 2], still: 4 },
  surprised: { ms: [160, 70, 60, 90, 110, 560, 140, 80, 120, 120, 130, 220], still: 5 },
  tap: { ms: [110, 80, 100, 90, 110, 80, 100, 110, 120, 100, 140, 100], still: 6 },
  roll: { ms: [140, 120, 110, 110, 140, 110, 130, 190, 110, 120, 120, 120], still: 3 },
};

/** 그림은 칸 안에서 사방 10%를 비우고 선다 — 굴리는 별과 폴짝 뛴 머리가 잘리지 않게. */
export const COMETTO_PAD = 0.1;
/** 굴리기는 서 있는 그림이라 얼굴과 발이 비켜 나와 있다. 앉은 그림의 자리에 맞춘다(재서 넣은 값, 칸 한 변에 견준 비율). */
export const COMETTO_ROLL_AT = { x: -0.1, y: -0.035 } as const;

export interface ComettoFrame {
  readonly frame: number;
  readonly ms: number;
}

/** 되풀이하는 토막까지 펼친 차례. */
function unfold({ ms, again }: ComettoSheet): readonly ComettoFrame[] {
  const line: ComettoFrame[] = [];
  ms.forEach((each, frame) => {
    line.push({ frame, ms: each });
    if (again === undefined || frame !== again[1]) return;
    for (let time = 1; time < again[2]; time += 1) {
      for (let back = again[0]; back <= again[1]; back += 1) line.push({ frame: back, ms: ms[back] ?? 0 });
    }
  });
  return line;
}

const each = <Value>(value: (sheet: ComettoSheet) => Value) =>
  Object.fromEntries(Object.entries(COMETTO_SHEET).map(([move, sheet]) => [move, value(sheet)])) as Readonly<
    Record<ComettoMove, Value>
  >;

export const COMETTO_LINES = each(unfold);

/** 한 바퀴의 길이. */
export const COMETTO_LAP_MS = each((sheet) => unfold(sheet).reduce((sum, { ms }) => sum + ms, 0));

/** 대본의 한 줄: 무엇을 몇 바퀴. 무엇을 할지 정하는 규칙은 이 줄들을 내고, 재생기는 차례로 돌린다. */
export interface ComettoStep {
  readonly move: ComettoMove;
  readonly laps: number;
}
