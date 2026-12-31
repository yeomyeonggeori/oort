import { useEffect, useState } from "react";
import { Headphones } from "lucide-react";
import { uuidEq, type Message } from "@momo/core/lib/api";
import {
  huddleDurationMinutes,
  huddleRecordLiveFacts,
  type HuddleRecord,
} from "@momo/core/features/huddles/huddleModel";
import { cn } from "@/design/lib/cn";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { MARKER_DIVIDER_PAD_CLASS } from "@/features/timeline/spacing";
import { formatHuddleElapsed } from "./HuddleBar";
import { HuddleJoinPill } from "./HuddleJoinPill";
import { useHuddleChannelSnapshot } from "./huddleChannelStore";
import { useOptionalHuddleSession } from "./huddleSession";

// =============================================================================
// 대화 안의 허들 기록 글 (#2766, 시안 19 U2 · U5 · U8, ADR-0122 증보 D-H5).
//
// 허들을 시작하면 서버가 채널에 system 글 하나를 쓴다(`props.kind = 'huddle'`). 이 글이 허들 스레드의 첫 글이고, 끝나면 **같은 글**의
// `props`가 고쳐진다(새 글을 쓰지 않는다 — 「끝난 기록 글은 하나」). 그래서 이 행은 두 모양을 한 글에서 낸다:
//   · 통화 중 — 카드: 시작한 사람 · 지난 시간 · 인원 · 얼굴 최대 셋 · 「참가」
//   · 끝남    — 한 줄: 「허들 · 32분 · 참가자 4」 + 얼굴
// 이 글의 수정은 사람의 편집이 아니다: `MessageRow`(「편집됨」 표지가 붙는 행)로 보내지 않고 `SystemLine`처럼 아바타 · 이름 · 시각 없이 그린다.
// 행 동작(반응 · 답글 · 고치기)의 대상도 아니므로 `data-testid`는 `timeline-message`가 아니라 `huddle-record`다(`SystemLine`과 같은 이유).
//
// **인원 · 얼굴 · 참가 가능 여부는 살아 있는 투영에서 읽는다.** 글의 `props`는 시작 때 쓴 값이고 끝날 때 채워지므로(`participant_count`는
// 서 있는 동안 갱신되지 않는다) 통화 중의 숫자를 거기서 읽으면 머리의 칩 · 사이드바와 다른 말을 한다. 같은 허들의 투영이 있으면(채널 머리가 읽은
// 것을 `huddleChannelStore`가 건넨다 — 같은 허들을 두 번 읽지 않는다) 그것이 정본이고, 없으면(다른 채널 · 아직 못 읽음 · 허들이 없는 서버)
// 글의 값으로 서되 **참가 단추는 서지 않는다**: 눌러서 무슨 일이 일어날지 모르는 단추를 그리지 않는다.
//
// 지난 시간은 허들이 선 때부터 센다(채널 머리 · 떠 있는 줄과 같은 기준). 이 글자만 1초마다 다시 그린다.
// =============================================================================

const MAX_FACES = 3;

function Faces({
  ids,
  total,
  directory,
  ringClass = "ring-pane",
}: {
  ids: readonly string[];
  /** 참가자 전체 수. 얼굴보다 많으면 「+N」으로 말한다. */
  total: number;
  directory: Directory;
  /** 얼굴 테두리 바탕색(카드 위는 `ring-surface`, 끝난 줄은 `ring-pane`). */
  ringClass?: "ring-surface" | "ring-pane";
}) {
  const formatMessage = useFormatMessage();
  const shown = ids.slice(0, MAX_FACES);
  const more = Math.max(0, total - shown.length);
  if (shown.length === 0) return null;
  return (
    <span className="flex shrink-0 items-center" data-testid="huddle-record-faces">
      {/* 얼굴은 장식이다: 인원은 옆의 글자가 말한다. 24px 얼굴이 -4px만 겹쳐 머리글자가 가려지지 않는다. */}
      {shown.map((id, index) => (
        <MemberAvatar
          key={`${id}-${index}`}
          member={memberFor(directory, id) ?? null}
          size="sm"
          className={cn("ring-2", ringClass, index > 0 && "-ms-1")}
        />
      ))}
      {more > 0 && (
        <span
          aria-hidden="true"
          className="ms-1 text-meta text-ink-muted"
          data-numeric
          data-testid="huddle-record-more"
        >
          {formatMessage("huddleSurface.record.moreFaces", { count: more })}
        </span>
      )}
    </span>
  );
}

/** 지난 시간. 카드가 서 있는 동안 1초마다 이 글자만 다시 그린다. */
function Elapsed({ startedAtMs }: { startedAtMs: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span data-numeric data-testid="huddle-record-elapsed">
      {formatHuddleElapsed(now - startedAtMs)}
    </span>
  );
}

