import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  Headphones,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  PhoneOff,
  RotateCw,
} from "lucide-react";
import { uuidEq, type Huddle } from "@momo/core/lib/api";
import { huddleParticipantSummary } from "@momo/core/features/huddles/huddleModel";
import { channelLabel, memberFor } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/design/ui/popover";
import { Tooltip } from "@/design/ui/tooltip";
import { HUDDLE_PANEL_MOTION } from "@/design/motion";
import { cn } from "@/design/lib/cn";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useOffline } from "@/features/common/useOffline";
import { channelPath } from "@/features/inbox/anchor";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { HuddleMicMenu } from "./HuddleMicMenu";
import { HuddlePanelContent } from "./HuddlePanel";
import { formatHuddleElapsed } from "./huddleElapsed";
import {
  useOptionalHuddleSession,
  type HuddleSessionValue,
  type HuddleSessionView,
} from "./huddleSession";

// =============================================================================
// 떠 있는 허들 줄 (#2764, 시안 3 S11 · 시안 19 U3 확정, ADR-0122 증보 D-H3).
//
// 통화가 있는 동안 사이드바 아래 · 프로필 줄 바로 위에 한 장이 선다. 어느 채널 · 화면을 보고 있어도 남아서,
// 채널을 옮겨도 통화가 이어진다는 사실을 눈으로 보이고 그 자리에서 마이크 · 나가기를 쓰게 한다. 채널 이름을
// 누르면 그 채널로 돌아간다. 통화가 없으면(허들이 없는 서버 포함) 아무것도 그리지 않는다.
//
// 상태는 다섯이다: 연결 중(취소) · 참가 중 · 다시 연결 중(warn, LiveKit Reconnecting) · 듣기만(마이크 거부 ·
// 없음, 「마이크 허용」이 다시 켜기를 시도) · 오프라인(소리는 이어지고 나가기는 눌린다). 초록은 살아 있다는
// 신호에만, 빨강은 나가기에만 쓴다. 그릇은 같은 자리의 연결 카드 · 알림 멈춤 줄과 같은 문법이다
// (`glass band-surface`: 띠가 있는 테마에서도 글자 역할이 흰 면 쪽으로 돌아온다).
//
// 펼치기 단추는 줄 위로 참가자 판(#2765, `HuddlePanel.tsx`)을 연다: Esc로 닫으면 초점이 단추로 돌아오고,
// 바깥을 누르면 닫히며 누른 자리가 초점을 가져간다. 판은 줄에 붙어 있어서 다른 채널을 보는 동안에도 통화가 열린 채널의 판이다.
// =============================================================================

export { formatHuddleElapsed };

const MAX_FACES = 3;

type BarState = "connecting" | "joined" | "reconnecting" | "listenOnly" | "offline";

const STATE_KEYS = {
  connecting: "huddles.bar.connecting",
  joined: "huddles.bar.joined",
  reconnecting: "huddles.bar.reconnecting",
  listenOnly: "huddles.bar.listenOnly",
  offline: "huddles.bar.offline",
} as const satisfies Record<BarState, PlainMessageKey>;

function barState(view: HuddleSessionView, offline: boolean): BarState {
  if (view.phase === "connecting") return "connecting";
  if (view.phase === "reconnecting") return "reconnecting";
  if (offline) return "offline";
  if (view.listenOnly) return "listenOnly";
  return "joined";
}

