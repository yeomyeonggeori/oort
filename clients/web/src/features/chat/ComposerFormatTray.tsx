import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Bold, Code, Italic, Link } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import {
  composerFormatItemState,
  type ComposerFormatKind,
} from "./composerFormat";
import {
  clampFormatTrayPosition,
  getTextareaSelectionRect,
  type FormatTrayPosition,
} from "./composerFormatPosition";
import { nextComposerTabStop } from "./useComposerFormat";
import { IconButton } from "@/design/ui/icon-button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { PlainMessageKey } from "@momo/core/i18n";

// Custom rather than a Radix Popover: that primitive moves focus and would
// collapse the textarea selection this tray is formatting.

/** 서식 막대의 알약 재료와 안쪽 배치(#6505, 시안 7 D2). 줄 도구 막대(`TOOLBAR_CLASS`)와 같은 재료(`toolbar-float`)다. */
export const COMPOSER_FORMAT_BAR_CLASS =
  "flex items-center gap-toolbar rounded-full p-float-bar toolbar-float";

/** 포털 트레이가 입는 한 클래스(고정 좌표 `composer-format-tray` + 위 알약 막대 + 줄 도구 막대와 같은 180ms 페이드 나타남). */
export const COMPOSER_FORMAT_TRAY_CLASS = cn(
  "composer-format-tray",
  COMPOSER_FORMAT_BAR_CLASS,
  "motion-fast-enter motion-reduce:animate-none"
);

/** 단추 32×32 원(`size-control rounded-full`, 시안 7 D2). */
export const COMPOSER_FORMAT_ITEM_CLASS =
  "flex size-control items-center justify-center rounded-full press focus-visible:focus-ring";

/** 글자 모양 셋(굵게·기울임·인라인 코드)과 링크 사이 세로 구분선(1×16). */
export const COMPOSER_FORMAT_DIVIDER_CLASS = "mx-1 h-4 w-px shrink-0 bg-line";

export function formatItemClass(pressed: boolean, disabled: boolean): string {
  if (pressed) {
    return cn(
      COMPOSER_FORMAT_ITEM_CLASS,
      "bg-accent-soft text-ink active:bg-surface-pressed",
      disabled && "opacity-50"
    );
  }
  if (disabled) {
    return cn(COMPOSER_FORMAT_ITEM_CLASS, "text-ink-muted opacity-50");
  }
  return cn(
    COMPOSER_FORMAT_ITEM_CLASS,
    "text-ink-muted hover:bg-surface-hover hover:text-ink"
  );
}

const ACTIONS: ReadonlyArray<{
  kind: ComposerFormatKind;
  labelKey: PlainMessageKey;
  shortcut: readonly string[] | null;
  Icon: typeof Bold;
  suffix: string;
}> = [
  { kind: "bold", labelKey: "chat.format.bold", shortcut: ["⌘", "B"], Icon: Bold, suffix: "bold" },
  {
    kind: "italic",
    labelKey: "chat.format.italic",
    shortcut: ["⌘", "I"],
    Icon: Italic,
    suffix: "italic",
  },
  { kind: "code", labelKey: "chat.format.inlineCode", shortcut: null, Icon: Code, suffix: "code" },
  { kind: "link", labelKey: "chat.format.link", shortcut: null, Icon: Link, suffix: "link" },
];

function applyTrayVars(
  node: HTMLDivElement,
  position: FormatTrayPosition
): void {
  node.style.setProperty(
    "--composer-format-left",
    `${Math.round(position.left)}px`
  );
  node.style.setProperty(
    "--composer-format-top",
    `${Math.round(position.top)}px`
  );
  node.style.setProperty(
    "--composer-format-shift",
    position.placement === "top" ? "-100%" : "0%"
  );
}

function itemTooltip(
  label: string,
  shortcut: readonly string[] | null,
  disabledReason: string | null
): { label: string; shortcut: readonly string[] | undefined } {
  if (disabledReason) return { label: disabledReason, shortcut: undefined };
  return { label, shortcut: shortcut ?? undefined };
}

