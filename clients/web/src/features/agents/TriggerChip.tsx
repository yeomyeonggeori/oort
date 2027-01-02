import { useContext } from "react";
import { Ban, CircleDot, CircleX, Clock, Hand, ShieldQuestion, type LucideIcon } from "lucide-react";
import { uuidEq, type AgentRunProgress } from "@momo/core/lib/api";
import { unknownAgentName } from "@momo/core/features/agents/turnCopy";
import {
  callingSentence,
  triggerChipFaces,
  triggerChip,
  type TriggerChip,
  type TriggerChipKind,
  type TriggerChipMark,
} from "@momo/core/features/agents/triggerChip";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { cn } from "@/design/lib/cn";
import { CHIP_CLASS } from "@/features/common/chip";
import { TRIGGER_CHIP_CLASS, TRIGGER_CHIP_TONE_CLASS } from "./triggerChipClasses";
import { memberNameParts, type Directory } from "@/features/workspace/useWorkspace";
import { RequestCardAsks } from "./requestCardStore";
import { runBundleSnapshot } from "@momo/core/features/timeline/requestBundle";

// =============================================================================
// 에이전트를 부른 메시지의 상태 칩 (#4619, #4577 권장 B).
//
//   이도현 오후 3:07  →  [가져감]  →  [● 작업 중]     [◷ 시간 초과]  [✕ 실패]
//
// **아직 아무도 받지 않은 동안에는 칩이 없다**(#8092, owner 2027-01-02): 내 글 옆에는 시간만 선다. 부르는 중인 것은 화면을 못 보는 사람에게만 글 안의
// 문장으로 남긴다(`MessageCallingNote`).
//
// 에이전트를 부른 사람의 메시지 머리 줄(시각 옆)에 **크기가 고정된** 칩 하나가 선다. 예전의 문장 행
// (「받았어요 → 깨우는 신호 보냄 → 가져감 → …」)을 대신한다. 누가 불렀든 선다(planner 결정 2). 한 낱말이라
// 상태가 바뀌어도 줄의 높이도 칩의 폭도 변하지 않는다.
//
// **성공으로 끝나면 칩이 사라진다**(#5382): 코어 `triggerChip`이 null을 돌려주면 `MessageTriggerChip`은 아무것도 그리지 않는다.
// 칩 자리가 비어도 머리 줄은 그대로다 — 칩이 있는 줄의 모양(`MESSAGE_HEAD_CHIP_CLASS`: 줄바꿈 없음, 시각은 줄지 않음)은
// 칩의 유무가 아니라 **그 메시지에 run이 있느냐**(`hasRunChip`)가 정하므로, 칩이 지는 순간 이름·시각이 다시 흘러가지 않는다.
// 칩은 줄 가운데(`self-center`)에 앉아 줄 높이를 정하지 않으므로 지고 나서도 줄 높이는 같다.
//
// ## 크기 고정은 어떻게
//
// 칩 폭을 숫자로 못 박지 않고 **가장 넓은 낱말에 맞춘다**: 가능한 모든 (낱말, 표지) 조합을 같은
// 격자 칸에 겹쳐 두고 지금 것만 보이게 한다(나머지는 `invisible`, `aria-hidden`). 칩의 폭은 어느
// 낱말이 서 있든 가장 넓은 조합의 폭이고, 낱말이 번역으로 길어져도 따라간다(7개 언어, ADR-0213).
// 높이는 칩 기하(`CHIP_CLASS`)가 정한다. 시험이 실제 엔진에서 낱말을 갈아 끼우며 폭·높이를 잰다.
//
// ## 두 모양: 낱말 칩과 아이콘 칩
//
// 낱말 칩이 기본이다. 자리가 모자라면 같은 칩이 **아이콘만** 남긴다(낱말은 보조기술 이름·툴팁으로 남는다):
//   - 머리 줄이 좁을 때(`@max-sm`, 줄 자신의 폭 < 24rem): 이름이 칩 때문에 잘리지 않게. 머리 줄은 줄바꿈이
//     없으므로(`MESSAGE_HEAD_CHIP_CLASS`) 칩이 클수록 이름이 줄어든다.
//   - 머리 줄이 없는 **이어지는 행**(같은 사람의 연속 메시지)의 거터: 시각이 서는 그 자리에 선다(`GutterTriggerChip`).
//     거터(32px + 행 여백 16px)에 낱말은 들어가지 않는다.
// 아이콘 칩은 글자 없이 모양만으로 상태가 갈려야 해서 낱말 칩에 없던 표지도 하나씩 갖는다
// (`MarkGlyph`). 그릇 높이는 낱말 칩과 같다: 폭 0으로 접은 낱말이 줄 상자의 높이를 지킨다.
//
// ## 낱말과 모양
//
// 낱말과 상태 판정은 코어 `triggerChip`이 정한다(레일과 같은 낱말). 모양은 색에만 기대지 않는다:
// 점(작업 중)·시계(시간 초과·신호 소실)·가위표(실패, 위험 톤). 시계는 경고
// 톤이다. 서버가 일을 끝내지
// 못한 것은 오류가 아니라서(ADR-0132) 위험 톤·가위표는 서버가 `failed`로 끝낸 것에만 쓴다. 그릇은 칩 그릇 규칙
// (`chipVessel.test`)의 셋(`muted/warn/danger-soft`)만 쓴다(초록 `ok` 그릇은 성공의 칩이 없어져 이 칩에서 쓰지 않는다).
//
// 칩은 요청 묶음(승인 카드)을 알 때만 눌리는 단추다(눌러도 갈 곳이 없는 단추를 세우지 않는다). 거터의 칩은
// 눌리지 않는다: 행에 포인터가 오면 그 자리가 시각으로 바뀌므로(아래) 누를 수 있는 단추를 거기 둘 수 없다.
// =============================================================================

