import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { uuidEq, type AgentRunProgress } from "@momo/core/lib/api";
import { leadAsk, type ChannelAsk } from "@momo/core/features/approvals/channelAsks";
import type { DecisionOutcome } from "@momo/core/features/timeline/approvalDecision";
import { approvalWaitingLine, requestBundleState, runBundleSnapshot } from "@momo/core/features/timeline/requestBundle";
import { activityRail, composerRail, type ActivityRail, type RailAgent } from "@momo/core/features/agents/activityRail";
import { recallTarget, servesRecall } from "@momo/core/features/agents/recall";
import { isOpenRunPhase, requestWord, runPhaseLabel, serverFactsOf } from "@momo/core/features/agents/runPhase";
import { IDLE_CUTOFF_MS } from "@momo/core/features/agents/workingSignal";
import {
  TEAM_AI_DELEGATION_WAIT_COPY,
  TEAM_AI_DELEGATION_WAIT_SHORT_COPY,
  teamAiDelegationWait,
} from "@momo/core/features/timeline/teamAiDelegationView";
import {
  agentLabel,
  turnStaleSentence,
  unknownAgentName,
} from "@momo/core/features/agents/turnCopy";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { railAssistantBrand } from "@momo/core/features/workspace/avatar";
import { RailAgentsPopover } from "./RailAgentsPopover";
import { AssistantSpot } from "./AssistantSpot";
import { useAgentLiveness, useAgentLivenessLookup } from "./useAgentLiveness";
import { RecallButton } from "./RecallButton";
import { WakeAgentButton } from "./WakeAgentButton";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { decisionNote } from "@/features/inbox/approvalsPanel";
import { useApprovalWaits, useInvalidateApprovals } from "@/features/inbox/useInbox";
import { memberFor, memberNameParts, type Directory } from "@/features/workspace/useWorkspace";
import {
  agentTurnsInChannel,
  applyApprovalWaits,
  hasChannelTurn,
  useAgentWorkingSignals,
  useTickingNow,
  type AgentWorkingSignal,
} from "./agentWorkingSignal";
import { nudgeRunProgress, useChannelRuns, useServerRecalls } from "./agentRunProgressStore";
import { ComettoSpot, wearsCometto, type ComettoTurn } from "./ComettoSpot";
import { RailAskLine } from "./RailAskLine";
import { RespondingAvatar, RespondingDots } from "./RespondingIndicator";
import { useVisibleRequestCards } from "./requestCardStore";
import { useChannelAsks } from "./useChannelAsks";
import { useSpokenThoughtRuns, useVisibleThoughtRuns } from "./visibleThoughtRuns";

