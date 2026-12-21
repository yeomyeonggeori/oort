import type { ChangeEvent, FocusEvent, ReactNode, Ref } from "react";
import { Input } from "@/design/ui/input";
import { cn } from "@/design/lib/cn";
import { handleFieldError, isValidHandle, normalizeHandle } from "./identityCopy";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: onboarding / settings handle field for internal team users
// on web+Tauri, density 6/10, motion 2/10.
//
// The @ lives inside the box so the three field edges align. Input has no
// adornment slot; a relative wrapper is the smallest house-shaped substitute.

export function HandleField({
  id,
  value,
  onChange,
  error,
  errorId,
  describedBy,
  testId,
  errorTestId,
  previewTestId,
  offline = false,
  inputRef,
  label,
  onBlur,
  reserveErrorSlot = false,
  inputClassName,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  error: string | null;
  errorId: string;
  describedBy?: string;
  testId: string;
  errorTestId: string;
  previewTestId?: string;
  offline?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  label?: ReactNode;
  onBlur?: (event: FocusEvent<HTMLInputElement>) => void;
  reserveErrorSlot?: boolean;
  /** 입력 그릇에 덧입힐 클래스(온보딩 틀의 44/10 그릇, #2811). */
  inputClassName?: string;
}) {
  const formatMessage = useFormatMessage();
  const resolvedLabel = label ?? formatMessage("workspace.handle.label");
  const normalized = normalizeHandle(value);
  const showPreview =
    value.length > 0 &&
    value !== normalized &&
    isValidHandle(normalized) &&
    handleFieldError(value) === null;

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    onChange(event.currentTarget.value);
  };

  return (
    <label htmlFor={id} className="flex flex-col gap-1 text-body">
      {typeof resolvedLabel === "string" ? (
        <span className="text-ink-muted">{resolvedLabel}</span>
      ) : (
        resolvedLabel
      )}
      <div className="relative">
        {/* data-field-adornment: 칸 안에 그려지는 글자라 칸의 글자 바닥을 함께
            받는다(tokens.css 입력 칸 규칙, #2616). 없으면 폰에서 핸들은 16px인데
            앞의 @만 14px로 남는다. */}
        <span
          className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-ink-muted"
          aria-hidden="true"
          data-field-adornment=""
        >
          @
        </span>
        <Input
          ref={inputRef}
          id={id}
          name="handle"
          value={value}
          autoComplete="username"
          spellCheck={false}
          disabled={offline}
          aria-invalid={error ? true : undefined}
          aria-describedby={
            [error ? errorId : null, describedBy ?? null].filter(Boolean).join(" ") ||
            undefined
          }
          className={cn(inputClassName, "pl-8")}
          data-testid={testId}
          onChange={handleChange}
          onBlur={onBlur}
        />
      </div>
      {showPreview ? (
        <p
          className="break-keep text-meta text-ink-muted"
          data-testid={previewTestId ?? `${testId}-preview`}
        >
          {formatMessage("workspace.handle.savedPreview", {
            handle: normalized,
          })}
        </p>
      ) : null}
      {error || reserveErrorSlot ? (
        <p
          id={error ? errorId : undefined}
          role={error ? "alert" : undefined}
          aria-live={reserveErrorSlot && !error ? "polite" : undefined}
          className={cn("text-meta", error ? "text-danger" : null, reserveErrorSlot && "min-h-6")}
          data-testid={errorTestId}
        >
          {error}
        </p>
      ) : null}
    </label>
  );
}
