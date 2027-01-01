import { Bot, Hash, Lock, SquarePen, UserPlus } from "lucide-react";
import { avatarIdentity, defaultIdentityFace } from "@momo/core/features/workspace/avatar";
import type { RosterMember } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { COMETTO_FACE_PX, ComettoFace } from "@/features/onboarding/guide/ComettoFace";
import { Avatar } from "./MessageRow";
import type { ChannelIntroView } from "./channelIntro";

// Leading-row intro grammar from buzz desktop ChannelIntroBlock.tsx
// (Apache-2.0): one component for the empty surface and the virtualized first
// row, so the first message lands below it without a remount. House tokens,
// density, and copy; not a file-level port.

// Reading this as: message timeline (channel intro leading row) for internal
// team users on web+Tauri, density 7/10, motion 2/10.

/** 코메토와의 빈 대화인가. 관리자가 사진을 올렸으면 다른 자리처럼 그 사진이 선다. */
function meetsCometto(peer: RosterMember | null): boolean {
  const identity = avatarIdentity(peer, typeof location === "undefined" ? null : location.origin);
  return defaultIdentityFace(peer, identity, COMETTO_FACE_PX.empty) !== null;
}

function IntroIcon({
  intro,
  empty,
  peer,
}: {
  intro: ChannelIntroView;
  empty: boolean;
  peer: RosterMember | null;
}) {
  if (intro.surface === "dm" && empty && meetsCometto(peer)) {
    // 아직 아무 글도 없는 코메토와의 대화만 온몸으로 맞는다(#8179). 글이 생기면 다른 대화와 같은 얼굴이다.
    return (
      <span aria-hidden="true" data-testid="message-channel-intro-icon">
        <ComettoFace expression="idle" size="empty" />
      </span>
    );
  }
  if (intro.surface === "dm") {
    return (
      <span aria-hidden="true" data-testid="message-channel-intro-icon">
        <Avatar member={peer} />
      </span>
    );
  }
  const Icon = intro.icon === "lock" ? Lock : Hash;
  return (
    <span
      aria-hidden="true"
      data-testid="message-channel-intro-icon"
      // DS2-6: 손으로 그린 테두리 칸 대신 판 위에 뜬 흰 칸(rest). 판(다크
      // canvas-mid)보다 밝은 --surface라 테두리 없이 선다(시안 A 카드 문법).
      className="flex size-8 items-center justify-center rounded-md bg-surface text-ink shadow-sm"
    >
      <Icon className="size-4" />
    </span>
  );
}

export function ChannelIntroBlock({
  intro,
  empty,
  peer,
  hideWriteAction = false,
  companion = false,
  onWrite,
  onAddMember,
  onConnectAgent,
}: {
  intro: ChannelIntroView;
  /** Message count is 0: keep the empty-channel test ids the gates already use. */
  empty: boolean;
  peer?: RosterMember | null;
  /** While the welcome stage is the leading invitation, hide the write CTA. */
  hideWriteAction?: boolean;
  companion?: boolean;
  onWrite?: () => void;
  onAddMember?: () => void;
  onConnectAgent?: () => void;
}) {
  const run = (kind: "write" | "add-member" | "connect-agent") => {
    if (kind === "write") onWrite?.();
    else if (kind === "add-member") onAddMember?.();
    else onConnectAgent?.();
  };
  const actions = empty
    ? intro.actions.filter((action) => !(hideWriteAction && action.kind === "write"))
    : [];

  return (
    <div
      // 좌우 16은 메시지 행과 같은 선이다. 넓은 창에서는 타임라인 띠가 8을 더해
      // 판의 머리·컴포저와 같은 24 선에 선다(`timeline-inset`, DS2-6).
      className="flex w-full flex-col items-start gap-3 px-4 py-6"
      data-testid={empty ? "timeline-empty" : "message-channel-intro"}
      data-channel-intro=""
      data-empty-kind={intro.surface}
    >
      {!companion && <IntroIcon intro={intro} empty={empty} peer={peer ?? null} />}
      <h2
        title={intro.title}
        className={cn(
          "max-w-full truncate text-display font-medium",
          intro.isAgent ? "text-agent" : "text-ink"
        )}
      >
        {intro.title}
      </h2>
      {intro.body !== "" && (
        <p className="max-w-pane-md break-keep whitespace-pre-wrap text-body text-ink-muted">
          {intro.body}
        </p>
      )}
      {actions.length > 0 ? (
        <div className="flex max-w-pane-md flex-wrap items-stretch gap-2">
          {actions.map((action) => {
            const ActionIcon =
              action.kind === "write" ? SquarePen : action.kind === "connect-agent" ? Bot : UserPlus;
            const isWrite = action.kind === "write";
            return (
              <Button
                key={action.kind}
                type="button"
                size="sm"
                variant={isWrite ? "default" : "outline"}
                onClick={() => run(action.kind)}
                data-testid={
                  isWrite
                    ? "timeline-empty-primary"
                    : action.kind === "connect-agent"
                      ? "timeline-empty-connect-agent"
                      : "timeline-empty-secondary"
                }
                data-action-kind={action.kind}
                // 폰 폭(<600)에서 빈 채널의 1급 CTA라 tap-target(44)을 단다.
                // size="sm"의 h-control-sm(28)은 툴바용이고, h-auto/py-2로 유도한
                // 36은 컨트롤 축 밖이다. 높이는 이름 있는 축 h-control(32).
                className="h-control tap-target gap-2"
              >
                <ActionIcon aria-hidden="true" className="size-4" />
                {action.label}
              </Button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