export function ComposerFormatTray({
  open,
  value,
  selectionEpoch,
  inputRef,
  trayRef,
  onApply,
  onDismiss,
  testIdPrefix,
}: {
  open: boolean;
  value: string;
  selectionEpoch: number;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  trayRef: MutableRefObject<HTMLDivElement | null>;
  onApply: (kind: ComposerFormatKind) => void;
  onDismiss: () => void;
  testIdPrefix: string;
}) {
  const formatMessage = useFormatMessage();
  const [position, setPosition] = useState<FormatTrayPosition | null>(null);
  const [trayWidth, setTrayWidth] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);

  const updatePosition = useCallback(() => {
    const textarea = inputRef.current;
    if (!open || !textarea) {
      setPosition(null);
      return;
    }
    const rect =
      getTextareaSelectionRect(textarea) ?? textarea.getBoundingClientRect();
    const next = clampFormatTrayPosition(rect, trayWidth, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    setPosition((current) => {
      if (
        current &&
        current.left === next.left &&
        current.top === next.top &&
        current.placement === next.placement
      ) {
        return current;
      }
      return next;
    });
    if (trayRef.current) applyTrayVars(trayRef.current, next);
  }, [inputRef, open, trayRef, trayWidth]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition, selectionEpoch]);

  useLayoutEffect(() => {
    if (!open) return;
    const onViewport = () => updatePosition();
    window.addEventListener("resize", onViewport);
    window.addEventListener("scroll", onViewport, true);
    const textarea = inputRef.current;
    textarea?.addEventListener("scroll", onViewport);
    document.addEventListener("selectionchange", onViewport);
    return () => {
      window.removeEventListener("resize", onViewport);
      window.removeEventListener("scroll", onViewport, true);
      textarea?.removeEventListener("scroll", onViewport);
      document.removeEventListener("selectionchange", onViewport);
    };
  }, [inputRef, open, updatePosition]);

  useLayoutEffect(() => {
    const node = trayRef.current;
    if (!open || !node) return;
    const updateWidth = () => {
      const nextWidth = node.getBoundingClientRect().width;
      setTrayWidth((current) =>
        Math.abs(current - nextWidth) > 1 ? nextWidth : current
      );
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open, trayRef, position]);

  useLayoutEffect(() => {
    if (open) setActiveIndex(0);
  }, [open]);

  const onEscape = useCallback(() => {
    onDismiss();
    inputRef.current?.focus();
  }, [inputRef, onDismiss]);
  useEscapeLayer(open, onEscape);

  const onMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    // textarea 포커스·선택을 유지한다. 클릭이 blur 를 내면 트레이가 접힌다.
    event.preventDefault();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [
      ...(trayRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []),
    ];
    const index = buttons.findIndex((button) => button === document.activeElement);

    if (
      event.key === "ArrowRight" ||
      event.key === "ArrowLeft" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      event.preventDefault();
      if (buttons.length === 0) return;
      let next = index < 0 ? 0 : index;
      if (event.key === "ArrowRight") next = (index + 1 + buttons.length) % buttons.length;
      if (event.key === "ArrowLeft") {
        next = (index - 1 + buttons.length) % buttons.length;
      }
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = buttons.length - 1;
      setActiveIndex(next);
      buttons[next]?.focus();
      return;
    }

    if (event.key !== "Tab") return;
    event.preventDefault();
    if (event.shiftKey) {
      inputRef.current?.focus();
      return;
    }
    nextComposerTabStop(inputRef.current)?.focus();
  };

  if (!open || typeof document === "undefined") return null;

  const textarea = inputRef.current;
  const selection = {
    start: textarea?.selectionStart ?? 0,
    end: textarea?.selectionEnd ?? 0,
  };

  return createPortal(
    <div
      ref={(node) => {
        trayRef.current = node;
        if (node && position) applyTrayVars(node, position);
      }}
      role="toolbar"
      aria-label={formatMessage("chat.format.selectionToolbar")}
      aria-orientation="horizontal"
      data-testid={`${testIdPrefix}-tray`}
      data-placement={position?.placement ?? "top"}
      onMouseDown={onMouseDown}
      onKeyDown={onKeyDown}
      className={COMPOSER_FORMAT_TRAY_CLASS}
    >
      {ACTIONS.map(({ kind, labelKey, shortcut, Icon, suffix }, index) => {
        const item = composerFormatItemState(value, selection, kind);
        const label = formatMessage(labelKey);
        const tip = itemTooltip(
          label,
          shortcut,
          item.disabledReasonKey === null
            ? null
            : formatMessage(item.disabledReasonKey)
        );
        return (
          <Fragment key={kind}>
            {kind === "link" && (
              <div
                className={COMPOSER_FORMAT_DIVIDER_CLASS}
                data-format-divider=""
                aria-hidden="true"
              />
            )}
            <IconButton
              size="md"
              label={label}
              tooltip={tip.label}
              tooltipShortcut={tip.shortcut}
              tooltipSide="top"
              data-toolbar-item=""
              aria-pressed={item.pressed}
              aria-disabled={item.disabled ? true : undefined}
              tabIndex={index === activeIndex ? 0 : -1}
              data-testid={`${testIdPrefix}-${suffix}`}
              className={cn(
                formatItemClass(item.pressed, item.disabled),
                item.pressed && "hover:bg-accent-soft",
                !item.pressed && item.disabled && "hover:bg-transparent"
              )}
              onClick={() => {
                if (item.disabled) return;
                onApply(kind);
              }}
            >
              <Icon className="size-4" aria-hidden="true" />
            </IconButton>
          </Fragment>
        );
      })}
    </div>,
    document.body
  );
}
