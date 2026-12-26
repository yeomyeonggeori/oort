import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ACCEPT_AT_ONCE, acceptAssignment, acceptProposals } from "@momo/core/features/projects/steps";
import { changedSince, readWords, type ReadWords } from "@momo/core/features/projects/work";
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
// 보낸다. 그 사이 글이 바뀌었으면 아무것도 받지 않고, 바뀐 글을 보인 뒤 다시 묻는다. 실시간으로 글이 먼저 바뀌어 와도 같다: 서버가 거절할
// 것이 없어지므로, 읽은 글의 판(`ReadWords`)을 화면이 쥐고 있다가 다르면 받는 단추 대신 바뀐 글로 데려가는 단추를 세운다.

/** 받을 수 있는 제안: 글의 판을 아는 것만. 한 번에 서버의 상한까지다. */
export const takeable = (proposals: readonly WorkItem[]) => proposals.filter((i) => i.flow?.textVersion != null).slice(0, ACCEPT_AT_ONCE);

const taking = (items: readonly WorkItem[], { moves }: WorkListContext) => items.some((i) => ["accept", "take"].includes(moves.busy(i.number) ?? ""));

/** 받는 단추. 읽은 뒤에 글이 바뀌었으면 `onReread`로 바뀐 글에 데려간다. 두 단추는 새로 서므로, 바뀐 글 위로 이미 내려오던 누름은 받지 않는다. */
function TakeButton({ changed, onReread, ...take }: { items: readonly WorkItem[]; projectId: string; ctx: WorkListContext; size?: "sm"; changed: boolean; onReread: () => void }) {
  // 보낸 답을 기다리는 동안에는 누른 단추가 남는다.
  const again = changed && !taking(take.items, take.ctx);
  return <Take key={`${take.items.map((i) => i.flow?.textVersion).join()} ${again}`} {...take} onReread={again ? onReread : undefined} />;
}

function Take({ items, projectId, ctx, size, variant, onReread }: { items: readonly WorkItem[]; projectId: string; ctx: WorkListContext; size?: "sm"; variant?: "secondary"; onReread?: () => void }) {
  const formatMessage = useFormatMessage();
  const { moves, workspaceId } = ctx;
  const guard = useArrivalGuard();
  const owned = items.map((i) => ({ ...i, projectId }));
  const reread = () => { moves.dismiss(...items.map((i) => i.number)); onReread?.(); };
  const take = () => {
    if (owned[0]?.proposal) void moves.run(owned, "accept", () => acceptProposals(workspaceId, owned));
    else if (owned[0]) void moves.run(owned, "take", () => acceptAssignment(workspaceId, owned[0]!));
  };
  return (
    <span className="work-decide-buttons" onPointerDownCapture={guard.onPointerDownCapture} onClickCapture={guard.onClickCapture}>
      {onReread ? <Button size={size} data-decision="yes" className={size && "tap-target"} onClick={reread} data-testid="work-reread">{formatMessage("workItems.flow.readAndTake")}</Button> : (
        <Button size={size} variant={variant} data-decision="yes" className={size && "tap-target"} disabled={moves.offline || items.length === 0} busy={taking(items, ctx)} onClick={take} data-testid="work-take">
          {formatMessage("workItems.flow.take")}
        </Button>
      )}
    </span>
  );
}

