import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { comettoSpoken } from "@momo/core/features/cometto/spoken";
import type { AgentRunProgress } from "@momo/core/lib/api";
import { railWord } from "@momo/core/features/agents/activityRail";
import { agentLabel, unknownAgentName } from "@momo/core/features/agents/turnCopy";
import { isOpenRunPhase, requestWord, serverFactsOf, turnsAheadWord } from "@momo/core/features/agents/runPhase";
import { requestBundleState, runBundleSnapshot } from "@momo/core/features/timeline/requestBundle";
import { IDLE_CUTOFF_MS } from "@momo/core/features/agents/workingSignal";
import { RUN_LEDGER_KEPT_SENTENCE } from "@momo/core/features/agents/runLedger";
import { runReportChipText } from "@momo/core/features/agents/workReport";
import { useSession } from "@/app/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { memberNameParts } from "@momo/core/features/workspace/directory";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { wearsCometto } from "./ComettoSpot";
import { RespondingAvatar, RespondingDots } from "./RespondingIndicator";
import { useRunLedger } from "./useRunLedger";
import { useSpokenThoughtRun, useVisibleThoughtRun } from "./visibleThoughtRuns";
import { ActivityClose, ActivityList, ActivityPopover } from "./ActivityPopover";
import { finishedActivityRows } from "@momo/core/features/agents/activityRows";
import { railStageLabel } from "@momo/core/features/agents/workTimeline";
import { isTerminalProgressFrame } from "@momo/core/features/agents/agentRail";
import {
  TEAM_AI_DELEGATION_WAIT_COPY,
  TEAM_AI_DELEGATION_WAIT_SHORT_COPY,
  teamAiDelegationWait,
} from "@momo/core/features/timeline/teamAiDelegationView";

/**
 * 스레드 판에서, 우리 워커의 줄에서 기다리는 요청의 「앞에 n건」(ADR-0245 CQ7). 아직 시작하지 않아 점도, 열어 볼 과정도, 읽을 원장도 없다.
 * 입력창 레일이 같은 수를 함께 말하고(이 줄은 레일에서 run을 거두지 않는다), 시작하면 이 줄이 빠지고 레일이 이어서 말한다. 에이전트와의 1:1에서는
 * 레일만 말한다(`railSpeaksFor`).
 */
function WaitingLine({ run, directory }: { run: AgentRunProgress; directory: Directory }) {
  const formatMessage = useFormatMessage();
  const word = turnsAheadWord(serverFactsOf(run), formatMessage) ?? railWord("received", formatMessage);
  const name = agentLabel(memberNameParts(directory, run.agentMemberId, unknownAgentName(formatMessage)));
  useSpokenThoughtRun(run.id);
  return (
    <div role="status" className="flex h-6 min-w-0 shrink-0 items-center gap-2 text-meta text-ink-muted" data-testid="request-waiting-line" data-run-id={run.id}>
      <RespondingAvatar directory={directory} memberId={run.agentMemberId} />
      <span className="min-w-0 truncate" data-numeric>{name} · {word}</span>
    </div>
  );
}

/**
 * 부른 글 아래의 줄. 스레드 판에는 요청 때부터 끝까지 서고, 에이전트와의 1:1에는 끝난 뒤에만 선다(`hushed`, #8126): 그 전에는 입력창 위 줄과 승인
 * 카드가 말하고, 낭독도 그 줄이 한다. 코메토도 다른 에이전트처럼 작은 얼굴이다: 온몸(48)은 입력창 위에만 선다.
 */
export function RequestThoughtLine({ run, directory, hushed = false, held = false }: {
  run: AgentRunProgress; directory: Directory; hushed?: boolean;
  /** 이 줄이 서기 전부터 같은 높이의 빈 칸이 서 있었다. 한 일이 없어 줄이 서지 않아도 그 칸은 남긴다. */
  held?: boolean;
}) {
  return run.ours === undefined ? <ThoughtLine run={run} directory={directory} hushed={hushed} held={held} /> : <WaitingLine run={run} directory={directory} />;
}

