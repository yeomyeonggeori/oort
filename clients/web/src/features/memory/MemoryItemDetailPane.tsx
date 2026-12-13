import { useEffect, useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/design/ui/dialog";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import type { MemoryItemKind } from "@momo/core/features/memory/model";
import { ApiError } from "@momo/core/lib/api";
import {
  EDIT_MAX_CHARS,
  MEMORY_KIND_OPTIONS,
  editCharCount,
  isCurrentMemoryItem,
  itemReadError,
  itemWriteError,
  memberMayWriteMemory,
  isMemoryKind,
} from "@momo/core/features/memory/browser";
import { EvidenceLinks } from "./EvidenceLinks";
import { ItemHistory } from "./ItemHistory";
import {
  memoryKeys,
  useEditMemoryItem,
  useForgetMemoryItem,
  useMemoryItem,
  useMemoryItemEvents,
} from "./useMemory";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useLocaleService } from "@/i18n/useLocaleService";

// =============================================================================
// 기억 하나의 상세 (ADR-0196 D9 · D12 V4, #3170): 본문, 종류·출처, 근거 역링크, 이력,
// 고치기, 잊기.
//
// 권한은 두 겹이다. 게스트(워크스페이스 역할)과 지난 버전은 버튼을 아예 그리지 않고
// 이유를 말한다. 그 밖의 어긋남(채널 역할이 게스트, 그 사이 새 버전이 생김)은 서버의
// 403·409가 두 번째 벽이고, 같은 화면에서 문장으로 돌려준다.
//
// 잊기는 되돌릴 수 없고, 이미 만들어진 요약에는 남아 있을 수 있다. 그래서 확인을 한 번
// 거치고, 그 문장은 「다시는 나타나지 않는다」를 약속하지 않는다.
// =============================================================================

const DATE_TIME = {
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
} as const;

