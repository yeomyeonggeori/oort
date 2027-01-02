import { WordNotice } from "@/features/moderation/WordNotice";
import { ComposerTextArea } from "@/features/chat/ComposerTextArea";
import { useEffect, useRef, useState } from "react";
import { MESSAGE_EDITOR_KEYS_HINT_KEY } from "@momo/core/features/chat/composerCopy";
import {
  isComposingEvent,
  isWithinJustComposedWindow,
  keyKeepsCompositionGuard,
  messageEditorKeyIntent,
} from "@momo/core/features/chat/composerKeys";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useAutoGrow } from "./useAutoGrow";

/** 칸이 자란 뒤 자리를 다시 보는 프레임 수. 목록의 보정은 다음 프레임에 온다(`scrollHold`의 `settleFrames`와 같다). */
const SETTLE_FRAMES = 3;

// =============================================================================
// Editing a sent message in place (B11).
//
// In place, not in a dialog: the thing being changed is a line of a conversation
// and it has to be read in the conversation it belongs to. A modal would hide
// the messages around it — which is exactly the context that tells you what to
// write.
//
// Two keyboard shortcuts, both the ones people already have in their fingers
// from the composer: Enter saves, Shift+Enter is a newline, Esc cancels.
//
// 「입력칸 규칙과 같게」(#5191): 한글을 쓰는 중에는 Enter·Esc 가 IME 의 것이다. 조합을 끝내는 Enter 는 저장이 아니고
// (Chromium 은 `isComposing`, WebKit 은 `compositionend` 가 keydown 보다 먼저라 그 한 번의 키를 `justComposed` 로 잡는다),
// 후보 창을 닫는 Esc 는 편집을 버리지 않는다. 판정은 코어(`messageEditorKeyIntent`)가 컴포저와 한 벌로 갖는다.
// =============================================================================

