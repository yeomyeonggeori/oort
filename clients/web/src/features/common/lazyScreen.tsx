import { useEffect, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { createLazyPart } from "@/lib/lazyPart";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { LoadFailed } from "./LoadFailed";
import { Skeleton } from "./States";

export type LazyScreen<P extends object> = ComponentType<P> & {
  /** 필요해지기 전에 받아 둔다. 실패는 조용히 지나가고, 화면을 열 때 다시 받는다. */
  preload(): Promise<void>;
};

const SCREEN_SKELETON = (
  <div className="min-w-0 flex-1" data-testid="screen-loading">
    <Skeleton ready={false} rows={6} className="p-4" />
  </div>
);

/**
 * 화면 하나를 따로 받는 묶음으로 만든다 (#8029). 받는 동안은 그 자리의 뼈대, 못 받으면 한 문장과 「다시 시도」다.
 * 화면은 다 받은 뒤에 처음 마운트되므로, 화면이 열릴 때 스스로 잡는 초점 · 제목은 그대로 동작한다.
 */
export function lazyScreen<P extends object>(
  load: () => Promise<ComponentType<P>>,
  {
    waiting = SCREEN_SKELETON,
    frame = (content) => content,
  }: {
    /** 받는 동안 세울 것. 기본은 라우트 자리의 뼈대다. */
    waiting?: ReactNode;
    /** 화면이 자기 상자를 따로 갖는 자리(전면 층 · 옆 판)는 뼈대와 실패도 같은 상자에 세운다. */
    frame?: (content: ReactNode, props: P) => ReactNode;
  } = {}
): LazyScreen<P> {
  const part = createLazyPart(load);
  function Screen(props: P) {
    const state = useSyncExternalStore(part.subscribe, part.getState, part.getState);
    useEffect(() => {
      part.need();
    }, []);
    if (state.Part) return <state.Part {...props} />;
    return <>{frame(state.status === "failed" ? <Failed busy={state.busy} /> : waiting, props)}</>;
  }
  function Failed({ busy }: { busy: boolean }) {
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
  return Object.assign(Screen, { preload: part.preload });
}
