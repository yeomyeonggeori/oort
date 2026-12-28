import { lazyScreen } from "@/features/common/lazyScreen";
import { MENTION_ROUTING_ROW_CLASS } from "@/features/chat/composerRoutingSlot";

/**
 * 「이번만 바꾸기」 줄은 글이 에이전트를 부를 때 받는다(#8029). 받는 동안은 같은 높이의 빈 줄이 자리를 지켜 글 칸이 움직이지 않는다. 못
 * 받아도 글은 그대로 나가고(이 줄의 기본값은 상속이다), 다음에 부를 때 다시 받는다.
 */
export const MentionRoutingBar = lazyScreen(() => import("./MentionRoutingBar").then((m) => m.MentionRoutingBar), {
  frame: () => <div className={MENTION_ROUTING_ROW_CLASS} aria-hidden="true" data-testid="composer-routing-reserved" />,
});
