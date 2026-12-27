import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { IconButton } from "@/design/ui/icon-button";
import { lazyScreen } from "@/features/common/lazyScreen";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { closeWorkPanel, takeWorkPanelOpener, useWorkPanelTarget, watchWorkLog } from "./workLogStore";

const Received = lazyScreen(() => import("./AgentWorkPanel").then((m) => m.AgentWorkPanel), {
  frame: (content) => <PlaceHolder>{content}</PlaceHolder>,
});

/** 작업 패널은 처음 열 때 받는다(#8029). 여는 순간부터의 기록은 여기서 받아 둔다: 패널을 받는 동안 온 것도 잃지 않는다. */
function WhenOpened() {
  const target = useWorkPanelTarget();
  const { runId, memberId, channelId } = target ?? {};
  useEffect(() => {
    if (runId === undefined || memberId === undefined || channelId === undefined) return;
    return watchWorkLog({ runId, memberId, channelId }, Date.now());
  }, [runId, memberId, channelId]);
  return target === null ? null : <Received />;
}

function PlaceHolder({ children }: { children: ReactNode }) {
  const formatMessage = useFormatMessage();
  const close = () => {
    const opener = takeWorkPanelOpener();
    closeWorkPanel();
    // 좁은 창에서는 이 판이 덮은 라우트의 `inert`가 다음 그리기에 걷힌다.
    window.setTimeout(() => opener?.focus());
  };
  useEscapeLayer(true, close);
  return (
    <aside className="work-panel-pane flex h-full flex-col border-l border-line bg-pane" data-testid="agent-work-panel-loading">
      <div className="flex justify-end px-4 py-2">
        <IconButton
          size="sm"
          onClick={close}
          label={formatMessage("desktop.agentWorkPanel.close")}
          className="tap-target size-6 rounded-sm text-ink-muted"
        >
          <X className="size-4" aria-hidden="true" />
        </IconButton>
      </div>
      {children}
    </aside>
  );
}

export const AgentWorkPanel = Object.assign(WhenOpened, { preload: Received.preload });
