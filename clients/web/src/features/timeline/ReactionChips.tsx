import { ExpressionText } from "@/features/expressions/ExpressionText";
import { useLayoutEffect, useMemo, useRef, useState, type AnimationEvent } from "react";
import { Smile } from "lucide-react";
import { cn } from "@/design/lib/cn";
import type { Directory } from "@momo/core/features/workspace/directory";
import type { ReactionChip } from "@momo/core/features/timeline/reactions";
import {
  formatReactionNames,
  reactionChipAccessibleName,
} from "@momo/core/features/timeline/reactionNames";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { reactionPillMetrics } from "@momo/core/features/timeline/reactionLayout";
import { bubbleReactionPlan } from "./bubbleReactionPlan";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useRowTipSide } from "./rowTipSide";
import { useExpressions } from "@/features/expressions/context";
import { tokenizeExpressionReaction } from "@momo/core/features/expressions/message";
import { REACTION_MOTION } from "@/design/motion";
import {
  animationsSettled,
  useReactionChipsMotion,
  type ReactionChipGhost,
  type ReactionChipPlay,
} from "./reactionChipMotion";

// =============================================================================
// Reaction chips (B11) — the row of 👍 3 under a message.
//
// A chip is a **toggle**, not a counter: clicking one adds or removes *my*
// reaction depending on whether I am already in it, which is why `mine` drives
// both the emphasis and the direction. The count is everyone's, the emphasis is
// mine, and the two are read at a glance because they are the same control.
//
// Renders nothing at all when there are no reactions. An empty row would take
// vertical rhythm from every message in the channel to say "no one reacted",
// which is what the absence already says.
//
// 모양 (#4879, owner 2026-10-31, Buzz 기준): 알약, 보이는 높이 26(`reaction-chip`, 2판 R-4 · #6986), 이모지 16,
// 숫자 13 굵게. 내가 단 칩은 `signal-soft` 바탕 + 강조 글자, 안 단 칩은 흐린 바탕(`surface-muted`) +
// `ink-muted` 글자다. 테두리는 두 상태 모두 없고(2판 R-4) 상태는 바탕색과 `aria-pressed`가 말한다. 두 상태의 상자가
// 같다 — 눌러서 바뀌어도 이웃 칩이 밀리지 않는다. 색은 전부 토큰이라 워크스페이스 강조색(테마)이
// 그대로 따라온다. 600px 아래의 누르는 영역은 `tap-target`(44)이 지고, 이 유틸은 줄이지 않는다.
//
// 움직임 (#6847, R-1 ~ R-4): 「언제 · 무엇이」는 `reactionChipMotion.ts` 가 정하고 이 파일은 받은 이름을 붙이기만 한다. 모양 · 여백 ·
// 자리는 움직임과 무관하다: 움직임은 칩 상자(`chipFaceClass`)의 변형 · 불투명도, 이모지 칸과 숫자 칸의 변형 · 불투명도뿐이다.
//
// 2판 (ADR-0189 증보 8, #6974): 테두리는 없고 수는 2부터 보인다(줄 꼴 R-4도 같다). 말풍선 꼴(`bubble`)이면 칩은 말풍선 닻의 아래
// 모서리에 걸리는 알약(면 25 × 20, R-1)이고 자리는 `bubbleReactionPlan`(코어 `reactionLayout`)이 정한다. 그림자도 같은 면과 같은 칸에 선다.
// =============================================================================

/** 칩 상자의 얼굴(모양 · 크기 · 색). 칩과 사라지는 칩의 그림자가 같은 상자를 쓴다 — 그림자가 칩과 다른 크기면 사라지는 동안 이웃이 밀린다.
 *  알약(`pill`)은 받은 말풍선보다 한 단 짙은 면 · 내 것은 옅은 강조 면이고 크기 · 틈은 tokens.css `.reaction-pill`이 진다. */
function chipFaceClass(mine: boolean, pill = false): string {
  return cn(
    pill ? "reaction-pill" : "reaction-chip tap-target flex items-center gap-1 rounded-full px-2",
    mine ? "bg-signal-soft text-signal-text" : pill ? "bg-surface-pressed text-ink-muted" : "bg-surface-muted text-ink-muted"
  );
}

/** 말풍선 꼴의 자리(#6974): 보낸 쪽과 이모지만 있는 글인지. */
export interface ReactionBubble {
  side: "mine" | "other";
  emojiOnly: boolean;
}

