interface Preloadable {
  preload(): Promise<void>;
}

/** `requestIdleCallback`이 없는 곳(WKWebView: 데스크탑 앱 · 사파리)에서 대신 기다리는 시간. */
const NO_IDLE_API_DELAY_MS = 300;

/** 한가해지면 한 번 부른다. 돌려주는 함수가 그 전에 멈춘다. */
export function whenIdle(work: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(work);
    return () => window.cancelIdleCallback(handle);
  }
  const timer = window.setTimeout(work, NO_IDLE_API_DELAY_MS);
  return () => window.clearTimeout(timer);
}

/**
 * 곧 쓸 묶음을 한가할 때 **하나씩** 미리 받는다 (#8029). `afterMs`는 첫 화면의 요청이 먼저 끝나게 두는 여유다.
 *
 * 오프라인이면 받지 않는다: 브라우저가 실패한 묶음을 기억해, 나중에 정말 열 때까지 실패로 만들 수 있다. 데이터를 아끼는
 * 설정이면 쓸지 모르는 것을 받지 않는다. 돌려주는 함수가 남은 것을 멈춘다.
 */
export function preloadWhenIdle(parts: readonly Preloadable[], afterMs: number): () => void {
  let stopped = false;
  let cancel = () => {};
  const step = (index: number) => {
    const part = parts[index];
    if (stopped || part === undefined) return;
    const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
    if (navigator.onLine === false || connection?.saveData === true) return;
    void part.preload().then(() => {
      if (!stopped) cancel = whenIdle(() => step(index + 1));
    });
  };
  const timer = window.setTimeout(() => {
    cancel = whenIdle(() => step(0));
  }, afterMs);
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    cancel();
  };
}
