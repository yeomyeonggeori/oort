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

/** 원글의 반응 칩 줄 끝에 서는 「반응 더하기」 (#8126). 칩이 없으면 줄이 없으므로 `ThreadLead` 가 글 아래에 직접 세운다. */
export const LeadReactContext = createContext<ReactNode>(null);

/** 꾹 누르기 메뉴가 선 동안 목록이 손가락을 따라 밀리지 않게 잠근다. 메뉴를 연 손가락은 아직 목록 위에 있다. 목록이 준다. */
export const ListScrollLockContext = createContext<((locked: boolean) => void) | null>(null);
