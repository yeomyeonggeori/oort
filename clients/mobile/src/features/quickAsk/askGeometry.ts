import {ASK_LAYER} from '../../design/tokens';

// =============================================================================
// 「시키기」 층의 자리 (#8126, 확정 시안 phone-1228 1 A). 창과 자판의 크기에서 셈한다. 그려지는 것과 시험이 같은 식을 읽는다.
//
// 위쪽의 동그라미와 이름은 늘 같은 자리 · 같은 크기다. 그 아래에서 입력칸까지가 말이 이어지는 자리이고, 자판이 오르면 그 자리의 아래만 준다.
// =============================================================================

export interface AskWindow {
  readonly height: number;
  /** 위 안전 영역. */
  readonly top: number;
  /** 자판의 높이. 없으면 0. */
  readonly keyboard: number;
  /** 이름 알약의 높이(큰 글자면 자란다). */
  readonly name: number;
  /** 입력칸과 그 아래 알약 줄의 높이(바닥 여백은 뺀다). */
  readonly box: number;
}

export interface AskPlace {
  /** 동그라미의 가운데(창 좌표). */
  readonly faceY: number;
  /** 상대 목록의 위 끝과 가장 큰 높이. 자판에 가리지 않는다. */
  readonly menuTop: number;
  readonly menuHeight: number;
  /** 말이 이어지는 자리의 위 끝과 가장 큰 높이. */
  readonly talkTop: number;
  readonly talkHeight: number;
  /** 입력칸의 위 끝. 내 말은 여기서 올라온다. */
  readonly boxTop: number;
}

const A = ASK_LAYER;

export function askPlace({height, top, keyboard, name, box}: AskWindow): AskPlace {
  const nameEnd = top + A.top + A.face - A.nameOverlap + Math.max(name, A.name);
  const menuTop = nameEnd + A.menuGap;
  const talkTop = nameEnd + A.talkTop;
  const boxTop = height - (keyboard > 0 ? keyboard + A.keyboardGap : A.rest) - box;
  return {
    faceY: top + A.top + A.face / 2,
    menuTop,
    menuHeight: Math.max(A.menuRow, height - Math.max(keyboard, A.rest) - A.menuGap - menuTop),
    talkTop,
    talkHeight: Math.max(0, boxTop - A.talkBottom + A.talkPadY - talkTop),
    boxTop,
  };
}
