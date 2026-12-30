import { X } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { PANEL_MOTION } from "@/design/motion";
import { cn } from "@/design/lib/cn";
import { IconButton } from "@/design/ui/icon-button";
import { overlayOwnsEscape } from "@/design/ui/escapeLayer";
import { channelHeaderControlClass } from "@/features/chat/channelHeaderControl";
import { LoadFailed } from "@/features/common/LoadFailed";
import { Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { createLazyPart } from "@/lib/lazyPart";
import type { ThreadPanel as Panel } from "./ThreadPanel";

const part = createLazyPart(() => import("./ThreadPanel").then((m) => m.ThreadPanel));

/**
 * 스레드 판은 처음 열 때 받는다(#8029). 셸이 한가할 때 미리 받아 두므로 보통은 바로 선다. 그 전에 열면 같은 자리 · 같은 머리의 뼈대가 서고,
 * 좁은 창에서는 이 판이 채널을 덮으므로(채널은 `inert`) 받는 동안과 실패에도 닫을 길이 있다.
 */
function LazyThreadPanel(props: ComponentProps<typeof Panel>) {
  const { root, onClose } = props;
  const state = useSyncExternalStore(part.subscribe, part.getState, part.getState);
  // 뼈대가 섰던 스레드와 그것을 연 자리. 판이 오면 닫을 때까지 건넨다: 그때 다시 읽으면 좁은 창에서는 초점이 이미 몸에 떨어져 있다.
  const held = useRef<{ rootId: string; opener: HTMLElement | null } | null>(null);
  if (root === null) held.current = null;
  else if (state.Part === null && held.current?.rootId !== root.id) {
    const active = document.activeElement;
    held.current = { rootId: root.id, opener: active instanceof HTMLElement ? active : null };
  }
  const open = root !== null;
  useEffect(() => {
    if (open) part.need();
  }, [open]);
  if (state.Part) return <state.Part {...props} placeheld={held.current ?? undefined} />;
  if (root === null) return null;
  return (
    <PlaceHolder
      onClose={() => {
        const opener = held.current?.opener;
        onClose();
        // 좁은 창에서는 이 판이 덮은 채널의 `inert`가 다음 그리기에 걷힌다.
        window.setTimeout(() => opener?.focus());
      }}
    >
      {state.status === "failed" ? <NotReceived busy={state.busy} /> : <Skeleton ready={false} rows={5} className="p-4" />}
    </PlaceHolder>
  );
}

function PlaceHolder({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const formatMessage = useFormatMessage();
  return (
    <aside
      aria-label={formatMessage("timeline.thread.title")}
      data-testid="thread-panel-loading"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !overlayOwnsEscape(undefined, event.nativeEvent)) onClose();
      }}
      className="thread-pane flex h-full flex-col overflow-hidden border-l border-line bg-pane"
    >
      <div className={cn("flex h-full min-h-0 min-w-0 flex-1 flex-col", PANEL_MOTION)} data-state="open">
        <header className="channel-head flex items-center justify-between gap-2 py-2">
          <h2 className="channel-head-pill text-body font-semibold">{formatMessage("timeline.thread.title")}</h2>
          <IconButton
            size="default"
            onClick={onClose}
            label={formatMessage("timeline.thread.close")}
            tooltipSide="bottom"
            className={channelHeaderControlClass()}
          >
            <X className="size-4" aria-hidden="true" />
          </IconButton>
        </header>
        {children}
      </div>
    </aside>
  );
}

function NotReceived({ busy }: { busy: boolean }) {
  const formatMessage = useFormatMessage();
  return (
    <LoadFailed
      message={formatMessage("app.load.failed")}
      retryLabel={formatMessage("app.load.retry")}
      onRetry={() => void part.retry()}
      busy={busy}
      takeFocus
    />
  );
}

export const ThreadPanel = Object.assign(LazyThreadPanel, { preload: part.preload });
