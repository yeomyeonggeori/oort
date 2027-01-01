import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { askFaces, grantFailureKey } from "@momo/core/features/memory/agentGrantPage";
import type { useAgentAsk } from "./useAgentAsk";
import type { Directory } from "@momo/core/features/workspace/directory";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { Card } from "@/design/ui/card";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { AGENT_MEMORY_PATH } from "@/features/memory/AgentTeamMemoryGrantsSection";
import { useFormatMessage } from "@/i18n/useFormatMessage";

export function AgentDefaultAsk({ask, directory, offline, count}: {
  ask: ReturnType<typeof useAgentAsk>;
  directory: Directory;
  offline: boolean;
  count: number;
}) {
  const t = useFormatMessage();
  const navigate = useNavigate();
  const { seq, write, expire, conflict } = ask;
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const keyboard = useRef(false);
  const undo = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (seq !== undefined && keyboard.current) {
      keyboard.current = false;
      undo.current?.focus();
    }
  }, [seq]);
  const busy = write.isPending;
  const locked = offline || busy;
  const error = write.isError && <p role="alert" className="text-meta text-danger">{t(grantFailureKey(write.error))}</p>;
  useEffect(() => {
    if ((!conflict && (seq === undefined || write.isError)) || hover || focus || busy || offline) return;
    const timer = setTimeout(expire, 4000);
    return () => clearTimeout(timer);
  }, [seq, hover, focus, busy, write.isError, offline, expire, conflict]);

  return (
    <section className="flex flex-col gap-1 px-2 py-2" data-testid="agent-default-ask">
      <h2 className="px-2 text-meta font-semibold text-ink-muted">
        {t("inbox.mailbox.filterTask")} {count > 0 && <span data-numeric="">{count}</span>}
      </h2>
      <Card className="flex min-w-0 flex-col gap-3 p-4"
        onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}
        onPointerCancel={() => setHover(false)}>
        {conflict ? error : seq === undefined ? (
          <>
            <div className="flex items-center gap-3">
              <div className="flex shrink-0 -space-x-2" aria-hidden="true">
                {askFaces(directory).map(member => <MemberAvatar key={member.id} member={member} className="ring-2 ring-surface" />)}
              </div>
              <div className="min-w-0 break-keep wrap-anywhere">
                <h3 className="text-body font-semibold">{t("memoryGrantsAdmin.page.ask")}</h3>
                <p className="text-meta text-ink-muted">{t("memoryGrantsAdmin.page.lead")}</p>
              </div>
            </div>
            {error}
            <ButtonRow>
              <Button variant="ghost" className="me-auto text-ink-muted" disabled={locked} onClick={() => write.mutate({kind: "later"})}>{t("memoryGrantsAdmin.page.later")}</Button>
              <Button variant="secondary" disabled={busy} onClick={() => navigate(AGENT_MEMORY_PATH, {state: {fromAgentAsk: true}})}>{t("memoryGrantsAdmin.page.choose")}</Button>
              <Button disabled={locked} onClick={event => {
                keyboard.current = event.detail === 0;
                write.mutate({kind: "enable"});
              }}>{t("memoryGrantsAdmin.page.enable")}</Button>
            </ButtonRow>
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-2" onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}>
            <Check aria-hidden="true" className="size-4 text-ok" />
            <span role="status" className="text-body font-semibold">{t("memoryGrantsAdmin.page.enabled")}</span>
            {error}
            <Button ref={undo} variant="ghost" disabled={locked} className="ms-auto" onClick={() => write.mutate({kind: "undo", seq})}>{t("memoryGrantsAdmin.page.undo")}</Button>
          </div>
        )}
      </Card>
    </section>
  );
}
