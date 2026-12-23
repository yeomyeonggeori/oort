import type {GestureResponderEvent, View} from 'react-native';

/** 누른 얼굴의 자리(창 좌표). 얼굴 카드가 이 자리에서 얼굴을 키우고, 닫을 때 이 자리로 돌려보낸다. */
export interface FaceOrigin {
  /** 얼굴의 가운데. */
  x: number;
  y: number;
  size: number;
  /** 얼굴이 앉은 대화 판에 하단 줄이 있는가 — 자판이 판을 올린 만큼이 그만큼 다르다. */
  footer?: boolean;
  /** 지금 자리를 다시 잰다. 카드가 서 있는 사이 자판이 내려가거나 입력창이 줄면 목록이 움직인다. */
  again?: (then: (at: {x: number; y: number}) => void) => void;
}

/** 누른 얼굴을 재서 넘긴다. 재지 못하면(하네스 · 로터) 자리 없이 부른다 — 카드가 가운데에서 선다. */
export function withFaceOrigin(event: GestureResponderEvent | undefined, open: (from?: FaceOrigin) => void, footer = false): void {
  const node = event?.currentTarget as unknown as Pick<View, 'measureInWindow'> | undefined;
  if (typeof node?.measureInWindow !== 'function') return open();
  const measure = (then: (at: Omit<FaceOrigin, 'again'> | null) => void) =>
    node.measureInWindow((x, y, width, height) => then(width > 0 ? {x: x + width / 2, y: y + height / 2, size: width} : null));
  measure(at => {
    if (at === null) return open();
    open({...at, footer, again: then => measure(now => {
      if (now !== null) then(now);
    })});
  });
}