export function HuddleRecordRow({
  message,
  record,
  directory,
}: {
  message: Pick<Message, "id" | "seq" | "channelId">;
  record: HuddleRecord;
  directory: Directory;
}) {
  const formatMessage = useFormatMessage();
  const call = useOptionalHuddleSession();
  const projection = useHuddleChannelSnapshot(message.channelId);
  const common = {
    "data-seq": message.seq,
    "data-message-id": message.id.toLowerCase(),
  } as const;

  if (record.state === "ended") {
    const minutes = huddleDurationMinutes(record.durationSeconds ?? 0);
    return (
      <div
        {...common}
        data-testid="huddle-record"
        data-huddle-state="ended"
        className={cn("@container flex px-4", MARKER_DIVIDER_PAD_CLASS)}
      >
        <div className="flex min-w-0 items-center gap-2 text-meta text-ink-muted">
          <Headphones aria-hidden="true" className="size-4 shrink-0" />
          <p className="min-w-0 break-keep" data-testid="huddle-record-line">
            {formatMessage("huddleSurface.record.ended", {
              minutes,
              count: record.participantCount,
            })}
          </p>
          <Faces
            ids={record.participantIds}
            total={record.participantCount}
            directory={directory}
          />
        </div>
      </div>
    );
  }

  const facts = huddleRecordLiveFacts(record, projection);
  const count = facts?.count ?? record.participantCount;
  const full = facts?.full ?? false;
  const faceIds = facts
    ? facts.huddle.participants.map((participant) => participant.memberId)
    : record.participantIds;
  const starter = record.startedBy ? memberFor(directory, record.startedBy) : undefined;
  const title = starter
    ? formatMessage("huddleSurface.record.started", { name: starter.displayName })
    : formatMessage("huddleSurface.record.startedUnknown");
  const inThisHuddle =
    (facts !== null && projection?.joined === true) ||
    (call?.session != null &&
      call.session.huddle != null &&
      uuidEq(call.session.huddle.id, record.huddleId) &&
      call.session.phase !== "connecting");
  // 참가 단추는 같은 허들의 살아 있는 투영이 있을 때만 선다(없는 기능은 말하지 않는다: 허들이 꺼진 서버 · 오프라인 · 끝난 허들은 0개).
  const canJoin =
    call !== null && facts !== null && projection?.offline !== true && projection?.locked !== true && !inThisHuddle;
  const joining =
    call?.busy === "start-or-join" &&
    call.session != null &&
    uuidEq(call.session.channelId, message.channelId) &&
    (call.session.huddle == null || uuidEq(call.session.huddle.id, record.huddleId));
  const hasFooterRow = faceIds.length > 0 || inThisHuddle || canJoin;

  return (
    <div
      {...common}
      data-testid="huddle-record"
      data-huddle-state="live"
      data-huddle-full={full || undefined}
      role="group"
      aria-label={formatMessage("huddleSurface.record.region")}
      className={cn("@container flex px-4", MARKER_DIVIDER_PAD_CLASS)}
    >
      {/* 시안 19 `.hrec` 세로 쌓임: 윗줄(아이콘 + 제목 · 작은 글) / 아랫줄(얼굴 + 참가 단추).
          기존 리듬 토큰으로 안쪽 8/12(`py-2 px-3`) · 간격 8(`gap-2`) · 모서리 14(`rounded-lg`) · 최대 폭 320(`max-w-pane`). */}
      <div
        data-testid="huddle-record-card"
        className="flex min-w-0 w-full max-w-pane flex-col gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-ink"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="flex size-control-sm shrink-0 items-center justify-center rounded-md bg-ok-soft text-ok"
          >
            <Headphones className="size-4" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span
              className="break-keep text-label font-semibold"
              data-testid="huddle-record-title"
            >
              {title}
            </span>
            <span className="text-meta text-ink-muted">
              <Elapsed startedAtMs={record.startedAtMs} />
              {" · "}
              <span data-numeric data-testid="huddle-record-count">
                {formatMessage(
                  full ? "huddleSurface.record.countFull" : "huddleSurface.record.count",
                  { count }
                )}
              </span>
            </span>
          </span>
        </div>
        {hasFooterRow ? (
          <div className="flex items-center gap-2" data-testid="huddle-record-footer">
            <Faces
              ids={faceIds}
              total={count}
              directory={directory}
              ringClass="ring-surface"
            />
            {inThisHuddle ? (
              <span
                className="ms-auto shrink-0 text-meta font-medium text-ok"
                data-testid="huddle-record-joined"
              >
                {formatMessage("huddleSurface.record.joined")}
              </span>
            ) : canJoin ? (
              <HuddleJoinPill
                testId="huddle-record-join"
                label={formatMessage(full ? "huddleSurface.full.sentence" : "huddles.control.join")}
                text={formatMessage(full ? "huddleSurface.full.sentence" : "huddleSurface.record.join")}
                busy={joining}
                locked={full}
                placement="card"
                className="ms-auto shrink-0"
                onClick={() => {
                  if (full || facts === null) return;
                  void call.startOrJoin(message.channelId, facts.huddle);
                }}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