// =============================================================================
// 입력창 레일: 「에이전트가 지금 일하는 중」의 **유일한** 실시간 자리 (#4619, #4577 권장 A).
//
//   [얼굴] grok · 설계 문서 읽는 중 ···                  (한 에이전트. 단계를 모르면 「작업 중」)
//   [얼굴][얼굴] grok +1                                  (여럿은 합친다)
//
// 입력창 카드 **바로 위**에 서고, 칸의 높이는 **클래스로 고정**돼 있다(`RAIL_SHELL_CLASS`).
// 줄이 서고, 사라지고, 단계가 바뀌고, 합쳐져도 타임라인은 한 픽셀도 움직이지 않는다 — 안이 비어도
// 같은 칸이다. 이것이 Buzz의 「높이 예약 레일」(`ComposerActivityAccessory`)이고, 대화 아래에 문장
// 행을 세우던 옛 방식(`MessageRunStatus`)을 대신한다.
//
// ## #1749의 「죽은 세로 밴드는 없다」와의 관계
//
// 작성 중(사람)의 줄은 액션 행의 가로 슬롯으로 내려갔고 별도 세로 예약 행을 없앴다. 이 레일은 그
// 판단을 **뒤집는다**: 타임라인을 미는 것(밀림)이 죽은 밴드보다 비싸다는 #4577 권장 A 결정이
// 근거다. 대신 밴드가 죽어 보이지 않게, **에이전트가 있는 대화에서만** 서고(`isRailReserved`: 에이전트
// DM·활동 중인 에이전트 멤버가 있는 채널, planner 결정 4) 폼의 윗 여백을 이 칸이 대신한다(폼의 `data-rail:pt-0`).
// 사람만 있는 대화에는 칸도 없고 입력창 위 간격은 폼의 윗 여백뿐이다(#1749 그대로: 600px 이상 8, 폰 13).
// 에이전트 대화의 간격은 칸 높이다(36, 폰 폭 44).
//
// ## 내가 답할 물음이 있으면 그 물음이 선다 (#8066)
//
// 에이전트가 내 승인을 기다리면 같은 칸에 물음과 승인 · 거부가 선다(`RailAskLine`). 이 줄이 말하던 「승인 필요」는 누를 수 없는
// 말이라 없어졌다: 남이 결정할 것은 「○○ 님의 승인을 기다려요」로만 말한다.
//
// 에이전트와의 1:1에서는 승인 카드가 같은 대화에 있어 단추는 카드에만 선다(#8126): 카드가 다 보이면 이 칸은 비고, 화면 밖이면 물음과 「보기」가 선다.
//
// ## 부른 글 아래 장이 보이는 동안은 비운다 (#8075)
//
// 한 장(`RequestCards`)이 화면에 다 보이면 그 run은 이 칸에서 빠진다: 같은 일을 두 자리가 말하지 않는다. 장이 화면 밖으로 나가면
// 돌아온다. 칸의 높이는 그대로라 어느 쪽이든 대화는 움직이지 않는다.
//
// ## 줄은 가만히 있는다
//
// 초 단위 숫자도, 분 단위 경과도 줄에 없다. 경과는 팝오버에서만 1분 단위로 말한다. 판정과 낱말은
// 코어 `activityRail`이 정하고 폰이 같은 모델을 쓴다. 이 컴포넌트는 그것을 그리는 일뿐이다.
//
// ## 일을 받은 뒤에 선다 (#8092, owner 2027-01-02)
//
// 부르는 동안과 앞의 일을 기다리는 동안에는 줄도 캐릭터도 서지 않고 칸은 비어 있다(코어 `composerRail`, 폰과 같은 규칙). 그때 그림만 미리 풀어 두어서, 받은
// 순간 글과 그림이 한 몸으로 선다. 그때의 말은 위쪽 이름 알약과 낭독이 한다.
//
// ## 누르면
//
// 줄 위에 비서별 진행을 펼친다. 그만하기와 취소도 그 안에서 한다.
//
// ## 대화에 바로 서는 답의 낭독 (#8126, `alone`)
//
// 단둘이면 옆 자리나 이름 알약으로 옮긴다(#8097). 답이 대화에 바로 서는 곳(코어 `dmAnswersInTalk`)이 모두 여기다. 아래의 「1:1」은 이 둘을 함께 말한다. 에이전트가
// 여럿이면 줄은 하나로 합치고, 낭독은 방금 시작했거나 끝난 일을 말한다(`useSaidRun`).
//
// 1:1에서는 일이 끝날 때까지 부른 글 아래에 줄이 서지 않는다(`railSpeaksFor`). 그래서 그 줄이 하던 말이 여기 있다: Hermes를 기다릴 때의 마감 안내, 소식이 끊긴 지
// 몇 분인지, 그리고 낭독(시작할 때 한 번 · 끝날 때 한 번). 진행과 그만하기는 작은 창에 있다.
//
// ## 코메토는 몸으로 선다 (#8097)
//
// 이 대화에서 일하는 것이 코메토면 16px 얼굴 대신 48의 온몸이 줄 앞에 서서 일한다(`ComettoSpot`). 칸보다 큰 만큼은 위로 넘쳐 서므로 칸의
// 높이도 대화도 그대로다. 넘치는 만큼은 대화 목록의 맨 아래가 늘 비워 둔다(`talk-foot-space`, #8126): 마지막 글을 밟지 않는다. 일이 끝나 줄이 지면
// 그 자리에서 한 번 신난 뒤 사라진다. 다른 에이전트의 얼굴은 그대로다.
//
// ## 점
//
// 「일하는 중」의 점 셋(`RespondingDots`)은 #4020에서 owner가 승인한 예외다(투명도만, 일하는 동안만,
// 끊긴 레일에는 없고, 동작 줄이기에서는 멈춘다). 「답하는 중」이라는 문구는 이 레일의 「작업 중」으로
// 대체됐다(#4577 A, 2026-10-26). 점은 이 레일 안의 **작은 생존 표지**로 남긴다(planner 결정 3): 「일하는 중」이라는
// 사실을 낱말 없이 눈에 전하는 것이 점의 일이다. 동작 줄이기를 켜면 멈춘 채 선다.
// =============================================================================

/**
 * 레일 칸. **높이가 여기서 정해진다**(`h-composer-banner` = 36px, 폰 폭은 `tap-target`의 44px): 안이 비어도, 한 줄이어도, 합친
 * 줄이어도, 승인 · 거부 단추(28px)가 서도, 연결이 끊긴 문장이 붙어도 같은 칸이다. 이 클래스에서 높이를 빼면 줄이 설 때마다 타임라인이 밀린다
 * (브라우저 시험이 바닥 행의 y를 재서 그것을 붙든다).
 *
 * `px-6`은 폼의 `p-3` + 텍스트에어리어의 `px-3` = 24px이다. 레일은 textarea 텍스트 기둥에 선다.
 *
 * `@container`: 끊긴 레일이 칸의 안쪽 폭을 물어 에이전트 글을 접는 데 쓴다(아래 `RailLine`): `@max-xs`(20rem 아래)는 이름도,
 * `@max-lg`(32rem 아래)는 낱말·단계를 접는다.
 */