/** 승인을 기다리는 칩의 두 낱말: 내가 답할 것 · 남이 답할 것. */
const APPROVAL_WORD_KEYS = ["timeline.ask.needsReply", "sidebar.now.stepWaiting"] as const;

function Face({ word, mark }: { word: string; mark: TriggerChipMark }) {
  return (
    <span className="inline-flex items-center justify-center gap-1 whitespace-nowrap">
      {mark === "dot" && <span aria-hidden="true" className="size-1 rounded-full bg-warn" />}
      {mark === "clock" && <Clock aria-hidden="true" className="size-3" />}
      {mark === "cross" && <CircleX aria-hidden="true" className="size-3" />}
      {mark === "ban" && <Ban aria-hidden="true" className="size-3" />}
      {word}
    </span>
  );
}

/**
 * 아이콘 칩의 글리프: 상태가 **모양으로** 갈린다. 낱말 칩에서 표지가 없던 둘(가져감·승인 대기)도 여기서는
 * 하나씩 갖는다 — 글자 없는 빈 칩은 상태를 말하지 못하므로. 가져감은 손, 승인 대기는 사람에게 묻는 방패(작업 카드가 쓰는 그것), 작업 중은 속이 찬 원(원 안의 점).
 * 모두 lucide다(§2.8: 손으로 그린 `<svg>`는 예외 목록 밖이면 `iconSystem.test`가 붉다). 상태 원 둘(작업 중·오류)은
 * 같은 원 계열이라 한 가족으로 읽힌다.
 */
const MARK_GLYPH: Record<TriggerChipKind, LucideIcon> = {
  claimed: Hand,
  // SVG 대체 요소가 다른 글리프와 같은 기준선·줄 높이를 지켜요.
  working: CircleDot,
  approval: ShieldQuestion,
  timed_out: Clock,
  failed: CircleX,
  declined: Ban,
  expired: Clock,
};

function MarkGlyph({ kind }: { kind: TriggerChipKind }) {
  const Glyph = MARK_GLYPH[kind];
  return <Glyph aria-hidden="true" className="size-3" />;
}

