import { useRef, useState } from "react";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import { useClipboardCopy } from "@/design/hooks/useClipboardCopy";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CODEX_SETTINGS, codexLines } from "./folderNames";

// Reading this as: the lines a person puts into Codex once, for internal team users on the macOS app, density 7/10, motion 1/10.
//
// 앱은 Codex의 설정을 읽지도 고치지도 않는다(ADR-0190 D3-h). 복사하고 닫은 것을 「넣었다」로 적어 둔다.

export function CodexLinesDialog({ oort, opener, onClose }: { oort: string; opener: HTMLElement | null; onClose: (copied: boolean) => void }) {
  const formatMessage = useFormatMessage();
  const lines = codexLines(oort);
  const { copied, copy } = useClipboardCopy(lines);
  const [failed, setFailed] = useState(false);
  const wasCopied = useRef(false);
  const close = () => onClose(wasCopied.current);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent opener={opener} data-testid="codex-lines">
        <DialogHeader title={formatMessage("workItems.attach.codexTitle")} description={formatMessage("workItems.attach.codexReplace")} />
        <DialogBody>
          <div>
            <pre className="attach-code">{lines}</pre>
            <p className="attach-path">{CODEX_SETTINGS}</p>
          </div>
          {failed ? <p role="alert" className="text-meta text-danger">{formatMessage("workItems.attach.copyFailed")}</p> : null}
        </DialogBody>
        <DialogFooter
          cancelLabel={formatMessage("common.action.close")}
          onCancel={close}
          primaryLabel={formatMessage(copied ? "workItems.attach.copied" : "workItems.attach.copy")}
          onPrimary={() => void copy().then((done) => { setFailed(!done); if (done) wasCopied.current = true; })}
          primaryTestId="codex-copy"
        />
      </DialogContent>
    </Dialog>
  );
}