/** 지난 시간은 이 글자만 1초마다 다시 그린다(줄 전체 · 공급자는 시계를 갖지 않는다). */
function HuddleBarMeta({
  huddle,
  stateKey,
  tone,
}: {
  huddle: Huddle | null;
  stateKey: PlainMessageKey;
  tone: "muted" | "warn";
}) {
  const formatMessage = useFormatMessage();
  const [now, setNow] = useState(() => Date.now());
  const ticking = huddle !== null;
  useEffect(() => {
    if (!ticking) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [ticking]);
  const state = formatMessage(stateKey);
  return (
    <span
      className={cn(
        "truncate text-meta",
        tone === "warn" ? "text-warn" : "text-ink-muted"
      )}
      data-numeric
      data-testid="huddle-bar-meta"
    >
      {huddle
        ? formatMessage("huddles.bar.meta", {
            elapsed: formatHuddleElapsed(now - huddle.startedAtMs),
            state,
          })
        : state}
    </span>
  );
}

function HuddleBarFaces({
  huddle,
  workspaceId,
}: {
  huddle: Huddle;
  workspaceId: string;
}) {
  const formatMessage = useFormatMessage();
  const { directory } = useDirectory(workspaceId);
  const summary = huddleParticipantSummary(huddle);
  const shown = huddle.participants.slice(0, MAX_FACES);
  const more = huddle.participants.length - shown.length;
  if (huddle.participants.length === 0) return null;
  return (
    <span className="flex shrink-0 items-center" data-testid="huddle-bar-faces">
      {/* 얼굴은 장식이고 참가자 한 줄 요약이 낭독을 진다(채널 머리의 칩과 같은 문장). */}
      <span className="sr-only">
        {formatMessage(summary.key, summary.values as never)}
      </span>
      {shown.map((participant, index) => (
        <MemberAvatar
          key={participant.memberId}
          member={memberFor(directory, participant.memberId) ?? null}
          size="sm"
          className={cn("ring-2 ring-surface", index > 0 && "-ms-2")}
        />
      ))}
      {more > 0 && (
        <span
          aria-hidden="true"
          className="ms-1 text-meta text-ink-muted"
          data-numeric
          data-testid="huddle-bar-more"
        >
          {formatMessage("huddles.bar.moreFaces", { count: more })}
        </span>
      )}
    </span>
  );
}

function HuddleBarCard({
  view,
  call,
  leaving,
  onExited,
}: {
  view: HuddleSessionView;
  call: HuddleSessionValue;
  leaving: boolean;
  onExited: () => void;
}) {
  const { workspaceId, session } = useSession();
  const offline = useOffline();
  const formatMessage = useFormatMessage();
  const channels = useChannels(workspaceId);
  const { directory } = useDirectory(workspaceId);
  const channel = [...channels.groups.channels, ...channels.groups.dms].find(
    (candidate) => uuidEq(candidate.id, view.channelId)
  );
  const name = channel
    ? channelLabel(formatMessage, channel, directory, session.member.id)
    : formatMessage("huddles.bar.region");
  const title = channel && channel.kind !== "dm" ? `#${name}` : name;
  const state = barState(view, offline);
  const warn = state === "reconnecting";
  const busy = call.busy;
  const notice =
    call.notice && uuidEq(call.notice.channelId, view.channelId)
      ? call.notice.key
      : null;
  const microphoneLabel = formatMessage(
    view.muted ? "huddles.control.microphoneOn" : "huddles.control.microphoneOff"
  );
  const leaveLabel = formatMessage("huddles.control.leave");
  const openLabel = formatMessage("huddles.bar.openPanel");
  const href = channelPath(view.channelId);
  const [panelOpen, setPanelOpen] = useState(false);
  useEffect(() => {
    if (leaving) setPanelOpen(false);
  }, [leaving]);

  return (
    <Popover
      open={panelOpen && !leaving}
      onOpenChange={(next) => {
        if (!leaving) setPanelOpen(next);
      }}
    >
    <PopoverAnchor asChild>
    <section
      aria-label={formatMessage("huddles.bar.region")}
      data-testid="huddle-bar"
      data-state={state}
      data-leaving={leaving || undefined}
      onAnimationEnd={(event) => {
        if (leaving && event.target === event.currentTarget) onExited();
      }}
      className={cn(
        "mt-2 flex flex-col gap-2 rounded-lg p-2 text-ink shadow-lg",
        warn ? "band-surface border border-line bg-warn-soft" : "glass band-surface",
        leaving ? "pointer-events-none motion-float-exit" : "motion-float-enter"
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-control-sm shrink-0 items-center justify-center rounded-md",
            warn ? "bg-surface text-warn" : "bg-ok-soft text-ok"
          )}
        >
          {state === "connecting" ? (
            <Loader2 className="size-4 spinner-busy" />
          ) : warn ? (
            <RotateCw className="size-4" />
          ) : (
            <Headphones className="size-4" />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <Link
            to={href}
            className="truncate rounded-sm text-label font-semibold underline decoration-line-strong underline-offset-2 press focus-visible:focus-ring"
            data-testid="huddle-bar-channel"
          >
            {title}
          </Link>
          <HuddleBarMeta
            huddle={state === "connecting" ? null : view.huddle}
            stateKey={STATE_KEYS[state]}
            tone={warn ? "warn" : "muted"}
          />
        </span>
        {state !== "connecting" && view.huddle && (
          <HuddleBarFaces huddle={view.huddle} workspaceId={workspaceId} />
        )}
      </div>

      {state === "connecting" ? (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={call.cancel}
            data-testid="huddle-bar-cancel"
          >
            {formatMessage("common.action.cancel")}
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          {view.listenOnly ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled
                aria-label={formatMessage("huddles.control.microphoneOn")}
                className="text-ink-muted"
                data-testid="huddle-bar-microphone"
              >
                <MicOff aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                busy={busy === "microphone"}
                onClick={() => void call.toggleMicrophone()}
                data-testid="huddle-bar-allow-microphone"
              >
                {formatMessage("huddles.bar.allowMicrophone")}
              </Button>
            </>
          ) : (
            <>
              <span
                className="flex shrink-0 rounded-sm border border-line-strong"
                data-testid="huddle-bar-mic-cluster"
              >
                <Tooltip label={microphoneLabel} side="top">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    busy={busy === "microphone"}
                    onClick={() => void call.toggleMicrophone()}
                    aria-label={microphoneLabel}
                    aria-pressed={view.muted}
                    className="size-control rounded-none rounded-s-sm text-ink-muted"
                    data-testid="huddle-bar-microphone"
                  >
                    {view.muted ? (
                      <MicOff aria-hidden="true" />
                    ) : (
                      <Mic aria-hidden="true" />
                    )}
                  </Button>
                </Tooltip>
                <HuddleMicMenu
                  selectedDeviceId={view.microphoneDeviceId}
                  gainPercent={view.microphoneGainPercent}
                  busy={busy === "device"}
                  disabled={busy !== null}
                  split
                  side="top"
                  triggerTestId="huddle-bar-mic-devices"
                  onSelectDevice={(deviceId) =>
                    void call.setMicrophoneDevice(deviceId)
                  }
                  onGainChange={call.setMicrophoneGain}
                />
              </span>
              <Tooltip label={openLabel} side="top">
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={openLabel}
                    className="text-ink-muted data-[state=open]:bg-surface-hover data-[state=open]:text-ink"
                    data-testid="huddle-bar-expand"
                  >
                    <Maximize2 aria-hidden="true" />
                  </Button>
                </PopoverTrigger>
              </Tooltip>
            </>
          )}
          <span className="flex-1" />
          <Tooltip label={leaveLabel} side="top">
            <Button
              type="button"
              variant="destructive"
              size="icon"
              busy={busy === "leave"}
              onClick={() => void call.leave()}
              aria-label={leaveLabel}
              data-testid="huddle-bar-leave"
            >
              <PhoneOff aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      )}
      {notice && (
        <p className="text-meta text-ink-muted" data-testid="huddle-bar-notice">
          {formatMessage(notice)}
        </p>
      )}
      <span className="sr-only" role="status">
        {formatMessage(STATE_KEYS[state])}
      </span>
    </section>
    </PopoverAnchor>
    {view.huddle && (
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        motion={HUDDLE_PANEL_MOTION}
        aria-label={formatMessage("huddles.panel.title", { channel: title })}
        data-testid="huddle-panel-surface"
        className="popover-fit flex w-pane max-h-pane-md-fit flex-col"
      >
        <HuddlePanelContent
          view={view}
          call={call}
          title={title}
          selfMemberId={session.member.id}
          directory={directory}
        />
      </PopoverContent>
    )}
    </Popover>
  );
}

/**
 * 셸의 허들 공급자 밖(사이드바만 그린 시험 등)에서는 아무것도 그리지 않는다. 통화가 끝나면 마지막 모습으로
 * 사라짐(180)을 마친 뒤 내려간다.
 */
export function HuddleBar() {
  const call = useOptionalHuddleSession();
  const live = call?.session ?? null;
  const reduced = usePrefersReducedMotion();
  const [last, setLast] = useState<HuddleSessionView | null>(live);
  useEffect(() => {
    if (live) setLast(live);
    else if (reduced) setLast(null);
  }, [live, reduced]);
  const view = live ?? last;
  if (!call || !view) return null;
  return (
    <HuddleBarCard
      view={view}
      call={call}
      leaving={live === null}
      onExited={() => setLast(null)}
    />
  );
}