/** 말풍선 폭을 아직 재지 못했을 때(첫 그리기 · jsdom)는 말풍선 최대 폭으로 둔다. */
const UNMEASURED_BUBBLE = 420;

export function ReactionChips({
  chips,
  directory,
  myMemberId,
  onToggle,
  onOpenPicker,
  disabled,
  messageId,
  bubble,
}: {
  chips: ReactionChip[];
  directory: Directory;
  myMemberId: string | undefined;
  onToggle: (emoji: string) => void;
  /** Absent on a row that may not be reacted to (a tombstone). */
  onOpenPicker?: (opener: HTMLButtonElement) => void;
  disabled?: boolean;
  /** 이 칩 줄의 글. 있으면 방금 일어난 변화를 움직임으로 그린다(#6847). 없으면(갤러리 · 미리 보기) 움직이지 않는다. */
  messageId?: string;
  /** 말풍선 꼴이면 알약(R-1 · R-5 ~ R-7). 말풍선 닻(`.bubble-anchor`) 안에 놓여야 한다. 없으면 줄 꼴 칩(R-4). */
  bubble?: ReactionBubble;
}) {
  const formatMessage = useFormatMessage();
  const motion = useReactionChipsMotion(messageId, chips);
  // 툴팁 방향은 단추 자리로 가른다: 스크롤 칸 맨 위 띠에 걸리면 아래, 그 밖(맨 아래 글 포함)은 위(#5980, `rowTipSide.ts`).
  const tip = useRowTipSide();
  const [expanded, setExpanded] = useState(false);
  const [bubbleWidth, setBubbleWidth] = useState(0);
  // 「+N」 · 「접기」 면 폭(#6974 검수 L-3): 그려진 단추를 잰 값 중 가장 넓은 것(언어마다 글 폭이 다르다). 늘기만 해서 N ↔ 폭이 맞물려 돌지 않는다.
  const [foldWidth, setFoldWidth] = useState(0);
  // 「+N」 · 「접기」를 누르면 단추가 다른 줄로 옮겨 새로 그려진다(#6974 검수 M-3): 누른 단추가 들고 있던 초점을 새 단추로 돌려준다.
  const refocusFold = useRef(false);
  const drawn = motion.entries.length > 0;
  const pill = bubble !== undefined;
  // 말풍선 폭을 잰다: 알약 줄은 말풍선 닻 안에 서고, 닻의 말풍선이 폭을 정한다. 변형(움직임의 scale)에 흔들리지 않는 레이아웃 폭으로 잰다(#6974 검수 L-1).
  useLayoutEffect(() => {
    const shape = pill && drawn ? motion.rowRef.current?.parentElement?.querySelector<HTMLElement>(".bubble-shape") : null;
    if (!shape) return;
    const read = () => setBubbleWidth(shape.offsetWidth);
    read();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(read);
    observer.observe(shape);
    return () => observer.disconnect();
  }, [pill, drawn, motion.rowRef]);
  const plan = bubble && drawn
    ? bubbleReactionPlan({
        bubbleWidth: bubbleWidth > 0 ? bubbleWidth : UNMEASURED_BUBBLE,
        faceWidths: motion.entries.map((entry) => reactionPillMetrics(entry.type === "chip" ? entry.chip.count : entry.ghost.chip.count).faceWidth),
        mine: bubble.side === "mine",
        emojiOnly: bubble.emojiOnly,
        expanded,
        controlFaceWidth: foldWidth > 0 ? foldWidth : undefined,
      })
    : null;
  const edge = plan?.edge;
  const hang = plan?.hang;
  const lift = plan?.lift;
  // 스크립트가 px을 건네고 놓는 규칙은 tokens.css `.bubble-rx` 하나다(JSX `style` 없음). 줄(`.bubble-line`)이 알약 아래 끝까지 자리를 잡아
  // 가상 목록이 그 높이를 잰다. 알약이 넘치면(R-6 ③) 시각 · 보내기 표시가 10 올라간다.
  useLayoutEffect(() => {
    const row = motion.rowRef.current;
    const line = row?.closest<HTMLElement>(".bubble-line");
    if (!row || edge === undefined || hang === undefined) return;
    row.style.setProperty("--rx-edge", `${edge}px`);
    line?.style.setProperty("--rx-hang", `${hang}px`);
    line?.style.setProperty("--rx-lift", lift ? "10px" : "0px");
    return () => {
      line?.style.removeProperty("--rx-hang");
      line?.style.removeProperty("--rx-lift");
    };
  }, [motion.rowRef, edge, hang, lift]);
  useLayoutEffect(() => {
    const fold = motion.rowRef.current?.querySelector<HTMLButtonElement>("[data-testid='reaction-fold']");
    const width = fold?.offsetWidth ?? 0;
    // 넓어진 폭으로 다시 자리를 잡으면 단추가 또 옮겨 갈 수 있다: 초점은 그 자리가 선 뒤(폭이 더 늘지 않을 때) 돌려준다.
    if (width > foldWidth) {
      setFoldWidth(width);
      return;
    }
    if (!refocusFold.current) return;
    refocusFold.current = false;
    fold?.focus();
  }, [expanded, plan?.hidden, foldWidth, motion.rowRef]);
  // 사라지는 마지막 칩의 그림자가 서 있는 동안은 줄이 남는다(R-3: 120ms 뒤 자리가 닫힌다 — 「+」 단추도 그때 같이 빠진다).
  if (!drawn) return null;
  const entryNode = (entry: (typeof motion.entries)[number]) =>
    entry.type === "chip" ? (
      <ReactionChipButton
        key={entry.chip.emoji}
        chip={entry.chip}
        directory={directory}
        myMemberId={myMemberId}
        disabled={disabled}
        onToggle={onToggle}
        play={motion.playOf(entry.chip.emoji)}
        onPlayEnd={motion.endPlay}
        pill={pill}
      />
    ) : (
      <ReactionChipShadow
        key={`leaving:${entry.ghost.chip.emoji}:${entry.ghost.token}`}
        ghost={entry.ghost}
        onEnd={motion.endGhost}
        pill={pill}
      />
    );
  const addButton = onOpenPicker && (
    // The add button lives at the end of an existing row only. On a message
    // with no reactions the entry point is the action bar (or the long-press
    // sheet); putting a permanent 「+」 under every message would draw a
    // control on every row of the channel to serve the rare one.
    <IconButton
      size="sm"
      variant="ghost"
      disabled={disabled}
      data-testid="reaction-add"
      data-row-action=""
      label={formatMessage("timeline.actions.moreReactions")}
      tooltipSide={tip.side}
      onPointerEnter={tip.probe}
      onFocus={tip.probe}
      onClick={(event) => onOpenPicker(event.currentTarget)}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) motion.endPlus();
      }}
      // `control-sm` 28의 원(공용 단추 모서리 — 단추 모양을 고르면 따라간다), 흐린 바탕, 테두리 없음 (#4879). 말풍선 꼴의 알약 줄에는 서지 않는다(시안 R-1).
      // 줄 보기에서는 행을 올리거나 행 안에 초점이 있을 때만 보이고 눌린다(시안 R-4 메모, #6986). 숨김은 불투명도라 자리 · 로빙 차례는 그대로다.
      // 첫 칩이 생길 때 옅게 따라 뜬다(R-1, 사다리 fast 의 불투명도뿐). 등장 움직임도 보일 때(행을 올림 · 행 안 초점)만 건다:
      // 숨은 채 첫 반응이 실시간으로 들어오면 움직임이 `opacity-0`을 이겨 180ms 떠올랐다 사라진다(#6986 검수 M-3).
      className={cn(
        "tap-target bg-surface-muted text-ink-muted pointer-events-none opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 motion-reduce:transition-none",
        motion.plusEnter && "group-hover:motion-fast-enter group-focus-within:motion-fast-enter motion-reduce:animate-none"
      )}
    >
      <Smile className="size-4" aria-hidden="true" />
    </IconButton>
  );
  if (plan) {
    return (
      <div
        ref={motion.rowRef}
        className="bubble-rx"
        data-testid="reaction-chips"
        data-rx-side={bubble?.side}
        data-rx-emoji={bubble?.emojiOnly ? "" : undefined}
        data-rx-center={plan.center ? "" : undefined}
      >
        {plan.rows.map((row, index) => (
          <div key={index} className="bubble-rx-row">
            {row.map((slot) =>
              slot.kind === "reaction" ? entryNode(motion.entries[slot.index]) : (
                // R-7: 세 줄을 넘으면 「+N」, 누르면 그 자리에서 펼쳐지고 「접기」가 선다.
                <Button
                  key="fold"
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="reaction-fold"
                  data-row-action=""
                  data-pill-w={31}
                  aria-expanded={expanded}
                  aria-label={expanded ? formatMessage("chat.row.reactionCollapseLabel") : formatMessage("chat.row.reactionMoreLabel", { count: plan.hidden })}
                  onClick={(event) => {
                    refocusFold.current = event.currentTarget === document.activeElement;
                    setExpanded((open) => !open);
                  }}
                  className="reaction-pill bg-surface-pressed text-ink-muted"
                >
                  {expanded ? formatMessage("chat.row.reactionCollapse") : formatMessage("chat.row.reactionMore", { count: plan.hidden })}
                </Button>
              )
            )}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div
      ref={motion.rowRef}
      className="mt-1 flex flex-wrap items-center gap-1"
      data-testid="reaction-chips"
    >
      {motion.entries.map(entryNode)}
      {addButton}
    </div>
  );
}

function ReactionChipButton({
  chip,
  directory,
  myMemberId,
  disabled,
  onToggle,
  play,
  onPlayEnd,
  pill = false,
}: {
  chip: ReactionChip;
  directory: Directory;
  myMemberId: string | undefined;
  disabled?: boolean;
  onToggle: (emoji: string) => void;
  play?: ReactionChipPlay;
  onPlayEnd?: (emoji: string, token: number) => void;
  pill?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const { cache } = useExpressions();
  // 움직이는 그림 반응(팀 표현)은 생길 때의 움직임만 받는다: 이모지 튐을 그림에 걸지 않는다(계속 도는 규칙은 그림 부품이 그대로 진다).
  const picture = useMemo(() => tokenizeExpressionReaction(chip.emoji, cache.items).type === "expression", [chip.emoji, cache.items]);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const glyphRef = useRef<HTMLSpanElement>(null);
  const enter = play?.enter;
  // 수는 2부터 보인다(증보 8 R-1 · R-4). 숫자 칸이 서거나 빠지는 1 ↔ 2는 한 칸 넘김 없이 바로 바뀐다(보이지 않던 1이 굴러 나가지 않게).
  const showCount = chip.count >= 2;
  const roll = play?.roll !== undefined && play.roll.from >= 2 && showCount ? play.roll : undefined;
  const token = play?.token;
  // 늦춤(동시 상한의 차례)은 CSSOM 으로 내려 쓴다. 이모지 튐은 이모지 칸의 클래스를 떼었다 다시 붙여 처음부터 튼다 — 새 움직임이 오면
  // (달았다 바로 뗌) 앞의 튐은 그 자리에서 끊긴다.
  useLayoutEffect(() => {
    const button = buttonRef.current;
    if (button !== null) {
      if (enter !== undefined && enter.delayMs > 0) button.style.setProperty("--motion-delay", `${enter.delayMs}ms`);
      else button.style.removeProperty("--motion-delay");
    }
    // 튐은 새 움직임이 올 때만 손댄다: 숫자 한 칸(180ms)이 먼저 끝나 이 칩의 움직임이 걷혀도 튐(240ms)은 끝까지 돈다.
    const glyph = glyphRef.current;
    if (glyph === null || token === undefined) return;
    glyph.classList.remove(REACTION_MOTION.emojiBump);
    if (play?.bump === true && !picture) {
      void glyph.offsetWidth;
      glyph.classList.add(REACTION_MOTION.emojiBump);
    }
  }, [token, enter, play?.bump, picture]);
  const settle = (event: AnimationEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || token === undefined) return;
    if (animationsSettled(event.currentTarget)) onPlayEnd?.(chip.emoji, token);
  };
  // chipsFor reuses the map's memberIds array, so this identity is stable
  // across parent renders that did not change who reacted.
  const names = useMemo(
    () => formatReactionNames(formatMessage, chip.memberIds ?? [], directory, myMemberId),
    [formatMessage, chip.memberIds, directory, myMemberId]
  );
  const accessibleName = useMemo(
    () =>
      reactionChipAccessibleName(formatMessage, chip.emoji, chip.count, names, chip.mine),
    [formatMessage, chip.emoji, chip.count, names, chip.mine]
  );

  return (
    <button
      type="button"
      disabled={disabled}
      data-testid="reaction-chip"
      // 이 행의 로빙 그룹 구성원 (rowFocus.ts). 반응이 다섯 개 달린 메시지가
      // 키보드로 지나가는 데 다섯 번의 Tab을 요구하지 않게 하는 표시다.
      data-row-action=""
      data-emoji={chip.emoji}
      data-mine={chip.mine ? "true" : "false"}
      data-pill-w={pill ? reactionPillMetrics(chip.count).faceWidth : undefined}
      aria-pressed={chip.mine}
      // Native `title` is the house tooltip (FeedRow, huddle Live chip,
      // toolbar react). @radix-ui/react-tooltip is not a dependency; a
      // chip-only primitive would be the first. The attribute is present on
      // hover and keyboard focus; the screen reader reads aria-label.
      title={names || undefined}
      aria-label={accessibleName}
      onClick={() => onToggle(chip.emoji)}
      ref={buttonRef}
      onAnimationEnd={settle}
      className={cn(
        chipFaceClass(chip.mine, pill),
        "press focus-visible:focus-ring disabled:opacity-50",
        chip.mine ? "active:bg-surface-pressed" : "hover:bg-surface-hover",
        enter !== undefined && `${enter.className} motion-reduce:animate-none`
      )}
    >
      {/* 이모지 16: `text-heading`이 16 역할이다(툴바의 20은 `reaction-glyph`, 이 줄의 것이 아니다). */}
      <span
        ref={glyphRef}
        aria-hidden="true"
        className={cn(pill ? "text-code" : "text-heading", "leading-none")}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.classList.remove(REACTION_MOTION.emojiBump);
        }}
      >
        <ExpressionText text={chip.emoji} reaction />
      </span>
      {/* 숫자 13 굵게: 13은 `text-code`뿐이라 크기만 빌린다(글꼴은 그대로 본문 글꼴, 코드 서체가 아니다).
          색은 칩(버튼)이 정하고 숫자는 물려받는다: 내 칩은 강조 글자, 안 단 칩은 ink-muted.
          숫자 한 칸(R-2 · R-3 · R-4): 도는 동안만 새 숫자와 앞 숫자를 겹쳐 둔다. 앞 숫자는 자리를 차지하지 않아(absolute) 칸의 폭은
          처음부터 새 숫자의 폭이다 — 자릿수가 같으면 폭 변화 0, 자릿수가 바뀌면 한 번에 바뀐다. 칸 밖으로 나간 숫자는 잘린다. */}
      {showCount && (
      <span
        aria-hidden="true"
        data-numeric
        className={cn(pill ? "text-timestamp" : "text-code", "font-semibold", roll !== undefined && "relative shrink-0 overflow-hidden")}
      >
        {roll === undefined ? (
          chip.count
        ) : (
          <>
            <span
              key={`in:${token}`}
              data-count-roll="in"
              className={cn("block motion-reduce:animate-none", roll.dir === "up" ? REACTION_MOTION.countUpIn : REACTION_MOTION.countDownIn)}
            >
              {chip.count}
            </span>
            <span
              key={`out:${token}`}
              data-count-roll="out"
              className={cn(
                "absolute left-0 top-0 block motion-reduce:animate-none",
                roll.dir === "up" ? REACTION_MOTION.countUpOut : REACTION_MOTION.countDownOut
              )}
              onAnimationEnd={(event) => {
                if (event.target === event.currentTarget && token !== undefined) onPlayEnd?.(chip.emoji, token);
              }}
            >
              {roll.from}
            </span>
          </>
        )}
      </span>
      )}
    </button>
  );
}

/**
 * 사라지는 칩의 그림자(R-3): 같은 상자로 120ms 동안 90%로 줄며 옅어진 뒤 걷힌다. 화면 낭독 · 초점 · 누름에는 없다 — 칩은 이미
 * 사라졌고, 움직임 때문에 더 읽히는 것은 없어야 한다. 그림자는 `token` 이 0 인 동안(허락을 묻는 한 번의 그리기)은 움직이지 않는다.
 */
function ReactionChipShadow({ ghost, onEnd, pill = false }: { ghost: ReactionChipGhost; onEnd: (token: number) => void; pill?: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-testid="reaction-chip-leaving"
      data-emoji={ghost.chip.emoji}
      data-pill-w={pill ? reactionPillMetrics(ghost.chip.count).faceWidth : undefined}
      className={cn(
        chipFaceClass(ghost.chip.mine, pill),
        "pointer-events-none select-none",
        ghost.token !== 0 && `${REACTION_MOTION.leave} motion-reduce:animate-none`
      )}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget && ghost.token !== 0) onEnd(ghost.token);
      }}
    >
      <span className={cn(pill ? "text-code" : "text-heading", "leading-none")}>
        <ExpressionText text={ghost.chip.emoji} reaction />
      </span>
      {ghost.chip.count >= 2 && (
        <span data-numeric className={cn(pill ? "text-timestamp" : "text-code", "font-semibold")}>
          {ghost.chip.count}
        </span>
      )}
    </span>
  );
}
