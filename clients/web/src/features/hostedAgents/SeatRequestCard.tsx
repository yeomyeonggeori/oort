import { Link, useInRouterContext } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { hostedSeatRequestsQueryKey } from "@momo/core/features/hostedAgents/api";
import { useWorkConfirmations } from "@/features/inbox/useWorkConfirmations";
import { Button } from "@/design/ui/button";
import { Ban, Check, Clock, type LucideIcon } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import type { HostedSeatRequestStatus } from "@momo/core/features/hostedAgents/seatRequest";
import { hostedSeatCardModel, type HostedSeatRequestCard } from "@momo/core/features/hostedAgents/seatRequestCard";
import { GONE_AGENT_LABEL_KEY, missingMemberLabelKey } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { Message } from "@momo/core/lib/api";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { MARKER_DIVIDER_PAD_CLASS } from "@/features/timeline/spacing";
import { memberFor, rosterQueryKey, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useOwnHostedSeatRequests } from "./seatRequests";

// =============================================================================
// 채널의 「추가 요청」 카드 (#7204, 시안 E-1a5 · 2판 T-10, ADR-0162 증보 13 PX2 · ADR-0229 R97). 결정 단추는 없다.
//
// 판정 · 보는 사람별 갈래는 코어(`hostedSeatRequestCard` · `hostedSeatCardModel`)가 들고, 이 부품은 그리기와 명부의 이름만 맡는다.
// 결정된 카드는 서버가 고친 상태를 쓴다. 대기 중에는 요청한 사람만 자기 목록을 읽는다.
// 이 글도 누가 한 말이 아니라서 행 동작이 붙지 않는다(`HuddleRecordRow`와 같은 이유로 testid 가 `timeline-message`가 아니다).
// =============================================================================

const STATUS: Record<HostedSeatRequestStatus, { key: PlainMessageKey; Icon: LucideIcon | null; tone: string }> = {
  pending: { key: "hostedAgents.entry.waiting", Icon: Clock, tone: "text-ink-muted" },
  approved: { key: "hostedAgents.entry.statusApproved", Icon: Check, tone: "text-ok" },
  declined: { key: "hostedAgents.entry.statusDeclined", Icon: Ban, tone: "text-ink-muted" },
  withdrawn: { key: "hostedAgents.entry.statusWithdrawn", Icon: null, tone: "text-ink-muted" },
  cancelled: { key: "hostedAgents.entry.statusCancelled", Icon: null, tone: "text-ink-muted" },
};

function Row({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 gap-3 px-3 py-1" data-testid={testId}>
      <dt className="w-action-sm shrink-0 break-keep text-meta text-ink-muted">{label}</dt>
      <dd className="min-w-0 flex-1 break-keep break-words text-label">{children}</dd>
    </div>
  );
}

function SeatInboxLink({ id }: { id: string }) {
  const { seats, isError } = useWorkConfirmations();
  const t = useFormatMessage();
  if (isError || !seats.some(row => row.seatRequestId === id)) return null;
  return (
    <Button asChild variant="ghost" size="sm" className="self-start">
      <Link to={`/inbox?filter=task&seat=${id}`}>{t("hostedAgents.seat.inbox")}</Link>
    </Button>
  );
}

