import type {HuddleCallRuntime} from './callRuntime';

/**
 * 이 앱 판이 실제로 쓰는 통화 런타임. **1단계는 `null`이다** — 폰의 통화 부품(@livekit/react-native)이 아직 앱에 없다(2단계가 설치하고
 * 이 자리에서 돌려준다). `null`이면 세션은 `available: false`라 허들 단추 · 띠 · 참가 단추가 하나도 그려지지 않는다(없는 기능은 말하지 않는다,
 * 시안 19 U8). 가짜 런타임은 이 파일을 거치지 않는다 — 시험과 측정 표면이 공급자에 직접 꽂는다.
 */
export function productionHuddleRuntime(): HuddleCallRuntime | null {
  return null;
}