export const RAIL_SHELL_CLASS = "@container flex h-composer-banner tap-target shrink-0 items-center px-6";

/**
 * 레일 줄(누르면 팝오버). 칸 안에서 한 줄을 넘지 않는다: 글은 줄어들고 점·얼굴은 줄지 않는다.
 *
 * **누르는 면은 칸의 높이다**(`h-full`): 넓은 창 36, 폰 폭 44. 칸 밖으로 넘치게 하지 않는다 — 위쪽 넘침은 타임라인이, 아래쪽
 * 넘침은 입력창 카드가 가로챈다(design-review r1 H3).
 */
export const RAIL_LINE_CLASS =
  "flex h-full min-w-0 max-w-full items-center gap-2 rounded-sm text-left text-meta press hover:bg-surface-hover focus-visible:focus-ring";

/** 「다시 부르기」. 새 길을 아는 서버면 진행 답이 말한 대로 서고, 모르는 서버에서만 예전 길(초인종 연결의 관리자)이다. 둘이 함께 서지 않는다. */
function CallAgain({ lead, runs }: { lead: RailAgent; runs: readonly AgentRunProgress[] }) {
  const known = useServerRecalls();
  if (!known && !servesRecall(runs)) return <RingAgain memberId={lead.memberId} />;
  const run = recallTarget(runs, lead);
  return run === undefined ? null : <RecallButton key={lead.memberId} run={run} />;
}

function RingAgain({ memberId }: { memberId: string }) {
  const { liveness } = useAgentLiveness(memberId);
  return liveness ? <WakeAgentButton key={memberId} agentId={memberId} state={liveness.state} wake={liveness.wake} recall /> : null;
}

/** 1:1의 줄이 더 하는 말. `quiet`는 낱말 · 단계를 대신하고, `wait`는 그 뒤에 붙는다(좁은 칸에서는 짧은 글). */
type RailNote = { quiet: string } | { wait: string; short: string };

function railNoteOf(
  { lead, extra }: ActivityRail,
  run: AgentRunProgress | undefined,
  nowMs: number,
  formatMessage: ReturnType<typeof useFormatMessage>
): RailNote | null {
  if (extra > 0 || (lead.phase !== "working" && lead.phase !== "claimed")) return null;
  // Hermes를 기다리는 동안(서버가 정한 종류별 마감 안, #5375)은 소식이 없는 것이 아니다. 서버는 그동안 원장에 행을 쓰지 않는다.
  const wait = run === undefined ? null : teamAiDelegationWait(run, nowMs);
  if (wait !== null) {
    const say = (copy: typeof TEAM_AI_DELEGATION_WAIT_COPY | typeof TEAM_AI_DELEGATION_WAIT_SHORT_COPY) =>
      formatMessage(copy[wait.kind], { minutes: wait.minutes });
    return { wait: say(TEAM_AI_DELEGATION_WAIT_COPY), short: say(TEAM_AI_DELEGATION_WAIT_SHORT_COPY) };
  }
  const heard = lead.server?.lastEventAtMs;
  return heard === undefined || nowMs - heard < IDLE_CUTOFF_MS
    ? null
    : { quiet: formatMessage("timeline.agentRail.quiet", { minutes: String(Math.floor((nowMs - heard) / 60_000)) }) };
}