export function SeatRequestCard({
  message,
  card,
  directory,
}: {
  message: Pick<Message, "id" | "seq">;
  card: HostedSeatRequestCard;
  directory: Directory;
}) {
  const formatMessage = useFormatMessage();
  const { session, workspaceId } = useSession();
  const client = useQueryClient();
  const inRouter = useInRouterContext();
  const viewerMemberId = session.member.id;
  const agent = memberFor(directory, card.agentMemberId);
  const requester = memberFor(directory, card.requestedByMemberId);
  const askedFor = useRef("");
  useEffect(() => {
    const id = `${workspaceId}:${viewerMemberId}:${card.agentMemberId}`;
    if (agent || askedFor.current === id) return;
    askedFor.current = id;
    void client.refetchQueries({ queryKey: rosterQueryKey(workspaceId), type: "active" }, { cancelRefetch: false });
  }, [agent, card.agentMemberId, client, workspaceId, viewerMemberId]);
  const names = {
    agentName: agent?.status === "deleted" ? formatMessage(GONE_AGENT_LABEL_KEY)
      : agent?.displayName || formatMessage("hostedAgents.entry.agentLabel"),
    agentHandle: agent?.handle ?? "",
    requesterName: requester?.displayName ?? formatMessage(missingMemberLabelKey(directory)),
  };
  // 누가 요청한 사람인지는 코어 모형이 가른다 — 그 답이 「요청한 사람」일 때만 내 요청 목록을 읽는다.
  const asRequester =
    hostedSeatCardModel({ card, viewerMemberId, ownRequests: undefined, names }).viewer === "requester";
  const own = useOwnHostedSeatRequests(asRequester ? card.connectionId : null);
  const ownRequests = own.data?.kind === "ok" ? own.data.requests : undefined;
  const model = hostedSeatCardModel({ card, viewerMemberId, ownRequests, names });
  const mine = model.viewer === "requester" ? model : null;
  const agentJosa = takesFinalForm(names.agentName) ? "final" : "other";
  const headline = mine
    ? formatMessage(mine.headline.key, mine.headline.values as never)
    : card.settled
      ? formatMessage("hostedAgents.entry.requestLabel", { agent: names.agentName, agentJosa })
      : formatMessage("hostedAgents.entry.otherHead", { requester: names.requesterName, agent: names.agentName, agentJosa });
  const tail = formatMessage(mine ? mine.tailKey : "hostedAgents.entry.otherDecision");
  // 결정 전에는 내 요청 목록이 없으면 기다리는 중이라고 단정하지 않는다.
  const state = card.settled ?? (mine && ownRequests !== undefined ? mine.status : null);
  const status = state && STATUS[state];
  const loading = !card.settled && mine !== null && own.isPending;
  useEffect(() => {
    if (asRequester && card.settled) {
      void client.invalidateQueries({ queryKey: hostedSeatRequestsQueryKey(workspaceId, viewerMemberId, card.connectionId) });
    }
  }, [asRequester, card.settled, card.connectionId, client, workspaceId, viewerMemberId]);
  const { rows } = model;

  return (
    <div
      data-seq={message.seq}
      data-message-id={message.id.toLowerCase()}
      data-testid="seat-request"
      className={cn("@container flex px-4", MARKER_DIVIDER_PAD_CLASS)}
    >
      <section
        data-testid="seat-request-card"
        data-viewer={model.viewer}
        aria-label={headline}
        className="flex min-w-0 w-full conversation-card flex-col border border-line bg-surface text-ink"
      >
        <div className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1 px-3 py-2">
          <p className="min-w-0 flex-1 break-keep break-words text-label font-semibold" data-testid="seat-request-headline">
            {headline}
          </p>
          {loading ? (
            <span aria-hidden="true" data-testid="seat-request-status-loading" className="h-3 w-action-sm shrink-0 self-center rounded-sm bg-surface-hover" />
          ) : status ? (
            <span
              data-testid="seat-request-status"
              data-status={state}
              className={cn("inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-meta", status.tone)}
            >
              {status.Icon ? <status.Icon aria-hidden="true" className="size-3 shrink-0" /> : null}
              {formatMessage(status.key)}
            </span>
          ) : null}
        </div>
        <dl className="flex flex-col border-t border-line py-1">
          <Row label={formatMessage(rows.requester.labelKey)} testId="seat-request-requester">
            {rows.requester.name}
          </Row>
          <Row label={formatMessage("hostedAgents.entry.agentLabel")} testId="seat-request-agent">
            {rows.agent.name}
            {rows.agent.handle !== "" ? <span className="text-ink-muted"> @{rows.agent.handle}</span> : null}
            <span className="block text-meta text-ink-muted">
              {formatMessage("hostedAgents.entry.personal", { owner: names.requesterName })}
            </span>
          </Row>
          <Row label={formatMessage("hostedAgents.entry.scope")} testId="seat-request-scope">
            {formatMessage("hostedAgents.seat.granted")}
          </Row>
          <Row label={formatMessage(rows.callers.labelKey)} testId="seat-request-callers">
            {formatMessage(rows.callers.value.key, rows.callers.value.values as never)}
          </Row>
        </dl>
        {card.hasGuests ? (
          <p className="break-keep px-3 pb-2 text-meta text-warn" data-testid="seat-request-guests">
            {formatMessage("hostedAgents.entry.cardGuests")}
          </p>
        ) : null}
        {!mine && !card.settled && inRouter && <SeatInboxLink id={card.seatRequestId} />}
        {(!state || state === "pending") && <p className="break-keep border-t border-line px-3 py-2 text-meta text-ink-muted" data-testid="seat-request-tail">
          {tail}
        </p>}
      </section>
    </div>
  );
}
