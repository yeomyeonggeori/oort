import { forwardRef, type ComponentPropsWithoutRef, useLayoutEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from "react";
import { ArrowUp, AtSign, Smile } from "lucide-react";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { AttachButton } from "@/features/attachments/AttachmentTray";
import { ComposerFormatButton } from "@/features/chat/ComposerFormatButton";
import { EmojiPickerDialog } from "@/features/emoji/LazyEmojiPickerDialog";
import {
  ScheduleSendMenu,
  type ScheduleSendMenuHandle,
  type ScheduleSendMenuProps,
} from "@/features/scheduled/ScheduleSendMenu";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { warmOn } from "@/lib/lazyPart";

/**
 * 글 칸. `mark` 는 물들일 글자의 자리다(#8110, 이모티콘 추천이 읽은 낱말).
 *
 * textarea 안의 글자 일부만 칠하는 길은 없다. 그래서 물들일 것이 있는 동안만 같은 옷을 입은 글을 그 위에 겹치고, textarea 의 글자는 칠만 비운다(`composer-marked`). 캐럿·선택·
 * 조합·높이·접근성은 모두 textarea 의 것 그대로다: 겹친 글은 누를 수도 읽을 수도 없고, 물들일 것이 없으면 DOM 에도 없다.
 */
export const ComposerTextArea = forwardRef<HTMLTextAreaElement, ComponentPropsWithoutRef<"textarea"> & { mark?: readonly [number, number] | null }>(
  function ComposerTextArea({ mark = null, className, onScroll, ...props }, ref) {
    const field = useRef<HTMLDivElement>(null);
    const tinted = useRef<HTMLDivElement>(null);
    const text = String(props.value ?? "");
    const [markStart, markEnd] = mark ?? [0, 0];
    const follow = () => {
      const input = field.current?.querySelector("textarea");
      if (input && tinted.current) tinted.current.scrollTop = input.scrollTop;
    };
    // 글이 상한을 넘어 안에서 스크롤되는 동안에도 겹친 글이 같은 줄에 선다.
    useLayoutEffect(follow);
    return (
      <div ref={field} className="relative min-w-0">
        <textarea
          ref={ref}
          {...props}
          className={cn(className, mark !== null && "composer-marked")}
          onScroll={(event) => {
            follow();
            onScroll?.(event);
          }}
        />
        {mark !== null && (
          // 입력 칸 글자의 바닥(폰 폭 16px)까지 같이 받아야 글자와 줄바꿈이 어긋나지 않는다.
          <div ref={tinted} aria-hidden="true" data-composer-mark="" data-field-adornment="" className={cn(className, "composer-mark text-ink")}>
            {text.slice(0, markStart)}
            <span className="text-signal-text">{text.slice(markStart, markEnd)}</span>
            {text.slice(markEnd)}
            {/* 줄바꿈으로 끝난 글의 빈 마지막 줄도 키를 갖는다. */}
            {"\u200b"}
          </div>
        )}
      </div>
    );
  }
);

// =============================================================================
// 입력창의 카드 (#5324, owner 2026-11-05). 채널 입력창(`Composer`)과 스레드 패널 답글 입력창(`ThreadComposer`)이 **같은 카드**다.
//
// 스레드 입력창은 자기 그릇을 따로 그리고 있었다(`rounded-md border border-line-strong` 상자, 위 경계선, 서식 단추 없음, 손으로 만든 보내기
// 단추). 같은 글 쓰기 역할인데 채널·스레드 입력창의 테두리와 외양이 달라 이질감이 있었다. 그래서
// 그릇·도구 줄·보내기 알약을 이 한 곳에 둔다: 반경·그림자·테두리·바탕·안쪽 여백은 `composer-card`(tokens.css) 한 유틸리티가 정하고, 도구 줄의
// 단추 묶음(첨부·멘션·이모지·서식)과 보내기 + ▾ 알약은 아래 두 부품이 정한다. 두 입력창이 다른 것은 **자리표시 글과 그릇 안에 넣는 내용**
// (맥락 띠·힌트 줄)뿐이다 — 그 자리는 이 부품의 `children`·`meta` 슬롯이다. 남의 「작성 중」은 카드 밖, 카드 바로 아래 줄이다(#5567).
//
// 이 부품은 상태를 갖지 않는다: 초안·보내기·멘션·예약은 각 입력창의 것이고, 여기는 그것을 **같은 모양으로 그리기만** 한다.
// 시험 열쇠는 `testIdPrefix`("composer" | "thread-composer")가 앞에 붙는다 — 두 입력창이 한 화면에 함께 서므로 열쇠가 겹치지 않는다.
// =============================================================================

/**
 * 글 칸의 옷 — 두 입력창이 같은 글 칸이다(`px-3 py-2` 인셋·글자 크기·줄 간격·안내 문구 색). `composer-placeholder` 는 안내 문구가 한 줄을 넘지
 * 않게 하는 마지막 방어선이다(tokens.css). 포커스 표시는 한 컨트롤인 바깥 그릇(`composer-card`)이 진다: 안쪽 textarea 의 UA outline 까지 남기면
 * 그릇 안에 두 번째 상자가 생긴다.
 */
export const COMPOSER_TEXTAREA_CLASS =
  "tap-target composer-placeholder block w-full min-w-0 resize-none rounded-sm bg-transparent px-3 py-2 text-body leading-relaxed outline-none placeholder:text-ink-muted focus-visible:outline-none";

const WARM_PICKER = warmOn(EmojiPickerDialog);

/** 카드 안에서 누른 곳이 자기 액션을 가진 컨트롤(단추·첨부 카드)이 아니면 캐럿을 글 칸으로 돌려준다. */
function focusInputUnlessControl(event: MouseEvent, inputRef: RefObject<HTMLTextAreaElement | null>) {
  // 버튼과 그 자식(svg/path)은 자기 액션을 가진다. 나머지 그릇 면적은 한 입력 컨트롤의 일부이므로 액션 행의 빈 폭을 눌러도 캐럿을 돌려준다.
  // 첨부 카드는 초점을 받는 자기 컨트롤이다(Backspace/Delete 로 뺀다). 눌러서 캐럿을 글 칸으로 돌려주면 방금 카드에 둔 초점이 튕겨 나간다.
  if (event.target instanceof Element && event.target.closest("button, [data-attachment-card]")) {
    return;
  }
  inputRef.current?.focus();
}

export function ComposerCard({
  testIdPrefix,
  inputRef,
  warn = false,
  sending = false,
  tools,
  meta,
  send,
  listening = null,
  children,
}: {
  testIdPrefix: "composer" | "thread-composer";
  /** 글 칸. 카드의 빈 면적을 누르면 캐럿이 여기로 돌아온다. */
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** 비밀 키 모양 때문에 막았다: 그릇 테두리가 경고색이 된다. */
  warn?: boolean;
  /** 보내는 중: 그릇 전체가 50%로 흐려지고 `aria-busy` 다(안쪽 컨트롤은 따로 더 흐리지 않는다). */
  sending?: boolean;
  /** 도구 줄의 왼쪽 묶음(`ComposerTools`). */
  tools: ReactNode;
  /** 도구 줄의 가운데 슬롯(힌트·예약 확정 줄). 없으면 도구와 보내기가 양끝에 선다. 남의 「작성 중」은 카드 아래 줄이다(#5567). */
  meta?: ReactNode;
  /** 도구 줄의 오른쪽 알약(`ComposerSend`). */
  send: ReactNode;
  /** 말로 쓰는 동안 도구 줄 자리에 대신 서는 듣는 줄(#8098). 그동안 도구도 보내기도 없다. */
  listening?: ReactNode;
  /** 글 칸 위의 것들(맥락 띠·첨부 줄)과 글 칸. */
  children: ReactNode;
}) {
  return (
    <div
      // 입력 그릇이 곧 떠 있는 카드다. 폰에서는 3:1 경계(--line-strong)의 그릇이고, 넓은 창에서는 반경 20 · float 그림자 · 1px 선 고리다(시안).
      // 고대비에서는 고리가 다시 --line-strong이 된다(tokens.css).
      className={cn(
        "composer-card @container focus-visible-within:focus-ring data-warn:border-warn",
        sending && "opacity-50"
      )}
      aria-busy={sending || undefined}
      data-sending={sending ? "" : undefined}
      data-warn={warn ? "" : undefined}
      data-testid={`${testIdPrefix}-frame`}
      data-composer-frame=""
      onClick={(event) => focusInputUnlessControl(event, inputRef)}
    >
      {children}
      {listening ?? (
        <div
          className="flex items-center justify-between gap-2 pb-2 pl-1 pr-2"
          data-testid={`${testIdPrefix}-actions`}
        >
          {tools}
          {meta}
          {send}
        </div>
      )}
    </div>
  );
}

/**
 * 도구 줄의 왼쪽 묶음: 「+」 첨부, 멘션, 이모지, 서식. 「+」는 맨 왼쪽이다(Codex 입력창·폰 #4305와 같은 순서). 서식 단추는 글 칸을 고른
 * 글에 서식을 입히는 두 번째 길이라 `useComposerFormat` 이 `available` 일 때만 선다(터치 기기는 OS 콜아웃이 같은 자리를 쓴다).
 */
export function ComposerTools({
  testIdPrefix,
  onPickFiles,
  attachDisabled = false,
  toolsDisabled = false,
  settledWhenDisabled = false,
  onInsertMention,
  onOpenEmoji,
  mic = false,
  format,
}: {
  testIdPrefix: "composer" | "thread-composer";
  onPickFiles: (files: File[]) => void;
  /** 첨부만 막힌다(채널 입력창은 오프라인에서 첨부만 막는다). */
  attachDisabled?: boolean;
  /** 멘션·이모지가 막힌다(보내는 중). */
  toolsDisabled?: boolean;
  /** 막혀도 더 흐리지 않는다 — 그릇이 이미 흐려져(`sending`) 단추까지 겹쳐 흐리면 이중이다. */
  settledWhenDisabled?: boolean;
  onInsertMention: () => void;
  /** 눌린 이모지 단추(`event.currentTarget`)를 피커의 열림 자리로 넘긴다. */
  onOpenEmoji: (opener: HTMLButtonElement) => void;
  /** 오른쪽에 마이크가 선다(맥 앱). 가장 좁은 카드에서는 이모지 단추가 그 자리를 내준다: 글 칸에 :를 쳐도 같은 것을 찾는다. */
  mic?: boolean;
  /** `useComposerFormat` 에서 온 값. `hasText` 가 거짓이면 단추는 흐리고 눌러도 아무 일이 없다. */
  format: { available: boolean; open: boolean; hasText: boolean; onPress: () => void };
}) {
  const formatMessage = useFormatMessage();
  const settled = settledWhenDisabled ? "disabled:opacity-100" : undefined;
  return (
    <div className="flex items-center gap-1">
      {/* 「+」는 도구 줄의 맨 왼쪽이다. 첨부이고, 앱 피커(#4315)가 서면 이 자리의 메뉴가 된다. */}
      <AttachButton onPick={onPickFiles} disabled={attachDisabled} className={settled} />
      {/* 대화 옆 스레드처럼 카드가 3xs(256px)보다 좁으면 다 서지 못해 보내기가 판 밖에서 잘린다(#8126). 멘션 단추가 접힌다: 글 칸에 @를 쳐도 같은 목록이
          열린다. 시계와 보내기는 다른 길이 없어 남는다. 단추가 아니라 감싼 칸째 접는다: 빈 칸이 남으면 사이 간격이 두 번 든다. */}
      <span className="contents @max-3xs:hidden">
        <Tooltip label={formatMessage("chat.composer.insertMention")} side="top">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("tap-target shrink-0", settled)}
            disabled={toolsDisabled}
            aria-label={formatMessage("chat.composer.insertMention")}
            data-testid={`${testIdPrefix}-mention-trigger`}
            onClick={onInsertMention}
          >
            <AtSign aria-hidden="true" />
          </Button>
        </Tooltip>
      </span>
      <span className={mic ? "composer-yields-to-mic" : "contents"}>
        <Tooltip label={formatMessage("chat.composer.insertEmoticon")} side="top">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("tap-target shrink-0", settled)}
            disabled={toolsDisabled}
            aria-label={formatMessage("chat.composer.insertEmoticon")}
            data-testid={`${testIdPrefix}-emoji-trigger`}
            onClick={(event) => onOpenEmoji(event.currentTarget)}
            {...WARM_PICKER}
          >
            <Smile aria-hidden="true" />
          </Button>
        </Tooltip>
      </span>
      {/* 카드가 xs(320px)보다 좁으면(접히지 않은 사이드바 옆 600폭, 스레드 패널) 서식 단추부터 접는다: 단추를 더 얹으면 ▾가 카드 밖으로
          나간다. 서식은 ⌘B·⌘I 로도 닿는다. */}
      <span className="contents @max-xs:hidden">
        <ComposerFormatButton
          available={format.available}
          open={format.open}
          hasText={format.hasText}
          onPress={format.onPress}
          testId={`${testIdPrefix}-format-trigger`}
        />
      </span>
    </div>
  );
}

