import { useEffect, useSyncExternalStore } from "react";
import { ComettoMini } from "@/design/brand/ComettoMini";
import { createLazyPart } from "@/lib/lazyPart";
import { useBootWait } from "./bootWait";

// =============================================================================
// 첫 로딩의 코메토가 서는 층 (#8097). 앱 바깥에 서서, 앱이 선 뒤에도 0.3초 물러난다. 누르는 것을 가로막지 않는다.
//
// 0.3초까지는 아무것도 없다. 그 안에 끝나면 받으러 가지도 않는다. 그 뒤에 장면(`WaitScene`: 차례 · 재생기 · 그림)을 받고, 받지 못하면 묶음에 들어 있는
// 한 색 얼굴이 대신 선다.
// =============================================================================

/** 코어의 `WAIT_SHOW_MS`. 차례 전체를 첫 묶음에 싣지 않으려고 여기 한 번 더 적는다(`bootWait.test` 가 견준다). */
export const SHOW_MS = 300;
export const WAIT_LAYER_CLASS = "layer-content-float pointer-events-none fixed inset-0 grid place-content-center";

const scene = createLazyPart(() => import("./WaitScene").then((m) => m.WaitScene));

export function WaitLayer() {
  const wait = useBootWait();
  const { Part: Scene, status } = useSyncExternalStore(scene.subscribe, scene.getState, scene.getState);
  useEffect(() => {
    if (!wait || wait.done !== null) return;
    const timer = window.setTimeout(scene.need, wait.since + SHOW_MS - performance.now());
    return () => window.clearTimeout(timer);
  }, [wait]);
  if (!wait) return null;
  if (Scene) return <Scene wait={wait} />;
  return status === "failed" && wait.done === null ? (
    <div className={WAIT_LAYER_CLASS}>
      <ComettoMini className="size-control-lg" />
    </div>
  ) : null;
}
