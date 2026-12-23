import { forwardRef, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from "react";
import { Loader2, Lock, Plus, RotateCw } from "lucide-react";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: the property table at the top of a work item (name on the left, the value itself is the button) for internal
// team users on web + Tauri, density 8/10, motion 1/10.
//
// 업무 상세 맨 위의 속성 표 (#8146, 규격: docs/design-system/work-parts.md 「속성 표」). 값이 곧 단추이고, 여는 창은 화면이 넘긴다:
//   <WorkProperty name="담당" value="한지후" lead={…}>{(trigger) => <Picker trigger={trigger} … />}</WorkProperty>

export function WorkPropertyTable({ failed, children }: {
  /** 저장하지 못한 속성. 값은 앞의 것으로 돌아가 있고, 표 바로 아래에서 다시 한다(떠다니는 알림을 쓰지 않는다). */
  failed?: { name: string; onRetry: () => void };
  children: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  return (
    <div className="work-properties">
      <dl>{children}</dl>
      {failed ? (
        <p role="alert" className="flex flex-wrap items-center gap-1 text-code text-danger">
          {formatMessage("workItems.property.saveFailed", { name: failed.name, josa: takesFinalForm(failed.name) ? "final" : "other" })}
          <Button size="sm" variant="ghost" className="tap-target" onClick={failed.onRetry}>
            <RotateCw aria-hidden="true" />
            {formatMessage("workItems.error.retry")}
          </Button>
        </p>
      ) : null}
    </div>
  );
}

type ValueButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { name: string; text?: string; lead?: ReactNode; busy: boolean; locked?: string };

const ValueButton = forwardRef<HTMLButtonElement, ValueButtonProps>(function ValueButton({ name, text, lead, busy, locked, onClick, ...rest }, ref) {
  const formatMessage = useFormatMessage();
  const still = busy || locked !== undefined;
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      aria-label={[name, text ?? formatMessage("workItems.property.empty"), locked].filter(Boolean).join(", ")}
      aria-busy={busy || undefined}
      aria-disabled={still || undefined}
      data-empty={text === undefined ? "" : undefined}
      onClick={still ? undefined : onClick}
      className={cn(
        "work-property-value focus-visible:focus-ring",
        !still && "press-instant-fill hover:bg-surface-hover aria-expanded:bg-surface-hover"
      )}
    >
      {busy ? <Loader2 aria-hidden="true" className="spinner-busy size-4 shrink-0" /> : text === undefined ? (locked ? null : <Plus aria-hidden="true" className="size-4 shrink-0" />) : lead}
      <span className="min-w-0 truncate">{text ?? formatMessage(locked ? "workItems.property.empty" : "workItems.property.choose")}</span>
      {locked ? <Lock aria-hidden="true" className="size-3 shrink-0 text-icon" /> : null}
    </button>
  );
});

export function WorkProperty({ name, value, lead, wide = false, busy = false, locked, children }: {
  name: string;
  /** 비어 있으면 「+ 고르기」가 선다. */
  value?: string;
  lead?: ReactNode;
  /** 표의 한 줄을 다 쓴다(앞 업무처럼 긴 값). */
  wide?: boolean;
  /** 저장하는 동안. 새 값을 먼저 보이고 누름을 받지 않는다. */
  busy?: boolean;
  /** 바꿀 수 없는 까닭. 단추는 남아 초점이 닿고 까닭이 읽힌다. */
  locked?: string;
  /** 값 단추를 받아 여는 창을 돌려준다. */
  children: (trigger: ReactElement) => ReactNode;
}) {
  const trigger = <ValueButton name={name} text={value} lead={lead} busy={busy} locked={locked} />;
  return (
    <div className="work-property" data-wide={wide ? "" : undefined}>
      <dt>{name}</dt>
      <dd>
        {locked !== undefined ? <Tooltip label={locked} maxWidth="reason">{trigger}</Tooltip> : children(trigger)}
      </dd>
    </div>
  );
}