/**
 * 보내기 왼쪽의 시계 단추(34, 조용한 원) + 잉크 보내기 원(34, 위 화살표)(UI 명세 1.1, 시안 7 D4 #6586).
 * 예약이 없는 서버에서는 시계 없이 보내기 원 하나만 선다. 보내기 단추는 `Button size="icon"`(34×34 원, 잉크 채움)이다.
 * Tab 차례는 도구 줄 → 시계 → 보내기이고, 보내기를 오른쪽 누르면 같은 예약 메뉴가 열린다.
 */
export function ComposerSend({
  testIdPrefix,
  type,
  onClick,
  disabled,
  busy = false,
  checkingConsent = false,
  settledWhenDisabled = false,
  label,
  title,
  showsSchedule,
  schedule,
  mic,
}: {
  testIdPrefix: "composer" | "thread-composer";
  type: "submit" | "button";
  onClick?: () => void;
  disabled: boolean;
  /** 예약 요청이 나는 동안: 보내기 단추는 `disabled` + `aria-busy`로 잠기고 시계 자리에 돌림 표시가 선다. */
  busy?: boolean;
  checkingConsent?: boolean;
  /** 막혀도 더 흐리지 않는다(보내는 중에는 그릇이 흐림을 진다). 빈 초안처럼 그릇이 정상인 판에서는 단추 자신이 50%로 흐려진다. */
  settledWhenDisabled?: boolean;
  label: string;
  title: string;
  showsSchedule: boolean;
  schedule: ScheduleSendMenuProps;
  /** 시계 왼쪽의 마이크(`VoiceMicButton`). 맥 앱에서만 그려진다. */
  mic?: ReactNode;
}) {
  const scheduleMenuRef = useRef<ScheduleSendMenuHandle | null>(null);
  return (
    <div className="flex shrink-0 items-center gap-1">
      {mic}
      <ScheduleSendMenu {...schedule} handleRef={scheduleMenuRef} />
      <span
        className="inline-flex"
        onContextMenu={
          showsSchedule
            ? (event) => {
                event.preventDefault();
                scheduleMenuRef.current?.openFromContext();
              }
            : undefined
        }
      >
        <Tooltip label={title} side="top">
          <Button
            type={type}
            size="icon"
            className={cn(
              "tap-target shrink-0",
              settledWhenDisabled && "disabled:opacity-100"
            )}
            // 오프라인·예약 요청 중에는 보낼 수 없다(진단 H-10, UI 명세 0.5). 누르면 실패 행을 만들거나 중복되므로 막는다.
            disabled={disabled || busy}
            aria-busy={busy || checkingConsent || undefined}
            busy={checkingConsent}
            aria-label={label}
            data-testid={`${testIdPrefix}-send`}
            onClick={onClick}
          >
            <ArrowUp aria-hidden="true" />
          </Button>
        </Tooltip>
      </span>
    </div>
  );
}
