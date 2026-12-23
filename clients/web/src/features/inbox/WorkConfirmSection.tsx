import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import type { ServerWorkConfirmation } from "@momo/core/features/inbox/serverInbox";
import { evidenceFor } from "@momo/core/features/projects/steps";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { useSession } from "@/app/session";
import { AskRow } from "@/features/projects/Decisions";
import { itemPath } from "@/features/projects/paths";
import { useWorkSteps, type WorkMoves } from "@/features/projects/useWorkSteps";
import { DecideButtons, ReturnForm, SETTLED_KEY, ShortEvidence } from "@/features/projects/WorkConfirm";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { movedOf } from "./workConfirmMoves";

// Reading this as: the work items waiting for my own confirmation, answered inside the inbox, for internal team users on web + Tauri,
// density 7/10, motion 0/10.
//
// 인박스의 「결정 대기」 (#8202). 업무 첫 화면의 「결정 대기」와 같은 줄 · 같은 단추 · 같은 말이다. 답하면 서버가 뺀 줄이 사라지고,
// 「수정 요청」의 까닭은 이 자리에서 쓴다. 줄을 누르면 그 업무가 업무 화면에서 열린다.

export function WorkConfirmSection({ rows, moves, directory, onLeft }: {
  rows: readonly ServerWorkConfirmation[];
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
  // 줄이 사라지면 초점은 그 자리의 다음 줄로, 없으면 앞 줄로, 다 없으면 목록으로 간다. 단추가 아니라 줄에 앉는다.
  const list = useRef<HTMLUListElement>(null);
  const at = useRef<number | null>(null);
  const left = useRef(onLeft);
  left.current = onLeft;
  const shown = rows.map((r) => r.stepId).join(",");
  useEffect(() => {
    if (at.current === null || document.activeElement !== document.body) return;
    const links = list.current?.querySelectorAll<HTMLElement>("[data-work-open]") ?? [];
    links[Math.min(at.current, links.length - 1)]?.focus();
  }, [shown, answers.filter((a) => a !== null).length]);
  useEffect(() => () => {
    if (at.current !== null) left.current();
  }, []);

  return (
    <section aria-labelledby="inbox-work-confirm" data-testid="inbox-work-confirm" className="inbox-asks border-b border-line px-3 pb-3 pt-2">
      <h2 id="inbox-work-confirm" className="px-1 pb-1 text-meta font-semibold text-ink-muted">
        {formatMessage("workItems.flow.decisions")}
      </h2>
      <ul
        ref={list}
        className="work-card work-asks"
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
          const holder = note?.holderMemberId;
          const settled = answers[i] ?? null;
          return (
            <AskRow
              key={row.stepId}
              number={row.number}
              title={row.title}
              project={row.projectName}
              to={itemPath("", row.number)}
              pending={settled === null}
              faces={holder ? [memberFor(directory, holder)] : []}
              words={formatMessage(settled === null ? "workItems.flow.yourTurn" : SETTLED_KEY[settled])}
            >
              {settled !== null ? null : (
                <>
                  <span className="work-ask-why"><ShortEvidence note={note} failed={unread[i]!} /></span>
                  {returning === row.stepId ? (
                    <ReturnForm item={item} projectId={row.projectId} detail={undefined} ctx={ctx} onClose={() => setReturning(null)} />
                  ) : (
                    // 윗줄이 빠져 이 줄이 올라오면 단추를 새로 세운다: 방금 윗줄을 누른 손이 이 줄까지 답하지 않는다.
                    <DecideButtons key={i} item={item} projectId={row.projectId} ctx={ctx} size="sm" onReturn={() => setReturning(row.stepId)} />
                  )}
                </>
              )}
            </AskRow>
          );
        })}
      </ul>
    </section>
  );
}
