import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Hash, Loader2, Lock } from "lucide-react";
import { Button } from "@/design/ui/button";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { useSession } from "@/app/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { useChannels } from "@/features/workspace/useWorkspace";
import { removeChannelMember, uuidEq, type RosterMember } from "@momo/core/lib/api";
import {
  channelPlacement,
  placementFailure,
  placementReceipt,
  type PlacementAction,
} from "@momo/core/features/agents/channelPlacement";
import { normalizedId } from "@momo/core/features/agents/hubModel";
import { isTeamOutsideAgent, seatedLine, type SeatLineRef } from "@momo/core/features/hostedAgents/channelSeat";
import { SeatLineText } from "@/features/hostedAgents/OutsideSeatRow";
import { useSeating } from "@/features/hostedAgents/useChannelSeats";

// =============================================================================
// 채널 배치 (goal B5.3b, D-4). The half of onboarding that `POST …/agents` does
// not do: creating an agent mints an identity and joins it to nothing, so this
// is where an agent stops being a name in the roster and becomes reachable.
//
// Two design decisions worth naming:
//
//   * There is no capability probe in front of these two buttons, unlike the
//     profile editor above them. `POST/DELETE …/channels/{ch}/members` have no
//     side-effect-free sibling to ask, and inventing one (a speculative POST) is
//     worse than the honest failure: `placementFailure` answers a 404 by naming
//     BOTH things it can mean, so a press on a server without the endpoints
//     produces a sentence that is true rather than a retry loop.
//   * Removal confirms in place rather than in an AlertDialog. Same reason the
//     approval card gives: the guard the rule asks for is that no destructive
//     action fires on one unguarded click, and keeping the question in the row
//     keeps it next to the channel name it is about.
//
// 관리자가 팀의 바깥 에이전트를 채널에 앉히는 것은 그 채널의 허락이기도 하다(ADR-0162 증보 20, #8092). 그래서 채널을 고르면 거기서 무엇을
// 읽게 되는지가 단추 아래에 서고, 앉힌 뒤에는 그 자리에 서버의 답이 선다. 멤버 추가 창과 같은 함수, 같은 문장이다. 위의 띠에 두면 좁은
// 화면이나 채널이 많은 목록에서 누른 사람의 눈 밖에 선다.
// =============================================================================

function ChannelIcon({ kind }: { kind: string }) {
  return kind === "private" ? (
    <Lock className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
  ) : (
    <Hash className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
  );
}

