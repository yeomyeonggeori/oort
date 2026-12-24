import { useState, type FormEvent, type KeyboardEvent } from "react";
import { GitPullRequest, Link2, TriangleAlert } from "lucide-react";
import { safeHttpsUrl } from "@momo/core/features/github/model";
import type { ProjectDetail } from "@momo/core/features/projects/model";
import { goToNextStage, handedNote, NOTE_FIELDS, passStep, RETURN_REASON_MAX, returnStep, type NoteField, type WorkStep, type WorkSteps } from "@momo/core/features/projects/steps";
import { confirmsNow } from "@momo/core/features/projects/work";
import { workItemLinkTagKey, type WorkItem, type WorkItemLink, type WorkItemLinkState } from "@momo/core/features/workItems/model";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { uuidEq } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { Input } from "@/design/ui/input";
import { Picker } from "@/design/ui/picker";
import { useArrivalGuard } from "@/features/common/arrivalGuard";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { GithubExternalLink } from "@/features/github/GithubExternalLink";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useImeEnter } from "./useImeEnter";
import type { Moved, Settled } from "./useWorkSteps";
import type { WorkListContext } from "./WorkList";
import { isPersonStage, stageOf, useHolderName, useNowWords } from "./workWords";

// Reading this as: the confirmation of one work item (evidence, then the two answers) for internal team users on web + Tauri, density 7/10,
// motion 1/10.
//
// 확인하기 (#8202, ADR-0236 D7). **단추는 그 줄의 확인할 사람에게만 선다.** 이끄는 사람도 담당도 대신하지 못한다.
// 근거는 앞 단계를 넘긴 에이전트의 쪽지와 붙은 링크에 온 것뿐이다. 물음이나 추천, 전후 그림은 서버가 주지 않아 지어내지 않는다(#8129).
// 에이전트의 도구를 쓰라는 승인 요청은 이 확인이 아니다. 여기서 승인해도 그것은 그대로 기다린다.

type MoveContext = Pick<WorkListContext, "workspaceId" | "moves">;

export const SETTLED_KEY = {
  approved: "workItems.flow.approved",
  returned: "workItems.flow.returned",
  wentOn: "workItems.flow.wentOn",
  already: "workItems.flow.already",
  taken: "workItems.flow.taken",
} as const satisfies Record<Settled, PlainMessageKey>;

const NOTE_KEY = {
  done: "workItems.flow.noteDone",
  results: "workItems.flow.noteResults",
  left: "workItems.flow.noteLeft",
  caution: "workItems.flow.noteCaution",
} as const satisfies Record<NoteField, PlainMessageKey>;

/** 쪽지의 글. 에이전트가 쓴 것도 일반 글자로만 그린다. */
export function NoteWords({ step }: { step: WorkStep }) {
  const formatMessage = useFormatMessage();
  if (step.redacted) return <p className="text-code text-ink-muted">{formatMessage("workItems.flow.redactedNote")}</p>;
  const rows = NOTE_FIELDS.filter((f) => step.note[f] !== undefined);
  if (rows.length === 0) return null;
  return (
    <dl className="work-note-words">
      {rows.map((f) => <div key={f} data-field={f}><dt>{formatMessage(NOTE_KEY[f])}</dt><dd>{step.note[f]}</dd></div>)}
    </dl>
  );
}

const LINK_STATE_KEY = {
  open: "workItems.linkStatus.open",
  awaiting_review: "workItems.linkStatus.reviewWaiting",
  ci_passed: "workItems.linkStatus.ciPassed",
  ci_failed: "workItems.linkStatus.ciFailed",
  merged: "workItems.linkStatus.merged",
  closed: "workItems.linkStatus.closed",
  deployed: "workItems.linkStatus.deployed",
} as const satisfies Record<WorkItemLinkState, PlainMessageKey>;