function RailLine({
  rail,
  everyone,
  note,
  live,
  directory,
  cometto,
  assistant,
}: {
  rail: ActivityRail;
  /** 누르면 펼치는 목록. 아직 부르는 중인 비서도 여기서 거둘 수 있다. */
  everyone: ActivityRail;
  note: RailNote | null;
  live: boolean;
  directory: Directory;
  /** 줄 앞에 온몸으로 서 있는 멤버. 줄 안의 얼굴에서 빠진다. */
  cometto: string | null;
  assistant: boolean;
}) {
  const formatMessage = useFormatMessage();
  const staleSentence = turnStaleSentence(formatMessage);
  const quiet = note !== null && "quiet" in note ? note.quiet : null;
  const wait = note !== null && "wait" in note ? note : null;
  const tail = rail.text.slice(rail.leadLabel.length);
  // 연결이 끊긴 레일은 얼굴·점을 걷고 이름을 에이전트색에서 내린다: 지금 아무도 일하는 중이 아니라는
  // 것이 확인된 것이 아니고, 기억하던 주장을 확인된 것처럼 그리지 않는다(SKILL §5 offline).
  const { lead } = rail;
  const spoken = rail.label;
  const more = quiet ?? wait?.wait;
  /** 줄임표에 잘려도 읽히는 전문. */
  const whole = live ? `${rail.text}${wait === null ? "" : ` · ${wait.wait}`}` : `${rail.text} ${staleSentence}`;
  const accessibleName = !live ? `${rail.label} ${staleSentence}` : more === undefined ? spoken : `${spoken} · ${more}`;
  return (
    <RailAgentsPopover rail={everyone} live={live}>
        <button
          type="button"
          // 이름을 명시한다: 자식에 맡기면 줄이 잘렸을 때 잘린 글이 접근성 이름이 된다.
          aria-label={formatMessage("timeline.agentRail.open", { label: accessibleName })}
          title={whole}
          data-testid="composer-working-open"
          // 코메토가 앞에 서면 누르는 면이 그 몸까지 덮는다.
          className={cn(RAIL_LINE_CLASS, "text-ink-muted", (cometto !== null || assistant) && "cometto-line-open", assistant && "text-code max-sm:text-label")}
        >
          {live && (
            <span className="flex shrink-0 items-center gap-1 empty:hidden" data-testid="composer-working-avatars">
              {rail.agents.slice(0, 2).filter((agent) => agent.memberId !== cometto && !(assistant && agent === lead)).map((agent) => (
                <RespondingAvatar key={agent.key} directory={directory} memberId={agent.memberId} />
              ))}
            </span>
          )}
          <span
            // 끊긴 줄에서는 에이전트 글이 **양보한다**(`flex-1` = 기준 폭 0에서 남는 자리만 받는다): 한 줄에 두 말이 못 들어가면
            // 한정 문장(「마지막으로 확인된 상태예요」)이 남고 에이전트 글이 줄어든다. 둘이 같은 비율로 줄면 좁은 폭(390·720)에서
            // 한정이 잘렸다(design-review r1 B1). 한정 문장은 이 폭에서 잘리지 않아야 사용자가 지금 글이 낡았다는 것을 안다.
            // **에이전트 글은 낱말 중간에서 끊기지 않는다**(r2 B1-r2, ADR-0112 D6 Detail SLA): 글에 남는 자리는 칸 안쪽 - 262(한정
            // 문장 254 + 간격 8)라서 세 단계로 선다. 안쪽 32rem(512) 이상이면 전문(이름 · 낱말 · 단계: 남는 250에 기본 fixture
            // 전문 190이 든다), 그 아래(390·720의 약 340에서 남는 약 80)이면 이름만(`@max-lg:hidden`이 낱말·단계를 통째로 접는다),
            // 20rem(320) 아래(폰 폭 320~367)이면 이름도 접는다(`@max-xs:hidden`: 남는 자리가 320에서 10px·367에서 57px라 이름이 한 글자도 안 들거나 겨우 든다). 「작…」 같은 조각은
            // 어느 단계에서도 서지 않는다. 접힌 글은 `aria-label`·`title`·팝오버에 그대로 있다.
            className={cn("min-w-0 truncate", !live && "flex-1 @max-xs:hidden",
              live && lead.unseen && "rounded-full bg-muted-soft px-2 text-ink",
              live && lead.status?.kind === "disconnected" && "rounded-full bg-danger-soft px-2 text-danger")}
            data-testid="composer-working-text"
          >
            {live && lead.unseen ? (
              <><span aria-hidden="true" className="mr-1 inline-block size-2 rounded-full border border-current" />{rail.text}</>
            ) : (
              <>
                <span className={live && lead.status?.kind !== "disconnected" ? "text-agent" : undefined}>{rail.leadLabel}</span>
                {live ? tail : <span className="@max-lg:hidden" data-testid="composer-working-tail">{tail}</span>}
              </>
            )}
          </span>
          {live && wait !== null && (
            // 마감 안내는 줄지 않는다: 자리가 모자라면 몸(이름 · 단계)이 줄임표를 받는다. 줄의 틈(8)은 되돌려 한 문장으로 읽힌다.
            <span className="-ml-2 max-w-full shrink-0 overflow-hidden text-ellipsis whitespace-pre" data-testid="composer-working-wait">
              {" · "}
              <span className="hidden @sm:inline">{wait.wait}</span>
              <span className="@sm:hidden">{wait.short}</span>
            </span>
          )}
          {live && !lead.unseen && rail.active && <RespondingDots />}
          {!live && (
            // 한정 문장은 작은 단(11)으로 선다: 12에서는 277px이라 지원하는 가장 좁은 폭(320, 칸 안쪽 272)에 전문이 못 든다. 11에서는
            // 254px라 에이전트 글이 0으로 양보한 자리(간격 8 포함 262)에 전문이 들어간다. 문장은 한 상수(`TURN_STALE_SENTENCE`)
            // 그대로다: 보이는 글과 읽히는 글이 달라지지 않는다. 더 긴 언어(영어 347px)는 폰 폭에서 두 줄로 선다(#8126): 두 줄(32)도 칸(36 · 44) 안이다.
            <span className="line-clamp-2 min-w-0 break-keep text-timestamp text-warn" data-testid="composer-working-stale">
              {staleSentence}
            </span>
          )}
        </button>
    </RailAgentsPopover>
  );
}

