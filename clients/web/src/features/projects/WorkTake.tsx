import { useEffect } from "react";
import { Link } from "react-router-dom";
import { ACCEPT_AT_ONCE, acceptAssignment, acceptProposals } from "@momo/core/features/projects/steps";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { memberFor } from "@momo/core/features/workspace/directory";
import { Button } from "@/design/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import { useArrivalGuard } from "@/features/common/arrivalGuard";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { WorkListContext } from "./WorkList";
import { useProposer } from "./workWords";

// Reading this as: accepting work an agent proposed or someone else assigned, for internal team users on web + Tauri, density 7/10,
// motion 1/10.
//
// 제안 받기와 담당 받기 (#8202, ADR-0236 D8). **받는 것은 화면에 있던 글이다.** 제목과 설명을 줄이지 않고 다 보이고, 그 글의 판을 함께
// 보낸다. 그 사이 글이 바뀌었으면 아무것도 받지 않고, 바뀐 글을 보인 뒤 다시 묻는다.

/** 받을 수 있는 제안: 글의 판을 아는 것만. 한 번에 서버의 상한까지다. */
export const takeable = (proposals: readonly WorkItem[]) => proposals.filter((i) => i.flow?.textVersion != null).slice(0, ACCEPT_AT_ONCE);

/** 글이 바뀌면 부르는 쪽이 `key`로 새로 세운다. 바뀐 글 위로 이미 내려오던 누름은 받지 않는다. */
function TakeButton({ items, projectId, ctx, size }: { items: readonly WorkItem[]; projectId: string; ctx: WorkListContext; size?: "sm" }) {
  const formatMessage = useFormatMessage();
  const { moves, workspaceId } = ctx;
  const guard = useArrivalGuard();
  const owned = items.map((i) => ({ ...i, projectId }));
  const take = () => {
    if (owned[0]?.proposal) void moves.run(owned, "accept", () => acceptProposals(workspaceId, owned));
    else if (owned[0]) void moves.run(owned, "take", () => acceptAssignment(workspaceId, owned[0]!));
  };
  return (
    <span className="work-decide-buttons" onPointerDownCapture={guard.onPointerDownCapture} onClickCapture={guard.onClickCapture}>
      <Button size={size} data-decision="yes" className={size && "tap-target"} disabled={moves.offline || items.length === 0} busy={items.some((i) => ["accept", "take"].includes(moves.busy(i.number) ?? ""))} onClick={take} data-testid="work-take">
        {formatMessage("workItems.flow.take")}
      </Button>
    </span>
  );
}
const versions = (items: readonly WorkItem[]) => items.map((i) => i.flow?.textVersion).join();

function TakeWords({ number, ctx }: { number: number | undefined; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const { moves } = ctx;
  if (moves.offline) return <span className="text-meta text-ink-muted">{formatMessage("workItems.offline.writeLater")}</span>;
  const failure = number === undefined ? null : moves.failure(number);
  return failure?.kind === "accept" || failure?.kind === "take" ? <span role="alert" className="text-meta text-danger">{formatMessage(failure.key)}</span> : null;
}

/** 첫 화면 줄의 받는 자리. 설명이 있으면 줄에 다 서지 않으니 다 읽을 수 있는 판으로 보내고, 제목뿐이면 이 자리에서 받는다. */
export function TakeHere({ item, projectId, ctx }: { item: WorkItem; projectId: string; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  return (
    <span className="work-decide">
      {/* 판이 열려 있으면 거절의 까닭은 거기 선다. */}
      {ctx.open === item.number ? null : <TakeWords number={item.number} ctx={ctx} />}
      {item.description ? <Button asChild size="sm" variant="secondary" className="tap-target"><Link to={ctx.itemPath(item.number)}>{formatMessage("workItems.flow.readAndTake")}</Link></Button>
        : <TakeButton key={versions([item])} size="sm" items={[item]} projectId={projectId} ctx={ctx} />}
    </span>
  );
}

/** 판의 받는 자리: 제안 하나이거나, 남이 나에게 맡긴 업무다. 글은 판의 제목과 설명이다. */
export function WorkTake({ item, projectId, ctx }: { item: WorkItem; projectId: string; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const proposerName = useProposer(ctx.directory);
  return (
    <section className="work-confirm work-take-one" data-testid="work-take-one">
      <header>
        {item.proposal ? <MemberAvatar member={memberFor(ctx.directory, item.requestedByMemberId)} size="md" /> : null}
        <span className="grid min-w-0">
          <b>{formatMessage(item.proposal ? "workItems.flow.proposed" : "workItems.flow.notTaken")}</b>
          {item.proposal ? <span className="text-meta text-ink-muted">{proposerName(item)}</span> : null}
        </span>
      </header>
      <span className="work-decide">
        <TakeWords number={item.number} ctx={ctx} />
        <TakeButton key={versions([item])} items={[item]} projectId={projectId} ctx={ctx} />
      </span>
    </section>
  );
}

/** 창을 연 때의 제안: 번호 → 그때 본 글의 판. 창이 열린 뒤에 온 제안은 섞이지 않는다. */
export type Taking = ReadonlyMap<number, string | null>;
export const takingOf = (items: readonly WorkItem[]): Taking => new Map(items.map((i) => [i.number, i.flow?.textVersion ?? null]));

/** 여럿 받기. 창이 제목과 설명을 모두 보인다(D8). 받은 것과 닫힌 것은 줄에서 빠지고, 다 빠지면 닫힌다. */
export function TakeProposals({ taking, proposals, projectId, ctx, opener, onClose }: {
  taking: Taking | null; proposals: readonly WorkItem[]; projectId: string; ctx: WorkListContext; opener: HTMLElement | null; onClose: () => void;
}) {
  const formatMessage = useFormatMessage();
  const proposerName = useProposer(ctx.directory);
  const rows = taking === null ? [] : proposals.filter((i) => taking.has(i.number));
  const spent = taking !== null && rows.length === 0;
  useEffect(() => {
    if (spent) onClose();
  }, [spent, onClose]);
  return (
    <Dialog open={rows.length > 0} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent opener={opener} aria-describedby={undefined} data-testid="take-proposals">
        <DialogHeader title={formatMessage("workItems.flow.takeTitle", { count: rows.length })} />
        <DialogBody>
          <ul className="work-take">
            {rows.map((item) => (
              <li key={item.id}>
                <h3>{item.title}</h3>
                <p className="flex flex-wrap items-center gap-2 text-meta text-ink-muted">
                  {proposerName(item)}
                  {taking?.get(item.number) === item.flow?.textVersion ? null : <span className="work-tag">{formatMessage("workItems.flow.changed")}</span>}
                </p>
                {item.description ? <p className="work-detail-words">{item.description}</p> : null}
              </li>
            ))}
          </ul>
        </DialogBody>
        <DialogFooter leading={<TakeWords number={rows[0]?.number} ctx={ctx} />} cancelLabel={formatMessage("workItems.create.cancel")} onCancel={onClose}>
          <TakeButton key={versions(rows)} items={rows} projectId={projectId} ctx={ctx} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
