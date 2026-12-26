import { lazyScreen } from "@/features/common/lazyScreen";
import { cn } from "@/design/lib/cn";
import { ROW_GROUP_START_PAD_CLASS } from "@/features/timeline/spacing";

// 가린 글의 부품은 가린 글이 있을 때만 받는다(첫 묶음 밖). 받는 동안에도, 끝내 못 받아도 글은 비치지 않는다: 같은 자리에 빈 말풍선이 선다.

const load = () => import("./HiddenRow");

export const HiddenRow = lazyScreen(() => load().then((m) => m.HiddenRow), {
  frame: (_waiting, { message, bubble }) => (
    <article
      data-testid="timeline-message"
      data-hidden-mark="unknown"
      data-seq={message.seq}
      data-message-id={message.id.toLowerCase()}
      className={cn("flex", bubble ? "bubble-row" : cn("mx-1 px-3", ROW_GROUP_START_PAD_CLASS))}
    >
      <span className="hidden-bubble text-body">
        <span className="hidden-plate" />
        {"\u00a0"}
      </span>
    </article>
  ),
});
/** 가린 글을 가리키는 인용. 이름 없이 「답장」과 무늬만 선다. */
export const HiddenQuote = lazyScreen(() => load().then((m) => m.HiddenQuote), { frame: () => <span className="block h-control-lg" /> });
export const HideQuote = lazyScreen(() => load().then((m) => m.HideQuote), { frame: () => null });
export const HiddenNameMark = lazyScreen(() => load().then((m) => m.HiddenNameMark), { frame: () => null });
export const HideAgain = lazyScreen(() => load().then((m) => m.HideAgain), { frame: () => null });

export const preloadHiddenParts = () => {
  for (const part of [HiddenRow, HiddenQuote, HideQuote, HiddenNameMark, HideAgain]) void part.preload();
};
