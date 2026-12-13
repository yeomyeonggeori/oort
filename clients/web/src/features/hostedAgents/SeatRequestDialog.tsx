import { useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Eye, Info, User, type LucideIcon } from "lucide-react";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, type DialogFocusTarget } from "@/design/ui/dialog";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { canRequestHostedSeat, hostedConnectionForAgent } from "@momo/core/features/hostedAgents/seatRequest";
import { channelLabel } from "@momo/core/features/workspace/directory";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { ChoiceList } from "./ChoiceList";
import { hostedListQuery } from "./hostedCredentialScope";
import { seatRequestSucceeded, useSendHostedSeatRequest, type HostedSeatSent } from "./seatRequests";

// =============================================================================
// 「채널에 추가 요청」 창 (입구 덧장 E-1a4 · 2판 T-10의 요청 창, ADR-0162 증보 13 PX2 · ADR-0229 R91, #7184).
//
// 여는 쪽(「연결됨」 다음 걸음 · 멤버 추가 창 · 멘션 고르개)은 에이전트와 채널만 넘기고, 보낸 뒤 할 일은
// `onSent`로 정한다 — 창은 어디로도 가지 않는다. 고를 수 있는 채널은 내가 든 DM 아닌 채널뿐이다(채널
// 목록 응답이 내 멤버십만 싣는다). 보내기는 코어 한 길이고, 실패는 창 안 한 줄 · 같은 단추로 다시 보낸다.
// =============================================================================

export interface SeatRequestAgent {
  memberId: string;
  name: string;
}

export function SeatRequestDialog({ open, onOpenChange, agent, channelId, opener, onSent }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agent: SeatRequestAgent;
  /** 미리 골라 둘 채널. 고를 수 없는 채널이면 아무것도 골라 두지 않는다. */
  channelId: string;
  opener?: DialogFocusTarget | null;
  /** 「새로 보냄」 · 「이미 기다리는 요청」 — 창은 이미 닫혔다. */
  onSent: (result: HostedSeatSent) => void;
}) {
  // 같은 커밋 안의 두 번째 누름 · 보내는 동안의 닫기를 함께 막는다.
  const inFlight = useRef(false);
  // 열릴 때마다 패널을 새로 세운다: 고른 채널 · 실패 줄이 앞 열림에서 넘어오지 않고, DialogContent 가 여는 순간의
  // 초점(연 자리)을 잡는다. 처음 열기 전에는 그리지도 읽지도 않는다. 닫힐 때는 key 가 그대로라 나가는 움직임은 산다.
  const wasOpen = useRef(false);
  const opens = useRef(0);
  if (open && !wasOpen.current) opens.current += 1;
  wasOpen.current = open;
  return (
    <Dialog open={open} onOpenChange={(next) => (next || !inFlight.current) && onOpenChange(next)}>
      {opens.current > 0 && (
        <SeatRequestPanel key={opens.current} agent={agent} channelId={channelId} opener={opener}
          inFlight={inFlight} close={() => onOpenChange(false)} onSent={onSent} />
      )}
    </Dialog>
  );
}

function Fact({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children: ReactNode }) {
  return (
    <li className="flex min-w-0 items-start gap-2">
      <Icon aria-hidden="true" className="mt-px size-4 shrink-0 text-ink-muted" />
      <span className="flex min-w-0 flex-col break-keep wrap-break-word">
        <span className="text-label font-semibold">{title}</span>
        <span className="text-meta text-ink-muted">{children}</span>
      </span>
    </li>
  );
}

