import { X } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton } from "@/design/ui/icon-button";
import { lazyScreen } from "@/features/common/lazyScreen";
import { Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/** 채널 아래 터미널 도크는 열 때 받는다(#8029). 받는 동안과 실패에도 같은 높이의 상자가 서고 닫을 수 있다. */
export const TerminalDock = lazyScreen(() => import("./TerminalDock").then((m) => m.TerminalDock), {
  waiting: <Skeleton ready={false} rows={4} className="p-4" />,
  frame: (content, { onClose }) => <DockFrame onClose={onClose}>{content}</DockFrame>,
});

function DockFrame({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const formatMessage = useFormatMessage();
  return (
    <section
      id="channel-terminal-dock"
      data-testid="terminal-dock-receiving"
      className="terminal-dock flex flex-col border-t border-line bg-pane"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="flex shrink-0 items-center justify-end gap-1 border-b border-line px-2 py-1">
        <IconButton
          size="sm"
          onClick={onClose}
          label={formatMessage("desktop.terminalDock.close")}
          className="tap-target rounded-sm text-ink-muted"
        >
          <X aria-hidden="true" className="size-4" />
        </IconButton>
      </div>
      {children}
    </section>
  );
}
