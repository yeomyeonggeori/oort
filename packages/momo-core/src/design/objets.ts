// =============================================================================
// 오브제 이름표 (#6726). 온보딩 장마다 큰 그림(오브제)이 서는 자리를 이름으로 부른다.
//
// 이 표가 정본이다: 화면(웹 · 맥 앱 · 폰)은 여기 있는 이름만 부를 수 있고(그 밖의 이름은 타입 오류),
// 값은 「그 이름의 그림이 저장소에 실렸는가」다. 그림이 없는 이름을 부르면 자리 부품이 정해진 크기의
// 빈 자리를 세운다. 그림을 싣는 칸은 여기 값을 true 로 바꾸고 웹 · 폰의 그림 목록에 같은 이름을 넣는다
// (둘이 어긋나면 각 클라이언트의 시험이 빨개진다).
//
// 이름은 영어 낱말, 소문자와 붙임표(`terminal-window`). 목록은 확정된 첫 오브제 카탈로그의 스무 이름이고,
// 지금 온보딩 시안이 부르는 이름은 모두 이 안에 있다.
//
// 크기 단은 셋이다(큰 · 중간 · 작은). 값은 카탈로그의 크기 표(L 96 · M 56 · S 32)다.
// =============================================================================

export const OBJET_TABLE = {
  orbit: false,
  comet: false,
  flag: false,
  "speech-bubble": false,
  envelope: false,
  key: false,
  puzzle: false,
  hand: false,
  bell: false,
  mic: false,
  screen: false,
  phone: false,
  laptop: false,
  "terminal-window": false,
  palette: false,
  plug: false,
  box: false,
  telescope: false,
  satellite: false,
  lock: false,
} as const satisfies Readonly<Record<string, boolean>>;

/** 화면이 부를 수 있는 오브제 이름. 표에 없는 글자는 이 타입이 아니다. */
export type ObjetName = keyof typeof OBJET_TABLE;

/** 표의 이름 전부(표에 적힌 차례). */
export const OBJET_NAMES = Object.keys(OBJET_TABLE) as ObjetName[];

/** 그 이름의 그림이 저장소에 실렸는가. 거짓이면 자리는 비어 선다. */
export function objetHasArt(name: ObjetName): boolean {
  return OBJET_TABLE[name];
}

/** 오브제 자리의 크기 단. */
export type ObjetSize = "large" | "medium" | "small";

/** 크기 단마다 자리의 한 변(px, 정사각형). 그림이 있든 없든 자리는 이 크기다. */
export const OBJET_SIDE_PX: Readonly<Record<ObjetSize, number>> = {
  large: 96,
  medium: 56,
  small: 32,
};