export function AgentChannelsSection({
  agent,
  isAdmin,
  offline,
}: {
  agent: RosterMember;
  /** 앉히는 것이 허락이 되는 사람(공간 소유자 · 관리자). */
  isAdmin: boolean;
  offline: boolean;
}) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const channelsQuery = useChannels(workspaceId);
  const [addTarget, setAddTarget] = useState("");
  const [confirmingRemoval, setConfirmingRemoval] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  /** 바깥 에이전트를 앉힌 뒤 서버의 답. 다음 채널을 고르거나 내보내기를 누르면 내려간다. */
  const [seatAnswer, setSeatAnswer] = useState<{ channelId: string; line: SeatLineRef; place?: string } | null>(null);
  const seatLineRef = useRef<HTMLDivElement>(null);

  const placement = useMemo(
    () =>
      channelPlacement(
        agent,
        channelsQuery.groups.channels,
        channelsQuery.groups.dms
      ),
    [agent, channelsQuery.groups]
  );
  const { seat, reads } = useSeating(isAdmin && isTeamOutsideAgent(agent));
  const target = placement.available.find((channel) => uuidEq(channel.id, addTarget));
  const targetName = target?.name ?? "이름 없는 채널";
  /** 고른 채널에서 이 에이전트가 무엇을 읽게 되는지. 고르기 전에는 말할 채널이 없다. */
  const seatLine = target === undefined ? null : reads(agent, targetName);
  const shownLine = seatLine ?? seatAnswer?.line ?? null;
  /** 앉힌 채널이 위의 목록에 섰다. 목록이 한 줄 길어지며 답을 아래로 민다. */
  const landed = seatAnswer !== null && placement.present.some((channel) => uuidEq(channel.id, seatAnswer.channelId));
  // 모르고 누르지 않게, 단추가 화면 맨 아래에 걸려 있어도 그 아래의 한 줄까지 데려온다. 이미 보이면 움직이지 않는다.
  const says = shownLine !== null;
  useEffect(() => {
    if (says) seatLineRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [says, addTarget, landed]);

  const mutation = useMutation({
    mutationFn: async (input: {
      action: PlacementAction;
      channelId: string;
      channelName: string;
    }) => {
      if (input.action === "add") {
        return { ...input, approved: await seat(input.channelId, agent.id, agent) };
      }
      await removeChannelMember(workspaceId, input.channelId, agent.id);
      return { ...input, approved: null };
    },
    onSuccess: async ({ action, channelId, channelName, approved }) => {
      setError(null);
      setConfirmingRemoval(null);
      setAddTarget("");
      if (approved === null) {
        setReceipt(placementReceipt(action, agent.displayName, channelName));
      } else {
        // 바깥 에이전트가 정말 허락됐는지는 서버의 답만 안다.
        // 「처음 부를 때 한 번 물어요」는 채널을 말하지 않는다. 고르개는 이미 비어 있으니 앞에 붙인다.
        setSeatAnswer({ channelId, line: seatedLine(approved, channelName), ...(approved ? {} : { place: `#${channelName}` }) });
      }
      // The roster carries `channelIds`, so it is the row this edit changed.
      await client.invalidateQueries({ queryKey: ["roster", workspaceId] });
    },
    onError: (cause, input) => {
      setReceipt(null);
      setConfirmingRemoval(null);
      setError(placementFailure(formatMessage, input.action, cause));
    },
  });

  const busy = mutation.isPending;
  const pendingChannelId = busy ? mutation.variables?.channelId : undefined;

  return (
    <section
      className="flex flex-col gap-3 border-t border-line pt-4"
      data-testid="agent-hub-channels"
    >
      <div>
        <h3 className="text-body font-semibold text-ink">채널</h3>
        <p className="text-meta text-ink-muted">
          이 에이전트가 들어가 있는 채널이에요. 채널에 있어야 그 채널에서 멘션할
          수 있어요.
        </p>
      </div>

      {error && (
        <InlineBanner
          separator={false}
          message={error}
          actionLabel="닫기"
          onAction={() => setError(null)}
          testId="agent-hub-channels-error"
        />
      )}
      {receipt && (
        <InlineBanner
          tone="neutral"
          separator={false}
          message={receipt}
          actionLabel="닫기"
          onAction={() => setReceipt(null)}
          testId="agent-hub-channels-receipt"
        />
      )}

      {channelsQuery.isPending ? (
        <div role="status">
          <span className="sr-only">채널 목록을 불러오는 중이에요.</span>
          <Skeleton ready={false} rows={3} className="p-0" />
        </div>
      ) : channelsQuery.isError ? (
        <LoadFailureNote
          titleKey={CONNECTION_KEYS.loadAgentChannelsTitle}
          cause={loadCauseOf(channelsQuery.error)}
          onRetry={() => void channelsQuery.refetch()}
          separator={false}
          testId="agent-hub-channels-list-error"
        />
      ) : placement.present.length === 0 ? (
        <EmptyInvite
          headline="볼 수 있는 채널에는 아직 없어요"
          detail="채널에 넣으면 그 채널의 멤버들이 이 에이전트를 멘션할 수 있어요."
          testId="agent-hub-channels-empty"
        />
      ) : (
        <ul
          className="flex flex-col overflow-hidden rounded-md border border-line"
          data-testid="agent-hub-channel-list"
        >
          {placement.present.map((channel) => {
            const name = channel.name ?? "이름 없는 채널";
            const confirming = uuidEq(confirmingRemoval ?? undefined, channel.id);
            const rowBusy = busy && pendingChannelId === channel.id;
            return (
              <li
                key={normalizedId(channel.id)}
                className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2 last:border-b-0"
                data-testid="agent-hub-channel-row"
                data-channel-id={normalizedId(channel.id)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ChannelIcon kind={channel.kind} />
                  <span className="min-w-0 truncate text-body text-ink">
                    {name}
                  </span>
                </span>
                {confirming ? (
                  <span className="flex flex-wrap items-center gap-2">
                    {/* 이 단추는 채널 멤버십만 지운다. 에이전트 자체와 그 다이렉트 메시지는 남는다: 사이드바에 에이전트와의 대화가
                        계속 보이는 이유를 사람이 알 수 있게 말한다(#4252, 채널 내보내기 뒤에도 DM이 남아 혼동되던 문제). */}
                    <span className="break-keep text-meta text-ink">
                      내보내면 이 채널의 멘션이 더 이상 전달되지 않아요. 에이전트 자체와 다이렉트 메시지는 그대로 남아요.
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={rowBusy}
                      onClick={() => setConfirmingRemoval(null)}
                    >
                      취소
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      aria-busy={rowBusy || undefined}
                      onClick={() => {
                        if (!busy) {
                          mutation.mutate({
                            action: "remove",
                            channelId: channel.id,
                            channelName: name,
                          });
                        }
                      }}
                      data-testid="agent-hub-channel-remove-confirm"
                    >
                      {rowBusy && (
                        <Loader2 aria-hidden="true" className="spinner-busy" />
                      )}
                      {rowBusy ? "내보내는 중" : "내보내기 확정"}
                    </Button>
                  </span>
                ) : (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={offline || busy}
                    onClick={() => {
                      setError(null);
                      setReceipt(null);
                      setSeatAnswer(null);
                      setConfirmingRemoval(normalizedId(channel.id));
                    }}
                    data-testid="agent-hub-channel-remove"
                  >
                    내보내기
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {placement.unresolved > 0 && (
        <p className="text-meta text-ink-muted" data-testid="agent-hub-channels-unresolved">
          이 밖에{" "}
          <span data-numeric>{placement.unresolved.toLocaleString("ko-KR")}</span>
          개의 대화에 더 들어가 있어요. 회원님이 볼 수 없는 채널이거나 다이렉트
          메시지라 이름을 표시하지 않아요.
        </p>
      )}

      {!channelsQuery.isPending && !channelsQuery.isError && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!target || busy || offline || seatLine === "loading") return;
            setError(null);
            setReceipt(null);
            mutation.mutate({
              action: "add",
              channelId: target.id,
              channelName: targetName,
            });
          }}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label
              id="agent-hub-channel-add-label"
              htmlFor="agent-hub-channel-add"
              className="text-meta text-ink-muted"
            >
              채널에 추가
            </label>
            <ListboxSelect
              id="agent-hub-channel-add"
              aria-labelledby="agent-hub-channel-add-label"
              value={addTarget}
              disabled={offline || busy || placement.available.length === 0}
              onValueChange={(next) => {
                setAddTarget(next);
                setError(null);
                // 앞에 앉힌 답(「처음 부를 때 한 번 물어요」)이 새로 고른 채널의 말로 읽히지 않게 내린다.
                setReceipt(null);
                setSeatAnswer(null);
              }}
              placeholder={
                placement.available.length === 0
                  ? "추가할 수 있는 채널이 없어요"
                  : "채널 고르기"
              }
              options={placement.available.map((channel) => ({
                value: channel.id,
                // The private marker stays a word so the button text and the
                // option read the same.
                label: `#${channel.name ?? "이름 없는 채널"}${
                  channel.kind === "private" ? " (비공개)" : ""
                }`,
              }))}
              data-testid="agent-hub-channel-add"
            />
          </div>
          <Button
            type="submit"
            size="sm"
            disabled={offline || busy || addTarget === "" || seatLine === "loading"}
            aria-busy={busy && mutation.variables?.action === "add" ? true : undefined}
            aria-describedby={seatLine === null ? undefined : "agent-hub-channel-seat-line"}
            data-testid="agent-hub-channel-add-submit"
          >
            {busy && mutation.variables?.action === "add" && (
              <Loader2 aria-hidden="true" className="spinner-busy" />
            )}
            {busy && mutation.variables?.action === "add" ? "추가 중" : "채널에 추가"}
          </Button>
          {shownLine !== null && (
            <div id="agent-hub-channel-seat-line" ref={seatLineRef} className="w-full scroll-mb-4">
              <SeatLineText line={shownLine} place={seatLine === null ? seatAnswer?.place : undefined} />
            </div>
          )}
        </form>
      )}
    </section>
  );
}