/**
 * 아이콘만 서는 층. `title`이 낱말을 툴팁으로 남긴다.
 *
 * 구조가 낱말 층의 `Face`와 **같은 모양**이다(격자 칸 → 줄 상자 안의 `inline-flex`): 줄 상자의 높이는 이 모양이 같을
 * 때만 같다(칩 높이 20 대 18을 실제 엔진에서 쟀다). 글리프는 한 변 12의 상자에 가운데로 앉아 점(8)과 아이콘(12)이
 * 같은 폭이 되고, 폭 0으로 접어 둔 **낱말 하나**(`w-0 overflow-hidden`)가 글꼴의 줄 높이를 낱말 칩과 같게 지킨다
 * (영폭 공백은 한글 글꼴의 줄 높이를 끌어오지 않는다). 글자는 보이지도 읽히지도 않는다.
 */
function MarkLayer({ chip, className }: { chip: TriggerChip; className: string }) {
  return (
    <span
      aria-hidden="true"
      title={chip.word}
      data-testid="trigger-chip-mark"
      className={cn("col-start-1 row-start-1", className)}
    >
      <span className="col-start-1 row-start-1 justify-self-center">
        <span className="inline-flex items-center justify-center whitespace-nowrap">
          <span className="inline-flex size-3 items-center justify-center">
            <MarkGlyph kind={chip.kind} />
          </span>
          <span className="w-0 overflow-hidden" data-testid="trigger-chip-mark-height">
            {chip.word}
          </span>
        </span>
      </span>
    </span>
  );
}

/**
 * 칩의 그림. 순수하다: 같은 입력이면 같은 마크업이고, 시험이 이 마크업을 그대로 실제 브라우저에
 * 올려 크기를 잰다.
 *
 * `variant`: `word`(기본)는 낱말 칩이고 `@container` 조상이 좁으면 아이콘만 남는다. `mark`는 처음부터
 * 아이콘 칩이다(거터). `reserve`가 거짓이면 격자에 다른 낱말을 겹치지 않는다(폭이 고정되지 않는다):
 * 스레드 요약 줄처럼 칩이 서고 지는 것이 이웃 글자를 움직이지 않는 자리에서만 쓴다.
 */
export function TriggerChipView({
  chip,
  variant = "word",
  reserve = true,
  onOpenBundle,
}: {
  chip: TriggerChip;
  variant?: "word" | "mark";
  reserve?: boolean;
  onOpenBundle?: (opener: HTMLButtonElement) => void;
}) {
  const formatMessage = useFormatMessage();
  // 내가 답할 차례면 「응답 필요」의 색이다(#8107). 남을 기다리는 승인은 경고 톤 그대로다.
  const mine = chip.kind === "approval" && chip.word === formatMessage(APPROVAL_WORD_KEYS[0]);
  const className = cn(CHIP_CLASS, TRIGGER_CHIP_CLASS, mine ? "bg-signal-soft text-signal-text" : TRIGGER_CHIP_TONE_CLASS[chip.tone]);
  const current = `${chip.word}|${chip.mark}`;
  const faces =
    variant === "mark" ? (
      <MarkLayer chip={chip} className="inline-grid" />
    ) : (
      <>
        <span className="col-start-1 row-start-1 inline-grid @max-sm:hidden">
          <span className="col-start-1 row-start-1 justify-self-center" data-testid="trigger-chip-word">
            <Face word={chip.word} mark={chip.mark} />
          </span>
          {reserve &&
            triggerChipFaces(formatMessage, APPROVAL_WORD_KEYS.map((key) => formatMessage(key))).filter((face) => `${face.word}|${face.mark}` !== current).map((face) => (
              <span
                key={`${face.word}|${face.mark}`}
                aria-hidden="true"
                className="invisible col-start-1 row-start-1 justify-self-center"
                data-testid="trigger-chip-ghost"
              >
                <Face word={face.word} mark={face.mark} />
              </span>
            ))}
        </span>
        <MarkLayer chip={chip} className="hidden @max-sm:inline-grid" />
      </>
    );
  if (variant === "word" && onOpenBundle !== undefined) {
    return (
      <button
        type="button"
        data-testid="trigger-chip"
        data-kind={chip.kind}
        data-row-action=""
        aria-label={`${chip.label} ${chip.kind === "approval" ? "결정 보기" : "요청 스레드 열기"}`}
        onClick={(event) => onOpenBundle(event.currentTarget)}
        // 누를 수 있는 면적만 4px씩 키운다(`after`): 20px 칩이 머리 줄에 끼어 있어 칩 자체를 키우면 행 높이가 변한다.
        // 28px로 WCAG 2.5.8의 24 바닥(웹 인라인 컨트롤)을 지키고, 그려지는 칩과 줄 높이는 그대로다.
        className={cn(className, "relative after:absolute after:-inset-1", "press hover:opacity-80 focus-visible:focus-ring")}
      >
        {faces}
      </button>
    );
  }
  return (
    <span
      role="img"
      aria-label={chip.label}
      data-testid="trigger-chip"
      data-kind={chip.kind}
      data-variant={variant}
      className={className}
    >
      {faces}
    </span>
  );
}