export function MessageEditor({
  words,
  restoredBody,
  onEditText,
  initialBody,
  pending,
  error,
  onSave,
  onCancel,
}: {
  words?: readonly string[];
  restoredBody?: string;
  onEditText?: (text: string) => void;
  initialBody: string;
  pending: boolean;
  /** A user-facing Korean sentence, never the wire message (B8). */
  error: string | null;
  onSave: (body: string) => void;
  onCancel: () => void;
}) {
  const formatMessage = useFormatMessage();
  const [draft, setDraft] = useState(restoredBody ?? initialBody);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  // 조합이 막 끝났고 짧은 창(`JUST_COMPOSED_WINDOW_MS`) 안이며 아직 키가 떼어지지 않았다 — 다음 keydown 이 그 조합을 끝낸 바로 그 키일 수 있다(WebKit 순서, #6474).
  const compositionEndedAtRef = useRef<number | null>(null);

  // 고치려는 글이 이미 세 줄이면 세 줄이 보여야 한다. R1은 `rows={2}` 고정이라
  // 수정이 두 줄짜리 창구를 스크롤하는 일이 됐다 (R2 M4). 여덟 줄에서 멈추는
  // 것은 편집기가 타임라인을 밀어내지 않게 하기 위해서다.
  useAutoGrow(ref, draft, { minRows: 2, maxRows: 8 });

  // Focus with the caret at the end rather than selecting everything: an edit is
  // almost always an addition or a fix at the end, and a full selection means
  // the first keystroke destroys the message.
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, []);

  // 칸은 늘 통째로 보인다(#8126): 바닥에 붙어 있던 목록은 줄이 자란 만큼 위로 올라가, 낮은 창에서는 맨 위 글의 칸이 머리 뒤로 들어갔다. 관찰자가 목록의
  // 것(`scrollHold`)보다 늦게 붙어 그 뒤 · 그리기 전에 돌고, 머리와 입력칸은 스크롤 상자의 `scroll-padding`이 비킨다.
  // 긴 대화의 가상 목록은 그렇게 위로 옮긴 것을 사람이 올린 것으로 읽어, 다음 프레임에 줄이 자란 만큼 도로 내린다: 몇 프레임 더 본다.
  useEffect(() => {
    const box = boxRef.current;
    if (box === null || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    let left = 0;
    const show = () => {
      box.scrollIntoView?.({ block: "nearest" });
      if (left > 0) frame = requestAnimationFrame(show);
      left -= 1;
    };
    const grown = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      left = SETTLE_FRAMES;
      show();
    });
    grown.observe(box);
    return () => {
      cancelAnimationFrame(frame);
      grown.disconnect();
    };
  }, []);

  // Unchanged text is not a save: sending it would stamp `edited_at` and put
  // "수정됨" on a message nobody edited.
  const changed = draft !== initialBody;
  const empty = draft.trim().length === 0;

  const submit = () => {
    if (pending || empty) return;
    if (!changed) {
      onCancel();
      return;
    }
    onSave(draft);
  };

  return (
    <div ref={boxRef} className="mt-1 flex flex-col gap-2" data-testid="message-editor">
      <WordNotice words={words} />
      <ComposerTextArea words={words}
        ref={ref}
        value={draft}
        disabled={pending}
        aria-label={formatMessage("timeline.editor.label")}
        data-testid="message-editor-input"
        onChange={(event) => { onEditText?.(event.target.value); setDraft(event.target.value); }}
        onCompositionStart={() => {
          compositionEndedAtRef.current = null;
        }}
        onCompositionEnd={() => {
          compositionEndedAtRef.current = Date.now();
        }}
        onKeyUp={() => {
          compositionEndedAtRef.current = null;
        }}
        onBlur={() => {
          compositionEndedAtRef.current = null;
        }}
        onKeyDown={(event) => {
          // 조합을 끝낼 수 없는 키는 조합이 끝났다는 증거다: 조합이 키 입력 없이 끝났다면(보내기를 누르는 중에 클릭) 깃발이 남아 다음 Enter 를 삼킨다.
          if (!keyKeepsCompositionGuard(event.key)) compositionEndedAtRef.current = null;
          const justComposed = isWithinJustComposedWindow(
            compositionEndedAtRef.current,
            Date.now()
          );
          if (!justComposed) compositionEndedAtRef.current = null;
          const intent = messageEditorKeyIntent(
            {
              key: event.key,
              shiftKey: event.shiftKey,
              metaKey: event.metaKey,
              ctrlKey: event.ctrlKey,
              altKey: event.altKey,
              composing: isComposingEvent(event.nativeEvent),
            },
            { justComposed }
          );
          if (intent === "cancel") {
            event.preventDefault();
            onCancel();
            return;
          }
          if (intent === "save") {
            event.preventDefault();
            submit();
          }
        }}
        className="w-full resize-none rounded-sm border border-line-strong bg-surface-raised px-3 py-2 text-body text-ink focus-visible:focus-ring disabled:opacity-50"
      />
      {error && (
        <InlineBanner
          message={error}
          separator={false}
          testId="message-editor-error"
        />
      )}
      {/* 폰에서 이 두 버튼은 시트의 「고치기」가 착지하는 자리다. R1은 28px
          짜리였다 (R2 H3): 손가락으로 열린 흐름이 손가락으로 누를 수 없는
          컨트롤에서 끝났다. `tap-target`은 폰에서만 44px로 자란다. */}
      <ButtonRow>
        <Button
          size="sm"
          className="tap-target"
          disabled={pending || empty}
          data-testid="message-editor-save"
          onClick={submit}
        >
          {formatMessage(pending ? "timeline.editor.saving" : "timeline.editor.save")}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          className="tap-target"
          disabled={pending}
          data-testid="message-editor-cancel"
          onClick={onCancel}
        >
          {formatMessage("timeline.editor.cancel")}
        </Button>
        {/* 키 힌트의 표기는 이 앱에 한 벌뿐이다 (#1384, 코어
            `composerCopy.ts` 의 「키보드 힌트의 표기법」). 이 줄이 고친 둘:
            문법이 「Enter 저장」이라 키와 동사가 조사 없이 나란히 서 있었고,
            크기가 `text-timestamp`(11px)라 같은 종류의 안내인 컴포저 힌트·
            사이드바 ⌘K(둘 다 12px)보다 한 단 작았다. 11px은 묘비의 크기다. */}
        <span className="wide-only text-meta text-ink-muted">
          {formatMessage(MESSAGE_EDITOR_KEYS_HINT_KEY)}
        </span>
      </ButtonRow>
    </div>
  );
}
