import { forwardRef, Fragment, type ComponentPropsWithoutRef, useLayoutEffect, useRef } from "react";
import { wordRanges } from "@momo/core/features/moderation/wordFilter";
import { cn } from "@/design/lib/cn";

/**
 * 글 칸. `mark` 는 물들일 글자의 자리다(#8110, 이모티콘 추천이 읽은 낱말).
 *
 * textarea 안의 글자 일부만 칠하는 길은 없다. 그래서 물들일 것이 있는 동안만 같은 옷을 입은 글을 그 위에 겹치고, textarea 의 글자는 칠만 비운다(`composer-marked`). 캐럿·선택·
 * 조합·높이·접근성은 모두 textarea 의 것 그대로다: 겹친 글은 누를 수도 읽을 수도 없고, 물들일 것이 없으면 DOM 에도 없다.
 */
export const ComposerTextArea = forwardRef<HTMLTextAreaElement, ComponentPropsWithoutRef<"textarea"> & { words?: readonly string[]; mark?: readonly [number, number] | null }>(
  function ComposerTextArea({ words, mark = null, className, onScroll, ...props }, ref) {
    const field = useRef<HTMLDivElement>(null);
    const tinted = useRef<HTMLDivElement>(null);
    const text = String(props.value ?? "");
    const [markStart, markEnd] = mark ?? [0, 0];
    const ranges = words ? wordRanges(text, words) : [];
    const marked = mark !== null || ranges.length > 0;
    const follow = () => {
      const input = field.current?.querySelector("textarea");
      if (input && tinted.current) tinted.current.scrollTop = input.scrollTop;
    };
    // 글이 상한을 넘어 안에서 스크롤되는 동안에도 겹친 글이 같은 줄에 선다.
    useLayoutEffect(follow);
    return (
      <div ref={field} className="relative min-w-0 w-full">
        <textarea
          ref={ref}
          {...props}
          className={cn(className, marked && "composer-marked")}
          onScroll={(event) => {
            follow();
            onScroll?.(event);
          }}
        />
        {marked && (
          // 입력 칸 글자의 바닥(폰 폭 16px)까지 같이 받아야 글자와 줄바꿈이 어긋나지 않는다.
          <div ref={tinted} aria-hidden="true" data-composer-mark="" data-field-adornment="" className={cn(className, "composer-mark bg-transparent text-ink")}>
            {ranges.length > 0 ? ranges.map(([start, end], index) => (
              <Fragment key={start}>
                {text.slice(index === 0 ? 0 : ranges[index - 1][1], start)}
                <span className="underline decoration-danger decoration-2 underline-offset-2">{text.slice(start, end)}</span>
                {index === ranges.length - 1 && text.slice(end)}
              </Fragment>
            )) : <>
              {text.slice(0, markStart)}
              <span className="text-signal-text">{text.slice(markStart, markEnd)}</span>
              {text.slice(markEnd)}
            </>}
            {/* 줄바꿈으로 끝난 글의 빈 마지막 줄도 키를 갖는다. */}
            {"\u200b"}
          </div>
        )}
      </div>
    );
  }
);
