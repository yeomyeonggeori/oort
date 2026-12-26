import { useEffect, useRef, useState, type FormEvent } from "react";
import { Ellipsis, Pencil, RotateCcw, Trash2, UserMinus } from "lucide-react";
import { askDelete, canDeleteToo, canRestore, takeDownSlot, type CasePress, type CaseSeen, type DeskCase } from "@momo/core/features/moderation/desk";
import { contactUrl, REPORT_NOTE_MAX } from "@momo/core/features/moderation/report";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { Tooltip } from "@/design/ui/tooltip";
import { hostedWorkspaceQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { useOffline } from "@/features/common/useOffline";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { OperatorContact, Sentences } from "./ReportForm";
import { useCasePress, type CaseEnd } from "./useCase";
import { usePressGuard } from "./usePressGuard";

// =============================================================================
// 카드의 할 일 (ADR-0241 D7 · D11, 시안 「신고와 차단」 물음 4의 A). 한 번 누르면 그 신고가 끝난다.
//
//   그대로 두기                   묻지 않고 끝난다.
//   글 지우기 · 내보내기            같은 자리에서 한 번 더 묻는다. 되돌릴 수 없어서다.
//   메모 남기기                   끝내지 않는다.
//
// 물음이 서면 초점은 「취소」로, 물리면 물음을 연 단추로 간다. Esc도 물린다.
// =============================================================================

type Step = "rest" | "note" | "delete_message" | "delete_expression" | "remove_member";
/** 물음의 단추: 무엇을 하는 물음인가. */
const ASKS = { delete_message: "moderation.desk.yesDelete", delete_expression: "moderation.desk.yesDelete", remove_member: "moderation.desk.yesRemove" } as const;

export function CaseActions({ c, seen, onEnd }: { c: DeskCase; seen: CaseSeen; onEnd: (end: CaseEnd) => void }) {
  const t = useFormatMessage();
  const { workspaceId } = useSession();
  const offline = useOffline();
  const contact = contactUrl(useGuardedCachedQuery(hostedWorkspaceQuery(workspaceId)).data?.operatorContactUrl);
  const [step, setStep] = useState<Step>("rest");
  const [note, setNote] = useState("");
  const [alsoDelete, setAlsoDelete] = useState(true);
  const { press, sending, failure, reset } = useCasePress(c, seen, onEnd);
  const box = useRef<HTMLDivElement>(null);
  const guard = usePressGuard(step);

  // 메뉴에서 고른 걸음의 초점은 메뉴가 다 닫힌 뒤에 옮긴다: 메뉴가 닫히며 초점을 제 단추로 되돌린다.
  const chosen = useRef(false);
  const before = useRef<Step>(step);
  const land = () => {
    const was = before.current;
    before.current = step;
    const goal = step === "note" ? "input" : step !== "rest" ? "[data-cancel]" : was === "note" || was === "remove_member" ? "[data-more]" : `[data-opens="${was}"]`;
    box.current?.querySelector<HTMLElement>(goal)?.focus({ preventScroll: true });
  };
  const landNow = useRef(land);
  landNow.current = land;
  useEffect(() => {
    if (before.current !== step && !chosen.current) landNow.current();
  }, [step]);

  const go = (next: Step, byMenu = false) => {
    chosen.current = byMenu;
    reset();
    setAlsoDelete(true);
    setStep(next);
  };
  useEscapeLayer(step !== "rest" && sending === null, () => go("rest"));

  const send = (what: CasePress) => press(what, { onSuccess: () => what.action === "note" && (setNote(""), go("rest")) });
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (sending !== null || offline) return;
    const text = note.trim();
    if (text === "") go("rest");
    else send({ action: "note", note: text });
  };

  // 보내고 있는 단추는 끄지 않는다: 초점이 그 자리에 남는다.
  const off = (action: CasePress["action"]) => offline || (sending !== null && sending !== action);
  const ask = step === "rest" || step === "note" ? null : step;
  const slot = takeDownSlot(c);
  const { name } = c.whose;
  const question = askDelete(c);
  return (
    <div ref={box} className="flex min-w-0 flex-col gap-3" onClickCapture={guard} data-testid="case-actions">
      {step === "note" && (
        <form className="flex min-w-0 items-center gap-2" onSubmit={save}>
          <Input
            value={note}
            onChange={(event) => setNote(event.target.value)}
            maxLength={REPORT_NOTE_MAX}
            placeholder={t("moderation.desk.noteField")}
            aria-label={t("moderation.desk.noteField")}
            autoComplete="off"
            className="min-w-0 flex-1"
            data-testid="case-note"
          />
          <Button type="submit" size="sm" variant="secondary" className="tap-target" disabled={offline} busy={sending === "note"} data-testid="case-note-save">
            {t("moderation.desk.noteSave")}
          </Button>
        </form>
      )}
      {failure !== null && (
        <p role="alert" className="desk-small text-danger" data-testid="case-failure">
          {t(failure)}
        </p>
      )}
      {ask !== null ? (
        <>
          <p className="desk-ask text-danger" data-testid="case-ask">
            <Sentences>{ask === "remove_member" ? t("moderation.desk.askRemove") : t(question.key, question.values)}</Sentences>
          </p>
          {ask === "remove_member" && canDeleteToo(c) && (
            <label className="desk-also press cursor-pointer text-label text-ink">
              <input
                type="checkbox"
                checked={alsoDelete}
                disabled={sending !== null}
                onChange={(event) => setAlsoDelete(event.target.checked)}
                className="size-4 shrink-0 accent-ink focus-visible:focus-ring"
                data-testid="case-also-delete"
              />
              {t("moderation.desk.alsoDelete")}
            </label>
          )}
          <div className="desk-acts">
            <Button type="button" size="sm" variant="secondary" className="tap-target" disabled={sending !== null} onClick={() => go("rest")} data-cancel="" data-testid="case-cancel">
              {t("common.action.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className="tap-target"
              disabled={offline}
              busy={sending !== null}
              onClick={() => send(ask === "remove_member" ? { action: ask, deleteMessage: alsoDelete && canDeleteToo(c) } : { action: ask })}
              data-testid="case-confirm"
            >
              {t(ASKS[ask])}
            </Button>
          </div>
        </>
      ) : (
        <div className="desk-acts">
          <DropdownMenu>
            <div className="desk-more">
              <Tooltip label={t("chat.pressMenu.more")}>
                <DropdownMenuTrigger asChild>
                  <IconButton label={t("chat.pressMenu.more")} tooltip={false} variant="secondary" size="md" className="tap-target" data-more="" data-testid="case-more">
                    <Ellipsis aria-hidden="true" />
                  </IconButton>
                </DropdownMenuTrigger>
              </Tooltip>
            </div>
            <DropdownMenuContent
              side="top"
              align="start"
              onCloseAutoFocus={(event) => {
                if (!chosen.current) return;
                event.preventDefault();
                chosen.current = false;
                landNow.current();
              }}
            >
              <DropdownMenuItem onSelect={() => go("note", true)} data-testid="case-menu-note">
                <Pencil className="size-4" aria-hidden="true" />
                {t("moderation.desk.note")}
              </DropdownMenuItem>
              {c.removal === "allowed" && (
                <DropdownMenuItem tone="danger" onSelect={() => go("remove_member", true)} data-testid="case-menu-remove">
                  <UserMinus className="size-4" aria-hidden="true" />
                  <span className="truncate">{t("moderation.desk.remove", { name })}</span>
                </DropdownMenuItem>
              )}
              {c.removal === "owner" && (
                <DropdownMenuItem disabled data-testid="case-menu-owner">
                  <UserMinus className="size-4" aria-hidden="true" />
                  {t("moderation.desk.removeOwner")}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {slot === "another" && (
            <p className="desk-small desk-line text-ink-muted" data-testid="case-another">
              {t("moderation.desk.another")}
            </p>
          )}
          {seen === "open" && (
            <Button type="button" size="sm" variant="secondary" className="tap-target" disabled={off("keep")} busy={sending === "keep"} onClick={() => send({ action: "keep" })} data-testid="case-keep">
              {t(c.kind === "expression" && !c.gone ? "moderation.desk.keepHidden" : "moderation.desk.keep")}
            </Button>
          )}
          {canRestore(c) && (
            <Button type="button" size="sm" variant="secondary" className="tap-target" disabled={off("restore_expression")} busy={sending === "restore_expression"} onClick={() => send({ action: "restore_expression" })} data-testid="case-restore">
              <RotateCcw aria-hidden="true" />
              {t("moderation.desk.restore")}
            </Button>
          )}
          {slot === "operator" && (c.kind === "message" || contact !== undefined) && <OperatorContact url={contact} variant="secondary" className="tap-target" />}
          {slot === "delete" && <DeleteButton action={c.kind === "message" ? "delete_message" : "delete_expression"} disabled={offline || sending !== null} onAsk={go} />}
        </div>
      )}
    </div>
  );
}

function DeleteButton({ action, disabled, onAsk }: { action: "delete_message" | "delete_expression"; disabled: boolean; onAsk: (step: Step) => void }) {
  const t = useFormatMessage();
  return (
    <Button type="button" size="sm" variant="secondary" className="tap-target text-danger" disabled={disabled} onClick={() => onAsk(action)} data-opens={action} data-testid="case-delete">
      <Trash2 aria-hidden="true" />
      {t(action === "delete_message" ? "moderation.desk.delete" : "moderation.desk.deleteExpression")}
    </Button>
  );
}
