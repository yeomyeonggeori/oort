// 비서들의 움직임 그림 (#8092). `scripts/assistant-motion/build.mjs` 가 떠내고, 칸의 수와 시간은 코어의 `features/agents/assistantMotion` 이다.
// 부르는 것은 늦게 받는 재생기뿐이고, 그림은 그 모습이 처음 설 때 한 장씩 받는다. 폰의 폴더에 같은 파일이 있다.

import type { AssistantBrand, AssistantMood } from "@momo/core/features/agents/assistantMotion";
import museCalling from "@/assets/brand/agents/motion/muse-calling.webp?no-inline";
import museWorking from "@/assets/brand/agents/motion/muse-working.webp?no-inline";
import museMaking from "@/assets/brand/agents/motion/muse-making.webp?no-inline";
import museDone from "@/assets/brand/agents/motion/muse-done.webp?no-inline";

export const ASSISTANT_ART: Readonly<Record<AssistantBrand, Readonly<Record<AssistantMood, string>>>> = {
  muse: { calling: museCalling, working: museWorking, making: museMaking, done: museDone },
};