/**
 * 레일의 그림. 칸은 `rail`이 없어도 선다(높이 예약). 이 컴포넌트는 순수하다: 같은 입력이면 같은
 * 마크업이고, 시험이 이 마크업을 그대로 실제 브라우저에 올려 높이를 잰다.
 */
export function ActivityRailView({
  rail,
  everyone = rail,
  note = null,
  live,
  directory,
  channelId,
  shellRef,
  cometto = null,
  runs = [],
  children,
}: {
  /** 입력창 위에 서는 줄(`composerRail`). */
  rail: ActivityRail | null;
  /** 아직 부르는 중인 비서까지 든 줄. 그 가운데 먼저인 비서의 그림을 미리 푼다. */
  everyone?: ActivityRail | null;
  note?: RailNote | null;
  live: boolean;
  directory: Directory;
  channelId: string;
  shellRef?: Ref<HTMLDivElement>;
  runs?: readonly AgentRunProgress[];
  /** 줄 앞에 서는 코메토. `turn` 이 없으면 마지막 모습을 마치고 사라진다. `ended`는 진행을 읽어서 안 결과다. */
  cometto?: { memberId: string; turn: ComettoTurn | null; ended?: string } | null;
  /** 레일 줄 대신 서는 것(묻는 줄 · 방금 한 결정). 칸은 그대로다. */
  children?: ReactNode;
}) {
  const standing = cometto !== null && cometto.turn !== null;
  const lead = live && !standing && children == null ? rail?.lead : undefined;
  const member = lead && memberFor(directory, lead.memberId);
  const brand = railAssistantBrand(member);
  const assistant = !!brand && !!lead && (lead.active || lead.phase === "received" || lead.phase === "woken");
  const next = live && rail === null && children == null ? everyone?.lead : undefined;
  const nextMember = next && memberFor(directory, next.memberId);
  const nextBrand = railAssistantBrand(nextMember);
  return (
    <div
      ref={shellRef}
      // 누른 단추가 사라질 때 초점을 받는다.
      tabIndex={-1}
      className={cn(RAIL_SHELL_CLASS, "focus-visible:focus-ring", assistant && "max-sm:px-2")}
      data-testid="composer-working"
      data-state={children != null ? "asking" : rail === null ? "idle" : "active"}
      // 빈 칸은 자리만 잡는다: 넓은 창에서 대화가 그 뒤로 보인다(`composer-dock`).
      data-dock-bare={children == null && rail === null ? "" : undefined}
      data-live={live ? "" : undefined}
    >
      {cometto !== null && (
        // 좁은 칸의 묻는 줄에서는 물음이 먼저다: 원래 얼굴이 선다(`AskAgent`).
        <span className={cn("contents", children != null && "@max-md:hidden")}>
          <ComettoSpot
            key={channelId}
            turn={cometto.turn}
            ended={cometto.ended}
            coming={uuidEq(next?.memberId, cometto.memberId)}
            place="talk"
            face={standing ? <RespondingAvatar directory={directory} memberId={cometto.memberId} /> : null}
          />
        </span>
      )}
      <AssistantSpot key={channelId} agent={assistant ? lead : undefined} member={member} brand={brand}
        coming={next && nextMember && nextBrand ? { member: nextMember, brand: nextBrand, runId: next.runId } : undefined}
        runs={runs} visible={live && children == null && (assistant || rail === null)} />
      {children ??
        (rail !== null && (
          <RailLine rail={rail} everyone={everyone ?? rail} note={note} live={live} directory={directory} assistant={assistant} cometto={standing ? cometto.memberId : null} />
        ))}
      {lead?.unseen && <CallAgain lead={lead} runs={runs} />}
    </div>
  );
}

/** 결정한 뒤 결과 한 줄이 칸에 머무는 시간. */
const RECEIPT_MS = 4000;

const ASKING: ComettoTurn = { state: "awaiting_approval" };

/** 묻는 줄 머리의 에이전트. 일하는 에이전트가 있으면 누르면 목록이 열린다. */
function AskAgent({
  memberId,
  name,
  rail,
  directory,
  live,
  standing,
}: {
  memberId: string;
  name: string;
  rail: ActivityRail | null;
  directory: Directory;
  live: boolean;
  /** 줄 앞에 이 에이전트가 온몸으로 서 있다. */
  standing: boolean;
}) {
  const face = (
    <>
      <span className={cn("contents", standing && "@md:hidden")}>
        <MemberAvatar member={memberFor(directory, memberId) ?? null} size="sm" />
      </span>
      <span className="min-w-0 truncate text-body font-semibold text-ink @max-md:sr-only" title={name} data-testid="composer-ask-name">
        {name}
      </span>
    </>
  );
  const box = "flex h-full min-w-0 max-w-action shrink-0 items-center gap-2";
  if (rail === null) return <span className={box}>{face}</span>;
  return (
    <RailAgentsPopover rail={rail} live={live}>
      <Button type="button" variant="ghost" data-narrow-face="" data-testid="composer-ask-agent" className={cn(box, "justify-start rounded-sm px-0")}>
        {face}
      </Button>
    </RailAgentsPopover>
  );
}

