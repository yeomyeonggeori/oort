import { useEffect, type ReactNode } from "react";
import { Headphones, Loader2, RotateCw } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { IconButton } from "@/design/ui/icon-button";
import { channelHeaderControlClass } from "@/features/chat/channelHeaderControl";
import { InlineBanner } from "@/features/common/States";
import type { RealtimeHandle } from "@/lib/realtime";
import {
  huddleControlShown,
  huddleIsFull,
  huddleNamesTarget,
  huddleParticipantSummary,
} from "@momo/core/features/huddles/huddleModel";
import type { Huddle } from "@momo/core/lib/api";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { clearHuddleChannel, publishHuddleChannel } from "./huddleChannelStore";
import { HuddleJoinPill } from "./HuddleJoinPill";
import { useHuddle, type HuddleController } from "./useHuddle";
import { useRoomDoor } from "@/features/chat/roomDoor";
import { BlockedReason, useBlockedReason } from "@/features/common/BlockedReason";

/** 참가자 요약 한 줄(코어가 고른 틀과 값)을 지금 언어로 푼다. 칩의 낭독 · 참가 중 낭독 · 이름 글이 같은 한 줄을 읽는다. */
function useParticipantSummary(): (huddle: Huddle) => string {
  const formatMessage = useFormatMessage();
  return (huddle) => {
    const summary = huddleParticipantSummary(huddle);
    return formatMessage(summary.key, summary.values as never);
  };
}

/** 참가자 전원의 이름(쉼표로 이은 전문): 칩의 `title`과 이름 글의 `title`이 같은 글을 읽는다. */
function participantNames(huddle: Huddle): string {
  return huddle.participants
    .map((participant) => participant.displayName)
    .join(", ");
}

/**
 * 허들 칩: 점 + 낱말 + 인원수. 컨트롤 묶음 안에서 **고정 폭**이다 — 참가자 이름 글은 칩 밖, 제목 칸의 꼬리
 * (`HuddleHeaderNames`)로 옮겼다(#5184). 이름 글이 칩 안에 있을 때는 그 글 폭이 컨트롤 묶음의 기본 폭을 부풀려 제목이
 * 먼저 깎였고(1440에서 313/443px), 좁은 판에서는 컨트롤이 3줄로 접혔다. 이제 이름 글은 폭 0에서 시작해 **제목이 다 선 뒤
 * 남는 폭**만 받는다. 전문은 칩의 낭독(`sr-only`)과 `title`에 남는다.
 *
 * 말이 둘이다(시안 19 U1 · U8-5, #2766):
 *   · `live`   다른 사람이 연 허들이 서 있다 — 「통화 중 3」 (가득 차도 「통화 중 15」 그대로이고, 잠금 이유는 옆 알약이 말한다)
 *   · `joined` 내가 들어가 있다 — 「참가 중 4」 (마이크 · 나가기는 떠 있는 줄에 한 벌만 있다)
 * 인원수는 모든 폭에서 서고(옛 규칙은 폰 폭에서만 보였다), 참가 중의 칩은 머리가 좁아도 양보하지 않는다: 이제 머리에 다른 허들 컨트롤이
 * 없어 칩이 「지금 통화 중」을 말하는 유일한 표지다.
 */
type HuddleChipKind = "live" | "joined";

function HuddleChip({
  huddle,
  kind,
}: {
  huddle: Huddle | null;
  kind: HuddleChipKind;
}) {
  const names = huddle ? participantNames(huddle) : undefined;
  const formatMessage = useFormatMessage();
  const summaryOf = useParticipantSummary();
  const label = formatMessage(
    kind === "joined" ? "huddleSurface.chip.joined" : "huddles.control.live"
  );
  const count = huddle?.participants.length ?? null;
  return (
    <div
      className="head-chip flex h-control min-w-0 items-center gap-1 overflow-hidden rounded-sm bg-ok-soft px-2 text-meta"
      data-testid="huddle-live"
      data-huddle-chip={kind}
      title={names}
    >
      {/* `huddle`이 있으면 아래 `.sr-only`가 낱말 · 인원 · 참가자 전문을 한 번에 읽으므로, 보이는 낱말은 `aria-hidden`으로 두 번 읽힘을 막는다. */}
      <span
        aria-hidden={huddle !== null ? true : undefined}
        className="flex shrink-0 items-center gap-1 font-medium text-ok"
      >
        <span className="size-2 rounded-full bg-ok" aria-hidden="true" />
        {label}
      </span>
      {huddle && (
        <>
          <span className="sr-only">
            {formatMessage("huddleSurface.chip.summary", { label, count: count ?? 0 })}. {summaryOf(huddle)}
          </span>
          <span
            aria-hidden="true"
            className="shrink-0 text-ink-muted"
            data-numeric
            data-testid="huddle-participant-count"
          >
            {count}
          </span>
        </>
      )}
    </div>
  );
}