/** 한 메시지가 일으킨 run들 → 칩. 칩에 올릴 run이 없으면 null이다. 칩은 경과를 말하지 않으므로 도는 시계가 필요 없다. */
function useTriggerChip(runs: readonly AgentRunProgress[], directory: Directory): TriggerChip | null {
  const formatMessage = useFormatMessage();
  const fallbackName = unknownAgentName(formatMessage);
  return triggerChip(
    runs,
    (memberId) => memberNameParts(directory, memberId, fallbackName),
    Date.now(),
    {
      formatMessage,
      // 「승인 필요」는 누를 수 없는 말이라 웹에서 걷었다(#8066 · #8075): 내가 답할 것과 남을 기다리는 것을 가른다.
      approvalWordFor: (run) => formatMessage(APPROVAL_WORD_KEYS[runBundleSnapshot(run)?.canDecide === true ? 0 : 1]),
    }
  );
}

/** 아직 아무도 받지 않은 부름을 화면 읽기에만 남긴다(#8092). 눈으로 읽는 사람에게는 이름 알약이 말한다. */
export function MessageCallingNote({ runs, directory }: { runs: readonly AgentRunProgress[]; directory: Directory }) {
  const formatMessage = useFormatMessage();
  const fallbackName = unknownAgentName(formatMessage);
  const said = callingSentence(runs, (memberId) => memberNameParts(directory, memberId, fallbackName), formatMessage);
  return said === undefined ? null : <span className="sr-only" data-testid="message-calling">{said}</span>;
}

/** 머리 줄(이름 · 시각 옆)의 칩. 좁은 줄에서는 아이콘만 남는다. 모든 run이 성공이면 칩이 없다(null). */
export function MessageTriggerChip({
  runs,
  directory,
  onOpenBundle,
}: {
  runs: readonly AgentRunProgress[];
  directory: Directory;
  onOpenBundle?: (opener: HTMLButtonElement, runIds: readonly string[]) => void;
}) {
  const formatMessage = useFormatMessage();
  const chip = useTriggerChip(runs, directory);
  const asks = useContext(RequestCardAsks);
  if (chip === null) return null;
  const selectedRun = runs.find((run) => chip.runIds.includes(run.id));
  const bundle = selectedRun ? runBundleSnapshot(selectedRun) : undefined;
  // 입력창 위 줄과 같은 물음을 읽는다: 카드 글이 가린 글이면 거기서 이미 「가린 글」이다.
  const question = asks.find((ask) => uuidEq(ask.approvalId, bundle?.approvalId))?.question ?? bundle?.intent;
  const namedChip = question && selectedRun ? { ...chip, label: `${memberNameParts(directory, selectedRun.agentMemberId, unknownAgentName(formatMessage)).name} ${chip.word}: ${question}` } : chip;
  return (
    <TriggerChipView
      chip={namedChip}
      {...((bundle || chip.kind === "approval") && onOpenBundle ? { onOpenBundle: (opener: HTMLButtonElement) => onOpenBundle(opener, chip.runIds) } : {})}
    />
  );
}

