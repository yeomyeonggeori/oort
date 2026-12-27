import {ASK_LAYER} from '../../design/tokens';

// =============================================================================
// 「시키기」 층의 자리 (#8126, 확정 시안 ask-cometto B). 창과 자판의 크기에서 셈한다. 그려지는 것과 시험이 같은 식을 읽는다.
//
// 위에서부터 머리 알약 · 코메토 · 말이 이어지는 자리이고, 아래의 입력칸은 자판이 민다(`KeyboardPane`). 위의 셋은 레이아웃이 아니라 옮기기로
// 자리를 바꾸므로, 답이 와서 코메토가 작아지며 올라가는 동안 글이 튀지 않는다.
// =============================================================================

export interface AskWindow {
  readonly width: number;
  readonly height: number;
  /** 위 안전 영역. */
  readonly top: number;
  /** 자판의 높이. 없으면 0. */
  readonly keyboard: number;
  /** 머리 알약의 높이(큰 글자면 자란다). 알약이 없으면 0. */
  readonly tag: number;
  /** 입력칸 위에 고르는 얼굴 줄이 서 있다. 그만큼 말이 이어지는 자리가 줄고, 앉은 모습도 작아진다. */
  readonly choosing: boolean;
  /** 답이 하나라도 왔다. */
  readonly answered: boolean;
  /** 입력칸과 그 아래 알약 줄의 높이(바닥 여백은 뺀다). */
  readonly box: number;
}

export interface AskPlace {
  /** 코메토의 키 · 가운데(창 좌표). */
  readonly seat: number;
  readonly x: number;
  readonly y: number;
  /** 말이 이어지는 자리의 위 끝과 가장 큰 높이. */
  readonly talkTop: number;
  readonly talkHeight: number;
  /** 입력칸의 위 끝. 내 말은 여기서 올라온다. */
  readonly boxTop: number;
}

const A = ASK_LAYER;
const clamp = (least: number, value: number, most: number) => Math.min(most, Math.max(least, value));

/** 고르는 얼굴 줄이 차지하는 높이. */
const WHO = A.who + A.whoBottom;

export function askPlace({width, height, top, keyboard, tag, choosing, answered, box}: AskWindow): AskPlace {
  const row = choosing ? WHO : 0;
  const roomy = answered
    ? keyboard > 0
      ? clamp(A.seatAnswerLeast, height - keyboard - A.seatAnswerRoom - row, A.seatAnswer)
      : A.seatAnswer
    : keyboard > 0
      ? choosing
        ? clamp(A.whoSeatLeast, height - keyboard - A.whoSeatRoom - (tag > 0 ? A.whoSeatAsked : 0), A.seat)
        : clamp(A.seatLeast, height - keyboard - A.seatRoom, A.seat)
      : A.seat;
  // 큰 글자로 머리 알약이 두 줄을 넘게 자라면 앉은 모습이 자리를 내준다.
  const seat = tag > 2 * A.tag ? Math.min(roomy, A.seatAnswer) : roomy;
  const head = tag > 0 ? Math.max(tag, A.tag) + A.tagGap : choosing ? A.whoTop : 0;
  const seatTop = top + A.top + head;
  const talkTop = seatTop + seat + A.talkTop;
  const boxTop = height - (keyboard > 0 ? keyboard + A.keyboardGap : A.rest) - box;
  return {
    seat,
    x: width / 2,
    y: seatTop + seat / 2,
    talkTop,
    talkHeight: Math.max(0, boxTop - row - A.talkBottom + A.talkPadY - talkTop),
    boxTop,
  };
}

/** 그림 칸을 그 가운데와 키로 옮기는 값. `originY` 는 그림 안에서 코메토의 가운데다. */
export function botAt(x: number, y: number, seat: number): {x: number; y: number; scale: number} {
  return {x: x - A.bot / 2, y: y - A.bot * A.botMiddle, scale: seat / (A.bot * A.botFigure)};
}
