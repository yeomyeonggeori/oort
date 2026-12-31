import { useRef, useState, type ReactElement } from "react";
import { Check, CircleAlert, X } from "lucide-react";
import type { ActivityRail, RailAgent } from "@momo/core/features/agents/activityRail";
import { activityRows } from "@momo/core/features/agents/activityRows";
import { agentLabel } from "@momo/core/features/agents/turnCopy";
import { isOpenRunPhase } from "@momo/core/features/agents/runPhase";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { stopWording } from "./RequestCards";
import { RespondingDots } from "./RespondingIndicator";
import { StopRunControl } from "./StopRunControl";
import { useRunLedger } from "./useRunLedger";

function RailActivity({ agent, first, live }: { agent: RailAgent; first: boolean; live: boolean }) {
  const t = useFormatMessage();
  const name = agentLabel(agent.name);
  const { events, isError } = useRunLedger(agent.runId ?? null, agent.server ?? null);
  const rows = activityRows(agent, events, t);
  const [expanded, expand] = useState<string | null>(null);
  const waiting = agent.phase === "received" || agent.phase === "woken";
  return (
    <section data-testid="composer-working-agent" data-member-id={agent.memberId}>
      <div className="flex min-h-icon-button flex-wrap items-center gap-x-2 pl-2 pr-1">
        <strong className="min-w-0 flex-1 truncate font-semibold text-agent" title={name}>{name}</strong>
        {agent.runId && live && (
          <StopRunControl
            key={agent.runId + String(waiting)}
            runId={agent.runId}
            agentName={name}
            open={!!agent.server && isOpenRunPhase(agent.server.phase)}
            live={live}
            wording={stopWording(t, waiting)}
            variant="inline"
            quiet
          />
        )}
        {first && (
          <PopoverClose asChild>
            <Button type="button" variant="ghost" size="sm" data-narrow-face="" className="tap-target size-icon-button shrink-0 p-0 text-ink-muted"
              aria-label={t("timeline.agentRail.sheetClose")} data-testid="activity-close">
              <X aria-hidden="true" className="size-4" />
            </Button>
          </PopoverClose>
        )}
      </div>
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
      {isError && <p className="px-2 py-1 text-meta text-warn">{t("timeline.agentRail.retry")}</p>}
    </section>
  );
}

export function RailAgentsPopover({ rail, live, children }: {
  rail: ActivityRail;
  live: boolean;
  children: ReactElement;
}) {
  const t = useFormatMessage();
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Popover>
      <PopoverTrigger asChild ref={trigger}>{children}</PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={18} opener={trigger.current}
        className="popover-fit max-h-pane-md-fit divide-y divide-line overflow-y-auto bg-surface p-2 text-code leading-snug max-sm:w-screen max-sm:text-body"
        aria-label={t("timeline.agentRail.sheetTitle")} data-testid="composer-working-popover">
        {rail.agents.map((agent, index) => (
          <RailActivity key={agent.runId ?? agent.key} agent={agent} first={index === 0} live={live} />
        ))}
      </PopoverContent>
    </Popover>
  );
}