/**
 * 스레드 판의 24px 자리는 요청 때부터 남고, 과정은 팝오버로 열어 읽던 행과 바닥을 밀지 않아요.
 *
 * 끝난 일은 활동 종류가 있을 때만 작은 창을 연다. 활동이 없으면(또는 아직 못 읽었으면) 아무 말도 하지 않되, 일하는 동안 서 있던 칸은 그대로 둔다:
 * 보는 앞에서 칸을 접으면 읽던 글이 24px 밀린다. 끝난 뒤에 연 글에는 빈 칸이 서지 않는다.
 */
function ThoughtLine({ run, directory, hushed, held }: { run: AgentRunProgress; directory: Directory; hushed: boolean; held: boolean }) {
  const { workspaceId, realtime, connStatus } = useSession();
  const [expanded, setExpanded] = useState(false);
  const [text, setText] = useState("");
  const [terminal, setTerminal] = useState<{ runId: string; phase?: AgentRunProgress["phase"] } | null>(null);
  const [, tick] = useState(0);
  const terminalHere = terminal?.runId === run.id.toLowerCase();
  const effectiveRun = terminalHere && terminal.phase ? { ...run, phase: terminal.phase } : run;
  const open = isOpenRunPhase(effectiveRun.phase);
  const stood = useRef<string | null>(null);
  if (open) stood.current = run.id;
  const state = requestBundleState({ ...runBundleSnapshot(run), run: effectiveRun });
  const working = !terminalHere && open && (state === "thinking" || state === "executing");
  const live = connStatus === "connected";
  const formatMessage = useFormatMessage();
  const word = requestWord(state, formatMessage);
  const ledger = useRunLedger(run.id, serverFactsOf(effectiveRun));
  useVisibleThoughtRun(run.id);
  useSpokenThoughtRun(hushed ? null : run.id);
  useEffect(() => {
    if (!working || !live) return;
    const timer = setInterval(() => tick((value) => value + 1), 60_000);
    return () => clearInterval(timer);
  }, [working, live]);
  useEffect(() => {
    // 접힘·종결·재접속·다른 run은 이전 델타를 물려받지 않아요. 디스크에는 쓰지 않아요.
    setText("");
    if (!expanded || !working || !live || !realtime) return;
    let watching = true;
    const stop = realtime.subscribeAgent(workspaceId, run.channelId, run.agentMemberId, {
      onEvent: (event) => {
        if (!watching) return;
        if (event.payload.run_id.toLowerCase() !== run.id.toLowerCase()) return;
        if (isTerminalProgressFrame(event)) {
          const phase = event.type === "agent.status" && ["succeeded", "failed", "cancelled", "timed_out"].includes(event.payload.run_status) ? event.payload.run_status : undefined;
          setTerminal({ runId: run.id.toLowerCase(), phase });
          setText("");
          return;
        }
        if (event.type !== "agent.partial") return;
        const delta = event.payload.text_delta;
        if (delta) setText((current) => (current + delta).slice(-8192));
      },
    });
    return () => { watching = false; stop(); };
  }, [expanded, working, live, realtime, workspaceId, run.id, run.channelId, run.agentMemberId]);
  const lastReport = run.lastEventAtMs;
  // Hermes를 기다리는 동안(서버가 정한 종류별 마감 안, #5375)은 「소식 없음」으로 바꾸지 않고 stage 옆에 마감을 알린다.
  // 서버는 그동안 원장에 행을 쓰지 않는다 — 마감을 넘기면 아래 원래 규칙으로 돌아간다.
  const delegationWait = working ? teamAiDelegationWait(run, Date.now()) : null;
  const waitUntil = delegationWait?.untilMs;
  useEffect(() => {
    // 분 단위 시계(위)는 마감을 최대 1분 늦게 본다: 마감 순간에 한 번 더 그린다.
    if (waitUntil === undefined) return;
    const timer = setTimeout(() => tick((value) => value + 1), Math.max(0, waitUntil - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [waitUntil]);
  const quiet = working && live && delegationWait === null && lastReport !== undefined && Date.now() - lastReport >= IDLE_CUTOFF_MS;
  const waitHint = delegationWait === null ? null : formatMessage(TEAM_AI_DELEGATION_WAIT_COPY[delegationWait.kind], { minutes: delegationWait.minutes });
  const waitHintShort = delegationWait === null ? null : formatMessage(TEAM_AI_DELEGATION_WAIT_SHORT_COPY[delegationWait.kind], { minutes: delegationWait.minutes });
  const stage = Array.from(railStageLabel(run.latestStage?.trim() ?? "", formatMessage, !open)).slice(0, 40).join("");
  const name = memberFor(directory, run.agentMemberId)?.displayName ?? "에이전트";
  const duration = run.finishedAtMs === undefined ? undefined : Math.max(0, run.finishedAtMs - (run.startedAtMs ?? run.createdAtMs));
  // 단계가 있으면 단계만 말한다(입력창 위 줄 · 폰과 같다). 승인을 기다리는 것은 단계가 대신하지 못한다.
  const stageLabel = !stage ? word : working ? stage : `${word} · ${stage}`;
  // 마감 안내는 stage **뒤**에 같은 줄의 꼬리로 붙는다(줄 높이 24 그대로 — 대화가 밀리지 않는다). 몸(이름·stage)이 먼저 줄임표를
  // 받고 꼬리의 안내는 남는다. 줄 칸이 24rem보다 좁으면(스레드 패널 320·폭 390) 꼬리는 짧은 글이다 — 긴 글은 그 폭에서 이름까지
  // 밀어낸다(#5375 수리 1회차, 검수 M2). 낭독 이름은 늘 긴 글 전체다.
  const label = `${stageLabel}${waitHint === null ? "" : ` · ${waitHint}`}`;
  const face = <RespondingAvatar directory={directory} memberId={run.agentMemberId} />;
  const cometto = wearsCometto(memberFor(directory, run.agentMemberId));
  // 화면 읽기에는 하는 일을 한 번만 말한다. 단계가 바뀔 때마다 끼어들지 않는다(지금 단계는 단추의 이름이 늘 말한다).
  const said = useRef<string | null>(null);
  if (!cometto || !working) said.current = null;
  else if (stage) said.current ??= comettoSpoken(formatMessage, name, stage);
  const spoken = said.current ?? `${name} ${word}`;
  const lastStage = ledger.rows.filter(item => item.kind === "stage").at(-1);
  const announce = hushed ? {} : ({ role: "status", "aria-live": "polite" } as const);
  if (!open) {
    const summary = duration === undefined ? null : runReportChipText(duration, ledger.report, formatMessage);
    if (!summary) {
      const ended = hushed ? null : <span {...announce} className="sr-only">{name} {word}</span>;
      return held || stood.current === run.id ? <div className="h-6 shrink-0" data-testid="request-thought-reserved">{ended}</div> : ended;
    }
    return (
      <div className="flex h-6 min-w-0 shrink-0 items-center" data-testid="request-thought-slot" data-run-id={run.id}>
        <span {...announce} className="sr-only">{name} {word}</span>
        <ActivityPopover label={name} trigger={
          <button type="button" aria-label={formatMessage("timeline.agentRail.openWork", { name, summary })}
            className="flex h-full min-w-0 max-w-full items-center gap-2 rounded-sm text-left text-meta text-ink-muted press-instant-fill hover:bg-surface-hover focus-visible:focus-ring"
            data-testid="request-thought-line">
            {face}
            {state === "done" && <Check className="size-4 shrink-0 text-ok" aria-hidden="true" />}
            <span className="min-w-0 truncate" data-numeric>{summary}</span>
            <ChevronRight aria-hidden="true" className="size-4 shrink-0" />
          </button>
        }>
          <div className="flex min-h-icon-button items-center gap-2 pl-2 pr-1">
            <strong className="min-w-0 flex-1 truncate text-agent">{name}</strong>
            <ActivityClose />
          </div>
          <p className="px-2 text-meta text-ink-muted" data-numeric>{summary}</p>
          <ActivityList rows={finishedActivityRows(ledger.events ?? [], formatMessage)} live={false} />
        </ActivityPopover>
      </div>
    );
  }
  return (
    // `@container`: 마감 안내 꼬리가 이 줄 칸의 폭(대화 열 폭에서 옴)을 보고 긴 글·짧은 글을 고른다. 칸은 행 몸의 블록 자식이라 폭이 바뀌지 않는다.
    <div className="flex h-6 min-w-0 shrink-0 items-center @container" data-testid="request-thought-slot" data-run-id={run.id}>
      <span {...announce} className="sr-only">{spoken}</span>
      <Popover open={expanded} onOpenChange={setExpanded}>
        <PopoverTrigger asChild>
          <button type="button" aria-label={`${name} ${label}, 과정 ${expanded ? "접기" : "보기"}`} className="flex h-full min-w-0 max-w-full items-center gap-2 rounded-sm text-left text-meta text-ink-muted press hover:bg-surface-hover focus-visible:focus-ring" data-testid="request-thought-line">
            {face}
            {!open && state === "done" && <Check className="size-4 shrink-0 text-ok" aria-hidden="true" />}
            {waitHint === null ? (
              <span className="min-w-0 truncate" data-numeric={!open || quiet ? "" : undefined}>{name} · {quiet ? `${Math.floor((Date.now() - lastReport!) / 60_000)}분째 소식 없음` : label}</span>
            ) : (
              <span className="flex min-w-0 items-baseline">
                <span className="min-w-0 truncate">{name} · {stageLabel}</span>
                {/* 꼬리는 줄지 않되 글 칸보다 넓어지지는 않는다: 스레드 패널을 가장 좁힌 192에서는 몸이 0이 된 뒤 꼬리도 줄임표를 받고,
                    점·화살표를 덮지 않는다. */}
                <span className="max-w-full shrink-0 overflow-hidden text-ellipsis whitespace-pre" data-testid="request-thought-wait">
                  {" · "}
                  <span className="hidden @sm:inline">{waitHint}</span>
                  <span className="@sm:hidden">{waitHintShort}</span>
                </span>
              </span>
            )}
            {working && live && <RespondingDots />}
            <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" side="bottom" className="popover-fit max-h-menu-available overflow-y-auto p-3" aria-label={`${name} 과정`} data-testid="request-thought-process">
          {!live && <p className="text-meta text-warn">연결이 끊겼어요. 다시 연결되면 진행을 확인해요.</p>}
          {ledger.isLoading && <p className="text-meta text-ink-muted">과정을 불러오는 중이에요</p>}
          {ledger.isError && <p className="text-meta text-warn">과정을 불러오지 못했어요. 다시 열어 주세요.</p>}
          {!ledger.isLoading && !ledger.isError && ledger.rows.length === 0 && <p className="text-meta text-ink-muted">아직 보고한 단계가 없어요</p>}
          <ol className="space-y-2 text-meta text-ink">
            {ledger.rows.map((row) => <li key={row.key}>{row.kind === "stage" ? Array.from(railStageLabel(row.text, formatMessage, row !== lastStage)).slice(0, 40).join("") : row.text}</li>)}
          </ol>
          {expanded && working && live && text && <div role="region" aria-label="실시간 생각 글" tabIndex={0} className="request-thought-stream mt-2 whitespace-pre-wrap break-words text-meta text-ink-muted focus-visible:focus-ring" data-testid="request-thought-stream">{text}</div>}
          <p className="mt-2 text-timestamp text-ink-muted">{RUN_LEDGER_KEPT_SENTENCE} 흐르는 글은 이 칸을 연 뒤에만 보이고 저장하지 않아요.</p>
        </PopoverContent>
      </Popover>
    </div>
  );
}