/**
 * 머리 줄이 없는 **이어지는 행**의 칩 (#4619 planner 결정 2). 같은 사람의 연속 메시지에는 이름·시각 줄이 없어
 * 칩이 설 머리가 없다. 그 행의 시각이 서는 거터 칸(hover하면 시각이 서는 그 자리)에 아이콘 칩을 둔다.
 * 거터의 부모는 이미 `relative`이고 시각이 `absolute`로 거터 밖까지 흘러나가듯 이 칩도 `absolute`라서 **행의
 * 높이도 본문의 자리도 한 픽셀 움직이지 않는다**. 거터는 칩 하나가 서기엔 충분하다(칩 28px < 거터 32px).
 *
 * 행에 포인터가 오거나 포커스가 들어오면 이 칩은 **시각에 자리를 내준다**(`group-hover:opacity-0`): 같은 자리에
 * 서는 두 글자를 겹쳐 두면 둘 다 못 읽는다. hover가 없는 기기에서는 칩을 세우지 않는다(`tokens.css`의
 * `[data-row-chip]`): 칩을 걷어 그 자리의 시각을 볼 몸짓이 없다. 그 기기에서는 이어지는 행의 시각도 서지 않는다(#5624 M2,
 * 같은 분 묶음에서 그 값은 늘 머리 시각과 같다) — 그 행의 상태는 입력창 레일과 예외 줄이 말한다.
 */
export function GutterTriggerChip({
  runs,
  directory,
}: {
  runs: readonly AgentRunProgress[];
  directory: Directory;
}) {
  const chip = useTriggerChip(runs, directory);
  if (chip === null) return null;
  return (
    <span
      data-row-chip=""
      className={cn(
        // `pointer-events-none`: 행에 포인터가 오면 이 칩은 시각에 자리를 내준다(opacity 0). 숨은 칩이 시각 위의 최상단으로
        // 남으면 시각에 포인터를 올릴 때 칩의 툴팁이 뜬다(design-review r1 Nitpick). 거터 칩은 어차피 눌리지 않는다.
        "pointer-events-none absolute right-0 top-px",
        "transition-opacity group-hover:opacity-0 group-focus-within:opacity-0",
        // 움직임을 줄여 달라고 한 사람에게는 페이드도 움직임이다.
        "motion-reduce:transition-none"
      )}
    >
      <TriggerChipView chip={chip} variant="mark" />
    </span>
  );
}

/**
 * 스레드 요약 줄(「답글 N개 · 마지막 …」) 곁의 「작업 중」 칩 (#4619 E). 같은 모델·같은 칩이다. 루트 메시지가 일으킨 run에만
 * 서고(누가 불렀든), 답글이 일으킨 run은 진행 읽기에 루트 id가 없어 닿지 못한다.
 * 일이 **진행 중**(가져감·작업 중)일 때만 선다: 끝난 일의 실패는 머리 줄의 칩이 말하고(성공은 칩이 없다, #5382),
 * 이 줄은 「이 스레드에서 지금 에이전트가 일하는 중」만 말한다. 누르는 것이 아니다. 폭은 고정하지 않는다
 * (`reserve={false}`): 이 줄의 칩은 맨 끝이라 서고 져도 이웃 글자가 움직이지 않는다.
 */
export function ThreadWorkChip({
  runs,
  directory,
}: {
  runs: readonly AgentRunProgress[];
  directory: Directory;
}) {
  const chip = useTriggerChip(runs, directory);
  if (chip === null || (chip.kind !== "working" && chip.kind !== "claimed")) return null;
  return (
    // 답글 줄보다 커지지 않게 한다: 칩의 글 상자가 WebKit에서 답글 줄보다 0.5px 높아, 일이 시작하고 끝날 때마다 아래 글이 움직였다.
    <span className="-my-1 flex" data-testid="thread-work-chip">
      <TriggerChipView chip={chip} reserve={false} />
    </span>
  );
}