/** 이 대화에서 마지막으로 열려 있던 일의 run id. 턴이 닫힌 뒤에도 남고, 대화를 옮기면 잊는다. */
function useLastRun(channelId: string, runId: string | undefined): string | undefined {
  const last = useRef<{ channelId: string; runId?: string }>({ channelId });
  if (last.current.channelId !== channelId) last.current = { channelId };
  last.current.runId = runId ?? last.current.runId;
  return last.current.runId;
}

/**
 * 낭독이 말할 일의 run id: 방금 시작했거나 방금 끝난 일. 에이전트가 여럿 앉은 대화에서는(#8097) 한 줄이 모두의 시작과 끝을 차례로 말해야 하고, 한 에이전트의
 * 끝이 아직 일하는 다른 에이전트의 말에 묻히면 안 된다. 에이전트가 하나면 그 하나의 일이다.
 */
function useSaidRun(channelId: string, turns: readonly AgentWorkingSignal[]): string | undefined {
  const seen = useRef<{ channelId: string; open: readonly string[]; said?: string }>({ channelId, open: [] });
  if (seen.current.channelId !== channelId) seen.current = { channelId, open: [] };
  const { open: before, said } = seen.current;
  const open = turns.flatMap((turn) => (turn.runId === undefined ? [] : [turn.runId.toLowerCase()]));
  const turned = open.find((id) => !before.includes(id)) ?? before.find((id) => !open.includes(id));
  seen.current = { channelId, open, said: turned ?? said };
  return seen.current.said;
}

/**
 * 1:1에서 소리 내어 읽을 한 마디(#8126). 시작할 때 한 번, 끝날 때 한 번이다: 단계가 바뀔 때마다 끼어들지 않는다(지금 단계는 줄의 이름이 늘 말한다).
 * 스레드 판이 같은 일을 읽는 동안에는 말하지 않는다.
 */
function useProgressSaid(
  turn: AgentWorkingSignal | undefined,
  run: AgentRunProgress | undefined,
  nameOf: (memberId: string) => string,
  word: string
): string {
  const formatMessage = useFormatMessage();
  const aloud = useSpokenThoughtRuns();
  const runId = turn?.runId ?? run?.id;
  if (runId === undefined || aloud.has(runId.toLowerCase())) return "";
  if (turn === undefined) {
    if (run === undefined || isOpenRunPhase(run.phase)) return "";
    const facts = serverFactsOf(run);
    const word = run.phase === "timed_out" ? runPhaseLabel(facts, formatMessage) : requestWord(requestBundleState({ ...runBundleSnapshot(run), run }), formatMessage);
    return `${nameOf(run.agentMemberId)} ${word}`;
  }
  return word ? nameOf(turn.memberId) + " · " + word : "";
}

