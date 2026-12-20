import { Headphones } from "lucide-react";
import { uuidEq, type Channel } from "@momo/core/lib/api";
import { channelActiveHuddleOf } from "@momo/core/features/huddles/huddleModel";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useHuddleChannelSnapshot } from "./huddleChannelStore";
import { useOptionalHuddleSession } from "./huddleSession";

/**
 * 사이드바 채널 줄 끝의 「통화 중」 표지 (#2766, 시안 19 U2): 초록 헤드폰 + 인원 수. 안 읽음 알약 앞에 선다.
 * 내가 이 채널의 통화에 붙어 있으면 `ok-soft` 그릇이 얹힌다(머리의 「참가 중」 칩 · 떠 있는 줄과 같은 말).
 *
 * 인원 · 존재 여부의 정본 순서:
 *   1. 내가 이 채널의 통화에 붙어 있으면(`joined`) 통화 세션(`session.huddle`) 인원을 먼저 쓴다(오래된 목록 캐시보다 우선).
 *   2. 지금 열려 있는 채널의 투영이 준비(`ready`)돼 있으면 그 투영(`projection.active`)이 정본이다. 허들이 끝나 `active`가 `null`이 되면
 *      목록 재조회를 기다리지 않고 표지를 바로 거둔다.
 *   3. 그 밖의 채널(또는 열린 채널이 아직 준비되기 전)만 채널 목록의 `active_huddle`을 쓴다. 없음 · `null` · 어긋난 모양은 아무것도 그리지 않는다.
 */
export function HuddleSidebarGlyph({
  channel,
}: {
  channel: Pick<Channel, "id" | "active_huddle" | "activeHuddle">;
}) {
  const formatMessage = useFormatMessage();
  const call = useOptionalHuddleSession();
  const projection = useHuddleChannelSnapshot(channel.id);
  const active = channelActiveHuddleOf(channel);
  const session = call?.session ?? null;
  const joined =
    session !== null && session.phase !== "connecting" && uuidEq(session.channelId, channel.id);
  const readyProjection = projection !== null && projection.status === "ready" ? projection : null;

  let count: number | null;
  if (joined) {
    count =
      session.huddle?.participants.length ??
      readyProjection?.active?.participants.length ??
      active?.participantCount ??
      null;
  } else if (readyProjection !== null) {
    if (readyProjection.active === null) return null;
    count = readyProjection.active.participants.length;
  } else {
    if (active === null) return null;
    count = active.participantCount;
  }

  const spoken =
    count === null
      ? formatMessage("huddles.control.live")
      : formatMessage(joined ? "huddleSurface.sidebar.joined" : "huddleSurface.sidebar.inCall", {
          count,
        });
  return (
    <span
      className={cn(
        "flex h-5 shrink-0 items-center gap-1 rounded-sm px-1 text-meta text-ok",
        joined && "bg-ok-soft"
      )}
      data-testid="sidebar-huddle"
      data-joined={joined || undefined}
    >
      <Headphones aria-hidden="true" className="size-3.5" />
      {count !== null && (
        <span aria-hidden="true" data-numeric data-testid="sidebar-huddle-count">
          {count}
        </span>
      )}
      <span className="sr-only">{spoken}</span>
    </span>
  );
}
