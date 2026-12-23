import { lazyScreen } from "@/features/common/lazyScreen";

/** 답을 그리는 칸은 처음 시킬 때 받는다(#8029 예산). 받는 동안에는 방금 시킨 말이 같은 자리에 먼저 선다. */
export const QuickAskConversation = lazyScreen(
  () => import("./QuickAskConversation").then((m) => m.QuickAskConversation),
  {
    waiting: null,
    frame: (content, { ask }) => (
      <div className="quick-ask-scroll overflow-y-auto pb-3" data-testid="quick-ask-loading">
        {ask.asks.map((text, index) => (
          <p key={index} className="whitespace-pre-wrap break-words px-4 pb-1 pt-3 text-body text-ink-muted">
            {text}
          </p>
        ))}
        {content}
      </div>
    ),
  }
);
