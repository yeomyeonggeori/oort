import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import type { ServerWorkConfirmation } from "@momo/core/features/inbox/serverInbox";
import { arrivalTake } from "@momo/core/features/inbox/workArrivals";
import { evidenceFor, handedBy } from "@momo/core/features/projects/steps";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { useMovedGuard } from "@/features/common/arrivalGuard";
import { useFoldAway } from "@/features/common/useFoldAway";
import { AskRow } from "@/features/projects/Decisions";
import { itemPath } from "@/features/projects/paths";
import { useWorkSteps, type WorkMoves } from "@/features/projects/useWorkSteps";
import { DecideButtons, ReturnForm, SETTLED_KEY, ShortEvidence } from "@/features/projects/WorkConfirm";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { WorkArrivalRow } from "./WorkArrivalRow";
import type { useWorkArrivals } from "./useWorkArrivals";
import { movedOf } from "./workConfirmMoves";

// Reading this as: the work items waiting for my own confirmation and what came to me, answered inside the inbox, for internal team users on
// web + Tauri, density 7/10, motion 1/10 (a taken row folds away).
//
// 인박스의 「처리할 일」 (#8202). 업무 첫 화면의 「처리할 일」와 같은 줄 · 같은 단추 · 같은 말이다. 답하면 서버가 뺀 줄이 사라지고,
// 「수정 요청」의 까닭은 이 자리에서 쓴다. 줄을 누르면 그 업무가 업무 화면에서 열린다. 그 아래에 나에게 온 업무가 같은 꼴로 선다(`WorkArrivalRow`).

/** 접어 둘 때 보이는 온 업무의 수. 여럿이 한꺼번에 와도 인박스가 업무로 차지 않는다. */
const ARRIVALS_SHOWN = 3;

