import type { MouseEvent, ReactNode } from "react";
import { Ban, CornerUpLeft, EyeOff, Flag } from "lucide-react";
import type { HiddenMark } from "@momo/core/features/moderation/hidden";
import type { HiddenRun } from "@momo/core/features/moderation/hiddenRuns";
import { hiddenOpenLabel, mistGlyphs } from "@momo/core/features/moderation/hiddenLook";
import type { Message } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { IconButton } from "@/design/ui/icon-button";
import { messageIdSelector } from "@/features/inbox/anchor";
import type { BubbleView } from "@/features/timeline/bubbleRows";
import { focusRowStation } from "@/features/timeline/rowFocus";
import { MESSAGE_AVATAR_GUTTER_CLASS, ROW_GROUP_START_PAD_CLASS } from "@/features/timeline/spacing";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { Reveal } from "./hiddenContext";

// =============================================================================
// 가린 글 한 줄 (ADR-0241 D5, 시안 「신고와 차단」 물음 2의 A). 말풍선은 제자리에 있고 글만 흐리다.
//
// 이 부품은 글의 본문 · 쓴 사람 · 첨부 · 링크를 **받지 않는다**(`message`에서 읽는 것은 번호와 순번뿐이다). 펼치기 전에 화면 나무나 화면
// 읽기로 새는 길이 여기에는 없다. 자리의 신원(`data-message-id` · `data-seq`)은 그대로 달아서 인용이나 검색에서 온 사람이 이 줄에 선다.
// =============================================================================

/** 뜻 없는 글자의 무늬. 화면 읽기에는 없다. */
export function Mist({ messageId }: { messageId: string }) {
  return (
    <span aria-hidden="true" className="hidden-mist" data-testid="hidden-mist">
      {mistGlyphs(messageId)}
    </span>
  );
}

/** 누른 단추가 사라지면 초점이 갈 곳이 없다. 다음 그림에서 그 글의 줄에 세운다. */
function focusMessage(from: HTMLElement, messageId: string): void {
  const list = from.closest("[data-message-scroll-container]") ?? document;
  requestAnimationFrame(() => {
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const row = list.querySelector<HTMLElement>(messageIdSelector(messageId));
    if (row !== null) focusRowStation(row);
  });
}

export function HiddenRow({
  message,
  run,
  bubble,
  fresh = false,
  reveal,
}: {
  message: Pick<Message, "id" | "seq">;
  /** 없으면 아직 모르는 글이다(목록을 못 읽었다): 표시 없이 무늬만 서고 눌리지 않는다. */
  run?: HiddenRun;
  bubble?: BubbleView;
  /** 방금 신고해서 이 자리에서 가려졌다. */
  fresh?: boolean;
  reveal: Reveal;
}) {
  const formatMessage = useFormatMessage();
  const count = run?.ids.length ?? 1;
  const label = hiddenOpenLabel(count, run?.mark);
  const Icon = run?.mark === "blocked" ? Ban : Flag;
  const open = (event: MouseEvent<HTMLElement>) => {
    if (run === undefined) return;
    reveal.set(run.ids, true);
    focusMessage(event.currentTarget, run.ids[0]!);
  };
  const face = (
    <span aria-hidden="true" className="hidden-face" data-mark={run?.mark}>
      {run !== undefined && <Icon className="size-4" />}
    </span>
  );
  return (
    <article
      data-testid="timeline-message"
      data-hidden-mark={run?.mark ?? "unknown"}
      data-seq={message.seq}
      data-message-id={message.id.toLowerCase()}
      data-deleted-folded-ids={count > 1 ? run!.ids.slice(0, -1).map((id) => id.toLowerCase()).join(" ") : undefined}
      data-hidden-seqs={count > 1 ? run!.seqs.join(" ") : undefined}
      data-bubble-side={bubble && "other"}
      data-bubble-shape={bubble && "single"}
      data-bubble-flush={bubble?.flush ? "" : undefined}
      className={bubble ? "bubble-row" : cn("mx-1 flex gap-2 px-3", ROW_GROUP_START_PAD_CLASS)}
    >
      {!bubble && <div className={cn("flex shrink-0 justify-center", MESSAGE_AVATAR_GUTTER_CLASS)}>{face}</div>}
      <div data-row-body className="min-w-0 flex-1">
        <div data-stack={Math.min(count, 3)} className={cn("hidden-line", bubble ? "bubble-line" : "flex min-w-0 items-end gap-2")}>
          {bubble && <span className="bubble-avatar">{face}</span>}
          <button
            type="button"
            disabled={run === undefined}
            data-testid="hidden-message"
            data-row-action="primary"
            data-fresh={fresh ? "" : undefined}
            aria-label={run === undefined ? undefined : formatMessage(label.key, label.values)}
            onClick={open}
            className="hidden-bubble press text-body focus-visible:focus-ring"
          >
            {count > 2 && <span aria-hidden="true" className="hidden-sheet" data-far="" />}
            {count > 1 && <span aria-hidden="true" className="hidden-sheet" />}
            <span aria-hidden="true" className="hidden-plate" />
            <Mist messageId={message.id} />
          </button>
          {count > 1 && (
            <span aria-hidden="true" data-numeric data-testid="hidden-count" className="hidden-count self-center text-meta font-semibold">
              {count}
            </span>
          )}
        </div>
      </div>
    </article>
  );
}

