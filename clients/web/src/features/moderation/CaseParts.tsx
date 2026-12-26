import { useState } from "react";
import { FileText, Image as ImageIcon, Pencil } from "lucide-react";
import { formatBytes, showsInlinePreview } from "@momo/core/features/attachments/model";
import { roleLabel } from "@momo/core/features/directory/model";
import { caseMark, caseReasonKey, fetchCaseFile, isLate, reportedBy, type CaseCopy, type CaseFile, type DeskCase } from "@momo/core/features/moderation/desk";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { StatusChip } from "@/design/ui/status-chip";
import { saveInBrowser } from "@/features/attachments/content";
import { Skeleton } from "@/features/common/States";
import { FoldedValue } from "@/features/timeline/FoldToggle";
import { Avatar } from "@/features/timeline/MessageRow";
import { useRoleLabels } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useCaseImage, useCaseLine, useWhose } from "./useCase";

// 신고된 것과 신고의 말 (ADR-0241 D7 · D11, 시안 「신고와 차단」 물음 4의 A). 열린 카드와 펴 본 끝난 신고가 함께 쓴다.

export function CaseHead({ c, nameId }: { c: DeskCase; nameId: string }) {
  const t = useFormatMessage();
  return (
    <header className="flex min-w-0 items-center gap-3">
      <Avatar member={useWhose(c)} className="size-admin-tile shrink-0" faceSize={36} />
      <div className="flex min-w-0 flex-1 flex-col">
        <b id={nameId} className={cn("truncate text-body font-bold", c.whose.agent ? "text-agent" : "text-ink")}>
          {c.whose.name}
        </b>
        <span className="desk-small text-ink-muted">{useCaseLine(c)}</span>
      </div>
      {isLate(c, Date.now()) && (
        <StatusChip tone="warn" testId="case-late">
          {t("moderation.desk.late")}
        </StatusChip>
      )}
    </header>
  );
}

