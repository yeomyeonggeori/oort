// 비서들의 움직임 그림 (#8092). `scripts/assistant-motion/build.mjs` 가 떠내고, 칸의 수와 시간은 코어의 `features/agents/assistantMotion` 이다.
// 부르는 것은 늦게 받는 재생기뿐이고, 그림은 그 모습이 처음 설 때 한 장씩 받는다. 폰의 폴더에 같은 파일이 있다.

import type { AssistantBrand, AssistantMood } from "@momo/core/features/agents/assistantMotion";
import museCalling from "@/assets/brand/agents/motion/muse-calling.webp?no-inline";
import museWorking from "@/assets/brand/agents/motion/muse-working.webp?no-inline";
import museMaking from "@/assets/brand/agents/motion/muse-making.webp?no-inline";
import museDone from "@/assets/brand/agents/motion/muse-done.webp?no-inline";
import dotsCalling from "@/assets/brand/agents/motion/dots-calling.webp?no-inline";
import dotsWorking from "@/assets/brand/agents/motion/dots-working.webp?no-inline";
import dotsMaking from "@/assets/brand/agents/motion/dots-making.webp?no-inline";
import dotsDone from "@/assets/brand/agents/motion/dots-done.webp?no-inline";
import grokbotCalling from "@/assets/brand/agents/motion/grokbot-calling.webp?no-inline";
import grokbotWorking from "@/assets/brand/agents/motion/grokbot-working.webp?no-inline";
import grokbotMaking from "@/assets/brand/agents/motion/grokbot-making.webp?no-inline";
import grokbotDone from "@/assets/brand/agents/motion/grokbot-done.webp?no-inline";
import pickleCalling from "@/assets/brand/agents/motion/pickle-calling.webp?no-inline";
import pickleWorking from "@/assets/brand/agents/motion/pickle-working.webp?no-inline";
import pickleMaking from "@/assets/brand/agents/motion/pickle-making.webp?no-inline";
import pickleDone from "@/assets/brand/agents/motion/pickle-done.webp?no-inline";
import hermesCalling from "@/assets/brand/agents/motion/hermes-calling.webp?no-inline";
import hermesWorking from "@/assets/brand/agents/motion/hermes-working.webp?no-inline";
import hermesMaking from "@/assets/brand/agents/motion/hermes-making.webp?no-inline";
import hermesDone from "@/assets/brand/agents/motion/hermes-done.webp?no-inline";

export const ASSISTANT_ART: Readonly<Record<AssistantBrand, Readonly<Record<AssistantMood, string>>>> = {
  muse: { calling: museCalling, working: museWorking, making: museMaking, done: museDone },
  dots: { calling: dotsCalling, working: dotsWorking, making: dotsMaking, done: dotsDone },
  grokbot: { calling: grokbotCalling, working: grokbotWorking, making: grokbotMaking, done: grokbotDone },
  pickle: { calling: pickleCalling, working: pickleWorking, making: pickleMaking, done: pickleDone },
  hermes: { calling: hermesCalling, working: hermesWorking, making: hermesMaking, done: hermesDone },
};
