import type { KeyboardEvent, LabelHTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "@/design/lib/cn";

// 시각 견본·타일 라디오 한 칸 (#7661).
//
// 네이티브 `input[type=radio]`가 라벨 전체를 투명하게 덮고(`radio-cover`, #5783) 눌림 반응은
// 라벨의 `press`가 진다. 고른 상태는 `data-selected`로, 키보드 초점 링은 `peer` + CSS
// `input:focus-visible`로 각 표면이 그린다(`ThemeTile` · `AccentSwatch` · `ButtonShapeCard` 전례).

export interface RadioTileProps
  extends Omit<LabelHTMLAttributes<HTMLLabelElement>, "children" | "onChange" | "onKeyDown"> {
  /** 라디오 그룹 이름. */
  name: string;
  value: string;
  checked: boolean;
  disabled?: boolean;
  onSelect: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  inputRef?: Ref<HTMLInputElement>;
  inputClassName?: string;
  inputTestId?: string;
  describedBy?: string;
  children: ReactNode;
}

export function RadioTile({
  name,
  value,
  checked,
  disabled = false,
  onSelect,
  onKeyDown,
  inputRef,
  inputClassName,
  inputTestId,
  describedBy,
  className,
  children,
  ...labelProps
}: RadioTileProps) {
  return (
    <label
      data-selected={checked ? "" : undefined}
      aria-disabled={disabled ? "true" : undefined}
      className={cn("radio-cover press cursor-pointer has-[:disabled]:cursor-default", className)}
      {...labelProps}
    >
      <input
        ref={inputRef}
        type="radio"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={onSelect}
        onKeyDown={onKeyDown}
        className={cn("peer", inputClassName)}
        data-testid={inputTestId}
      />
      {children}
    </label>
  );
}