function TakeWords({ number, changed = false, ctx }: { number: number | undefined; changed?: boolean; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const { moves } = ctx;
  if (moves.offline) return <span className="text-meta text-ink-muted">{formatMessage("workItems.offline.writeLater")}</span>;
  const failure = number === undefined ? null : moves.failure(number);
  const key = failure?.kind === "accept" || failure?.kind === "take" ? failure.key : changed ? "workItems.flow.textChanged" : null;
  return key === null ? null : <span role="alert" className="text-meta text-danger">{formatMessage(key)}</span>;
}

/** 첫 화면 줄의 받는 자리. 설명이 있으면 줄에 다 서지 않으니 다 읽을 수 있는 판으로 보내고, 제목뿐이면 이 자리에서 받는다. 그 제목이 바뀌었으면 역시 판이다.
 * 줄에 선 단추라 인박스의 같은 단추처럼 보조다(주 단추는 판과 창의 것이다). */
export function TakeHere({ item, projectId, ctx }: { item: WorkItem; projectId: string; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const [read] = useState(() => readWords([item]));
  const changed = changedSince(read, [item]).length > 0 && !taking([item], ctx);
  return (
    <span className="work-decide">
      {/* 판이 열려 있으면 거절의 까닭은 거기 선다. */}
      {ctx.open === item.number ? null : <TakeWords number={item.number} ctx={ctx} />}
      {item.description || changed ? <Button asChild size="sm" variant="secondary" className="tap-target"><Link to={ctx.itemPath(item.number)}>{formatMessage("workItems.flow.readAndTake")}</Link></Button>
        : <Take key={item.flow?.textVersion} size="sm" variant="secondary" items={[item]} projectId={projectId} ctx={ctx} />}
    </span>
  );
}

/** 판의 받는 자리: 제안 하나이거나, 남이 나에게 맡긴 업무다. 글은 판의 제목과 설명이고, `changed`는 판을 연 뒤에 그 글이 바뀌었다는 뜻이다. */
export function WorkTake({ item, projectId, ctx, changed, onReread }: { item: WorkItem; projectId: string; ctx: WorkListContext; changed: boolean; onReread: () => void }) {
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
        <TakeWords number={item.number} changed={changed} ctx={ctx} />
        <TakeButton items={[item]} projectId={projectId} ctx={ctx} changed={changed} onReread={onReread} />
      </span>
    </section>
  );
}

/** 여럿 받기. 창이 제목과 설명을 모두 보인다(D8). 받은 것과 닫힌 것은 줄에서 빠지고, 다 빠지면 닫힌다. `opened`는 창을 연 때의 제안이라 그 뒤에 온 것은 섞이지 않는다. */
export function TakeProposals({ opened, proposals, projectId, ctx, opener, onClose }: {
  opened: ReadWords | null; proposals: readonly WorkItem[]; projectId: string; ctx: WorkListContext; opener: HTMLElement | null; onClose: () => void;
}) {
  const formatMessage = useFormatMessage();
  const proposerName = useProposer(ctx.directory);
  const list = useRef<HTMLUListElement>(null);
  const rows = opened === null ? [] : proposals.filter((i) => opened.has(i.number));
  const spent = opened !== null && rows.length === 0;
  // 꼬리표는 창을 연 때와, 받는 단추는 마지막으로 읽은 글과 견준다: 다시 읽은 뒤에도 어느 것이 바뀌었는지는 남는다.
  const [again, setAgain] = useState<{ opened: ReadWords | null; read: ReadWords } | null>(null);
  const changed = opened === null ? [] : changedSince(again?.opened === opened ? again.read : opened, rows);
  const reread = () => {
    list.current?.querySelector<HTMLElement>(`[data-take="${changed[0]?.number}"]`)?.focus();
    setAgain({ opened, read: readWords(rows) });
  };
  useEffect(() => {
    if (spent) onClose();
  }, [spent, onClose]);
  return (
    <Dialog open={rows.length > 0} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent opener={opener} aria-describedby={undefined} data-testid="take-proposals">
        <DialogHeader title={formatMessage("workItems.flow.takeTitle", { count: rows.length })} />
        <DialogBody>
          <ul ref={list} className="work-take">
            {rows.map((item) => (
              <li key={item.id} tabIndex={-1} data-take={item.number}>
                <h3>{item.title}</h3>
                <p className="flex flex-wrap items-center gap-2 text-meta text-ink-muted">
                  {proposerName(item)}
                  {opened === null || changedSince(opened, [item]).length === 0 ? null : <span className="work-tag">{formatMessage("workItems.flow.changed")}</span>}
                </p>
                {item.description ? <p className="work-detail-words">{item.description}</p> : null}
              </li>
            ))}
          </ul>
        </DialogBody>
        <DialogFooter leading={<TakeWords number={rows[0]?.number} changed={changed.length > 0} ctx={ctx} />} cancelLabel={formatMessage("workItems.create.cancel")} onCancel={onClose}>
          <TakeButton items={rows} projectId={projectId} ctx={ctx} changed={changed.length > 0} onReread={reread} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