export function WorkConfirmSection({ rows, arrivals, whole, moves, directory, onLeft }: {
  rows: readonly ServerWorkConfirmation[];
  arrivals: ReturnType<typeof useWorkArrivals>;
  /** 온 업무를 접지 않는다. */
  whole: boolean;
  moves: WorkMoves;
  directory: Directory;
  /** 마지막 줄이 사라지며 초점이 갈 곳을 잃었다. */
  onLeft: () => void;
}) {
  const formatMessage = useFormatMessage();
  const { workspaceId, session } = useSession();
  const ctx = { workspaceId, moves };
  const [returning, setReturning] = useState<string | null>(null);
  const items = rows.map((row) => movedOf(row, session.member.id));
  const { steps, reading, failed } = useWorkSteps(items);
  // 같은 업무의 앞 확인 때 읽은 줄이 남아 있으면 이 확인의 근거가 아니다. 확인마다 한 번 다시 읽고, 그래도 없으면 못 읽었다고 말한다.
  const client = useQueryClient();
  const reread = useRef(new Set<string>());
  const evidence = rows.map((row) => evidenceFor(steps.get(row.number), row.stepId));
  const unread = rows.map((row, i) => failed.has(row.number) || (evidence[i] === undefined && !reading.has(row.number) && reread.current.has(row.stepId)));
  useEffect(() => {
    rows.forEach((row, i) => {
      if (evidence[i] !== undefined || !steps.has(row.number) || reading.has(row.number) || reread.current.has(row.stepId)) return;
      reread.current.add(row.stepId);
      void client.invalidateQueries({ queryKey: projectQueryKeys.steps(workspaceId, row.number, row.projectId) });
    });
  });

  const answers = rows.map((_, i) => moves.settled(items[i]!));
  const answered = answers.filter((a) => a !== null).length;
  // 줄이 사라지면 초점은 그 자리의 다음 줄로, 없으면 앞 줄로, 다 없으면 목록으로 간다. 단추가 아니라 줄에 앉는다.
  const list = useRef<HTMLUListElement>(null);
  // 마지막 줄이 접히면 이름표와 카드도 함께 접힌다. 남겨 두면 줄이 다 접힌 뒤에 머리만 툭 빠진다(#8126).
  const leaving = rows.length === 0 && arrivals.shown.length > 0 && arrivals.shown.every((stand) => stand.folding);
  const box = useFoldAway<HTMLElement>(leaving);
  // 줄이 움직인 바로 뒤에는 누름을 받지 않는다: 방금 윗줄을 누른 손이 아랫줄까지 답하지 않는다.
  const moved = useMovedGuard(list);
  const at = useRef<number | null>(null);
  const left = useRef(onLeft);
  left.current = onLeft;
  const [more, setMore] = useState(false);
  const came = whole || more ? arrivals.shown : arrivals.shown.slice(0, ARRIVALS_SHOWN);
  // 받으면 줄은 남고 단추만 사라지기도 한다.
  const shown = [...rows.map((r) => r.stepId), ...came.map((s) => [s.key, s.taken, arrivalTake(s)].join())].join(" ");
  useEffect(() => {
    if (at.current === null || document.activeElement !== document.body) return;
    const links = list.current?.querySelectorAll<HTMLElement>("[data-work-open]") ?? [];
    links[Math.min(at.current, links.length - 1)]?.focus();
  }, [shown, answered]);
  useEffect(() => () => {
    if (at.current !== null) left.current();
  }, []);

  return (
    <section ref={box} aria-labelledby="inbox-work-confirm" data-testid="inbox-work-confirm" className={cn("inbox-asks border-b border-line px-3 pb-3 pt-2", leaving && "fold-away")}>
      <h2 id="inbox-work-confirm" className="px-1 pb-1 text-meta font-semibold text-ink-muted">
        {formatMessage("workItems.flow.decisions")}
      </h2>
      <ul
        ref={list}
        className="work-card work-asks"
        {...moved}
        onFocusCapture={(event) => {
          const row = event.target.closest("[data-work-item]");
          at.current = row === null ? null : [...event.currentTarget.children].indexOf(row);
        }}
        onBlurCapture={(event) => {
          if (event.relatedTarget !== null && !event.currentTarget.contains(event.relatedTarget)) at.current = null;
        }}
      >
        {rows.map((row, i) => {
          const item = items[i]!;
          const note = evidence[i] ?? null;
          // 쪽지 없이 사람이 옮겨 온 확인에도 얼굴이 선다: 없으면 이 줄만 제목이 왼쪽으로 당겨져 아래 줄들과 어긋난다(#8126). 읽는 동안에는 자리만
          // 비워 두고, 끝내 모를 때만 자리도 없다: 뒤늦게 선 얼굴이 제목을 옆으로 밀지 않는다.
          const by = handedBy(steps.get(row.number), row.stepId);
          const settled = answers[i] ?? null;
          const says = formatMessage(settled === null ? "workItems.flow.yourTurn" : SETTLED_KEY[settled]);
          return (
            <AskRow
              key={row.stepId}
              number={row.number}
              title={row.title}
              project={row.projectName}
              to={itemPath("", row.number)}
              pending={settled === null}
              faces={by ? [memberFor(directory, by)] : by === null || unread[i] ? [] : undefined}
              words={says}
              says={says}
            >
              {settled !== null ? null : (
                <>
                  <span className="work-ask-why"><ShortEvidence note={note} failed={unread[i]!} /></span>
                  {returning === row.stepId ? (
                    <ReturnForm item={item} projectId={row.projectId} detail={undefined} ctx={ctx} onClose={() => setReturning(null)} />
                  ) : (
                    <DecideButtons item={item} projectId={row.projectId} ctx={ctx} size="sm" onReturn={() => setReturning(row.stepId)} />
                  )}
                </>
              )}
            </AskRow>
          );
        })}
        {came.map((stand) => (
          <WorkArrivalRow key={stand.key} stand={stand} moves={moves} directory={directory} onTake={(s) => void arrivals.take(s)} />
        ))}
        {arrivals.shown.length > came.length ? (
          <li className="p-1">
            <Button
              size="sm"
              variant="ghost"
              className="tap-target font-normal text-ink-muted"
              onClick={(event) => {
                // 누른 단추는 사라진다. 초점은 새로 보인 첫 줄로 간다.
                if (document.activeElement === event.currentTarget) at.current = rows.length + came.length;
                setMore(true);
              }}
              data-testid="arrivals-more"
            >
              {formatMessage("workItems.project.more")}
              <ChevronRight aria-hidden="true" />
            </Button>
          </li>
        ) : null}
      </ul>
      <p role="status" className="sr-only">{arrivals.told === null ? null : <><span>{arrivals.told}</span> <span>{formatMessage("workItems.flow.taken")}</span></>}</p>
    </section>
  );
}
