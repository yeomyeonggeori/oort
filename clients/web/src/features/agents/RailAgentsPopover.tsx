import { type ReactElement } from "react";
import type { ActivityRail, RailAgent } from "@momo/core/features/agents/activityRail";
import { activityRows } from "@momo/core/features/agents/activityRows";
import { agentLabel } from "@momo/core/features/agents/turnCopy";
import { isOpenRunPhase } from "@momo/core/features/agents/runPhase";
import { ActivityClose, ActivityList, ActivityPopover } from "./ActivityPopover";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { stopWording } from "@momo/core/features/agents/runCancel";
import { StopRunControl } from "./StopRunControl";
import { useRunLedger } from "./useRunLedger";

function RailActivity({ agent, first, live }: { agent: RailAgent; first: boolean; live: boolean }) {
  const t = useFormatMessage();
  const name = agentLabel(agent.name);
  const { events, isError } = useRunLedger(agent.runId ?? null, agent.server ?? null);
  const rows = activityRows(agent, events, t);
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
        {first && <ActivityClose />}
      </div>
      <ActivityList rows={rows} live={live} />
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
  return (
    <ActivityPopover trigger={children} label={t("timeline.agentRail.sheetTitle")}>
      {rail.agents.map((agent, index) => (
        <RailActivity key={agent.runId ?? agent.key} agent={agent} first={index === 0} live={live} />
      ))}
    </ActivityPopover>
  );
}
