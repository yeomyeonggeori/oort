import { Check, Undo2 } from "lucide-react";
import { Link } from "react-router-dom";
import { arrivalTake, type ArrivalStand } from "@momo/core/features/inbox/workArrivals";
import type { ServerWorkArrival } from "@momo/core/features/inbox/serverInbox";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { AskRow } from "@/features/projects/Decisions";
import { itemPath, projectPath } from "@/features/projects/paths";
import type { WorkMoves } from "@/features/projects/useWorkSteps";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { ArrivalOnScreen } from "./useWorkArrivals";

// Reading this as: one thing that came to me (work given, work returned, a project joined) in the inbox decision card, for internal team
// users on web + Tauri, density 7/10, motion 1/10 (a taken row folds away).
//
// 「처리할 일」에 확인할 차례와 같은 꼴로 선다 (#8202, 시안 A). 되돌린 까닭은 이 줄에 바로 세 줄까지 보인다. 시각은 서버가 주지 않고, 적지도
// 않는다: 맡기거나 되돌린 때를 말하면 그 사람이 언제 일하는지가 드러난다. 방금 서거나 움직인 단추의 누름은 목록이 버린다(`useMovedGuard`).

const SAYS = {
  assigned: "workItems.flow.notTaken",
  returned: "workItems.flow.sentBack",
  joined: "workItems.flow.joined",
} as const satisfies Record<ServerWorkArrival["kind"], PlainMessageKey>;

export function WorkArrivalRow({ stand, moves, directory, onTake }: {
  stand: ArrivalOnScreen;
  moves: WorkMoves;
  directory: Directory;
  onTake: (stand: ArrivalStand) => void;
}) {
  const formatMessage = useFormatMessage();
  const { row, taken, folding } = stand;
  const number = row.kind === "joined" ? undefined : row.number;
  const busy = number !== undefined && moves.busy(number) === "take";
  // 보내는 중에는 단추를 바꾸지 않는다. 그 사이 글이 바뀌었으면 서버가 거절하고, 그 뒤에 바뀐다.
  const take = taken ? null : busy ? "take" : arrivalTake(stand);
  const to = number === undefined ? projectPath(row.projectId) : itemPath("", number);
  const failure = number === undefined || taken ? null : moves.failure(number);
  const reason = row.kind === "returned" ? row.reason : null;
  const says = formatMessage(taken ? "workItems.flow.taken" : SAYS[row.kind]);
  return (
    <AskRow
      number={number}
      title={row.kind === "joined" ? row.projectName : row.title}
      // 처음에 받을 수 있던 줄이다. 받은 뒤에도 줄이지 않는다: 줄이 낮아지면 다음 줄이 손 밑으로 올라온다.
      whole={stand.firstText !== null}
      project={row.kind === "joined" ? undefined : row.projectName}
      to={to}
      pending={!taken}
      faces={row.byMemberId === null ? [] : [memberFor(directory, row.byMemberId)]}
      words={taken ? <span className="work-arrival-taken"><Check aria-hidden="true" />{says}</span> : says}
      says={[says, reason].filter(Boolean).join(", ")}
      className="work-arrival"
      folding={folding}
      note={
        <>
          {reason === null ? null : <span className="work-arrival-why"><Undo2 aria-hidden="true" /><span>{reason}</span></span>}
          {take === "take" && moves.offline ? <span className="work-arrival-note">{formatMessage("workItems.offline.writeLater")}</span>
            : failure?.kind === "take" && !busy ? <span role="alert" className="work-arrival-note text-danger">{formatMessage(failure.key)}</span> : null}
        </>
      }
    >
      {taken && row.kind === "assigned" ? null : (
        <Buttons
          look={row.kind === "assigned" ? null : to}
          low={take !== null || stand.firstText !== null}
          read={take === "read" ? to : null}
          take={take === "take" ? { busy, disabled: moves.offline, onTake: () => onTake(stand) } : null}
        />
      )}
    </AskRow>
  );
}

function Buttons({ look, low, read, take }: {
  look: string | null;
  /** 「열어 보기」 곁에 받는 단추가 섰다. 받은 뒤에도 그대로 둔다: 줄이 낮아지면 누르려던 손에 다음 줄이 닿는다. */
  low: boolean;
  read: string | null;
  take: { busy: boolean; disabled: boolean; onTake: () => void } | null;
}) {
  const formatMessage = useFormatMessage();
  return (
    <span className="work-decide" data-low={look !== null && low ? "" : undefined}>
      <ButtonRow as="span" className="work-decide-buttons">
        {look === null ? null : <Button asChild size="sm" variant="secondary" className="tap-target"><Link to={look}>{formatMessage("workItems.flow.look")}</Link></Button>}
        {read === null ? null : <Button asChild size="sm" variant="secondary" className="tap-target"><Link to={read}>{formatMessage("workItems.flow.readAndTake")}</Link></Button>}
        {take === null ? null : (
          <Button size="sm" variant="secondary" data-decision="yes" className="tap-target" disabled={take.disabled} busy={take.busy} onClick={take.onTake} data-testid="arrival-take">
            {formatMessage("workItems.flow.take")}
          </Button>
        )}
      </ButtonRow>
    </span>
  );
}
