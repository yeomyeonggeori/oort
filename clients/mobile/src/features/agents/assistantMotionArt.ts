import type {AssistantBrand, AssistantMood} from '@momo/core/features/agents/assistantMotion';
import type {ImageSourcePropType} from 'react-native';

// 비서들의 움직임 그림 (#8092). 웹과 같은 파일이다(`clients/web/scripts/assistant-motion/build.mjs` 가 두 폴더에 쓴다). 앱에 담겨 있고, 풀리는 것은
// 그 모습이 설 때 한 장씩이다.

const picture = (source: unknown) => source as ImageSourcePropType;

export const ASSISTANT_ART: Readonly<Record<AssistantBrand, Readonly<Record<AssistantMood, ImageSourcePropType>>>> = {
  muse: {
    calling: picture(require('../../design/brand/agents/motion/muse-calling.webp')),
    working: picture(require('../../design/brand/agents/motion/muse-working.webp')),
    making: picture(require('../../design/brand/agents/motion/muse-making.webp')),
    done: picture(require('../../design/brand/agents/motion/muse-done.webp')),
  },
  dots: {
    calling: picture(require('../../design/brand/agents/motion/dots-calling.webp')),
    working: picture(require('../../design/brand/agents/motion/dots-working.webp')),
    making: picture(require('../../design/brand/agents/motion/dots-making.webp')),
    done: picture(require('../../design/brand/agents/motion/dots-done.webp')),
  },
  grokbot: {
    calling: picture(require('../../design/brand/agents/motion/grokbot-calling.webp')),
    working: picture(require('../../design/brand/agents/motion/grokbot-working.webp')),
    making: picture(require('../../design/brand/agents/motion/grokbot-making.webp')),
    done: picture(require('../../design/brand/agents/motion/grokbot-done.webp')),
  },
  pickle: {
    calling: picture(require('../../design/brand/agents/motion/pickle-calling.webp')),
    working: picture(require('../../design/brand/agents/motion/pickle-working.webp')),
    making: picture(require('../../design/brand/agents/motion/pickle-making.webp')),
    done: picture(require('../../design/brand/agents/motion/pickle-done.webp')),
  },
  hermes: {
    calling: picture(require('../../design/brand/agents/motion/hermes-calling.webp')),
    working: picture(require('../../design/brand/agents/motion/hermes-working.webp')),
    making: picture(require('../../design/brand/agents/motion/hermes-making.webp')),
    done: picture(require('../../design/brand/agents/motion/hermes-done.webp')),
  },
};
