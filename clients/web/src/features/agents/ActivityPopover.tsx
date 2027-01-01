import { useRef, useState, type ReactElement } from "react";
import { Check, CircleAlert, X } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { RespondingDots } from "./RespondingIndicator";
import type { ActivityRow } from "@momo/core/features/agents/activityRows";

export function ActivityClose() {
  const t = useFormatMessage();
  return (
    <PopoverClose asChild>
      <Button type="button" variant="ghost" size="sm" data-narrow-face="" className="tap-target size-icon-button shrink-0 p-0 text-ink-muted"
        aria-label={t("timeline.agentRail.sheetClose")} data-testid="activity-close">
        <X aria-hidden="true" className="size-4" />
      </Button>
    </PopoverClose>
  );
}

export function ActivityList({ rows, live }: { rows: ActivityRow[]; live: boolean }) {
  const t = useFormatMessage();
  const [expanded, expand] = useState<string | null>(null);
  return (
    <ol>
      {rows.map(row => {
        const running = live && row.status === "running";
        const open = row.id === expanded;
        return (
          <li key={row.id}>
            <button type="button" aria-expanded={open} onClick={() => expand(open ? null : row.id)}
              className={cn("row-wash row-wash-tight tap-target flex w-full min-w-0 items-center gap-2 px-2 py-1 text-left focus-visible:focus-ring",
                running ? "font-semibold text-ink" : "text-ink-muted")}>
              <span className="grid size-4 shrink-0 place-items-center">
                {running ? <RespondingDots /> : row.status === "done"
                  ? <Check aria-hidden="true" className="size-4 text-ok" />
                  : row.status === "failed" ? <CircleAlert aria-hidden="true" className="size-4 text-danger" /> : null}
              </span>
              <span className="min-w-0 flex-1 truncate" title={row.label}>{row.label}</span>
              {row.status === "failed" && <span className="text-meta text-danger">{t("timeline.workRecord.statusFailed")}</span>}
              {row.duration && <span className="shrink-0 text-meta font-medium" data-numeric>{row.duration}</span>}
            </button>
            {open && <p className="truncate px-8 pb-1 text-meta text-ink-muted" title={row.detail}>{row.detail}</p>}
          </li>
        );
      })}
    </ol>
  );
}

export function ActivityPopover({ trigger: button, label, children }: {
  trigger: ReactElement;
  label: string;
  children: React.ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Popover>
      <PopoverTrigger asChild ref={trigger}>{button}</PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={18} opener={trigger.current}
        className="popover-fit max-h-pane-md-fit divide-y divide-line overflow-y-auto bg-surface p-2 text-code leading-snug max-sm:w-screen max-sm:text-body"
        aria-label={label} data-testid="composer-working-popover">
        {children}
      </PopoverContent>
    </Popover>
  );
}
