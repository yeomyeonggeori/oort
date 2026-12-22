import { useEffect, useSyncExternalStore, type ComponentType } from "react";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { createLazyPart } from "@/lib/lazyPart";
import type { LazyScreen } from "./lazyScreen";

/**
 * 창 하나를 따로 받는 묶음으로 만든다 (#8029). 처음 열 때 받고, 받는 동안은 아무것도 세우지 않는다: 빈 창을 먼저 세우면
 * 초점이 그 창으로 갔다가 진짜 창이 「연 자리」를 잃는다. 못 받으면 같은 자리에 작은 창으로 알리고 다시 시도를 준다.
 * 한 번 받은 뒤에는 닫혀 있어도 그대로 세워 두어, 닫히는 움직임과 초점 돌려주기는 창의 것 그대로다.
 */
export function lazyDialog<P extends object>(
  load: () => Promise<ComponentType<P>>,
  { isOpen, close }: { isOpen: (props: P) => boolean; close: (props: P) => void }
): LazyScreen<P> {
  const part = createLazyPart(load);
  function LazyDialog(props: P) {
    const formatMessage = useFormatMessage();
    const state = useSyncExternalStore(part.subscribe, part.getState, part.getState);
    const open = isOpen(props);
    useEffect(() => {
      if (open) part.need();
    }, [open]);
    if (state.Part) return <state.Part {...props} />;
    return (
      <ConfirmDialog
        open={open && state.status === "failed"}
        onOpenChange={(next) => !next && close(props)}
        title={formatMessage("app.load.failed")}
        confirmLabel={formatMessage("app.load.retry")}
        busyLabel={formatMessage("common.state.loading")}
        cancelLabel={formatMessage("common.action.close")}
        busy={state.status === "failed" && state.busy}
        onConfirm={() => void part.retry()}
        testId="dialog-load-failed"
      />
    );
  }
  return Object.assign(LazyDialog, { preload: part.preload });
}