/** 옆 자리 · 이름 알약 · 입력창 줄이 같은 원장과 낭독 순서를 쓴다. 단둘일 때는 보이는 승인도 상태와 이동 경로로 남긴다. */
export function useChannelActivity(channelId: string, directory: Directory, live: boolean, alone: boolean, peerId?: string) {
  const formatMessage = useFormatMessage();
  const signals = useAgentWorkingSignals();
  const nowMs = useTickingNow(hasChannelTurn(signals, channelId) && live);
  const approvalWaits = useApprovalWaits();
  const visibleThoughtRuns = useVisibleThoughtRuns();
  const visibleCards = useVisibleRequestCards();
  const runs = useChannelRuns(channelId);
  const runOf = (id: string | undefined) => (id === undefined ? undefined : runs.find((run) => uuidEq(run.id, id)));
  // 에이전트를 부르는 요청은 대화 가운데의 줄이 묻는다(#8126). 진행 저장소에서 올라온 그 부름의 대기 턴도 입력창 위에 세우지 않는다.
  const allAsks = useChannelAsks(channelId);
  const agentCallRunIds = new Set(
    allAsks.flatMap((ask) => (ask.agentCall && ask.runId ? [ask.runId.toLowerCase()] : []))
  );
  const asks = allAsks.filter((ask) => !ask.agentCall && (!peerId || uuidEq(ask.agentMemberId, peerId)));
  // 원장이 진행보다 먼저 오면 그 물음의 문장과 자격을 모른다. 다음 박자(30초)를 기다리지 않고 진행을 한 번 당겨 읽는다.
  const unread = asks.flatMap((ask) => (ask.unread ? [ask.approvalId] : [])).join();
  useEffect(() => {
    if (unread !== "") nudgeRunProgress(channelId);
  }, [unread, channelId]);
  const nameOf = (memberId: string) =>
    agentLabel(memberNameParts(directory, memberId, unknownAgentName(formatMessage)));
  // 승인 원장이 레일보다 이긴다(#3738): 이 채널에서 사람을 기다리는 카드가 있으면 그 에이전트는 승인 대기다.
  const turns = applyApprovalWaits(
    agentTurnsInChannel(signals, channelId, nowMs),
    channelId,
    approvalWaits,
    nowMs
  ).filter((turn) => (!peerId || uuidEq(turn.memberId, peerId)) && (turn.runId === undefined || !agentCallRunIds.has(turn.runId.toLowerCase())));
  const inView = (id: string | undefined) => id !== undefined && visibleCards.has(id.toLowerCase());
  /** 승인을 기다리는 이 일을 1:1의 승인 카드가 화면에서 다 보이게 묻고 있다(#8126). */
  const askedInView = (turn: AgentWorkingSignal) => {
    if (turn.state !== "awaiting_approval") return false;
    const run = runOf(turn.runId);
    const approvalId = run === undefined ? undefined : run.approvalId ?? runBundleSnapshot(run)?.approvalId;
    return inView(approvalId) || asks.some((ask) => uuidEq(ask.runId, turn.runId) && inView(ask.approvalId));
  };
  const livenessFor = useAgentLivenessLookup(turns.filter(turn => turn.state !== "awaiting_approval").map(turn => turn.memberId));
  const rail = activityRail(
    turns.filter((turn) => {
      const runId = turn.runId?.toLowerCase();
      return runId === undefined || !(visibleThoughtRuns.has(runId) || inView(runId) || (!peerId && askedInView(turn)));
    }),
    (memberId) => memberNameParts(directory, memberId, unknownAgentName(formatMessage)),
    nowMs,
    {
      formatMessage,
      livenessFor,
      // 답하는 자리는 묻는 줄 하나다: 레일 줄과 목록은 누구를 기다리는지만 말한다.
      approvalWordFor: (memberId) => {
        const theirs = asks.filter((ask) => uuidEq(ask.agentMemberId, memberId));
        const first = theirs[0];
        if (first === undefined || theirs.some((ask) => ask.mine)) return formatMessage("sidebar.now.stepWaiting");
        if (first.deciderMemberId === undefined) return approvalWaitingLine(formatMessage);
        const decider = memberFor(directory, first.deciderMemberId)?.displayName;
        // 결정할 사람이 관리자가 아닌데 이름도 못 풀면 「관리자」를 세우지 않는다.
        return decider === undefined ? formatMessage("sidebar.now.stepWaiting") : approvalWaitingLine(formatMessage, decider);
      },
    }
  );

  // 이 대화의 코메토. 마지막 모습은 **제 일**이 무엇으로 끝났는지 묻는다: 옆에 앉은 다른 에이전트의 끝이 아니다(#8097).
  const resident = directory.members.find(wearsCometto);
  const residentTurn = turns.find((turn) => uuidEq(turn.memberId, resident?.id ?? ""));
  const lastRun = runOf(useLastRun(channelId, residentTurn?.runId));
  const spokenTurns = alone ? turns : turns.filter(turn => railAssistantBrand(memberFor(directory, turn.memberId)));
  const saidId = useSaidRun(channelId, spokenTurns);
  const saidTurn = spokenTurns.find(turn => uuidEq(turn.runId, saidId)) ?? spokenTurns.find(turn => turn.runId === undefined);
  const progressSaid = useProgressSaid(saidTurn, runOf(saidId), nameOf, rail?.agents.find(agent => uuidEq(agent.memberId, saidTurn?.memberId))?.word ?? "");

  const standing = composerRail(rail, formatMessage);
  const railNote = alone && live && standing !== null ? railNoteOf(standing, runOf(standing.lead.runId), nowMs, formatMessage) : null;
  return { rail, standing, railNote, runs, turns, nowMs, inView, asks, nameOf, progressSaid, resident, residentTurn, lastRun };
}

/**
 * 컴포저가 꽂는 레일. 이 채널의 열린 턴을 읽어 코어 모델로 한 줄을 만든다.
 *
 * 시계(`useTickingNow`)는 **이 컴포넌트 안에** 있다: 컴포저 전체가 매초 다시 그려지지 않는다.
 * 낡은 신호를 걷어내고, 바깥 비서가 부름을 가져가지 않은 지 3분이 되면 같은 줄에서 다시 부를 수 있게 한다.
 *
 * `reserved`: 에이전트가 있는 채널이라 칸을 미리 잡는가(컴포저가 폼 여백을 맞추려고 같은 판정을
 * 쓴다). 에이전트가 없는 채널에 턴이 생기는 드문 경우에도 줄은 선다.
 */
