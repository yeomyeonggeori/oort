import {createContext, useContext, type ReactNode} from 'react';

/**
 * 지금 그려지는 줄이 꾹 눌러 **떠 있는 사본**인가 (#8126). 누른 글은 덮개에 한 번 더 그려지는데, 거기서는 글만 선다: 얼굴 · 이름 · 시각 ·
 * 답글 줄은 자리만 지키고 보이지 않는다(자리를 빼면 글이 움직인다). 줄의 부품들이 스스로 읽는다.
 */
export const HeldMessageContext = createContext(false);

export const useHeldMessage = (): boolean => useContext(HeldMessageContext);

export const HELD_HIDDEN = {opacity: 0} as const;

/** 접힌 대화의 사진 · 영상은 작게 선다(#8126) — 한 장일 때와 여러 장일 때의 폭 상한. 목록이 준다. 파일 카드는 그대로다. */
export const MediaCapContext = createContext<{one: number; many: number} | null>(null);

/** 이 줄이 스레드 화면 맨 위의 원글인가 (#8126). 얼굴과 이름은 줄 밖(`ThreadLead`)에 서고 글이 크게, 칸 전체를 쓴다. */
export const ThreadLeadContext = createContext(false);

/**
 * 이 줄이 흐린 바탕 위에 뜬 층에 서는가 (#8126 「시키기」). 남의 말풍선이 대화 바닥의 옅은 면이 아니라 홈의 카드와 같은 떠 보이는 면(`homeLook`)이고
 * 얕은 그림자를 진다. 층이 준다.
 */
export const RaisedBubbleContext = createContext(false);

export type DecisionDirection = 'approve' | 'reject';

/**
 * 결정이 서버에 나가 있는 동안을 카드 밖에서 아는 길 (#8126 「시키기」). 실시간 소식이 결정의 답보다 먼저 와서 카드가 「끝」이 되면 결정 단추는 사라지는데, 한
 * 번만 보이는 값은 그 뒤에 오는 답에 실려 있다. 그 사이 층이 닫혀도 값을 잃지 않게 층이 이것을 듣는다. 주지 않으면(대화 · 인박스) 아무것도 바뀌지 않는다.
 */
export interface DecisionFlight {
  /** 나가 있는 결정: 승인 id → 방향. */
  readonly ids: ReadonlyMap<string, DecisionDirection>;
  /** 결정이 나갔다(방향) · 끝났다(`null`). 카드가 화면에서 사라진 뒤에도 부른다. */
  readonly tell: (approvalId: string, direction: DecisionDirection | null) => void;
}
export const DecisionFlightContext = createContext<DecisionFlight | null>(null);

/** 카드가 선 뒤 승인 원장을 아직 다시 읽지 못했다 (#8126). 그동안은 누가 정하는지를 말하지 않는다. */
export const ApprovalsCheckingContext = createContext(false);

/** 원글의 반응 칩 줄 끝에 서는 「반응 더하기」 (#8126). 칩이 없으면 줄이 없으므로 `ThreadLead` 가 글 아래에 직접 세운다. */
export const LeadReactContext = createContext<ReactNode>(null);

/** 꾹 누르기 메뉴가 선 동안 목록이 손가락을 따라 밀리지 않게 잠근다. 메뉴를 연 손가락은 아직 목록 위에 있다. 목록이 준다. */
export const ListScrollLockContext = createContext<((locked: boolean) => void) | null>(null);