/** 펼친 글의 이름 옆에 작게 남는 표시. */
export function HiddenNameMark({ mark = "reported" }: { mark?: HiddenMark }) {
  const t = useFormatMessage();
  return mark === "blocked" ? (
    <Ban role="img" aria-label={t("moderation.hidden.markBlocked")} data-testid="hidden-name-mark" className="size-3 shrink-0 text-danger" />
  ) : (
    <Flag role="img" aria-label={t("moderation.hidden.mark")} data-testid="hidden-name-mark" className="size-3 shrink-0 text-ink-muted" />
  );
}

/** 펼친 묶음의 끝에 서는 「다시 가리기」. */
export function HideAgain({ run, reveal }: { run: HiddenRun; reveal: Reveal }) {
  const label = useFormatMessage()("moderation.hidden.close");
  return (
    <IconButton
      size="sm"
      label={label}
      data-testid="hidden-close"
      data-row-action=""
      onClick={(event) => {
        reveal.set(run.ids, false);
        focusMessage(event.currentTarget, run.ids[run.ids.length - 1]!);
      }}
      className="hidden-close rounded-full text-ink-muted hover:text-ink"
    >
      <EyeOff className="size-4" aria-hidden="true" />
    </IconButton>
  );
}

/**
 * 가린 글을 가리키는 인용의 머리. 이름 없이 「답장」과 무늬만 있다. 누르면 원본으로 가지 않고 이 자리에서 펼친다: 누구의 무슨 말에 단
 * 답인지 모르는 채로 옮겨 가면 읽던 자리만 잃는다.
 */
export function HiddenQuote({ targetId, mark, onOpen }: {
  targetId: string;
  mark?: HiddenMark;
  /** 없으면 펼치지 못하는 자리다(쓰고 있는 답장의 인용). */
  onOpen?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const label = hiddenOpenLabel(1, mark);
  return (
    <button
      type="button"
      data-testid="quote-block"
      data-kind="hidden"
      data-target-id={targetId.toLowerCase()}
      data-row-action=""
      disabled={onOpen === undefined}
      aria-label={onOpen ? formatMessage(label.key, label.values) : formatMessage("moderation.hidden.text")}
      onClick={onOpen}
      className={cn(
        "hidden-quote flex w-full min-w-0 flex-col text-left text-meta text-ink-muted",
        onOpen && "px-3 py-2 hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring"
      )}
    >
      <span aria-hidden="true" className="flex min-w-0 items-center gap-1 font-semibold">
        <CornerUpLeft className="size-3 shrink-0" />
        {formatMessage("moderation.hidden.quote")}
      </span>
      <Mist messageId={targetId} />
    </button>
  );
}

/** 펼친 인용의 옆에 서는 「다시 가리기」. */
export function HideQuote({ onHide, children }: { onHide: () => void; children: ReactNode }) {
  return (
    // 인용의 머리와 옆의 단추가 한 띠로 밝아진다: 머리만 밝아지면 단추가 다른 칸처럼 갈려 보인다.
    <div className="flex min-w-0 items-center gap-1 pe-2 hover:bg-surface-hover">
      <div className="min-w-0 flex-1">{children}</div>
      <IconButton
        size="sm"
        label={useFormatMessage()("moderation.hidden.close")}
        data-testid="hidden-quote-close"
        data-row-action=""
        onClick={onHide}
        className="hidden-close rounded-full text-ink-muted hover:text-ink"
      >
        <EyeOff className="size-4" aria-hidden="true" />
      </IconButton>
    </div>
  );
}
