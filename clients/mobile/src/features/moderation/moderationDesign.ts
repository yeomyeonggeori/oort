// 가린 글 · 신고 한 장 · 처리함의 치수 가운데 공용 사다리(`tokens.ts`)에 없는 것. 시안 「신고와 차단」(ADR-0241 12절: 신고 B, 가린 글 A, 처리함 A)의 값이다.
// 여백 · 모서리 · 글자 크기는 여기 두지 않는다: 사다리의 가장 가까운 단을 쓴다.
export const MOD = {
  // ---- 가린 글 (`.sf-hazy`) -------------------------------------------------------------------
  /** `.sf-mist{opacity:.62;filter:blur(5px)}`. 그림자의 흐림은 CSS 흐림의 두 배가 같은 모양이다. */
  mistInk: 0.62,
  mistBlur: 10,
  /** 뒤에 겹친 장. 아래로 6 · 11, 좌우 9 · 19, 앞 장보다 14 아래에서 시작한다. */
  sheetTop: 14,
  nearDrop: 6,
  nearInset: 9,
  nearInk: 0.72,
  farDrop: 11,
  farInset: 19,
  farInk: 0.46,
  /** `.sf-count{min-width:22px;line-height:20px}`. */
  countMin: 22,
  countLine: 20,
  /** `.sf-reveil{width:28px;height:28px}`. */
  closeCircle: 28,
  // ---- 신고 한 장 (`.sf-near`) ----------------------------------------------------------------
  reportWidth: 310,
  /** 결과의 원. 처리함의 「먼저 끝냈어요」도 같은 원이다. */
  resultMark: 34,
  // ---- 차단 (`.sf-stop` · `.sf-barred` · `.sf-closed`) ------------------------------------------
  /** 「차단할까요?」의 원. */
  stop: 52,
  /** 차단한 사람의 큰 얼굴: 흐림 · 금지 표시의 원 · 얼굴 밖으로 나온 만큼 · 바탕 색의 테. */
  barredInk: 0.55,
  barredMark: 32,
  barredOut: 2,
  barredRim: 3,
  /** 「보내지 못한 글」은 여기까지만 보인다. 복사는 늘 전부다. */
  keptLines: 6,
  // ---- 처리함 (`.sf-card2`) -------------------------------------------------------------------
  face: 36,
  /** 이름의 칸이 이보다 좁아지면 「하루 지남」과 단추가 아랫줄에 선다(큰 글자). */
  textMin: 140,
  /** 이모티콘의 그림. */
  picture: 72,
  /** 글에 붙은 그림은 이 높이에서 멈춘다. */
  imageMax: 320,
  /** 「이 글도 지우기」의 칸. */
  check: 22,
  /** 내가 막 끝낸 카드의 속. */
  overInk: 0.42,
  /** 아직 안 읽은 카드와 빈 처리함의 키. 안 읽은 카드가 읽은 카드만큼 서야 화면 밖의 것까지 열어 보지 않는다. */
  waiting: 236,
  emptyFace: 56,
  endedFace: 28,
} as const;

/** 가린 글이 걷히는 때와 무늬로 녹는 때(`sf-clear .32s` · `sf-melt .5s`). */
export const CLEAR_MS = 320;
export const MELT_MS = 500;
