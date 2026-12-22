import { X } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton } from "@/design/ui/icon-button";
import { lazyScreen } from "@/features/common/lazyScreen";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/** 작업 세션 판은 열 때 받는다(#8029). 좁은 창에서는 이 판이 채널을 덮고 채널이 inert라, 받는 동안과 실패에도 닫을 길이 있어야 한다. */
export const WorkPanel = lazyScreen(() => import("./WorkPanel").then((m) => m.WorkPanel), {
  frame: (content, { onClose }) => <PaneFrame onClose={onClose}>{content}</PaneFrame>,
});

function PaneFrame({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const formatMessage = useFormatMessage();
  return (
    <aside
      className="work-pane flex h-full flex-col border-l border-line bg-pane"
      data-testid="work-panel-loading"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) onClose();
      }}
    >
      <div className="flex justify-end px-4 py-2">
        <IconButton size="sm" onClick={onClose} label={formatMessage("desktop.workPanel.close")} className="rounded-md text-ink-muted">
          <X className="size-4" aria-hidden="true" />
        </IconButton>
      </div>
      {children}
    </aside>
  );
}