export function MemoryItemDetailPane({
  workspaceId,
  itemId,
  offline,
  channelNames,
  onOpenItem,
  onChanged,
  focusOnMount = false,
}: {
  workspaceId: string;
  itemId: string;
  offline: boolean;
  channelNames: ReadonlyMap<string, string>;
  onOpenItem: (itemId: string) => void;
  /** A finished write: where to go next (`null` = back to the list) and what to say. */
  onChanged: (change: { nextItemId: string | null; message: string }) => void;
  focusOnMount?: boolean;
}) {
  const { session } = useSession();
  const client = useQueryClient();
  const directory = useDirectory(workspaceId).directory;
  const role = memberFor(directory, session.member.id)?.role;
  const detail = useMemoryItem(workspaceId, itemId);
  const events = useMemoryItemEvents(workspaceId, itemId);
  const edit = useEditMemoryItem(workspaceId);
  const forget = useForgetMemoryItem(workspaceId);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftKind, setDraftKind] = useState<MemoryItemKind>("fact");
  const [draftProblem, setDraftProblem] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);
  const headingRef = useRef<HTMLParagraphElement>(null);
  const headingId = useId();
  const fieldId = useId();
  const problemId = useId();
  const { formatMessage, formatDate } = useLocaleService();

  useEffect(() => {
    if (focusOnMount && detail.data) headingRef.current?.focus();
  }, [focusOnMount, detail.data]);

  if (detail.isPending) {
    return (
      <div className="px-4 py-4" data-testid="memory-detail-loading">
        <Skeleton ready={false} rows={5} />
      </div>
    );
  }
  if (detail.isError || !detail.data) {
    const view = itemReadError(detail.error, "detail");
    if (view.kind === "gone") {
      return (
        <EmptyInvite
          headline={formatMessage("memory.detail.itemGone")}
          detail={formatMessage("memory.detail.gone")}
          testId="memory-detail-gone"
        />
      );
    }
    return (
      <InlineBanner
        message={formatMessage(view.kind === "absent" ? "memory.browser.absent" : "memory.browser.failed")}
        actionLabel={formatMessage("common.action.retry")}
        onAction={() => void detail.refetch()}
        testId="memory-detail-error"
      />
    );
  }

  const { item, evidence } = detail.data;
  const mayWrite = memberMayWriteMemory(role);
  const current = isCurrentMemoryItem(item);
  const canAct = mayWrite && current && !offline;
  const reason = !mayWrite
    ? formatMessage("memory.detail.guestReadonly")
    : !current
      ? formatMessage("memory.detail.notCurrent")
      : offline
        ? <BlockedReason frame="changeIt" />
        : null;
  const reasonId = "memory-detail-reason";
  const channelName =
    item.spaceKind === "personal"
      ? formatMessage("memory.browser.personal")
      : (channelNames.get(item.channelId.toLowerCase()) ?? "");
  const editor =
    item.editedByMemberId !== undefined
      ? (memberFor(directory, item.editedByMemberId)?.displayName ?? null)
      : null;

  function startEdit() {
    setDraft(item.body);
    setDraftKind(item.kind);
    setDraftProblem(null);
    setWriteError(null);
    setEditing(true);
  }

  function submitEdit() {
    if (edit.isPending) return;
    const problem = draftProblemMessage(draft, item.body);
    if (problem !== null) {
      setDraftProblem(problem);
      return;
    }
    setDraftProblem(null);
    setWriteError(null);
    edit.mutate(
      {
        itemId: item.id,
        input: {
          body: draft.trim(),
          ...(draftKind !== item.kind ? { kind: draftKind } : {}),
        },
      },
      {
        onSuccess: (result) => {
          setEditing(false);
          onChanged({ nextItemId: result.item.id, message: formatMessage("memory.detail.saved") });
        },
        onError: (error) => handleWriteError(error, "edit"),
      }
    );
  }

  function confirmForget() {
    if (forget.isPending) return;
    setWriteError(null);
    forget.mutate(item.id, {
      onSuccess: (count) => {
        setConfirming(false);
        onChanged({
          nextItemId: null,
          message: count > 1 ? formatMessage("memory.detail.forgotMany", { count }) : formatMessage("memory.detail.forgot"),
        });
      },
      onError: (error) => {
        setConfirming(false);
        handleWriteError(error, "forget");
      },
    });
  }

  function handleWriteError(error: unknown, action: "edit" | "forget") {
    const view = itemWriteError(error, action);
    const message = writeErrorMessage(error, action);
    setWriteError(message);
    if (view.refetch) {
      void client.invalidateQueries({ queryKey: memoryKeys.items(workspaceId) });
    }
    if (view.gone) onChanged({ nextItemId: null, message });
  }

  // Core's `editDraftProblem` and `itemWriteError` sentences, one dictionary key per answer.
  function draftProblemMessage(text: string, original: string): string | null {
    const trimmed = text.trim();
    if (trimmed === "") return formatMessage("memory.detail.draftEmpty");
    if ([...trimmed].length > EDIT_MAX_CHARS) return formatMessage("memory.detail.draftTooLong", { max: EDIT_MAX_CHARS });
    if (trimmed === original.trim()) return formatMessage("memory.detail.draftUnchanged");
    return null;
  }

  function writeErrorMessage(error: unknown, action: "edit" | "forget"): string {
    if (error instanceof ApiError) {
      if (error.status === 403) return formatMessage("memory.detail.writeForbidden");
      if (error.status === 404) return formatMessage("memory.detail.itemGone");
      if (error.status === 409) return formatMessage("memory.detail.writeConflict");
      if (error.status === 422 && action === "edit") return formatMessage("memory.detail.editRefused");
    }
    return formatMessage("memory.detail.writeFailed");
  }

  return (
    <article
      aria-label={formatMessage("memory.browser.detail")}
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4"
      data-testid="memory-detail"
      data-item-id={item.id}
    >
      <header className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="rounded-full bg-surface-muted px-2 py-1 text-meta text-ink-muted"
            data-testid="memory-detail-kind"
          >
            {formatMessage(`memory.browser.${item.kind}`)}
          </span>
          <span className="text-meta text-ink-muted" data-testid="memory-detail-origin">
            {formatMessage(`memory.origin.${item.origin}`)}
          </span>
          {!current && (
            <span className="text-meta text-ink-muted" data-testid="memory-detail-old">
              {formatMessage("memory.browser.history")}
            </span>
          )}
        </div>
        <p
          id={headingId}
          ref={headingRef}
          tabIndex={-1}
          className="whitespace-pre-line break-keep text-body font-semibold text-ink focus-visible:focus-ring"
          data-testid="memory-detail-body"
        >
          {item.body}
        </p>
        <p className="text-meta text-ink-muted">
          {channelName !== "" && item.spaceKind !== "personal"
            ? `# ${channelName} · `
            : item.spaceKind === "personal"
              ? `${channelName} · `
              : ""}
          {formatMessage("memory.detail.recorded", {
            date: formatDate(item.recordedAtMs, DATE_TIME),
            count: item.sourceCount,
          })}
        </p>
        {item.origin === "curated" && item.editedByMemberId !== undefined && (
          <p className="text-meta text-ink-muted" data-testid="memory-detail-edited-by">
            {item.editedAtMs !== undefined
              ? formatMessage("memory.detail.editedByAt", {
                  name: editor ?? formatMessage("memory.detail.unknownMember"),
                  at: formatDate(item.editedAtMs, DATE_TIME),
                })
              : formatMessage("memory.detail.editedBy", {
                  name: editor ?? formatMessage("memory.detail.unknownMember"),
                })}
          </p>
        )}
        {(item.supersedesId !== undefined || item.supersededById !== undefined) && (
          <div className="flex flex-wrap gap-2">
            {item.supersedesId !== undefined && (
              <Button
                variant="secondary"
                size="sm"
                className="tap-target"
                onClick={() => onOpenItem(item.supersedesId ?? "")}
                data-testid="memory-detail-open-older"
              >
                {formatMessage("memory.detail.older")}
              </Button>
            )}
            {item.supersededById !== undefined && (
              <Button
                variant="secondary"
                size="sm"
                className="tap-target"
                onClick={() => onOpenItem(item.supersededById ?? "")}
                data-testid="memory-detail-open-newer"
              >
                {formatMessage("memory.detail.openNewer")}
              </Button>
            )}
          </div>
        )}
      </header>

      <section aria-label={formatMessage("memory.evidence.label")} className="flex flex-col gap-1">
        <h3 className="text-meta font-medium text-ink-muted">{formatMessage("memory.evidence.label")}</h3>
        {evidence.length === 0 ? (
          <p className="text-meta text-ink-muted" data-testid="memory-detail-evidence-empty">
            {formatMessage("memory.detail.evidenceEmpty")}
          </p>
        ) : (
          <>
            <EvidenceLinks
              evidence={evidence}
              currentChannelId={null}
              testId="memory-detail-evidence"
            />
            <p className="break-keep text-meta text-ink-muted">{formatMessage("memory.detail.evidenceNote")}</p>
          </>
        )}
      </section>

      {writeError !== null && (
        <InlineBanner
          message={writeError}
          actionLabel={formatMessage("common.action.close")}
          onAction={() => setWriteError(null)}
          testId="memory-detail-write-error"
        />
      )}

      {editing ? (
        <form
          className="flex min-w-0 flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submitEdit();
          }}
          data-testid="memory-edit-form"
        >
          <label htmlFor={fieldId} className="text-meta font-medium text-ink-muted">
            {formatMessage("memory.detail.field")}
          </label>
          <textarea
            id={fieldId}
            value={draft}
            rows={4}
            maxLength={EDIT_MAX_CHARS}
            disabled={edit.isPending}
            aria-invalid={draftProblem !== null ? true : undefined}
            aria-describedby={draftProblem !== null ? problemId : undefined}
            onChange={(event) => {
              setDraft(event.target.value);
              setDraftProblem(null);
            }}
            className="tap-target w-full resize-y rounded-sm border border-line-strong bg-transparent px-3 py-2 text-body text-ink placeholder:text-ink-muted focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50"
            data-testid="memory-edit-field"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ListboxSelect
              aria-label={formatMessage("memory.browser.kind")}
              value={draftKind}
              options={MEMORY_KIND_OPTIONS.map((option) => ({ value: option.value, label: formatMessage(`memory.browser.${option.value}`) }))}
              onValueChange={(next) => {
                if (isMemoryKind(next)) setDraftKind(next);
              }}
              placeholder={formatMessage("memory.detail.chooseKind")}
              className="w-auto min-w-32"
              data-testid="memory-edit-kind"
            />
            <span className="text-meta text-ink-muted" data-numeric="">
              {editCharCount(draft)}
            </span>
          </div>
          {draftProblem !== null && (
            <p id={problemId} role="alert" className="text-meta text-danger" data-testid="memory-edit-problem">
              {draftProblem}
            </p>
          )}
          <p className="break-keep text-meta text-ink-muted" data-testid="memory-edit-notice">
            {formatMessage("memory.detail.editNotice")}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              size="sm"
              className="tap-target"
              aria-busy={edit.isPending || undefined}
              data-testid="memory-edit-save"
            >
              {edit.isPending && <Loader2 aria-hidden="true" className="spinner-busy" />}
              {formatMessage("common.action.save")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="tap-target"
              disabled={edit.isPending}
              onClick={() => setEditing(false)}
              data-testid="memory-edit-cancel"
            >
              {formatMessage("common.action.cancel")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-col gap-2">
          {reason !== null && (
            <p id={reasonId} className="break-keep text-meta text-ink-muted" data-testid="memory-detail-reason">
              {reason}
            </p>
          )}
          {canAct && (
            <div className="flex flex-wrap gap-2" data-testid="memory-detail-actions">
              <Button
                size="sm"
                variant="secondary"
                className="tap-target"
                onClick={startEdit}
                data-testid="memory-detail-edit"
              >
                {formatMessage("memory.detail.edit")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="tap-target"
                onClick={(event) => {
                  setOpener(event.currentTarget);
                  setConfirming(true);
                }}
                data-testid="memory-detail-forget"
              >
                {formatMessage("memory.detail.forget")}
              </Button>
            </div>
          )}
        </div>
      )}

      <ItemHistory
        workspaceId={workspaceId}
        itemId={item.id}
        events={events}
        role={role}
        offline={offline}
        onReverted={(message) => onChanged({ nextItemId: item.id, message })}
        onGone={(message) => onChanged({ nextItemId: null, message })}
      />

      <Dialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !forget.isPending) setConfirming(false);
        }}
      >
        <DialogContent
          opener={opener}
          onEscapeKeyDown={(event) => {
            event.stopPropagation();
            if (forget.isPending) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (forget.isPending) event.preventDefault();
          }}
          data-testid="memory-forget-dialog"
        >
          <div className="flex flex-col gap-3 p-4">
            <DialogTitle>{formatMessage("memory.detail.forgetTitle")}</DialogTitle>
            <DialogDescription data-testid="memory-forget-description">
              {formatMessage("memory.detail.forgetDescription")}
            </DialogDescription>
            <p className="line-clamp-3 break-keep text-body text-ink">{item.body}</p>
            <p className="break-keep text-meta text-ink-muted">{formatMessage("memory.detail.forgetIrreversible")}</p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="tap-target"
                disabled={forget.isPending}
                onClick={() => setConfirming(false)}
                data-testid="memory-forget-cancel"
              >
                {formatMessage("common.action.cancel")}
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="tap-target"
                aria-busy={forget.isPending || undefined}
                onClick={confirmForget}
                data-testid="memory-forget-confirm"
              >
                {forget.isPending && <Loader2 aria-hidden="true" className="spinner-busy" />}
                {forget.isPending ? formatMessage("memory.detail.forgetting") : formatMessage("memory.detail.forget")}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </article>
  );
}
