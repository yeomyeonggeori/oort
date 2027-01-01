import { useEffect, useRef } from "react";
import { Ban, Check, EyeOff, MessageSquare } from "lucide-react";
import type { RosterMember } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { ConfirmStage } from "@/design/ui/confirm-dialog";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { Sentences } from "./ReportForm";
import { useBlock } from "./useBlock";
import "./block.css";

// 차단할까요 (ADR-0241 D11, 시안 「신고와 차단」 물음 3): 빨간 금지 표시 하나, 묻는 한 문장, 무엇이 달라지는지 세 줄. 상대가 짐작할 수 있다는 말을
// 차단하기 전에 한다. 프로필 창과 글의 한 장이 같은 것을 쓴다.

/** 관리자나 소유자의 글은 공지이기도 해서 그 말을 먼저 한다. */
const isAdminMember = (member: Pick<RosterMember, "role"> | null | undefined): boolean => member?.role === "owner" || member?.role === "admin";

export function BlockStage({ member, sending, onCancel, onDone }: {
  member: Pick<RosterMember, "id" | "displayName" | "role">;
  /** 창이 읽는 깃발: 보내는 동안에는 Esc와 바깥 누름이 창을 닫지 않는다. */
  sending: { current: boolean };
  onCancel: () => void;
  onDone: () => void;
}) {
  const t = useFormatMessage();
  const { block, busy, error } = useBlock(member.id, onDone);
  useEffect(() => {
    sending.current = busy;
    return () => void (sending.current = false);
  }, [sending, busy]);
  return (
    <div className="block-stage">
      <ConfirmStage
        testId="block-stage"
        tone="destructive"
        subject={<span aria-hidden="true" className="block-stop"><Ban /></span>}
        title={t("moderation.block.ask", { name: member.displayName })}
        confirmLabel={t("moderation.block.action")}
        busyLabel={t("moderation.block.busy")}
        cancelLabel={t("common.action.cancel")}
        busy={busy}
        error={error}
        onCancel={onCancel}
        onConfirm={block}
      >
        <ul className="block-lines text-ink" data-testid="block-lines">
          <li><MessageSquare aria-hidden="true" /><span><Sentences>{t("moderation.block.direct")}</Sentences></span></li>
          <li><EyeOff aria-hidden="true" /><span>{t("moderation.block.hides", { admin: isAdminMember(member) ? "yes" : "no" })}</span></li>
          <li><Check aria-hidden="true" /><span>{t("moderation.block.work")}</span></li>
        </ul>
      </ConfirmStage>
    </div>
  );
}

/** 차단한 뒤 같은 한 장에 서는 결과: 「○○ 님을 차단했어요」와 「차단 풀기」. 누른 단추가 사라지므로 초점은 이 줄이 받는다. */
export function BlockedLine({ member, sending, onUndone }: {
  member: Pick<RosterMember, "id" | "displayName">;
  sending: { current: boolean };
  onUndone: () => void;
}) {
  const t = useFormatMessage();
  const line = useRef<HTMLDivElement>(null);
  const { unblock, busy, error } = useBlock(member.id, onUndone);
  useEffect(() => line.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    sending.current = busy;
    return () => void (sending.current = false);
  }, [sending, busy]);
  return (
    <>
      <div ref={line} tabIndex={-1} className="flex min-w-0 items-center gap-3 rounded-md focus-visible:focus-ring" data-testid="block-done">
        <span aria-hidden="true" className="report-mark bg-danger-soft text-danger"><Ban /></span>
        <p role="status" className="min-w-0 break-keep text-label font-bold text-ink [overflow-wrap:anywhere]">{t("moderation.block.done", { name: member.displayName })}</p>
      </div>
      {error !== null && <p role="alert" className="report-notice text-danger" data-testid="block-undo-error">{error}</p>}
      <Button type="button" size="sm" variant="secondary" className="report-wide" busy={busy} onClick={unblock} data-testid="block-undo">
        {t(busy ? "moderation.block.undoBusy" : "moderation.block.undo")}
      </Button>
    </>
  );
}
