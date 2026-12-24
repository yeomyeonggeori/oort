/**
 * 보조 단추의 모양 (ADR-0189 증보 9, owner 2026-12-24, #8126). 웹과 폰이 같은 비율을 읽는다.
 *
 * 밝게는 제 면이 `surface` 그대로이고, 어둡게는 잉크를 조금 섞어 카드보다 한 단 밝다. 테두리는 제 면에 잉크를 섞은 1px이다. 비율로 두면
 * 어느 테마에서도 세기가 같다. 웹은 `tokens.css`의 `--control-*`가 같은 수를 적고 `buttonRules.test.ts`가 이 값과 맞춰 본다.
 */
export const CONTROL_LOOK = {
  light: { fill: 0, line: 0.32 },
  dark: { fill: 0.09, line: 0.2 },
} as const;