export function ComposerActivityRail({
  channelId,
  directory,
  reserved,
  live,
  alone = false,
}: {
  channelId: string;
  directory: Directory;
  reserved: boolean;
  live: boolean;
  /** 답이 대화에 바로 서는 곳이다(#8126 · #8097): 하는 일을 말하는 줄이 이것 하나다. */
  alone?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const { rail: everyone, standing: rail, railNote, runs, inView, asks, nameOf, progressSaid, resident, residentTurn, lastRun } =
    useChannelActivity(channelId, directory, live, alone);

  // ---- 내가 답할 물음 (#8066) ------------------------------------------------------------------------------------------------
  const shellRef = useRef<HTMLDivElement>(null);
  const shownId = useRef<string | null>(null);
  /** 결정이 서버에 나가 있는 물음. 답이 오기 전에 원장이 먼저 거둬도 눌린 단추를 치우지 않는다. */
  const [held, setHeld] = useState<{ ask: ChannelAsk; more: number } | null>(null);
  const [receipt, setReceipt] = useState<{ channelId: string; text: string; elsewhere: boolean } | null>(null);
  const invalidateApprovals = useInvalidateApprovals();
  // 부른 글 아래 장(#8075)이나 1:1의 승인 카드(#8126)가 화면에 다 보이면 그 물음은 거기서 답한다: 같은 물음이 두 자리에 서지 않는다.
  const elsewhere = asks.filter((ask) => !inView(ask.runId) && !inView(ask.approvalId));
  const lead = held !== null && uuidEq(held.ask.channelId, channelId) ? held : leadAsk(elsewhere, shownId.current);
  // 새 물음은 어느 자리에 섰든 한 번 읽어 준다.
  const spoken = lead ?? leadAsk(asks, null);
  useEffect(() => {
    shownId.current = lead?.ask.approvalId ?? null;
  });
  useEffect(() => {
    if (receipt === null) return;
    const timer = setTimeout(() => setReceipt(null), RECEIPT_MS);
    return () => clearTimeout(timer);
  }, [receipt]);

  function onSettled(outcome: DecisionOutcome) {
    if (shellRef.current?.contains(document.activeElement)) shellRef.current.focus();
    setReceipt({
      channelId,
      text: decisionNote(outcome, formatMessage).text,
      elsewhere: outcome.kind === "superseded",
    });
    invalidateApprovals();
    nudgeRunProgress(channelId);
  }

  // 결과 한 줄은 다음 물음에 자리를 내준다. 다른 곳에서 먼저 끝난 결정만 남는다: 내가 누른 것과 다르게 끝났을 수 있다.
  const note =
    receipt !== null && uuidEq(receipt.channelId, channelId) && held === null && (receipt.elsewhere || lead === null)
      ? receipt.text
      : null;
  // 칸을 잡지 않은 대화에서는 부르는 동안에도 칸이 서지 않는다. 낭독만 한다.
  const bare = !reserved && rail === null && lead === null && note === null;
  if (bare && everyone === null) return null;
  const askName = lead === null ? "" : nameOf(lead.ask.agentMemberId);
  // 내 답을 기다리는 물음이 코메토의 것이면 그 물음이 지금 하는 일이다.
  const asksMe = resident !== undefined && lead !== null && uuidEq(lead.ask.agentMemberId, resident.id);
  const doing = asksMe ? ASKING : uuidEq(rail?.lead.memberId, resident?.id ?? "") && lead === null && live
    ? residentTurn ?? null
    : null;
  return (
    <>
      {!bare && <ActivityRailView
        rail={rail}
        everyone={everyone}
        runs={runs}
        note={railNote}
        live={live}
        directory={directory}
        channelId={channelId}
        shellRef={shellRef}
        cometto={
          resident === undefined
            ? null
            : { memberId: resident.id, turn: doing, ended: lastRun === undefined || isOpenRunPhase(lastRun.phase) ? undefined : lastRun.phase }
        }
      >
        {note !== null ? (
          <span className="min-w-0 truncate text-meta text-ink-muted" title={note} data-testid="composer-ask-receipt">
            {note}
          </span>
        ) : lead !== null ? (
          <RailAskLine
            ask={lead.ask}
            more={lead.more}
            viewOnly={alone}
            agent={
              <AskAgent
                memberId={lead.ask.agentMemberId}
                name={askName}
                rail={everyone}
                directory={directory}
                live={live}
                standing={asksMe}
              />
            }
            onSettled={onSettled}
            onBusyChange={(busy) => setHeld(busy ? lead : null)}
          />
        ) : undefined}
      </ActivityRailView>}
      {/* 물음이 서고 결정이 끝난 것을 한 번씩 읽어 준다. 1:1에서는 일의 시작과 끝도 여기서 읽는다. */}
      <span role="status" className="sr-only" data-testid="composer-ask-announce">
        {note ??
          (spoken === null
            ? progressSaid
            : formatMessage("timeline.ask.lineLabel", {
                name: nameOf(spoken.ask.agentMemberId),
                question: spoken.ask.question ?? formatMessage("timeline.requestBundle.approvalRequest"),
              }))}
      </span>
    </>
  );
}