export function CaseContent({ c }: { c: DeskCase }) {
  const t = useFormatMessage();
  return (
    <>
      {c.copies.map((copy) => {
        const mark = caseMark(c, copy);
        return (
          <div key={copy.reports[0]!.id} className="flex min-w-0 flex-col gap-3">
            {c.kind === "message" ? <Said c={c} copy={copy} /> : <Subject c={c} copy={copy} />}
            {mark !== null && (
              <StatusChip className="self-start" testId="case-mark">
                {t(mark.key, mark.values as never)}
              </StatusChip>
            )}
            {copy.reports.map((report) => {
              const by = reportedBy(c, report);
              return (
                <div key={report.id} className="flex min-w-0 items-start gap-2" data-testid="case-report">
                  <StatusChip className="desk-why font-semibold text-ink">{t(caseReasonKey(report.reason))}</StatusChip>
                  <p className="desk-small min-w-0 text-ink-muted">
                    {t(by.key, by.values as never)}
                    {report.note !== undefined && <span className="block whitespace-pre-wrap text-label text-ink">{report.note}</span>}
                  </p>
                </div>
              );
            })}
          </div>
        );
      })}
      {c.notes.length > 0 && (
        <ul className="flex min-w-0 flex-col gap-1" data-testid="case-notes">
          {c.notes.map((note, index) => (
            <li key={index} className="desk-small flex min-w-0 items-start gap-2 text-ink-muted">
              <Pencil aria-hidden="true" className="desk-pencil" />
              <span className="min-w-0 whitespace-pre-wrap">
                <b className="font-bold text-ink">{note.by ?? t("workItems.person.unknown")}</b> {note.text}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** 신고한 때의 글. 꾸밈말도 링크도 풀지 않는다: 쓴 그대로를 보고 정하는 자리이고, 여기서 눌러 나갈 곳이 있으면 안 된다. */
function Said({ c, copy }: { c: DeskCase; copy: CaseCopy }) {
  const t = useFormatMessage();
  return (
    <div className="desk-said flex flex-col gap-2 text-body text-ink" data-testid="case-said">
      {copy.body !== "" && <FoldedValue text={copy.body} testId="case-fold" />}
      {copy.edited && <small className="text-timestamp text-ink-muted">{t("timeline.edited.mark")}</small>}
      {copy.cardWords.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-meta text-ink-muted">{t("moderation.desk.cardWords")}</span>
          {copy.cardWords.map((word, index) => (
            <span key={index} className="whitespace-pre-wrap">
              {word}
            </span>
          ))}
        </div>
      )}
      {copy.files.map((file) => (
        <CaseFileRow key={file.id} caseId={c.id} file={file} />
      ))}
    </div>
  );
}

/** 신고된 사람이나 이모티콘. 이름과 그림은 신고한 때의 것이고, 아이디와 역할은 지금의 명부다. */
function Subject({ c, copy }: { c: DeskCase; copy: CaseCopy }) {
  const { workspaceId } = useSession();
  const t = useFormatMessage();
  const labels = useRoleLabels(workspaceId);
  const member = useWhose(c);
  const picture = useCaseImage(c.id, copy.pictureId).data;
  const person = c.kind === "member";
  const now = person && member !== null && [`@${member.handle}`, c.whose.agent ? t("moderation.desk.agent") : roleLabel(member, labels, t)].filter(Boolean).join(" · ");
  return (
    <div className="desk-subject" data-testid="case-subject">
      {picture !== undefined ? (
        <img src={picture} alt={person ? "" : copy.name} className={cn("desk-picture", person && (c.whose.agent ? "rounded-agent-face" : "rounded-full"))} data-kind={c.kind} />
      ) : person ? (
        // 사진이 없던 사람에게 지금의 사진을 대신 보이지 않는다: 신고된 것은 그때의 모습이다.
        <Avatar member={member && { ...member, avatarUrl: undefined }} className="size-admin-tile shrink-0" faceSize={36} />
      ) : (
        <span className="desk-picture bg-muted-soft" data-kind={c.kind} />
      )}
      <div className="flex min-w-0 flex-col">
        <b className="truncate text-body font-semibold text-ink">{copy.name}</b>
        {now && <small className="truncate text-meta text-ink-muted">{now}</small>}
      </div>
    </div>
  );
}

/** 글에 붙었던 파일. 그림도 누를 때만 보인다: 신고된 그림이 저절로 펼쳐지지 않게. 그 밖의 파일은 내려받는다. */
function CaseFileRow({ caseId, file }: { caseId: string; file: CaseFile }) {
  const { workspaceId } = useSession();
  const t = useFormatMessage();
  const image = showsInlinePreview(file);
  const [open, setOpen] = useState(false);
  const picture = useCaseImage(caseId, open ? file.id : undefined);
  const [state, setState] = useState<"rest" | "busy" | "failed">("rest");
  const download = async () => {
    setState("busy");
    try {
      saveInBrowser(await fetchCaseFile(workspaceId, caseId, file.id), file.name);
      setState("rest");
    } catch {
      setState("failed");
    }
  };
  const Icon = image ? ImageIcon : FileText;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="desk-file"
        busy={state === "busy"}
        aria-expanded={image ? open : undefined}
        onClick={() => (image ? setOpen(!open) : void download())}
        data-testid="case-file"
      >
        <Icon aria-hidden="true" />
        <span className="truncate">{file.name}</span>
        <small className="shrink-0 font-normal text-ink-muted">{formatBytes(file.sizeBytes)}</small>
      </Button>
      {open && !picture.isError && (
        <Skeleton ready={picture.data !== undefined} rows={3}>
          <img src={picture.data} alt={file.name} className="desk-image" />
        </Skeleton>
      )}
      {(state === "failed" || (open && picture.isError)) && (
        <p role="alert" className="text-meta text-danger">
          {t("attachments.lightbox.downloadFailed")}
        </p>
      )}
    </div>
  );
}
