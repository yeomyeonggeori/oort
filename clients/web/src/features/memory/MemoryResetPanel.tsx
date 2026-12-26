import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { Input } from "@/design/ui/input";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { InlineBanner } from "@/features/common/States";
import { Field } from "@/features/settings/SettingsFields";
import { memoryResetFailure } from "@momo/core/features/memory/presentation";
import { useResetWorkspaceMemory } from "./useMemory";

// =============================================================================
// 기억 초기화 (ADR-0196 D9, #3212). owner/admin only.
//
// idle -> confirming (typed word) -> running -> done | one of the failures.
// The server has the last word: `expectedEpoch` is the one the settings showed,
// so a second press (409) erases nothing, and a 403 from a stale role table says
// who may. A member sees a sentence, never a button.
// =============================================================================

const PANEL_ID = "memory-reset";
const REASON_ID = "memory-reset-reason";

export function MemoryResetPanel({
  workspaceId,
  canReset,
  offline,
  epoch,
}: {
  workspaceId: string;
  canReset: boolean;
  offline: boolean;
  epoch: number;
}) {
  const formatMessage = useFormatMessage();
  const reset = useResetWorkspaceMemory(workspaceId);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const restoreFocus = useRef(false);
  const running = reset.isPending;
  const failure = reset.isError ? memoryResetFailure(reset.error) : null;
  const word = formatMessage("memory.reset.word");
  const armed = typed.normalize("NFC").trim() === word;

  function close() {
    restoreFocus.current = true;
    setConfirming(false);
    setTyped("");
  }

  useEffect(() => {
    if (confirming) {
      inputRef.current?.focus({ preventScroll: true });
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [confirming]);

  // Esc backs out of the question and nothing else; an in-flight erase cannot be backed out of.
  useEscapeLayer(confirming && !running, close);

  function submit() {
    if (!armed || running || offline) return;
    reset.mutate(epoch, {
      onSuccess: () => close(),
      onError: (error) => {
        const kind = memoryResetFailure(error).kind;
        // A stale epoch or a 403 ends the question: the state on screen is not the server's any more.
        if (kind === "stale" || kind === "forbidden") close();
      },
    });
  }

  const doneEpoch = reset.isSuccess ? reset.data.epoch : null;

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid={PANEL_ID}>
      <div className="flex min-w-0 flex-col gap-1">
        <p className="break-keep text-meta text-ink-muted">{formatMessage("memory.reset.lead")}</p>
        <ul className="flex list-disc flex-col gap-px pl-4 marker:text-ink-muted">
          {[
            formatMessage("memory.reset.deletes"),
            formatMessage("memory.reset.switches"),
            formatMessage("memory.reset.forgotten"),
            formatMessage("memory.reset.fromNow"),
            formatMessage("memory.reset.audit"),
          ].map((line) => (
            <li key={line} className="break-keep text-meta text-ink-muted">
              {line}
            </li>
          ))}
        </ul>
      </div>

      {doneEpoch !== null && reset.data && (
        <p
          role="status"
          className="break-keep text-meta text-ink"
          data-testid="memory-reset-done"
        >
          {formatMessage("memory.reset.done", { epoch: doneEpoch })}{" "}
          {formatMessage("memory.reset.counts", {
            digests: reset.data.deleted.digests,
            items: reset.data.deleted.items,
            topics: reset.data.deleted.topics,
            proposals: reset.data.deleted.proposals,
            servings: reset.data.deleted.servings,
          })}
        </p>
      )}

      {!canReset ? (
        <p className="break-keep text-meta text-ink-muted" data-testid="memory-reset-admin-only">
          {formatMessage("memory.reset.forbidden")}
        </p>
      ) : !confirming ? (
        <div className="flex min-w-0 flex-col items-start gap-1">
          {offline && (
            <p id={REASON_ID} className="text-meta text-ink-muted" data-testid="memory-reset-offline">
              {formatMessage("memory.reset.offline")}
            </p>
          )}
          <Button
            ref={triggerRef}
            type="button"
            variant="secondary"
            size="sm"
            aria-disabled={offline || undefined}
            aria-describedby={offline ? REASON_ID : undefined}
            className={cn("tap-target text-danger", offline && "opacity-50")}
            onClick={() => {
              if (offline) return;
              reset.reset();
              setConfirming(true);
            }}
            data-testid="memory-reset-open"
          >
            {formatMessage("memory.reset.open")}
          </Button>
        </div>
      ) : (
        <form
          className="flex min-w-0 flex-col gap-3"
          aria-label={formatMessage("memory.reset.confirm")}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
          data-testid="memory-reset-confirm"
        >
          <Field label={formatMessage("memory.reset.label", { word })} htmlFor="memory-reset-word">
            <Input
              id="memory-reset-word"
              ref={inputRef}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              readOnly={running}
              data-testid="memory-reset-word"
            />
          </Field>
          <ButtonRow className="justify-end">
            <Button
              type="submit"
              variant="destructive"
              size="sm"
              aria-disabled={!armed || offline || undefined}
              aria-busy={running || undefined}
              className={cn("tap-target", (!armed || offline) && "opacity-50")}
              data-testid="memory-reset-submit"
            >
              {running ? formatMessage("memory.reset.running") : formatMessage("memory.reset.submit")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-disabled={running || undefined}
              className={cn("tap-target", running && "opacity-50")}
              onClick={() => {
                if (!running) close();
              }}
              data-testid="memory-reset-cancel"
            >
              {formatMessage("common.action.cancel")}
            </Button>
          </ButtonRow>
        </form>
      )}
      {/* Under the controls it belongs to, so a retry never has to look upward for the reason. */}
      {failure !== null && (
        <div data-kind={failure.kind} data-testid="memory-reset-error-kind">
          <InlineBanner message={formatMessage(`memory.reset.${failure.kind}`)} testId="memory-reset-error" />
        </div>
      )}
    </div>
  );
}