/**
 * 참가자 이름 글(「Nadia, 김도현 외 3명」): 제목 칸 꼬리(`channel-head-tail`)에 서는 장식 글이다. 칩이 같은 전문을 낭독하므로
 * 여기는 `aria-hidden`이고, 칸이 8rem보다 좁으면 조각이 아니라 통째로 숨는다(tokens.css `channel-head-names`).
 */
export function HuddleHeaderNames({
  huddle,
  offline,
}: {
  huddle: HuddleController;
  offline: boolean;
}) {
  const target = huddleNamesTarget(huddle, offline);
  const summaryOf = useParticipantSummary();
  if (target === null) return null;
  return (
    <span
      aria-hidden="true"
      className="channel-head-names text-meta text-ink-muted"
      data-testid="huddle-participants"
      // 말줄임된 이름 글 위에서도 전문이 뜬다(예전에는 이름이 칩 안에 있어 칩의 `title`이 떴다).
      title={participantNames(target)}
    >
      {summaryOf(target)}
    </span>
  );
}

function HuddleIconButton({
  testId,
  label,
  busy,
  disabled,
  dimmed,
  grouped,
  onClick,
  children,
}: {
  testId: string;
  label: string;
  busy?: boolean;
  disabled?: boolean;
  /** 지금은 쓸 수 없다: 흐리게 서고, 이름(`label`)이 까닭이다. */
  dimmed?: boolean;
  grouped?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  // 다른 머리 단추와 같은 문법이다(#4591 · #6680): 같은 클래스 함수와 디자인 시스템
  // 툴팁(아래 방향). 네이티브 `title`은 두지 않는다.
  const blocked = Boolean(busy || disabled || dimmed);
  return (
    <IconButton
      size={grouped ? "md" : "default"}
      label={label}
      tooltipSide="bottom"
      {...(dimmed ? { tooltipAlign: "end", tooltipMaxWidth: "reason" } : {})}
      onClick={() => {
        if (blocked) return;
        onClick();
      }}
      aria-busy={busy || undefined}
      aria-disabled={blocked || undefined}
      data-testid={testId}
      className={cn(channelHeaderControlClass({ grouped }), dimmed && "opacity-50")}
    >
      {children}
    </IconButton>
  );
}

export function HuddleHeaderState({
  workspaceId,
  channelId,
  realtime,
  offline,
  children,
}: {
  workspaceId: string;
  channelId: string;
  realtime: RealtimeHandle | null;
  offline: boolean;
  children: (huddle: HuddleController) => ReactNode;
}) {
  const huddle = useHuddle(workspaceId, channelId, realtime, offline);
  // 이 투영을 채널 밖 표면(타임라인의 기록 글 카드 · 셸의 단축키와 ⌘K)에 한 번 내놓는다(#2766): 같은 허들을 두 번 읽지 않는다.
  const { status, active, joined, refreshing } = huddle;
  const { locked } = useRoomDoor();
  useEffect(() => {
    publishHuddleChannel({ channelId, status, active, joined, offline, refreshing: refreshing ?? false, locked });
  }, [channelId, status, active, joined, offline, refreshing, locked]);
  useEffect(() => () => clearHuddleChannel(channelId), [channelId]);
  return children(huddle);
}

export function HuddleHeaderControl({
  huddle,
  offline,
  grouped = false,
}: {
  huddle: HuddleController;
  offline: boolean;
  grouped?: boolean;
}) {
  const busy = huddle.busy !== null;
  const formatMessage = useFormatMessage();
  const whyBlocked = useBlockedReason("huddleUnavailable");
  // 새 말을 할 수 없는 1:1에서는 흐리게만 선다. 이름은 그대로이고 까닭은 말하지 않는다(ADR-0241 D11).
  const { locked } = useRoomDoor();

  // 「아무것도 그리지 않는다」의 판단은 모델 한 곳이다(`huddleControlShown`): ChatShell이 그릇에 허들을 담을지 같은 판단으로 정한다.
  // 허들 없는 서버(unconfigured)는 여기서 걸러진다(아래 가지들은 다시 묻지 않는다).
  if (!huddleControlShown(huddle)) return null;

  // Audio and the REST projection are separate truth planes. Once audio joined,
  // the chip says so over every projection state, including a transient 500 or a later 503.
  //
  // 참가한 뒤 머리에는 「참가 중 N」 칩만 선다(시안 19 U1, 확정 3 · ADR-0122 증보 D-H3): 마이크 · 나가기는 떠 있는 줄(`HuddleBar`)에
  // 한 벌만 있다. 머리에도 두면 같은 컨트롤이 화면에 둘이라 어느 쪽이 켜진 것인지 읽히지 않고, 좁은 머리가 세 줄로 접혔다(#5184).
  if (huddle.joined) {
    return (
      <div
        className="head-group flex min-w-0 items-center justify-end gap-1"
        data-testid="huddle-surface"
      >
        <HuddleChip huddle={huddle.active} kind="joined" />
        <span className="sr-only" aria-live="polite">
          {busy ? formatMessage("huddles.control.busy") : ""}
        </span>
      </div>
    );
  }

  // 처음 읽기 표지도 시작 단추와 같은 바깥 크기(그릇 안 32px · 단독 34px)를 맞춰
  // 처음 읽기 → 준비 전환에서도 옆 컨트롤이 밀리지 않게 한다(#6468 · #6680).
  if (!offline && huddle.status === "loading") {
    return (
      <p
        className={
          grouped
            ? "flex size-control shrink-0 items-center justify-center rounded-md text-ink-muted"
            : "head-slot flex size-icon-button shrink-0 items-center justify-center rounded-md border border-transparent text-ink-muted"
        }
        aria-busy="true"
        data-testid="huddle-loading"
      >
        <Loader2 aria-hidden="true" className="spinner-busy size-4" />
        <span className="sr-only">{formatMessage("huddles.control.checking")}</span>
      </p>
    );
  }

  // 이 서버에 허들이 없다(unconfigured): 컨트롤도 배너도 없다 (goal B6). 위 `huddleControlShown`이 거른다.
  // 아래 배너 쪽에 같은 판단의 나머지 절반이 적혀 있다.

  if (!offline && huddle.status === "error") {
    return (
      <HuddleIconButton
        testId="huddle-error-retry"
        label={formatMessage("common.action.reload")}
        grouped={grouped}
        onClick={huddle.retry}
      >
        <RotateCw aria-hidden="true" className="size-4" />
      </HuddleIconButton>
    );
  }

  // 방이 가득 찼으면(15명, ADR-0122 증보 D-H14 · 시안 19 U8-5) 칩은 「통화 중 15」 그대로 두고,
  // 참가 알약 자리에 잠긴 알약(자물쇠 + 「가득 찼어요」)을 세운다. 서버 거절 문장도 같은 말이다(`HUDDLE_ERROR_KEYS.full`).
  // 끊긴 동안에는 선 허들도 지난 것이다: 「통화 중」이라 하지 않고 시작 단추만 흐리게 남긴다. 까닭은 가리키면 뜬다(#8126).
  const active = offline ? null : huddle.active;
  const full = active !== null && huddleIsFull(active.participants.length);
  return (
    <div
      className={cn("flex min-w-0 items-center justify-end gap-1", active && "head-group")}
      data-testid="huddle-surface"
    >
      {active ? (
        <>
          <HuddleChip huddle={active} kind="live" />
          <HuddleJoinPill
            testId="huddle-join"
            label={formatMessage(full ? "huddleSurface.full.sentence" : "huddles.control.join")}
            text={formatMessage(full ? "huddleSurface.full.sentence" : "huddleSurface.record.join")}
            busy={huddle.busy === "start-or-join"}
            locked={full || locked}
            onClick={() => void huddle.startOrJoin()}
          />
        </>
      ) : (
        // 준비된 채널(허들 없음)을 다시 읽는 동안에도 같은 크기 `<button>`과 아이콘 모양을 유지해
        // 깜빡임 · 자리 밀림 · 키보드 초점 떨어짐을 막고, 누름과 단축키만 조용히 막는다(#6468 · #6545).
        // 막힌 동안 가리킴 · 눌림 표시는 `aria-disabled` 변형이 끄고, 툴팁 · 낭독이 「허들 다시 확인 중」 까닭을 전한다.
        <HuddleIconButton
          testId="huddle-start"
          label={
            offline
              ? whyBlocked
              : formatMessage(
                  huddle.refreshing && huddle.busy !== "start-or-join"
                    ? "huddles.control.rechecking"
                    : "huddles.control.start"
                )
          }
          busy={!offline && (huddle.busy === "start-or-join" || Boolean(huddle.refreshing))}
          disabled={Boolean(huddle.refreshing)}
          dimmed={offline || locked}
          grouped={grouped}
          onClick={() => void huddle.startOrJoin()}
        >
          {!offline && huddle.busy === "start-or-join" ? (
            <Loader2 aria-hidden="true" className="size-4 spinner-busy" />
          ) : (
            // 허들의 아이콘은 헤드폰 하나다(ADR-0122 증보 D-H3): 채널 머리 · 떠 있는 줄이 같은 글리프를 쓴다.
            // 파형(AudioLines)은 「말하는 중」 보조 글리프 몫이라 시작 단추에 쓰지 않는다.
            <Headphones aria-hidden="true" className="size-4" />
          )}
        </HuddleIconButton>
      )}
      <span className="sr-only" aria-live="polite">
        {busy ? formatMessage("huddles.control.busy") : ""}
      </span>
    </div>
  );
}

export function HuddleHeaderBanner({
  huddle,
  offline,
}: {
  huddle: HuddleController;
  offline: boolean;
}) {
  const formatMessage = useFormatMessage();
  if (huddle.notice) {
    return (
      <InlineBanner
        message={formatMessage(huddle.notice)}
        testId="huddle-notice"
      />
    );
  }
  if (offline && huddle.joined) {
    return (
      <InlineBanner
        tone="neutral"
        message={<BlockedReason frame="huddleJoined" />}
        testId="huddle-joined-offline"
      />
    );
  }
  // 허들에 들어가 있지 않으면 끊김은 띠로 말하지 않는다(#8126): 머리의 단추가 흐려지고 까닭을 말한다.
  if (offline) return null;
  // 없는 기능은 말하지 않는다 (goal B6, SKILL §5 / capability 게이트).
  //
  // 이 자리에는 "허들 미구성: 이 서버에서는 음성 허들을 사용하지 않습니다."라는
  // 중립 배너가 있었다. 한 번 읽으면 새로울 것이 없는 문장인데 **모든 채널의
  // 헤더 아래에 영구히** 서 있었고, 폰에서는 그 한 줄이 타임라인 높이의 6%를
  // 가져갔다. 그리고 실서버에서는 이 상태가 아니라 `error`로 판정되어 빨간
  // 배너였다 — 없는 기능을 장애라고 말한 것이다(huddleModel.isHuddleUnsupportedStatus).
  //
  // 지원하지 않는 표면은 접는다. 사람이 여기서 할 수 있는 일이 없고, 할 수 있는
  // 일이 생기는 조건(운영자가 LiveKit을 구성)은 이 채널 헤더가 아니라 운영
  // 문서에 있다. 시작/참가를 눌렀는데 서버가 503을 답하는 경우는 여전히 문장을
  // 받는다(HUDDLE_ERROR_KEYS.unconfigured): 그때는 사람이 방금 무언가를 했고,
  // 답이 없으면 눌린 것인지조차 알 수 없다.
  if (huddle.status === "unconfigured") return null;
  if (huddle.status === "error") {
    return (
      <InlineBanner
        message={formatMessage("huddles.control.loadFailed")}
        testId="huddle-error"
      />
    );
  }
  return null;
}