/** 주소에서 읽은 이름: GitHub는 `저장소#번호`, Linear는 업무의 열쇠. 모르는 꼴이면 주소 그대로다. 제목은 서버가 모른다. */
function linkName(link: WorkItemLink, href: string): string {
  const parts = href.split(/[?#]/)[0]!.split("/").slice(3);
  if (link.system === "github" && (link.kind === "pr" || link.kind === "issue") && parts.length >= 4) return [parts[1], parts[3]].join("#");
  if (link.system === "linear" && link.kind === "issue" && parts.length >= 3) return parts[2]!;
  return href.replace("https://", "");
}

/** 붙은 링크. */
export function WorkLinks({ links }: { links: readonly WorkItemLink[] }) {
  const formatMessage = useFormatMessage();
  const rows = links.flatMap((link) => {
    const href = safeHttpsUrl(link.url);
    return href === null ? [] : [{ link, href }];
  });
  if (rows.length === 0) return null;
  return (
    <ul className="work-links">
      {rows.map(({ link, href }) => {
        const tag = workItemLinkTagKey(link) as PlainMessageKey | null;
        const name = linkName(link, href);
        const Icon = link.kind === "pr" ? GitPullRequest : Link2;
        return (
          <li key={link.id}>
            <Icon aria-hidden="true" />
            <GithubExternalLink href={href} className="work-link-name focus-visible:focus-ring">{name}</GithubExternalLink>
            {link.state === null ? null : <span>{formatMessage(LINK_STATE_KEY[link.state])}</span>}
            {tag === null ? null : <span>{formatMessage(tag)}</span>}
          </li>
        );
      })}
    </ul>
  );
}

/** 한 줄의 근거: 조심할 것이 먼저, 없으면 한 일. 두 줄까지다. 업무의 첫 화면과 인박스가 함께 쓴다. 읽지 못했으면 근거가 없는 것처럼 두지 않고 말한다. */
export function ShortEvidence({ note, failed }: { note: WorkStep | null; failed: boolean }) {
  const formatMessage = useFormatMessage();
  if (failed) return <span className="work-proof"><TriangleAlert aria-hidden="true" /><span className="truncate">{formatMessage("workItems.project.partial")}</span></span>;
  if (note === null) return null;
  if (note.redacted) return <span className="work-now">{formatMessage("workItems.flow.redactedNote")}</span>;
  const { caution, left, done, results } = note.note;
  const main = done ?? results;
  const warn = caution ?? left;
  return (
    <>
      {warn ? <span className="work-proof"><TriangleAlert aria-hidden="true" /><span className="truncate">{warn}</span></span> : null}
      {main ? <span className="work-now">{main}</span> : null}
    </>
  );
}

/** 답하는 단추. 첫 화면의 줄과 판이 함께 쓴다. 단추가 손 밑에 막 섰을 때의 누름은 받지 않는다. */
export function DecideButtons({ item, projectId, ctx, size, onReturn }: {
  item: Moved; projectId: string; ctx: MoveContext; size: "sm" | "default"; onReturn: () => void;
}) {
  const formatMessage = useFormatMessage();
  const { workspaceId, moves } = ctx;
  const guard = useArrivalGuard();
  const owned = { ...item, projectId };
  const busy = moves.busy(item.number);
  const failure = moves.failure(item.number);
  const failed = failure !== null && ["approve", "next"].includes(failure.kind) && !moves.offline ? failure.key : null;
  const stepId = item.flow?.stepId;
  const asks = item.flow?.halt === "ask";
  return (
    <span className="work-decide">
      {moves.offline ? <span className="text-meta text-ink-muted">{formatMessage("workItems.offline.writeLater")}</span>
        : failed ? <span role="alert" className="text-meta text-danger">{formatMessage(failed)}</span> : null}
      <ButtonRow as="span" className="work-decide-buttons decision-pills" onPointerDownCapture={guard.onPointerDownCapture} onClickCapture={guard.onClickCapture}>
        {asks ? (
          <Button size={size} data-decision="yes" className="tap-target" disabled={moves.offline} busy={busy === "next"} onClick={() => void moves.run(owned, "next", () => goToNextStage(workspaceId, item.number))}>
            {formatMessage("workItems.flow.next")}
          </Button>
        ) : (
          <>
            <Button size={size} data-decision="yes" className="tap-target" disabled={moves.offline || !stepId} busy={busy === "approve"} onClick={() => void moves.run(owned, "approve", () => passStep(workspaceId, item.number, stepId!))}>
              {formatMessage("workItems.flow.approve")}
            </Button>
            <Button size={size} variant="secondary" data-decision="no" className="tap-target" disabled={moves.offline || busy !== null} onClick={onReturn}>
              {formatMessage("workItems.flow.requestChange")}
            </Button>
          </>
        )}
      </ButtonRow>
    </span>
  );
}

/** 수정 요청의 까닭 한 줄. 프로젝트를 읽지 않은 자리(인박스)에서는 되돌릴 단계를 고르지 않고, 서버가 바로 앞의 것을 고른다. */
export function ReturnForm({ item, projectId, detail, ctx, onClose }: {
  item: Moved & { flow?: { stageId?: string | null } }; projectId: string; detail: ProjectDetail | undefined; ctx: MoveContext; onClose: () => void;
}) {
  const formatMessage = useFormatMessage();
  const { workspaceId, moves } = ctx;
  const ime = useImeEnter();
  const here = detail?.stages.findIndex((s) => uuidEq(s.id, item.flow?.stageId ?? "")) ?? -1;
  // 되돌릴 수 있는 곳은 앞의 에이전트 단계뿐이다. 고르지 않으면 서버가 바로 앞의 것을 고른다.
  const back = (detail?.stages ?? []).slice(0, Math.max(0, here)).filter((s) => !isPersonStage(s));
  const [to, setTo] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const target = back.find((s) => s.id === to) ?? back[back.length - 1];
  const failure = moves.failure(item.number);
  const words = formatMessage("workItems.flow.returnWhat");
  const send = () => {
    const text = reason.trim();
    if (text === "" || moves.offline) return;
    // 고르지 않았으면 비워 보낸다: 건너뛰기로 한 단계인지는 서버만 안다.
    void moves.run({ ...item, projectId }, "return", () => returnStep(workspaceId, item.number, item.flow!.stepId!, text, to));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (ime.owns(event)) {
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  return (
    <form className="work-return" onSubmit={(event: FormEvent) => { event.preventDefault(); send(); }}>
      <Input autoFocus aria-label={words} placeholder={words} maxLength={RETURN_REASON_MAX} value={reason} onChange={(e) => setReason(e.target.value)} {...ime.handlers} onKeyDown={onKeyDown} data-testid="work-return-reason" />
      <div>
        {back.length > 1 && target ? (
          <Picker
            label={formatMessage("workItems.flow.returnTo")}
            width="sm"
            items={back.map((s) => ({ id: s.id, label: s.name }))}
            value={[target.id]}
            onPick={setTo}
            trigger={<Button type="button" size="sm" variant="ghost" className="project-handler tap-target">{formatMessage("workItems.flow.returnFrom", { stage: target.name })}</Button>}
          />
        ) : null}
        <span className="flex-1" />
        <Button type="button" size="sm" variant="ghost" className="tap-target" onClick={onClose}>{formatMessage("workItems.create.cancel")}</Button>
        <Button type="submit" size="sm" className="tap-target" busy={moves.busy(item.number) === "return"} disabled={moves.offline || reason.trim() === ""}>{formatMessage("workItems.flow.requestChange")}</Button>
      </div>
      {moves.offline ? <p className="text-meta text-ink-muted">{formatMessage("workItems.offline.writeLater")}</p>
        : failure?.kind === "return" ? <p role="alert" className="text-meta text-danger">{formatMessage(failure.key)}</p> : null}
    </form>
  );
}

/** 판의 확인 자리. 내 차례가 아니면 누구를 기다리는지만 말한다. */
export function WorkConfirm({ item, projectId, detail, steps, links, ctx, returning }: {
  item: WorkItem; projectId: string; detail: ProjectDetail | undefined; steps: WorkSteps | undefined; links: readonly WorkItemLink[] | undefined; ctx: WorkListContext;
  /** 첫 화면의 「수정 요청」을 눌러 왔다. */
  returning: boolean;
}) {
  const formatMessage = useFormatMessage();
  const nowWords = useNowWords(ctx);
  const holderName = useHolderName(ctx.directory);
  const [asking, setAsking] = useState(returning);
  const note = steps === undefined ? null : handedNote(steps.steps);
  const stage = stageOf(detail, item.flow?.stageId);
  const mine = confirmsNow(item, ctx.me) && item.flow!.reviewerAvailable;
  const toNext = item.flow?.halt === "ask" && item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, ctx.me);
  const holder = note?.holderMemberId ?? null;
  return (
    <section className="work-confirm" data-testid="work-confirm">
      <header>
        <MemberAvatar member={item.flow?.reviewerMemberId ? memberFor(ctx.directory, item.flow.reviewerMemberId) : item.assigneeMemberId ? memberFor(ctx.directory, item.assigneeMemberId) : null} size="md" />
        <span className="grid min-w-0">
          <b>{nowWords(item, { plain: true })}</b>
          {stage ? <span className="text-meta text-ink-muted">{stage.name}</span> : null}
        </span>
      </header>
      {note === null ? null : (
        <div className="grid gap-2">
          <p className="flex flex-wrap items-center gap-2 text-meta text-ink-muted">
            {holder === null ? null : <span>{holderName(holder)}</span>}
            <span className="work-tag">{formatMessage("workItems.origin.agentReport")}</span>
          </p>
          <NoteWords step={note} />
        </div>
      )}
      {links ? <WorkLinks links={links} /> : null}
      {!mine && !toNext ? null : asking && mine ? (
        <ReturnForm key={item.flow!.stepId} item={item} projectId={projectId} detail={detail} ctx={ctx} onClose={() => setAsking(false)} />
      ) : (
        <footer><DecideButtons key={item.flow?.stepId ?? "ask"} item={item} projectId={projectId} ctx={ctx} size="default" onReturn={() => setAsking(true)} /></footer>
      )}
    </section>
  );
}
