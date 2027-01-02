import { useState } from "react";
import { Moon } from "lucide-react";
import { assistantOpen, runAsleep } from "@momo/core/features/agents/asleep";
import { agentInviteJosa } from "@momo/core/features/hostedAgents/agentInvite";
import { cancelCallWording } from "@momo/core/features/agents/runCancel";
import { agentLabel, unknownAgentName } from "@momo/core/features/agents/turnCopy";
import type { AgentRunProgress } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { memberFor, memberNameParts, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { isDesktop, openExternalUrl } from "@/lib/tauri";
import { StopRunControl } from "./StopRunControl";

// =============================================================================
// 부른 글 아래의 「지금은 자고 있어요」 (#8092). 켜 둔 동안에만 답하는 비서를 부르면 「부르는 중」이 몇 시간씩 서 있었고, 채널과 여럿의 대화에는 거둘
// 단추도 없었다. 서버가 자고 있다고 말한 부름에만 서고, 초는 여기서 세지 않는다(`watchWaitingRuns`가 그때 한 번 다시 읽는다).
//
// 1:1 · 채널 · 여럿 · 스레드가 이 줄 하나를 쓴다. 누구에게 보일지는 서버가 정해 칸을 싣는다. 비서가 받으면 아무 말 없이 사라진다.
// =============================================================================

export function AsleepLines({ runs, directory, alone, bubble = false }: {
  runs: readonly AgentRunProgress[];
  directory: Directory;
  /** 그 비서와의 1:1이다: 누가 자는지 이름을 되풀이하지 않는다. */
  alone: boolean;
  /** 말풍선 보기다: 부른 말풍선과 같은 쪽 끝에 선다. */
  bubble?: boolean;
}) {
  return (
    <>
      {runs
        // 거둔 뒤의 결과 문장이 부름과 함께 사라지지 않게, 끝난 부름의 줄도 세운 채 둔다(말할 것이 없으면 아무것도 그리지 않는다).
        .filter((run) => run.phase === "queued" || run.phase === "cancelled")
        .map((run) => <AsleepLine key={run.id} run={run} directory={directory} alone={alone} bubble={bubble} />)}
    </>
  );
}

function AsleepLine({ run, directory, alone, bubble }: { run: AgentRunProgress; directory: Directory; alone: boolean; bubble: boolean }) {
  const formatMessage = useFormatMessage();
  const { session, connStatus } = useSession();
  const [cancelled, setCancelled] = useState(false);
  const asleep = runAsleep(run);
  if (!asleep && !cancelled) return null;
  const agent = memberFor(directory, run.agentMemberId);
  const name = agentLabel(memberNameParts(directory, run.agentMemberId, unknownAgentName(formatMessage)));
  const open = asleep ? assistantOpen(agent, session?.member?.id) : null;
  return (
    <div
      className={cn("mt-1 flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-meta text-ink-muted", bubble ? "bubble-tail" : "self-start")}
      data-testid="assistant-asleep"
      data-run-id={run.id}
    >
      {asleep && !cancelled && (
        <p role="status" className="flex min-w-0 items-center gap-1 break-keep">
          <Moon aria-hidden="true" className="size-4 shrink-0" />
          {alone ? formatMessage("timeline.agentRail.asleep") : formatMessage("timeline.agentRail.asleepNamed", { name, josa: agentInviteJosa(name) })}
        </p>
      )}
      {open !== null && !cancelled && (
        <Button asChild variant="secondary" size="sm" className="tap-target">
          <a
            href={open.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              if (!isDesktop()) return;
              event.preventDefault();
              void openExternalUrl(open.href);
            }}
            data-testid="assistant-asleep-open"
          >
            {formatMessage("timeline.agentRail.openAssistant", { name: formatMessage(open.nameKey) })}
          </a>
        </Button>
      )}
      <StopRunControl
        runId={run.id}
        agentName={name}
        open={asleep}
        live={connStatus === "connected"}
        wording={cancelCallWording(formatMessage)}
        variant="inline"
        quiet
        onSettled={() => setCancelled(true)}
      />
    </div>
  );
}