function SeatRequestPanel({ agent, channelId, opener, inFlight, close, onSent }: {
  agent: SeatRequestAgent;
  channelId: string;
  opener?: DialogFocusTarget | null;
  inFlight: MutableRefObject<boolean>;
  close: () => void;
  onSent: (result: HostedSeatSent) => void;
}) {
  const formatMessage = useFormatMessage();
  const { workspaceId, session } = useSession();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const list = useQuery(hostedListQuery(workspaceId));
  const { groups, isPending: channelsPending } = useChannels(workspaceId);
  const { directory } = useDirectory(workspaceId);
  const send = useSendHostedSeatRequest();
  const choosable = groups.channels.filter((c) => c.kind !== "dm" && c.archivedAtMs === undefined);
  const ordered = [...choosable.filter((c) => c.id === channelId), ...choosable.filter((c) => c.id !== channelId)];
  const [picked, setPicked] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const connection = list.data ? hostedConnectionForAgent(list.data, agent.memberId) : null;
  const ready = connection !== null && canRequestHostedSeat(connection);
  const loading = list.isPending || channelsPending;
  const unreadable = !loading && (list.isError || !ready);
  // 미리 고름은 상태가 아니라 계산이다 — 채널 목록이 늦게 와도 연 채널이 골라진다.
  const listed = (id: string | null) => id !== null && ordered.some((c) => c.id === id);
  const chosen = listed(picked) ? picked : listed(channelId) ? channelId : null;
  const canSend = ready && chosen !== null;
  const josa = takesFinalForm(agent.name) ? "final" : "other";

  async function submit() {
    if (inFlight.current || !canSend || connection === null || chosen === null) return;
    inFlight.current = true;
    setFailure(null);
    const result = await send
      .mutateAsync({ connectionId: connection.id, channelId: chosen })
      .catch(() => ({ kind: "failed" as const }))
      .finally(() => {
        inFlight.current = false;
      });
    if (!seatRequestSucceeded(result)) {
      setFailure(result.kind);
      return;
    }
    close();
    onSent(result);
  }

  return (
    <DialogContent
      opener={opener}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        titleRef.current?.focus();
      }}
      data-testid="seat-request"
    >
      <div className="flex min-w-0 flex-col gap-5 overflow-y-auto px-6 pt-6">
        <div className="flex min-w-0 flex-col gap-1">
          <DialogTitle ref={titleRef} tabIndex={-1} className="break-keep wrap-break-word focus-visible:focus-ring">
            {formatMessage("hostedAgents.entry.requestTitle", { agent: agent.name, agentJosa: josa })}
          </DialogTitle>
          <DialogDescription>{formatMessage("hostedAgents.entry.requestDetail")}</DialogDescription>
        </div>
        {failure !== null && (
          <div data-testid="seat-request-failed" data-kind={failure}>
            <InlineBanner variant="band" message={formatMessage("hostedAgents.entry.sendFailed")} />
          </div>
        )}
        {loading ? (
          <div role="status" data-testid="seat-request-loading">
            <span className="sr-only">{formatMessage("common.state.loading")}</span>
            <Skeleton ready={false} rows={3} className="p-0" />
          </div>
        ) : unreadable ? (
          <InlineBanner
            variant="band"
            tone="neutral"
            message={formatMessage("hostedAgents.entry.loadFailed")}
            actionLabel={formatMessage("common.action.retry")}
            onAction={() => void list.refetch()}
            testId="seat-request-unreadable"
          />
        ) : (
          <ChoiceList
            name="seat-request-channel"
            legend={formatMessage("sidebar.section.channels")}
            multiple={false}
            items={ordered.map((c) => ({
              id: c.id,
              label: `#${channelLabel(formatMessage, c, directory, session.member.id)}`,
              detail: c.id === channelId ? formatMessage("hostedAgents.entry.current") : "",
            }))}
            selected={chosen === null ? [] : [chosen]}
            onChange={(next) => setPicked(next[0] ?? null)}
            testId="seat-request-channels"
          />
        )}
        <ul className="flex min-w-0 flex-col gap-3">
          <Fact icon={Eye} title={formatMessage("hostedAgents.entry.scope")}>{formatMessage("hostedAgents.entry.scopeDetail")}</Fact>
          <Fact icon={User} title={formatMessage("hostedAgents.entry.callers")}>{formatMessage("hostedAgents.entry.callersDetail")}</Fact>
        </ul>
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 p-6" data-testid="seat-request-foot">
        <span className="mr-auto flex min-w-0 grow basis-40 items-start gap-1 break-keep wrap-break-word text-meta text-ink-muted">
          <Info aria-hidden="true" className="mt-px size-4 shrink-0" />
          {formatMessage("hostedAgents.entry.selfApproval")}
        </span>
        <Button type="button" variant="secondary" disabled={send.isPending} onClick={close} data-testid="seat-request-cancel">
          {formatMessage("common.action.cancel")}
        </Button>
        <Button
          type="button"
          busy={send.isPending}
          aria-disabled={!canSend || undefined}
          className={canSend ? undefined : "opacity-50"}
          onClick={() => void submit()}
          data-testid="seat-request-send"
        >
          {formatMessage(send.isPending ? "common.state.sending" : "hostedAgents.entry.send")}
        </Button>
      </div>
    </DialogContent>
  );
}
