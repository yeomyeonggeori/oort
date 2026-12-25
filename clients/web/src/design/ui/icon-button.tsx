import * as React from "react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Tooltip, type TooltipAlign } from "@/design/ui/tooltip";

// 공용 아이콘 단추 (DS-12, #6080).
//
// 크기와 상태는 단추 규격(DS-05, `button.tsx`)을 그대로 따르고, 접근 이름(`label`)을
// 타입으로 필수로 둔다. 이름 없는 아이콘 단추는 컴파일에서 막고, 눈으로 보는 이름은
// 네이티브 `title` 대신 공용 `Tooltip`이 진다(README §2.9, #5779).
//
// 크기 · 종류 규격 표의 정본은 `docs/design-system/components.md` 「아이콘 단추」 절이다.
// 아래 두 상수의 이름과 그 절 표의 이름은 `iconButtonSpec.test.tsx`가 대조한다.

/** 아이콘 단추 크기 넷(정사각 한 변 px). 기본은 DS-05 원형 단추(`size-icon-button` 34)다. `xs`는 데스크탑에만 있는 빽빽한 줄의 것이다. */
export const ICON_BUTTON_SIZE_CLASS = {
  xs: "size-control-xs icon-button-xs",
  sm: "size-control-sm",
  md: "size-control",
  default: "size-icon-button",
} as const;

export type IconButtonSize = keyof typeof ICON_BUTTON_SIZE_CLASS;

/** DS-05 단추 네 종류(옛 이름 `outline`은 새 공용 부품에 들이지 않는다). 기본은 `ghost`다. */
export const ICON_BUTTON_VARIANTS = [
  "ghost",
  "default",
  "secondary",
  "destructive",
] as const;

export type IconButtonVariant = (typeof ICON_BUTTON_VARIANTS)[number];

export interface IconButtonProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    "aria-label" | "title" | "children"
  > {
  /**
   * 접근 이름(`aria-label`, 필수). 이름 없는 아이콘 단추를 타입 검사에서 막는다.
   * `tooltip`을 따로 주지 않으면 공용 `Tooltip`도 같은 글을 보여 준다.
   */
  label: string;
  /** 아이콘 글리프(필수, `lucide-react` 16px + `aria-hidden="true"`). `xs`에서는 15px · 굵기 1.5로 그려진다. */
  children: React.ReactNode;
  /** 단추 종류(DS-05 넷). 기본 `"ghost"`. */
  variant?: IconButtonVariant;
  /** 정사각 한 변(`xs` 26 · `sm` 28 · `md` 32 · `default` 34). 기본 `"default"`. */
  size?: IconButtonSize;
  /** DS-05 「진행 중」 상태. 돌림 표시가 글리프를 대신하고 누름·제출 0회, 초점 유지. */
  busy?: boolean;
  /**
   * 눈으로 보는 공용 `Tooltip` 글. 생략하면 `label`을 그대로 쓴다.
   * 낭독 이름에 파일 이름 등을 덧붙이고 툴팁만 짧은 동사로 둘 때 문자열로 덮는다.
   * `DropdownMenuTrigger asChild` / `PopoverTrigger asChild`처럼 바깥에 `<Tooltip>`을
   * 감싸야 하는 자리(README §2.9)에서만 `false`로 안쪽 툴팁을 끈다.
   */
  tooltip?: string | false;
  tooltipSide?: "top" | "bottom" | "right";
  tooltipAlign?: TooltipAlign;
  tooltipShortcut?: readonly string[];
  tooltipMaxWidth?: "reason";
  tooltipPortal?: boolean;
  tooltipDefaultOpen?: boolean;
  tooltipDelayMs?: number;
  tooltipClassName?: string;
  /** 네이티브 `title` 금지(#5779, README §2.9). 공용 `Tooltip`을 쓴다. */
  title?: never;
  /** 접근 이름은 `label` 한 길로만 받는다. */
  "aria-label"?: never;
}

export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    {
      label,
      children,
      variant = "ghost",
      size = "default",
      busy = false,
      type = "button",
      tooltip,
      tooltipSide,
      tooltipAlign,
      tooltipShortcut,
      tooltipMaxWidth,
      tooltipPortal,
      tooltipDefaultOpen,
      tooltipDelayMs,
      tooltipClassName,
      className,
      ...restProps
    },
    ref
  ) => {
    if (import.meta.env.DEV && label.trim().length === 0) {
      console.warn("IconButton: label must not be empty");
    }

    // 런타임 객체 펼침(`as any`, 서드파티 Trigger `asChild` 등)으로 `aria-label`이나 네이티브 `title`이
    // 들어와도 부품 계약이 덮이지 않도록 빼고, `{...props}`를 `aria-label={label}` 앞에 둔다(#6673).
    const {
      title: _ignoredTitle,
      "aria-label": _ignoredAriaLabel,
      ...props
    } = restProps as React.ButtonHTMLAttributes<HTMLButtonElement>;
    void _ignoredTitle;
    void _ignoredAriaLabel;

    const button = (
      <Button
        {...props}
        ref={ref}
        type={type}
        variant={variant}
        size="icon"
        busy={busy}
        aria-label={label}
        className={cn("shrink-0", ICON_BUTTON_SIZE_CLASS[size], className)}
      >
        {children}
      </Button>
    );

    if (tooltip === false) return button;

    return (
      <Tooltip
        label={tooltip ?? label}
        side={tooltipSide}
        align={tooltipAlign}
        shortcut={tooltipShortcut}
        maxWidth={tooltipMaxWidth}
        portal={tooltipPortal}
        defaultOpen={tooltipDefaultOpen}
        delayMs={tooltipDelayMs}
        className={tooltipClassName}
      >
        {button}
      </Tooltip>
    );
  }
);
IconButton.displayName = "IconButton";
